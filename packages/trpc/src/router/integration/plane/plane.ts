import { db, dbWs } from "@superset/db/client";
import {
	integrationConnections,
	type PlaneConfig,
	taskStatuses,
	tasks,
} from "@superset/db/schema";
import { seedDefaultStatuses } from "@superset/db/seed-default-statuses";
import type { TRPCRouterRecord } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { protectedProcedure } from "../../../trpc";
import { verifyOrgAdmin, verifyOrgMembership } from "../utils";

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

			const config = connection.config as PlaneConfig | null;
			const instanceUrl = config?.instanceUrl ?? "https://api.plane.so";
			const slug = connection.externalOrgId ?? "";

			const response = await fetch(
				`${instanceUrl}/api/v1/workspaces/${slug}/projects/`,
				{
					headers: {
						"X-Api-Key": connection.accessToken,
						"Content-Type": "application/json",
					},
				},
			);

			if (!response.ok) {
				return [];
			}

			const data = await response.json();
			const projects = data.results ?? data ?? [];

			return projects.map(
				(p: { id: string; name: string; _identifier: string }) => ({
					id: p.id,
					name: p.name,
					identifier: p._identifier,
				}),
			);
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

			const config = connection.config as PlaneConfig | null;
			const instanceUrl = config?.instanceUrl ?? "https://api.plane.so";
			const slug = connection.externalOrgId ?? "";

			const response = await fetch(
				`${instanceUrl}/api/v1/workspaces/${slug}/projects/${input.projectId}/states/`,
				{
					headers: {
						"X-Api-Key": connection.accessToken,
						"Content-Type": "application/json",
					},
				},
			);

			if (!response.ok) {
				return [];
			}

			const data = await response.json();
			const states = data.results ?? data ?? [];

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

			const result = await dbWs.transaction(async (tx) => {
				// 1. Delete Plane-synced tasks
				await tx
					.delete(tasks)
					.where(
						and(
							eq(tasks.organizationId, input.organizationId),
							eq(tasks.externalProvider, "plane"),
						),
					);

				// 2. Seed default statuses inside the transaction
				const backlogStatusId = await seedDefaultStatuses(
					input.organizationId,
					tx,
				);

				// 3. Remap remaining local tasks from Plane statuses to default statuses
				const allStatuses = await tx.query.taskStatuses.findMany({
					where: eq(taskStatuses.organizationId, input.organizationId),
				});

				const defaultStatusByType = new Map<string, string>();
				for (const status of allStatuses) {
					if (!status.externalProvider && status.type) {
						if (!defaultStatusByType.has(status.type)) {
							defaultStatusByType.set(status.type, status.id);
						}
					}
				}

				for (const status of allStatuses) {
					if (status.externalProvider === "plane") {
						const defaultStatusId =
							(status.type && defaultStatusByType.get(status.type)) ||
							backlogStatusId;
						await tx
							.update(tasks)
							.set({ statusId: defaultStatusId })
							.where(
								and(
									eq(tasks.organizationId, input.organizationId),
									eq(tasks.statusId, status.id),
								),
							);
					}
				}

				// 4. Delete Plane task statuses
				await tx
					.delete(taskStatuses)
					.where(
						and(
							eq(taskStatuses.organizationId, input.organizationId),
							eq(taskStatuses.externalProvider, "plane"),
						),
					);

				// 5. Delete the integration connection
				return tx
					.delete(integrationConnections)
					.where(
						and(
							eq(integrationConnections.organizationId, input.organizationId),
							eq(integrationConnections.provider, "plane"),
						),
					)
					.returning({ id: integrationConnections.id });
			});

			if (result.length === 0) {
				return { success: false, error: "No connection found" };
			}

			return { success: true };
		}),

	updateConfig: protectedProcedure
		.input(
			z.object({
				organizationId: z.uuid(),
				instanceUrl: z.string().url().optional(),
				defaultProjectId: z.string().optional(),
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
				columns: { config: true },
			});

			const existingConfig = (existing?.config as PlaneConfig) ?? {
				provider: "plane",
			};

			const config: PlaneConfig = {
				...existingConfig,
				provider: "plane",
				instanceUrl: input.instanceUrl ?? existingConfig.instanceUrl,
				defaultProjectId:
					input.defaultProjectId ?? existingConfig.defaultProjectId,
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
