import { db } from "@superset/db/client";
import { integrationConnections } from "@superset/db/schema";
import { and, eq } from "drizzle-orm";

type Priority = "urgent" | "high" | "medium" | "low" | "none";

export function mapPriorityToPlane(priority: Priority): number {
	switch (priority) {
		case "urgent":
			return 0;
		case "high":
			return 1;
		case "medium":
			return 2;
		case "low":
			return 3;
		default:
			return 4;
	}
}

export function mapPriorityFromPlane(planePriority: number): Priority {
	switch (planePriority) {
		case 0:
			return "urgent";
		case 1:
			return "high";
		case 2:
			return "medium";
		case 3:
			return "low";
		default:
			return "none";
	}
}

export interface PlaneClient {
	fetch: (path: string, init?: RequestInit) => Promise<Response>;
	slug: string;
	instanceUrl: string;
}

export async function getPlaneClient(
	organizationId: string,
): Promise<PlaneClient | null> {
	const connection = await db.query.integrationConnections.findFirst({
		where: and(
			eq(integrationConnections.organizationId, organizationId),
			eq(integrationConnections.provider, "plane"),
		),
	});

	if (!connection || connection.disconnectedAt) {
		return null;
	}

	const config = connection.config as { instanceUrl?: string } | null;
	const instanceUrl = config?.instanceUrl ?? "https://api.plane.so";
	const slug = connection.externalOrgId ?? "";

	return {
		fetch: (path: string, init?: RequestInit) =>
			fetch(`${instanceUrl}${path}`, {
				...init,
				headers: {
					"X-Api-Key": connection.accessToken,
					"Content-Type": "application/json",
					...init?.headers,
				},
			}),
		slug,
		instanceUrl,
	};
}

export async function markConnectionDisconnected(
	connectionId: string,
	reason: string,
): Promise<void> {
	await db
		.update(integrationConnections)
		.set({ disconnectedAt: new Date(), disconnectReason: reason })
		.where(eq(integrationConnections.id, connectionId));
}
