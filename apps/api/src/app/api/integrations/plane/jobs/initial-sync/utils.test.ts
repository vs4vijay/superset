import { describe, expect, mock, test } from "bun:test";
import {
	fetchAllPlaneProjects,
	mapPriorityFromPlane,
	type PlaneClient,
} from "@superset/trpc/integrations/plane";
import {
	calculateProgressForStates,
	fetchAllWorkItems,
	mapWorkItemToTask,
	type PlaneWorkItem,
} from "./utils";

function makeWorkItem(overrides: Partial<PlaneWorkItem> = {}): PlaneWorkItem {
	return {
		id: "item-1",
		name: "Ship Plane integration",
		description: "Finish the vertical slice",
		priority: 1,
		start_date: "2026-08-01",
		target_date: "2026-08-31",
		created_at: "2026-08-01T00:00:00.000Z",
		updated_at: "2026-08-10T00:00:00.000Z",
		archived_at: null,
		state: {
			id: "state-1",
			name: "In Progress",
			color: "#ff0000",
			group: "started",
			sort_order: 1,
		},
		assignees: [],
		labels: [{ id: "label-1", name: "integration" }],
		module: null,
		cycle: { id: "cycle-1", name: "August" },
		sort_order: 1,
		sequence_id: 42,
		...overrides,
	};
}

describe("calculateProgressForStates", () => {
	test("handles empty, single, and two-state workflows", () => {
		expect(calculateProgressForStates([]).size).toBe(0);
		expect(
			calculateProgressForStates([{ name: "Doing", position: 1 }]).get("Doing"),
		).toBe(50);

		const progress = calculateProgressForStates([
			{ name: "Review", position: 2 },
			{ name: "Doing", position: 1 },
		]);
		expect(progress.get("Doing")).toBe(50);
		expect(progress.get("Review")).toBe(75);
	});

	test("sorts three or more states before distributing progress", () => {
		const progress = calculateProgressForStates([
			{ name: "Review", position: 30 },
			{ name: "Doing", position: 10 },
			{ name: "Testing", position: 20 },
		]);

		expect([...progress.entries()]).toEqual([
			["Doing", 25],
			["Testing", 50],
			["Review", 75],
		]);
	});
});

describe("mapPriorityFromPlane", () => {
	test("maps Plane numeric priorities without shifting their meaning", () => {
		expect([0, 1, 2, 3, 4].map(mapPriorityFromPlane)).toEqual([
			"none",
			"urgent",
			"high",
			"medium",
			"low",
		]);
	});
});

describe("fetchAllWorkItems", () => {
	test("follows cursors after a full 100-item page", async () => {
		const fetch = mock(async (path: string) => {
			const cursor = new URL(`https://plane.test${path}`).searchParams.get(
				"cursor",
			);
			return Response.json(
				cursor
					? {
							results: [makeWorkItem({ id: "item-101" })],
							next_cursor: "terminal-cursor",
							next_page_results: false,
						}
					: {
							results: Array.from({ length: 100 }, (_, index) =>
								makeWorkItem({ id: `item-${index + 1}` }),
							),
							next_cursor: "next-page",
							next_page_results: true,
						},
			);
		});
		const client: PlaneClient = {
			fetch,
			slug: "superset",
			instanceUrl: "https://plane.test",
		};

		const items = await fetchAllWorkItems(client, "project-1");

		expect(items).toHaveLength(101);
		expect(items.at(-1)?.id).toBe("item-101");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch.mock.calls[1]?.[0]).toContain("cursor=next-page");
	});

	test("returns an empty list for an empty first page", async () => {
		const client: PlaneClient = {
			fetch: mock(async () =>
				Response.json({ results: [], next_cursor: null }),
			),
			slug: "superset",
			instanceUrl: "https://plane.test",
		};

		expect(await fetchAllWorkItems(client, "project-1")).toEqual([]);
	});

	test("throws when Plane returns an error", async () => {
		const client: PlaneClient = {
			fetch: mock(async () => new Response(null, { status: 429 })),
			slug: "superset",
			instanceUrl: "https://plane.test",
		};

		expect(fetchAllWorkItems(client, "project-1")).rejects.toThrow(
			"Failed to fetch Plane work items: 429",
		);
	});
});

describe("fetchAllPlaneProjects", () => {
	test("collects projects from every cursor page", async () => {
		const fetch = mock(async (path: string) => {
			const cursor = new URL(`https://plane.test${path}`).searchParams.get(
				"cursor",
			);
			return Response.json(
				cursor
					? {
							results: [{ id: "project-2", name: "Two", identifier: "TWO" }],
							next_cursor: "terminal-cursor",
							next_page_results: false,
						}
					: {
							results: [{ id: "project-1", name: "One", identifier: "ONE" }],
							next_cursor: "next-page",
							next_page_results: true,
						},
			);
		});
		const client: PlaneClient = {
			fetch,
			slug: "superset",
			instanceUrl: "https://plane.test",
		};

		const projects = await fetchAllPlaneProjects(client);

		expect(projects.map((project) => project.id)).toEqual([
			"project-1",
			"project-2",
		]);
		expect(fetch.mock.calls[1]?.[0]).toContain("cursor=next-page");
	});
});

describe("mapWorkItemToTask", () => {
	test("maps matched assignees and Plane metadata", () => {
		const item = makeWorkItem({
			assignees: [
				{
					id: "plane-user-1",
					email: "person@example.com",
					display_name: "Person",
					avatar_url: null,
				},
			],
		});

		const task = mapWorkItemToTask(
			item,
			"org-1",
			"creator-1",
			new Map([["person@example.com", "user-1"]]),
			new Map([["state-1", "status-1"]]),
			"project-1",
			"TEST",
			"https://api.plane.so",
			"workspace",
		);

		expect(task).toMatchObject({
			slug: "TEST-42",
			priority: "urgent",
			statusId: "status-1",
			assigneeId: "user-1",
			assigneeExternalId: null,
			labels: ["integration"],
			externalProvider: "plane",
			externalProjectId: "project-1",
			externalCycleId: "cycle-1",
			externalUrl:
				"https://app.plane.so/workspace/projects/project-1/issues/item-1",
		});
	});

	test("keeps a snapshot for an unmatched assignee", () => {
		const item = makeWorkItem({
			assignees: [
				{
					id: "plane-user-1",
					email: "person@example.com",
					display_name: "Person",
					avatar_url: "https://plane.test/avatar.png",
				},
			],
		});

		const task = mapWorkItemToTask(
			item,
			"org-1",
			"creator-1",
			new Map(),
			new Map([["state-1", "status-1"]]),
			"project-1",
			"TEST",
			"https://plane.test",
			"workspace",
		);

		expect(task).toMatchObject({
			assigneeId: null,
			assigneeExternalId: "plane-user-1",
			assigneeDisplayName: "Person",
			assigneeAvatarUrl: "https://plane.test/avatar.png",
		});
	});

	test("rejects work items whose state has not been synced", () => {
		expect(() =>
			mapWorkItemToTask(
				makeWorkItem(),
				"org-1",
				"creator-1",
				new Map(),
				new Map(),
				"project-1",
				"TEST",
				"https://plane.test",
				"workspace",
			),
		).toThrow("Status not found for state state-1");
	});
});
