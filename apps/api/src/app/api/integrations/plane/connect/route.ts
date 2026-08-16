import { auth } from "@superset/auth/server";
import { db } from "@superset/db/client";
import { integrationConnections } from "@superset/db/schema";
import { findOrgMembership } from "@superset/db/utils";
import { fetchPublicPlaneUrl } from "@superset/trpc/integrations/plane";
import { Client } from "@upstash/qstash";

import { env } from "@/env";

const qstash = new Client({ token: env.QSTASH_TOKEN });

interface PlaneProjectResponse {
	id: string;
	name: string;
}

function resolveWorkspaceSlug(workspaceUrl: string): string {
	if (!workspaceUrl.includes("://")) {
		return workspaceUrl.replace(/^\/+|\/+$/g, "");
	}

	const url = new URL(workspaceUrl);
	if (url.hostname === "app.plane.so") {
		return url.pathname.split("/").filter(Boolean)[0] ?? "";
	}
	if (url.hostname.startsWith("plane.")) {
		return url.hostname.split(".")[1] ?? "";
	}
	return url.pathname.split("/").filter(Boolean)[0] ?? "";
}

function validateInstanceUrl(value: string): string {
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error("Plane instance URL must be a public HTTPS URL");
	}
	if (url.pathname !== "/" || url.search || url.hash) {
		throw new Error("Plane instance URL must contain only the scheme and host");
	}
	return url.origin;
}

async function fetchPlaneProjects(
	token: string,
	instanceUrl: string,
	workspaceSlug: string,
): Promise<PlaneProjectResponse[]> {
	const response = await fetchPublicPlaneUrl(
		`${instanceUrl}/api/v1/workspaces/${workspaceSlug}/projects/?per_page=1`,
		{
			redirect: "error",
			headers: {
				"X-Api-Key": token,
				"Content-Type": "application/json",
			},
		},
	);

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
	const { organizationId, token, workspaceUrl, instanceUrl } = body as {
		organizationId: string;
		token: string;
		workspaceUrl: string;
		instanceUrl?: string;
	};

	if (!organizationId || !token || !workspaceUrl) {
		return Response.json(
			{ error: "Missing organizationId, token, or workspace URL" },
			{ status: 400 },
		);
	}

	const membership = await findOrgMembership({
		userId: session.user.id,
		organizationId,
	});

	if (
		!membership ||
		(membership.role !== "admin" && membership.role !== "owner")
	) {
		return Response.json({ error: "Admin access required" }, { status: 403 });
	}

	let baseUrl: string;
	let workspaceSlug: string;
	let projects: PlaneProjectResponse[];
	try {
		baseUrl = validateInstanceUrl(instanceUrl ?? env.PLANE_API_BASE_URL);
		workspaceSlug = resolveWorkspaceSlug(workspaceUrl);
		if (!workspaceSlug) throw new Error("Invalid Plane workspace URL or slug");
		projects = await fetchPlaneProjects(token, baseUrl, workspaceSlug);
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Failed to connect to Plane";
		return Response.json({ error: message }, { status: 400 });
	}

	const config = { provider: "plane" as const, instanceUrl: baseUrl };
	const workspaceName = workspaceSlug;

	await db
		.insert(integrationConnections)
		.values({
			organizationId,
			connectedByUserId: session.user.id,
			provider: "plane",
			accessToken: token,
			externalOrgId: workspaceSlug,
			externalOrgName: workspaceName,
			config,
		})
		.onConflictDoUpdate({
			target: [
				integrationConnections.organizationId,
				integrationConnections.provider,
			],
			set: {
				accessToken: token,
				externalOrgId: workspaceSlug,
				externalOrgName: workspaceName,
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
				workspaceSlug,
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
			name: workspaceName,
			slug: workspaceSlug,
			projectCount: projects.length,
		},
	});
}
