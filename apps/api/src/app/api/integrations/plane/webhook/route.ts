import { createHmac, timingSafeEqual } from "node:crypto";
import { db } from "@superset/db/client";
import type { SelectIntegrationConnection } from "@superset/db/schema";
import {
	integrationConnections,
	members,
	taskStatuses,
	tasks,
	users,
	webhookEvents,
} from "@superset/db/schema";
import { mapPriorityFromPlane } from "@superset/trpc/integrations/plane";
import { and, eq, isNull, sql } from "drizzle-orm";
import { env } from "@/env";

// --- Plane webhook event types ---

interface PlaneWorkItemPayload {
	id: string;
	name: string;
	description: string | null;
	priority: number | "urgent" | "high" | "medium" | "low" | "none";
	start_date: string | null;
	target_date: string | null;
	created_at: string;
	updated_at: string;
	archived_at: string | null;
	state: {
		id: string;
		name: string;
		color: string;
		group: string;
		sort_order: number;
	};
	assignees: Array<{
		id: string;
		email: string;
		display_name: string;
		avatar_url: string | null;
	}>;
	labels: Array<{ id: string; name: string }>;
	module: { id: string; name: string } | null;
	cycle: { id: string; name: string } | null;
	sort_order: number;
	sequence_id: number;
	project_id: string;
	workspace_id: string;
	created_by: string;
	updated_by: string;
}

interface PlaneStatePayload {
	id: string;
	name: string;
	color: string;
	group: string;
	sort_order: number | null;
	project_id: string;
	workspace_id: string;
}

interface PlaneWebhookBody {
	workspace: { id: string; slug: string };
	project: { id: string; identifier: string };
	entity: PlaneWorkItemPayload | PlaneStatePayload;
}

// --- HMAC-SHA256 verification ---

function verifyPlaneSignature(
	body: string,
	signature: string,
	secret: string,
): boolean {
	const hmac = createHmac("sha256", secret).update(body).digest("hex");
	try {
		return timingSafeEqual(Buffer.from(hmac), Buffer.from(signature));
	} catch {
		return false;
	}
}

// --- Connection lookup ---

async function findConnectionForWorkspace(
	connectionId: string,
	workspaceSlug: string,
): Promise<SelectIntegrationConnection | undefined> {
	return db.query.integrationConnections.findFirst({
		where: and(
			eq(integrationConnections.id, connectionId),
			eq(integrationConnections.externalOrgId, workspaceSlug),
			eq(integrationConnections.provider, "plane"),
			isNull(integrationConnections.disconnectedAt),
		),
	});
}

// --- Event processing ---

async function processForConnection(
	eventType: string,
	deliveryId: string,
	body: PlaneWebhookBody,
	connection: SelectIntegrationConnection,
): Promise<{
	connectionId: string;
	outcome: "processed" | "skipped" | "failed";
	error?: string;
}> {
	const eventId = `${connection.id}-${deliveryId}`;

	const [webhookEvent] = await db
		.insert(webhookEvents)
		.values({
			provider: "plane",
			eventId,
			eventType,
			payload: body,
			status: "pending",
		})
		.onConflictDoUpdate({
			target: [webhookEvents.provider, webhookEvents.eventId],
			set: {
				status: sql`CASE WHEN ${webhookEvents.status} = 'failed' THEN 'pending' ELSE ${webhookEvents.status} END`,
				retryCount: sql`CASE WHEN ${webhookEvents.status} = 'failed' THEN ${webhookEvents.retryCount} + 1 ELSE ${webhookEvents.retryCount} END`,
				error: sql`CASE WHEN ${webhookEvents.status} = 'failed' THEN NULL ELSE ${webhookEvents.error} END`,
			},
		})
		.returning();

	if (!webhookEvent) {
		return {
			connectionId: connection.id,
			outcome: "failed",
			error: "Failed to store event",
		};
	}

	if (webhookEvent.status === "processed") {
		return { connectionId: connection.id, outcome: "processed" };
	}
	if (webhookEvent.status !== "pending") {
		return { connectionId: connection.id, outcome: "skipped" };
	}

	try {
		let outcome: "processed" | "skipped" = "processed";

		if (eventType.startsWith("workitem.")) {
			outcome = await processWorkItemEvent(
				eventType,
				body.entity as PlaneWorkItemPayload,
				connection,
				body.project?.id,
				body.project?.identifier,
			);
		} else if (eventType.startsWith("state.")) {
			outcome = await processStateEvent(
				body.entity as PlaneStatePayload,
				connection,
			);
		}

		await db
			.update(webhookEvents)
			.set({ status: outcome, processedAt: new Date() })
			.where(eq(webhookEvents.id, webhookEvent.id));

		return { connectionId: connection.id, outcome };
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown error";
		await db
			.update(webhookEvents)
			.set({
				status: "failed",
				error: message,
				retryCount: webhookEvent.retryCount + 1,
			})
			.where(eq(webhookEvents.id, webhookEvent.id));

		return { connectionId: connection.id, outcome: "failed", error: message };
	}
}

async function processWorkItemEvent(
	eventType: string,
	item: PlaneWorkItemPayload,
	connection: SelectIntegrationConnection,
	projectId: string,
	projectIdentifier: string,
): Promise<"processed" | "skipped"> {
	const action = eventType.split(".")[1]; // "created", "updated", "archived", "deleted"

	if (action === "deleted") {
		await db
			.delete(tasks)
			.where(
				and(
					eq(tasks.organizationId, connection.organizationId),
					eq(tasks.externalProvider, "plane"),
					eq(tasks.externalId, item.id),
				),
			);
		return "processed";
	}

	if (action === "archived") {
		await db
			.update(tasks)
			.set({ deletedAt: new Date() })
			.where(
				and(
					eq(tasks.organizationId, connection.organizationId),
					eq(tasks.externalProvider, "plane"),
					eq(tasks.externalId, item.id),
				),
			);
		return "processed";
	}

	// create or update
	const taskStatus = await db.query.taskStatuses.findFirst({
		where: and(
			eq(taskStatuses.organizationId, connection.organizationId),
			eq(taskStatuses.externalProvider, "plane"),
			eq(taskStatuses.externalId, item.state.id),
		),
	});

	if (!taskStatus) {
		console.warn(
			`[plane/webhook] Status not found for state ${item.state.id}, skipping update`,
		);
		return "skipped";
	}

	// Match assignee by email
	let assigneeId: string | null = null;
	const primaryAssignee = item.assignees?.[0];
	if (primaryAssignee?.email) {
		const matchedMember = await db
			.select({ userId: users.id })
			.from(users)
			.innerJoin(members, eq(members.userId, users.id))
			.where(
				and(
					eq(users.email, primaryAssignee.email),
					eq(members.organizationId, connection.organizationId),
				),
			)
			.limit(1)
			.then((rows: { userId: string }[]) => rows[0]);
		assigneeId = matchedMember?.userId ?? null;
	}

	// Store snapshot for unmatched users
	let assigneeExternalId: string | null = null;
	let assigneeDisplayName: string | null = null;
	let assigneeAvatarUrl: string | null = null;

	if (primaryAssignee && !assigneeId) {
		assigneeExternalId = primaryAssignee.id;
		assigneeDisplayName = primaryAssignee.display_name;
		assigneeAvatarUrl = primaryAssignee.avatar_url;
	}

	const slug = `${projectIdentifier || "PLANE"}-${item.sequence_id}`;
	const config = connection.config as { instanceUrl?: string } | null;
	const instanceUrl = config?.instanceUrl ?? "https://api.plane.so";
	const appUrl =
		instanceUrl === "https://api.plane.so"
			? "https://app.plane.so"
			: instanceUrl.replace(/\/api\/v1\/?$/, "");

	const taskData = {
		slug,
		title: item.name,
		description: item.description ?? null,
		statusId: taskStatus.id,
		priority: mapPriorityFromPlane(item.priority),
		assigneeId,
		assigneeExternalId,
		assigneeDisplayName,
		assigneeAvatarUrl,
		estimate: null,
		dueDate: item.target_date ? new Date(item.target_date) : null,
		labels: item.labels?.map((l) => l.name) ?? [],
		startedAt: item.start_date ? new Date(item.start_date) : null,
		completedAt:
			item.state.group === "completed" ? new Date(item.updated_at) : null,
		externalProvider: "plane" as const,
		externalId: item.id,
		externalKey: slug,
		externalUrl: `${appUrl}/${connection.externalOrgId}/projects/${projectId}/issues/${item.id}`,
		externalProjectId: projectId,
		externalProjectName: null,
		externalCycleId: item.cycle?.id ?? null,
		externalCycleName: item.cycle?.name ?? null,
		lastSyncedAt: new Date(),
	};

	await db
		.insert(tasks)
		.values({
			...taskData,
			organizationId: connection.organizationId,
			creatorId: connection.connectedByUserId,
			createdAt: new Date(item.created_at),
		})
		.onConflictDoUpdate({
			target: [tasks.organizationId, tasks.externalProvider, tasks.externalId],
			set: { ...taskData, syncError: null },
		});

	return "processed";
}

async function processStateEvent(
	state: PlaneStatePayload,
	connection: SelectIntegrationConnection,
): Promise<"processed" | "skipped"> {
	// Map Plane state group to task status type
	const groupToType: Record<string, string> = {
		backlog: "backlog",
		unstarted: "unstarted",
		started: "started",
		completed: "completed",
		cancelled: "canceled",
	};

	const statusType = groupToType[state.group];
	if (!statusType) {
		console.warn(
			`[plane/webhook] Unknown state group: ${state.group}, skipping`,
		);
		return "skipped";
	}

	await db
		.insert(taskStatuses)
		.values({
			organizationId: connection.organizationId,
			name: state.name,
			color: state.color,
			type: statusType as
				| "backlog"
				| "unstarted"
				| "started"
				| "completed"
				| "canceled",
			position: state.sort_order ?? 0,
			externalProvider: "plane",
			externalId: state.id,
		})
		.onConflictDoUpdate({
			target: [
				taskStatuses.organizationId,
				taskStatuses.externalProvider,
				taskStatuses.externalId,
			],
			set: {
				name: state.name,
				color: state.color,
				position: state.sort_order ?? 0,
			},
		});

	return "processed";
}

// --- Route handler ---

export async function POST(request: Request) {
	const body = await request.text();
	const signature = request.headers.get("x-plane-signature");
	const eventType = request.headers.get("x-plane-event");
	const deliveryId = request.headers.get("x-plane-delivery");

	if (!signature) {
		return Response.json({ error: "Missing signature" }, { status: 401 });
	}

	if (!env.PLANE_WEBHOOK_SECRET) {
		console.error("[plane/webhook] PLANE_WEBHOOK_SECRET not configured");
		return Response.json({ error: "Webhook not configured" }, { status: 500 });
	}

	if (!verifyPlaneSignature(body, signature, env.PLANE_WEBHOOK_SECRET)) {
		return Response.json({ error: "Invalid signature" }, { status: 401 });
	}

	if (!eventType || !deliveryId) {
		return Response.json(
			{ error: "Missing event type or delivery ID" },
			{ status: 400 },
		);
	}

	let parsed: PlaneWebhookBody;
	try {
		parsed = JSON.parse(body);
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const workspaceSlug = parsed.workspace?.slug;
	if (!workspaceSlug) {
		return Response.json(
			{ error: "Missing workspace in payload" },
			{ status: 400 },
		);
	}
	const connectionId = new URL(request.url).searchParams.get("connectionId");
	if (!connectionId) {
		return Response.json({ error: "Missing connection ID" }, { status: 400 });
	}

	const connection = await findConnectionForWorkspace(
		connectionId,
		workspaceSlug,
	);

	if (!connection) {
		console.log(
			"[plane/webhook] No active connections for workspace:",
			workspaceSlug,
		);
		return Response.json({ success: true, status: "no_subscribers" });
	}

	const results = [
		await processForConnection(eventType, deliveryId, parsed, connection).catch(
			(error) => ({
				connectionId: connection.id,
				outcome: "failed" as const,
				error: error instanceof Error ? error.message : "Unknown error",
			}),
		),
	];

	const anyFailed = results.some((r) => r.outcome === "failed");
	const allFailed = results.every((r) => r.outcome === "failed");
	if (anyFailed) {
		console.error("[plane/webhook] processing failures:", results);
	}
	return Response.json(
		{
			success: !allFailed,
			status: allFailed
				? "failed"
				: anyFailed
					? "partial_failure"
					: "processed",
		},
		{ status: allFailed ? 500 : 200 },
	);
}
