import { buildConflictUpdateColumns } from "@superset/db";
import { db } from "@superset/db/client";
import { taskStatuses } from "@superset/db/schema";
import type { PlaneClient } from "@superset/trpc/integrations/plane";
import { calculateProgressForStates } from "./utils";

interface PlaneState {
	id: string;
	name: string;
	color: string;
	group: "backlog" | "unstarted" | "started" | "completed" | "cancelled";
	sort_order: number | null;
}

// Map Plane state groups to our task status types
function mapGroupToType(
	group: PlaneState["group"],
): "backlog" | "unstarted" | "started" | "completed" | "canceled" {
	switch (group) {
		case "backlog":
			return "backlog";
		case "unstarted":
			return "unstarted";
		case "started":
			return "started";
		case "completed":
			return "completed";
		case "cancelled":
			return "canceled";
	}
}

export async function syncStates({
	client,
	organizationId,
	projectId,
}: {
	client: PlaneClient;
	organizationId: string;
	projectId: string;
}): Promise<void> {
	const response = await client.fetch(
		`/api/v1/workspaces/${client.slug}/projects/${projectId}/states/`,
	);

	if (!response.ok) {
		throw new Error(`Failed to fetch Plane states: ${response.status}`);
	}

	const data = await response.json();
	const states: PlaneState[] = data.results ?? data ?? [];

	if (states.length === 0) {
		return;
	}

	// Group states by type for progress calculation
	const statesByType = new Map<string, PlaneState[]>();
	for (const state of states) {
		const type = mapGroupToType(state.group);
		if (!statesByType.has(type)) {
			statesByType.set(type, []);
		}
		statesByType.get(type)?.push(state);
	}

	// Calculate progress for "started" states
	const startedStates = statesByType.get("started") || [];
	const progressMap = calculateProgressForStates(
		startedStates.map((state, index) => ({
			name: state.name,
			position: state.sort_order ?? index,
		})),
	);

	const values = states.map((state, index) => {
		const type = mapGroupToType(state.group);
		return {
			organizationId,
			name: state.name,
			color: state.color,
			type,
			position: state.sort_order ?? index,
			progressPercent:
				type === "started" ? (progressMap.get(state.name) ?? null) : null,
			externalProvider: "plane" as const,
			externalId: state.id,
		};
	});

	if (values.length > 0) {
		await db
			.insert(taskStatuses)
			.values(values)
			.onConflictDoUpdate({
				target: [
					taskStatuses.organizationId,
					taskStatuses.externalProvider,
					taskStatuses.externalId,
				],
				set: {
					...buildConflictUpdateColumns(taskStatuses, [
						"name",
						"color",
						"type",
						"position",
						"progressPercent",
					]),
					updatedAt: new Date(),
				},
			});
	}
}
