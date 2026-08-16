import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { db } from "@superset/db/client";
import { integrationConnections } from "@superset/db/schema";
import { and, eq } from "drizzle-orm";

type Priority = "urgent" | "high" | "medium" | "low" | "none";

const nonPublicIpv4 = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const) {
	nonPublicIpv4.addSubnet(network, prefix, "ipv4");
}

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const nonPublicIpv6 = new BlockList();
nonPublicIpv6.addSubnet("2001:db8::", 32, "ipv6");

function isNonPublicAddress(address: string, family: number): boolean {
	if (family === 4) return nonPublicIpv4.check(address, "ipv4");
	if (family === 6) {
		return (
			!globalIpv6.check(address, "ipv6") || nonPublicIpv6.check(address, "ipv6")
		);
	}
	return true;
}

async function resolvePublicAddress(instanceUrl: string) {
	const url = new URL(instanceUrl);
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error("Plane instance URL must be a public HTTPS origin");
	}
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const addressFamily = isIP(hostname);
	const addresses = addressFamily
		? [{ address: hostname, family: addressFamily }]
		: await lookup(hostname, { all: true });
	if (
		addresses.length === 0 ||
		addresses.some(({ address, family }) => isNonPublicAddress(address, family))
	) {
		throw new Error("Plane instance resolved to a private network address");
	}
	return addresses[0];
}

export async function fetchPublicPlaneUrl(
	urlValue: string,
	init: RequestInit = {},
): Promise<Response> {
	const url = new URL(urlValue);
	const resolved = await resolvePublicAddress(url.origin);
	if (!resolved) throw new Error("Plane instance did not resolve");
	if (init.body && typeof init.body !== "string") {
		throw new Error("Unsupported Plane request body");
	}

	return new Promise((resolve, reject) => {
		const requestUrl = new URL(url);
		requestUrl.hostname =
			resolved.family === 6 ? `[${resolved.address}]` : resolved.address;
		const requestHeaders = new Headers(init.headers);
		requestHeaders.set("host", url.host);
		const request = httpsRequest(
			requestUrl,
			{
				method: init.method ?? "GET",
				headers: Object.fromEntries(requestHeaders.entries()),
				servername: url.hostname.replace(/^\[|\]$/g, ""),
			},
			(response) => {
				const chunks: Uint8Array[] = [];
				response.on("data", (chunk: Uint8Array) => chunks.push(chunk));
				response.on("end", () => {
					const headers = new Headers();
					for (const [name, value] of Object.entries(response.headers)) {
						if (Array.isArray(value)) {
							for (const item of value) headers.append(name, item);
						} else if (value !== undefined) {
							headers.set(name, value);
						}
					}
					resolve(
						new Response(Buffer.concat(chunks), {
							status: response.statusCode ?? 500,
							headers,
						}),
					);
				});
			},
		);
		request.on("error", reject);
		if (typeof init.body === "string") request.write(init.body);
		request.end();
	});
}

export function mapPriorityToPlane(priority: Priority): Priority {
	return priority;
}

export function mapPriorityFromPlane(planePriority: number | string): Priority {
	if (
		planePriority === "urgent" ||
		planePriority === "high" ||
		planePriority === "medium" ||
		planePriority === "low" ||
		planePriority === "none"
	) {
		return planePriority;
	}
	switch (planePriority) {
		case 0:
			return "none";
		case 1:
			return "urgent";
		case 2:
			return "high";
		case 3:
			return "medium";
		case 4:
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

export interface PlaneProject {
	id: string;
	name: string;
	identifier?: string;
	_identifier?: string;
}

interface PlaneProjectsResponse {
	results: PlaneProject[];
	next_cursor?: string | null;
	next_page_results?: boolean;
}

export async function fetchAllPlaneProjects(
	client: PlaneClient,
): Promise<PlaneProject[]> {
	const projects: PlaneProject[] = [];
	let cursor: string | null = null;

	do {
		const params = new URLSearchParams({ per_page: "100" });
		if (cursor) params.set("cursor", cursor);

		const response = await client.fetch(
			`/api/v1/workspaces/${client.slug}/projects/?${params.toString()}`,
		);
		if (!response.ok) {
			throw new Error(`Failed to fetch Plane projects: ${response.status}`);
		}

		const data = (await response.json()) as
			| PlaneProjectsResponse
			| PlaneProject[];
		if (Array.isArray(data)) {
			projects.push(...data);
			cursor = null;
		} else {
			projects.push(...(data.results ?? []));
			cursor =
				data.next_page_results === false ? null : (data.next_cursor ?? null);
		}
	} while (cursor);

	return projects;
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
	let nextRequestAt = 0;

	const rateLimitedFetch = async (
		path: string,
		init?: RequestInit,
	): Promise<Response> => {
		for (let attempt = 0; attempt < 3; attempt++) {
			const delay = Math.max(0, nextRequestAt - Date.now());
			if (delay > 0) {
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
			nextRequestAt = Date.now() + 1100;

			const response = await fetchPublicPlaneUrl(`${instanceUrl}${path}`, {
				...init,
				redirect: "error",
				headers: {
					"X-Api-Key": connection.accessToken,
					"Content-Type": "application/json",
					...init?.headers,
				},
			});
			if (response.status !== 429 || attempt === 2) return response;

			const retryAfterSeconds = Number(response.headers.get("retry-after"));
			const retryDelay = Number.isFinite(retryAfterSeconds)
				? retryAfterSeconds * 1000
				: 5000;
			nextRequestAt = Date.now() + Math.max(1100, retryDelay);
		}

		throw new Error("Plane request retry limit exceeded");
	};

	return {
		fetch: rateLimitedFetch,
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
