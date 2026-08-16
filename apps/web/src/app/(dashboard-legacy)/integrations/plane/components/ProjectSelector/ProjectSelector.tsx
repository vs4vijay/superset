"use client";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@superset/ui/select";
import { Skeleton } from "@superset/ui/skeleton";
import { toast } from "@superset/ui/sonner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTRPC } from "@/trpc/react";

interface ProjectSelectorProps {
	organizationId: string;
}

interface PlaneProject {
	id: string;
	name: string;
	identifier: string;
}

export function ProjectSelector({ organizationId }: ProjectSelectorProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [showSuccess, setShowSuccess] = useState(false);

	const projectsQuery = useQuery(
		trpc.integration.plane.getProjects.queryOptions({ organizationId }),
	);

	const connectionQuery = useQuery(
		trpc.integration.plane.getConnection.queryOptions({ organizationId }),
	);

	const updateMutation = useMutation(
		trpc.integration.plane.updateConfig.mutationOptions({
			onSuccess: () => {
				queryClient.invalidateQueries({
					queryKey: trpc.integration.plane.getConnection.queryKey({
						organizationId,
					}),
				});
				setShowSuccess(true);
			},
			onError: () => {
				toast.error("Failed to update project. Please try again.");
			},
		}),
	);

	useEffect(() => {
		if (showSuccess) {
			const timer = setTimeout(() => setShowSuccess(false), 2000);
			return () => clearTimeout(timer);
		}
	}, [showSuccess]);

	const handleChange = (projectId: string) => {
		updateMutation.mutate({ organizationId, newTasksProjectId: projectId });
	};

	if (projectsQuery.isLoading || connectionQuery.isLoading) {
		return <Skeleton className="h-9 w-48" />;
	}

	const projects: PlaneProject[] = projectsQuery.data ?? [];
	const currentProjectId =
		connectionQuery.data?.config?.newTasksProjectId ??
		connectionQuery.data?.config?.defaultProjectId;

	if (projects.length === 0) {
		return (
			<p className="text-sm text-muted-foreground">
				No projects found in your Plane workspace.
			</p>
		);
	}

	return (
		<div className="flex items-center gap-2">
			<Select
				value={currentProjectId}
				onValueChange={handleChange}
				disabled={updateMutation.isPending}
			>
				<SelectTrigger className="w-48">
					<SelectValue placeholder="Select a project" />
				</SelectTrigger>
				<SelectContent>
					{projects.map((project) => (
						<SelectItem key={project.id} value={project.id}>
							{project.identifier
								? `${project.name} (${project.identifier})`
								: project.name}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{showSuccess && <CheckCircle2 className="size-5 text-green-500" />}
		</div>
	);
}
