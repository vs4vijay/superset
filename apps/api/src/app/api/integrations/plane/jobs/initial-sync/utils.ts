import type { PlaneClient } from "@superset/trpc/integrations/plane";
import { mapPriorityFromPlane } from "@superset/trpc/integrations/plane";
import { subMonths } from "date-fns";

export interface PlaneWorkItem {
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
}

interface WorkItemsResponse {
	results: PlaneWorkItem[];
	next_cursor: string | null;
	next_page_results?: boolean;
}

interface WorkflowStateWithPosition {
	name: string;
	position: number;
}

/**
 * Calculates progress percentage for "started" type workflow states
 * using Linear's rendering formula (reused for Plane):
 * - 1 state: 50%
 * - 2 states: [50%, 75%]
 * - 3+ states: evenly spaced using (index + 1) / (total + 1)
 */
export function calculateProgressForStates(
	states: WorkflowStateWithPosition[],
): Map<string, number> {
	const progressMap = new Map<string, number>();

	if (states.length === 0) {
		return progressMap;
	}

	const sorted = [...states].sort((a, b) => a.position - b.position);

	const total = sorted.length;

	for (let i = 0; i < total; i++) {
		const state = sorted[i];
		if (!state) continue;

		let progress: number;

		if (total === 1) {
			progress = 50;
		} else if (total === 2) {
			progress = i === 0 ? 50 : 75;
		} else {
			progress = ((i + 1) / (total + 1)) * 100;
		}

		progressMap.set(state.name, Math.round(progress));
	}

	return progressMap;
}

export async function fetchAllWorkItems(
	client: PlaneClient,
	projectId: string,
): Promise<PlaneWorkItem[]> {
	const allItems: PlaneWorkItem[] = [];
	let cursor: string | null = null;
	const threeMonthsAgo = subMonths(new Date(), 3);

	do {
		const params = new URLSearchParams({
			per_page: "100",
			created_at__gt: threeMonthsAgo.toISOString(),
			expand: "assignees,state,labels,module,cycle",
		});

		if (cursor) {
			params.set("cursor", cursor);
		}

		const response = await client.fetch(
			`/api/v1/workspaces/${client.slug}/projects/${projectId}/work-items/?${params.toString()}`,
		);

		if (!response.ok) {
			throw new Error(`Failed to fetch Plane work items: ${response.status}`);
		}

		const data: WorkItemsResponse = await response.json();
		const items = data.results ?? [];
		allItems.push(...items);

		cursor = data.next_page_results === false ? null : data.next_cursor;
	} while (cursor);

	return allItems;
}

export function mapWorkItemToTask(
	item: PlaneWorkItem,
	organizationId: string,
	creatorId: string,
	userByEmail: Map<string, string>,
	statusByExternalId: Map<string, string>,
	projectId: string,
	projectIdentifier: string,
	instanceUrl: string,
	workspaceSlug: string,
) {
	// Match primary assignee by email
	const primaryAssignee = item.assignees?.[0];
	const assigneeId = primaryAssignee?.email
		? (userByEmail.get(primaryAssignee.email) ?? null)
		: null;

	// Store snapshot for unmatched users
	let assigneeExternalId: string | null = null;
	let assigneeDisplayName: string | null = null;
	let assigneeAvatarUrl: string | null = null;

	if (primaryAssignee && !assigneeId) {
		assigneeExternalId = primaryAssignee.id;
		assigneeDisplayName = primaryAssignee.display_name;
		assigneeAvatarUrl = primaryAssignee.avatar_url;
	}

	const statusId = statusByExternalId.get(item.state.id);
	if (!statusId) {
		throw new Error(`Status not found for state ${item.state.id}`);
	}

	// Build slug from sequence_id (Plane uses numeric IDs)
	const slug = `${projectIdentifier}-${item.sequence_id}`;

	return {
		organizationId,
		creatorId,
		slug,
		title: item.name,
		description: item.description,
		statusId,
		priority: mapPriorityFromPlane(item.priority),
		assigneeId,
		assigneeExternalId,
		assigneeDisplayName,
		assigneeAvatarUrl,
		estimate: null, // Plane doesn't have estimate field in the same way
		dueDate: item.target_date ? new Date(item.target_date) : null,
		labels: item.labels?.map((l) => l.name) ?? [],
		startedAt: item.start_date ? new Date(item.start_date) : null,
		completedAt:
			item.state.group === "completed" ? new Date(item.updated_at) : null,
		createdAt: new Date(item.created_at),
		externalProvider: "plane" as const,
		externalId: item.id,
		externalKey: slug,
		externalUrl: `${instanceUrl === "https://api.plane.so" ? "https://app.plane.so" : instanceUrl}/${workspaceSlug}/projects/${projectId}/issues/${item.id}`,
		externalProjectId: projectId,
		externalProjectName: null, // Will be set if we have project info
		externalCycleId: item.cycle?.id ?? null,
		externalCycleName: item.cycle?.name ?? null,
		lastSyncedAt: new Date(),
	};
}
