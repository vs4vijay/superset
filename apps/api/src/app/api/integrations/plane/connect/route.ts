import { auth } from "@superset/auth/server";
import { db } from "@superset/db/client";
import { integrationConnections } from "@superset/db/schema";
import { findOrgMembership } from "@superset/db/utils";
import { Client } from "@upstash/qstash";

import { env } from "@/env";

const qstash = new Client({ token: env.QSTASH_TOKEN });

interface PlaneWorkspaceResponse {
	id: string;
	name: string;
	slug: string;
}

async function fetchPlaneWorkspaces(
	token: string,
	instanceUrl: string,
): Promise<PlaneWorkspaceResponse[]> {
	const response = await fetch(`${instanceUrl}/api/v1/workspaces/`, {
		headers: {
			"X-Api-Key": token,
			"Content-Type": "application/json",
		},
	});

	if (!response.ok) {
		if (response.status === 401) {
			throw new Error("Invalid API token");
		}
		throw new Error(`Plane API error: ${response.status}`);
	}

	const data = await response.json();
	return data.results ?? data;
}

export async function POST(request: Request) {
	const session = await auth.api.getSession({
		headers: request.headers,
	});

	if (!session?.user) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const body = await request.json();
	const { organizationId, token, instanceUrl } = body as {
		organizationId: string;
		token: string;
		instanceUrl?: string;
	};

	if (!organizationId || !token) {
		return Response.json(
			{ error: "Missing organizationId or token" },
			{ status: 400 },
		);
	}

	const membership = await findOrgMembership({
		userId: session.user.id,
		organizationId,
	});

	if (!membership) {
		return Response.json(
			{ error: "User is not a member of this organization" },
			{ status: 403 },
		);
	}

	const baseUrl = instanceUrl || env.PLANE_API_BASE_URL;

	// Validate token by fetching workspaces
	let workspaces: PlaneWorkspaceResponse[];
	try {
		workspaces = await fetchPlaneWorkspaces(token, baseUrl);
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Failed to connect to Plane";
		return Response.json({ error: message }, { status: 400 });
	}

	if (workspaces.length === 0) {
		return Response.json(
			{ error: "No workspaces found for this token" },
			{ status: 400 },
		);
	}

	const workspace = workspaces[0];

	const config = instanceUrl
		? { provider: "plane" as const, instanceUrl }
		: { provider: "plane" as const };

	await db
		.insert(integrationConnections)
		.values({
			organizationId,
			connectedByUserId: session.user.id,
			provider: "plane",
			accessToken: token,
			externalOrgId: workspace.slug,
			externalOrgName: workspace.name,
			config,
		})
		.onConflictDoUpdate({
			target: [
				integrationConnections.organizationId,
				integrationConnections.provider,
			],
			set: {
				accessToken: token,
				externalOrgId: workspace.slug,
				externalOrgName: workspace.name,
				config,
				disconnectedAt: null,
				disconnectReason: null,
			},
		});

	// Queue initial sync job
	try {
		await qstash.publishJSON({
			url: `${env.NEXT_PUBLIC_API_URL}/api/integrations/plane/jobs/initial-sync`,
			body: {
				organizationId,
				creatorUserId: session.user.id,
				workspaceSlug: workspace.slug,
			},
			retries: 3,
		});
	} catch (error) {
		console.error("Failed to queue Plane initial sync:", error);
		// Don't fail the connection if sync queue fails
	}

	return Response.json({
		success: true,
		workspace: {
			id: workspace.id,
			name: workspace.name,
			slug: workspace.slug,
		},
	});
}
