import { buildConflictUpdateColumns, db } from "@superset/db";
import { members, taskStatuses, tasks, users } from "@superset/db/schema";
import {
	getPlaneClient,
	type PlaneClient,
} from "@superset/trpc/integrations/plane";
import { Receiver } from "@upstash/qstash";
import { and, eq, inArray, isNull } from "drizzle-orm";
import chunk from "lodash.chunk";
import { z } from "zod";
import { env } from "@/env";
import { syncStates } from "./syncStates";
import {
	fetchAllWorkItems,
	mapWorkItemToTask,
	type PlaneWorkItem,
} from "./utils";

const BATCH_SIZE = 100;

const receiver = new Receiver({
	currentSigningKey: env.QSTASH_CURRENT_SIGNING_KEY,
	nextSigningKey: env.QSTASH_NEXT_SIGNING_KEY,
});

const payloadSchema = z.object({
	organizationId: z.string().min(1),
	creatorUserId: z.string().min(1),
	workspaceSlug: z.string().min(1),
});

export async function POST(request: Request) {
	const body = await request.text();
	const signature = request.headers.get("upstash-signature");

	// Skip signature verification in development (QStash can't reach localhost)
	const isDev = env.NODE_ENV === "development";

	if (!isDev) {
		if (!signature) {
			return Response.json({ error: "Missing signature" }, { status: 401 });
		}

		const isValid = await receiver.verify({
			body,
			signature,
			url: `${env.NEXT_PUBLIC_API_URL}/api/integrations/plane/jobs/initial-sync`,
		});

		if (!isValid) {
			return Response.json({ error: "Invalid signature" }, { status: 401 });
		}
	}

	const parsed = payloadSchema.safeParse(JSON.parse(body));
	if (!parsed.success) {
		return Response.json({ error: "Invalid payload" }, { status: 400 });
	}

	const { organizationId, creatorUserId } = parsed.data;

	const client = await getPlaneClient(organizationId);
	if (!client) {
		return Response.json({
			error: "No Plane connection or connection disconnected",
			skipped: true,
		});
	}

	await performInitialSync(client, organizationId, creatorUserId);

	return Response.json({ success: true });
}

interface PlaneProject {
	id: string;
	name: string;
	_identifier: string;
}

async function fetchAllProjects(client: PlaneClient): Promise<PlaneProject[]> {
	const response = await client.fetch(
		`/api/v1/workspaces/${client.slug}/projects/`,
	);

	if (!response.ok) {
		throw new Error(`Failed to fetch Plane projects: ${response.status}`);
	}

	const data = await response.json();
	return data.results ?? data ?? [];
}

async function performInitialSync(
	client: PlaneClient,
	organizationId: string,
	creatorUserId: string,
) {
	// 1. Fetch all projects in the workspace
	const projects = await fetchAllProjects(client);

	if (projects.length === 0) {
		return;
	}

	// 2. Sync states from all projects (statuses are workspace-wide in Plane)
	// We sync states from the first project, then use them for all work items
	await syncStates({ client, organizationId, projectId: projects[0].id });

	// 3. Remap existing local tasks from default statuses to Plane statuses
	const allStatuses = await db.query.taskStatuses.findMany({
		where: eq(taskStatuses.organizationId, organizationId),
	});

	const planeStatusByType = new Map<string, string>();
	const defaultStatusIds: string[] = [];

	for (const status of allStatuses) {
		if (status.externalProvider === "plane" && status.type) {
			// Pick the first Plane status per type (lowest position)
			if (!planeStatusByType.has(status.type)) {
				planeStatusByType.set(status.type, status.id);
			}
		}
		if (!status.externalProvider) {
			defaultStatusIds.push(status.id);
		}
	}

	// Remap tasks from default statuses to matching Plane statuses
	if (defaultStatusIds.length > 0 && planeStatusByType.size > 0) {
		for (const status of allStatuses) {
			if (!status.externalProvider && status.type) {
				const planeStatusId = planeStatusByType.get(status.type);
				if (planeStatusId) {
					await db
						.update(tasks)
						.set({ statusId: planeStatusId })
						.where(
							and(
								eq(tasks.organizationId, organizationId),
								eq(tasks.statusId, status.id),
							),
						);
				}
			}
		}

		// Delete now-unused default statuses
		await db
			.delete(taskStatuses)
			.where(
				and(
					eq(taskStatuses.organizationId, organizationId),
					isNull(taskStatuses.externalProvider),
				),
			);
	}

	// 4. Build status lookup map (re-fetch after remapping)
	const updatedStatuses = await db.query.taskStatuses.findMany({
		where: eq(taskStatuses.organizationId, organizationId),
	});
	const updatedStatusByExternalId = new Map<string, string>();
	for (const status of updatedStatuses) {
		if (status.externalId) {
			updatedStatusByExternalId.set(status.externalId, status.id);
		}
	}

	// 5. Fetch all work items from all projects
	const allWorkItems: Array<{ project: PlaneProject; items: PlaneWorkItem[] }> =
		[];
	for (const project of projects) {
		const items = await fetchAllWorkItems(client, project.id);
		if (items.length > 0) {
			allWorkItems.push({ project, items });
		}
	}

	if (allWorkItems.length === 0) {
		return;
	}

	// 6. Match assignees to local users (collect from all projects)
	const assigneeEmails = [
		...new Set(
			allWorkItems
				.flatMap(({ items }) => items)
				.map((i) => i.assignees?.[0]?.email)
				.filter((e): e is string => !!e),
		),
	];

	const matchedUsers =
		assigneeEmails.length > 0
			? await db
					.select({ id: users.id, email: users.email })
					.from(users)
					.innerJoin(members, eq(members.userId, users.id))
					.where(
						and(
							inArray(users.email, assigneeEmails),
							eq(members.organizationId, organizationId),
						),
					)
			: [];

	const userByEmail = new Map<string, string>(
		matchedUsers.map((u: { id: string; email: string }) => [u.email, u.id]),
	);

	// 7. Map and upsert tasks for each project
	for (const { project, items } of allWorkItems) {
		const taskValues = items.map((item) =>
			mapWorkItemToTask(
				item,
				organizationId,
				creatorUserId,
				userByEmail,
				updatedStatusByExternalId,
				project.id,
			),
		);

		const batches = chunk(taskValues, BATCH_SIZE);

		for (const batch of batches) {
			await db
				.insert(tasks)
				.values(batch)
				.onConflictDoUpdate({
					target: [
						tasks.organizationId,
						tasks.externalProvider,
						tasks.externalId,
					],
					set: {
						...buildConflictUpdateColumns(tasks, [
							"slug",
							"title",
							"description",
							"statusId",
							"priority",
							"assigneeId",
							"assigneeExternalId",
							"assigneeDisplayName",
							"assigneeAvatarUrl",
							"estimate",
							"dueDate",
							"labels",
							"startedAt",
							"completedAt",
							"externalKey",
							"externalUrl",
							"externalProjectId",
							"externalProjectName",
							"externalCycleId",
							"externalCycleName",
							"lastSyncedAt",
						]),
						syncError: null,
					},
				});
		}
	}
}
