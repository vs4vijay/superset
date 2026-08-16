import { db } from "@superset/db/client";
import { integrationConnections, type PlaneConfig } from "@superset/db/schema";
import { TRPCError, type TRPCRouterRecord } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { protectedProcedure } from "../../../trpc";
import { verifyOrgAdmin, verifyOrgMembership } from "../utils";
import {
	fetchAllPlaneProjects,
	getPlaneClient,
	type PlaneProject,
} from "./utils";

function unpackResults<T>(data: { results: T[] } | T[]): T[] {
	return Array.isArray(data) ? data : data.results;
}

export const planeRouter = {
	getConnection: protectedProcedure
		.input(z.object({ organizationId: z.uuid() }))
		.query(async ({ ctx, input }) => {
			await verifyOrgMembership(ctx.session.user.id, input.organizationId);
			const connection = await db.query.integrationConnections.findFirst({
				where: and(
					eq(integrationConnections.organizationId, input.organizationId),
					eq(integrationConnections.provider, "plane"),
				),
				columns: {
					id: true,
					config: true,
					externalOrgId: true,
					externalOrgName: true,
					disconnectedAt: true,
					disconnectReason: true,
				},
			});
			if (!connection) return null;
			return {
				id: connection.id,
				config: connection.config as PlaneConfig | null,
				workspaceId: connection.externalOrgId,
				workspaceName: connection.externalOrgName,
				needsReconnect: !!connection.disconnectedAt,
				disconnectReason: connection.disconnectReason,
			};
		}),
	getProjects: protectedProcedure
		.input(z.object({ organizationId: z.uuid() }))
		.query(async ({ ctx, input }) => {
			await verifyOrgMembership(ctx.session.user.id, input.organizationId);

			const connection = await db.query.integrationConnections.findFirst({
				where: and(
					eq(integrationConnections.organizationId, input.organizationId),
					eq(integrationConnections.provider, "plane"),
				),
			});

			if (!connection || connection.disconnectedAt) {
				return [];
			}

			const client = await getPlaneClient(input.organizationId);
			if (!client) return [];

			let projects: PlaneProject[];
			try {
				projects = await fetchAllPlaneProjects(client);
			} catch {
				return [];
			}

			return projects.map((project) => ({
				id: project.id,
				name: project.name,
				identifier: project.identifier ?? project._identifier ?? "",
			}));
		}),
	getStates: protectedProcedure
		.input(
			z.object({
				organizationId: z.uuid(),
				projectId: z.string().min(1),
			}),
		)
		.query(async ({ ctx, input }) => {
			await verifyOrgMembership(ctx.session.user.id, input.organizationId);

			const connection = await db.query.integrationConnections.findFirst({
				where: and(
					eq(integrationConnections.organizationId, input.organizationId),
					eq(integrationConnections.provider, "plane"),
				),
			});

			if (!connection || connection.disconnectedAt) {
				return [];
			}

			const client = await getPlaneClient(input.organizationId);
			if (!client) return [];

			const response = await client.fetch(
				`/api/v1/workspaces/${client.slug}/projects/${input.projectId}/states/`,
			);

			if (!response.ok) {
				return [];
			}

			const data = (await response.json()) as
				| {
						results: Array<{
							id: string;
							name: string;
							color: string;
							group: string;
							sort_order: number;
						}>;
				  }
				| Array<{
						id: string;
						name: string;
						color: string;
						group: string;
						sort_order: number;
				  }>;
			const states = unpackResults(data);

			return states.map(
				(s: {
					id: string;
					name: string;
					color: string;
					group: string;
					sort_order: number;
				}) => ({
					id: s.id,
					name: s.name,
					color: s.color,
					group: s.group,
					sortOrder: s.sort_order,
				}),
			);
		}),

	disconnect: protectedProcedure
		.input(z.object({ organizationId: z.uuid() }))
		.mutation(async ({ ctx, input }) => {
			await verifyOrgAdmin(ctx.session.user.id, input.organizationId);

			const result = await db
				.update(integrationConnections)
				.set({
					disconnectedAt: new Date(),
					disconnectReason: "disconnected_by_user",
				})
				.where(
					and(
						eq(integrationConnections.organizationId, input.organizationId),
						eq(integrationConnections.provider, "plane"),
					),
				)
				.returning({ id: integrationConnections.id });

			if (result.length === 0) {
				return { success: false, error: "No connection found" };
			}

			return { success: true };
		}),

	updateConfig: protectedProcedure
		.input(
			z.object({
				organizationId: z.uuid(),
				newTasksProjectId: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await verifyOrgAdmin(ctx.session.user.id, input.organizationId);

			// Fetch existing config to merge
			const existing = await db.query.integrationConnections.findFirst({
				where: and(
					eq(integrationConnections.organizationId, input.organizationId),
					eq(integrationConnections.provider, "plane"),
				),
			});

			if (!existing || existing.disconnectedAt) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "No active Plane connection found",
				});
			}

			const existingConfig = (existing.config as PlaneConfig) ?? {
				provider: "plane",
			};
			if (input.newTasksProjectId) {
				let projects: PlaneProject[];
				try {
					const client = await getPlaneClient(input.organizationId);
					if (!client) throw new Error("No active Plane connection");
					projects = await fetchAllPlaneProjects(client);
				} catch {
					throw new TRPCError({
						code: "BAD_GATEWAY",
						message: "Unable to validate the Plane project",
					});
				}
				if (
					!projects.some((project) => project.id === input.newTasksProjectId)
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "The selected Plane project does not exist",
					});
				}
			}

			const config: PlaneConfig = {
				...existingConfig,
				provider: "plane",
				instanceUrl: existingConfig.instanceUrl,
				newTasksProjectId:
					input.newTasksProjectId ?? existingConfig.newTasksProjectId,
			};

			await db
				.update(integrationConnections)
				.set({ config })
				.where(
					and(
						eq(integrationConnections.organizationId, input.organizationId),
						eq(integrationConnections.provider, "plane"),
					),
				);

			return { success: true };
		}),
} satisfies TRPCRouterRecord;
