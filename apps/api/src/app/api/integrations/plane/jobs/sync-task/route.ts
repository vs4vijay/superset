import { db } from "@superset/db/client";
import type { PlaneConfig, SelectTask } from "@superset/db/schema";
import {
	integrationConnections,
	members,
	taskStatuses,
	tasks,
	users,
} from "@superset/db/schema";
import {
	getPlaneClient,
	mapPriorityToPlane,
} from "@superset/trpc/integrations/plane";
import { Receiver } from "@upstash/qstash";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { env } from "@/env";

const receiver = new Receiver({
	currentSigningKey: env.QSTASH_CURRENT_SIGNING_KEY,
	nextSigningKey: env.QSTASH_NEXT_SIGNING_KEY,
});

const payloadSchema = z.object({
	taskId: z.string().min(1),
});

async function getNewTasksProjectId(
	organizationId: string,
): Promise<string | null> {
	const connection = await db.query.integrationConnections.findFirst({
		where: and(
			eq(integrationConnections.organizationId, organizationId),
			eq(integrationConnections.provider, "plane"),
		),
	});

	if (!connection?.config) {
		return null;
	}

	const config = connection.config as PlaneConfig;
	return config.newTasksProjectId ?? config.defaultProjectId ?? null;
}

async function findPlaneState(
	client: Awaited<ReturnType<typeof getPlaneClient>>,
	projectId: string,
	statusName: string,
): Promise<string | undefined> {
	if (!client) return undefined;

	const response = await client.fetch(
		`/api/v1/workspaces/${client.slug}/projects/${projectId}/states/`,
	);

	if (!response.ok) {
		return undefined;
	}

	const data = await response.json();
	const states = data.results ?? data ?? [];
	const match = states.find(
		(s: { id: string; name: string }) =>
			s.name.toLowerCase() === statusName.toLowerCase(),
	);
	return match?.id;
}

async function findPlaneProjectIdentifier(
	client: NonNullable<Awaited<ReturnType<typeof getPlaneClient>>>,
	projectId: string,
): Promise<string> {
	const response = await client.fetch(
		`/api/v1/workspaces/${client.slug}/projects/${projectId}/`,
	);
	if (!response.ok) return "PLANE";

	const project = (await response.json()) as {
		identifier?: string;
		_identifier?: string;
	};
	return project.identifier ?? project._identifier ?? "PLANE";
}

function buildPlaneWorkItemUrl(
	client: NonNullable<Awaited<ReturnType<typeof getPlaneClient>>>,
	projectId: string,
	workItemId: string,
): string {
	const appUrl =
		client.instanceUrl === "https://api.plane.so"
			? "https://app.plane.so"
			: client.instanceUrl.replace(/\/api\/v1\/?$/, "");
	return `${appUrl}/${client.slug}/projects/${projectId}/issues/${workItemId}`;
}

async function resolvePlaneAssigneeId(
	client: Awaited<ReturnType<typeof getPlaneClient>>,
	organizationId: string,
	userId: string,
	projectId: string,
): Promise<string | undefined> {
	if (!client) return undefined;

	const matchedUser = await db
		.select({ email: users.email })
		.from(users)
		.innerJoin(members, eq(members.userId, users.id))
		.where(
			and(eq(users.id, userId), eq(members.organizationId, organizationId)),
		)
		.limit(1)
		.then((rows: { email: string }[]) => rows[0]);

	if (!matchedUser?.email) return undefined;

	const response = await client.fetch(
		`/api/v1/workspaces/${client.slug}/projects/${projectId}/members/`,
	);
	if (!response.ok) {
		throw new Error(`Failed to resolve Plane assignee: ${response.status}`);
	}
	const data = (await response.json()) as
		| Array<{ id: string; email: string }>
		| { results?: Array<{ id: string; email: string }> };
	const projectMembers = Array.isArray(data) ? data : (data.results ?? []);
	return projectMembers.find(
		(member) => member.email.toLowerCase() === matchedUser.email.toLowerCase(),
	)?.id;
}

async function syncTaskToPlane(
	task: SelectTask,
	projectId: string | null,
): Promise<{
	success: boolean;
	externalId?: string;
	externalKey?: string;
	externalUrl?: string;
	error?: string;
}> {
	const client = await getPlaneClient(task.organizationId);

	if (!client) {
		return { success: false, error: "No Plane connection found" };
	}

	try {
		const taskStatus = await db.query.taskStatuses.findFirst({
			where: eq(taskStatuses.id, task.statusId),
		});

		if (!taskStatus) {
			return { success: false, error: "Task status not found" };
		}

		// Resolve Plane state ID by name
		const stateId = projectId
			? await findPlaneState(client, projectId, taskStatus.name)
			: undefined;

		const assigneeId =
			task.assigneeId && projectId
				? await resolvePlaneAssigneeId(
						client,
						task.organizationId,
						task.assigneeId,
						projectId,
					)
				: undefined;
		if (task.assigneeId && !assigneeId) {
			throw new Error(
				"Assigned Superset user is not a member of this Plane project",
			);
		}

		if (task.externalProvider === "plane" && task.externalId) {
			if (!projectId) {
				return {
					success: false,
					error: "Existing Plane task has no project configured",
				};
			}
			const externalId = task.externalId;
			if (task.deletedAt) {
				// Archive the work item
				const response = await client.fetch(
					`/api/v1/workspaces/${client.slug}/projects/${projectId}/work-items/${task.externalId}/archive/`,
					{ method: "POST" },
				);

				if (!response.ok) {
					const errorText = await response.text();
					throw new Error(
						`Failed to archive work item: ${response.status} ${errorText}`,
					);
				}

				await db
					.update(tasks)
					.set({
						lastSyncedAt: new Date(),
						syncError: null,
					})
					.where(eq(tasks.id, task.id));

				return { success: true, externalId: task.externalId };
			}

			// Update existing work item
			const updateBody: Record<string, unknown> = {
				name: task.title,
				description: task.description ?? "",
				priority: mapPriorityToPlane(task.priority),
				start_date: task.startedAt
					? task.startedAt.toISOString().split("T")[0]
					: null,
				target_date: task.dueDate
					? task.dueDate.toISOString().split("T")[0]
					: null,
				assignees: assigneeId ? [assigneeId] : [],
			};

			if (stateId) {
				updateBody.state = stateId;
			}

			const response = await client.fetch(
				`/api/v1/workspaces/${client.slug}/projects/${projectId}/work-items/${task.externalId}/`,
				{
					method: "PATCH",
					body: JSON.stringify(updateBody),
				},
			);

			if (!response.ok) {
				const errorText = await response.text();
				throw new Error(
					`Failed to update work item: ${response.status} ${errorText}`,
				);
			}

			await db
				.update(tasks)
				.set({
					...(task.externalKey?.startsWith("PLANE-")
						? await (async () => {
								const identifier = await findPlaneProjectIdentifier(
									client,
									projectId,
								);
								const externalKey = `${identifier}-${task.externalKey?.split("-").at(-1)}`;
								return {
									slug: externalKey,
									externalKey,
									externalUrl: buildPlaneWorkItemUrl(
										client,
										projectId,
										externalId,
									),
								};
							})()
						: {}),
					lastSyncedAt: new Date(),
					syncError: null,
				})
				.where(eq(tasks.id, task.id));

			return {
				success: true,
				externalId: task.externalId,
				externalKey: task.externalKey ?? undefined,
				externalUrl: task.externalUrl ?? undefined,
			};
		}

		// Create new work item
		if (!projectId) {
			return { success: false, error: "No project configured" };
		}

		const createBody: Record<string, unknown> = {
			name: task.title,
			description: task.description ?? "",
			priority: mapPriorityToPlane(task.priority),
		};

		if (stateId) {
			createBody.state = stateId;
		}

		if (task.dueDate) {
			createBody.target_date = task.dueDate.toISOString().split("T")[0];
		}

		if (task.startedAt) {
			createBody.start_date = task.startedAt.toISOString().split("T")[0];
		}

		if (assigneeId) {
			createBody.assignees = [assigneeId];
		}

		const response = await client.fetch(
			`/api/v1/workspaces/${client.slug}/projects/${projectId}/work-items/`,
			{
				method: "POST",
				body: JSON.stringify(createBody),
			},
		);

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(
				`Failed to create work item: ${response.status} ${errorText}`,
			);
		}

		const workItem = await response.json();
		const projectIdentifier = await findPlaneProjectIdentifier(
			client,
			projectId,
		);
		const externalKey = `${projectIdentifier}-${workItem.sequence_id}`;
		const externalUrl = buildPlaneWorkItemUrl(client, projectId, workItem.id);

		await db
			.update(tasks)
			.set({
				slug: externalKey,
				externalProvider: "plane",
				externalId: workItem.id,
				externalKey,
				externalUrl,
				externalProjectId: projectId,
				lastSyncedAt: new Date(),
				syncError: null,
			})
			.where(eq(tasks.id, task.id));

		return {
			success: true,
			externalId: workItem.id,
			externalKey,
			externalUrl,
		};
	} catch (error) {
		const errorMessage =
			error instanceof Error ? error.message : "Unknown error";

		await db
			.update(tasks)
			.set({ syncError: errorMessage })
			.where(eq(tasks.id, task.id));

		return { success: false, error: errorMessage };
	}
}

export async function POST(request: Request) {
	const body = await request.text();
	const signature = request.headers.get("upstash-signature");
	const isDev = env.NODE_ENV === "development";

	if (!isDev && !signature) {
		return Response.json({ error: "Missing signature" }, { status: 401 });
	}

	if (!isDev && signature) {
		try {
			const isValid = await receiver.verify({
				body,
				signature,
				url: `${env.NEXT_PUBLIC_API_URL}/api/integrations/plane/jobs/sync-task`,
			});

			if (!isValid) {
				return Response.json({ error: "Invalid signature" }, { status: 401 });
			}
		} catch (verifyError) {
			console.error(
				"[plane/sync-task] Signature verification failed:",
				verifyError,
			);
			return Response.json(
				{ error: "Signature verification failed" },
				{ status: 401 },
			);
		}
	}

	const parsed = payloadSchema.safeParse(JSON.parse(body));
	if (!parsed.success) {
		return Response.json({ error: "Invalid payload" }, { status: 400 });
	}

	const { taskId } = parsed.data;

	const task = await db.query.tasks.findFirst({
		where: eq(tasks.id, taskId),
	});

	if (!task) {
		return Response.json({ error: "Task not found", skipped: true });
	}

	const resolvedProjectId =
		task.externalProjectId ?? (await getNewTasksProjectId(task.organizationId));

	const result = await syncTaskToPlane(task, resolvedProjectId);

	if (!result.success) {
		return Response.json({ error: result.error }, { status: 500 });
	}

	return Response.json({
		success: true,
		externalId: result.externalId,
		externalKey: result.externalKey,
	});
}
