"use client";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@superset/ui/alert-dialog";
import { Button } from "@superset/ui/button";
import { Input } from "@superset/ui/input";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Unplug } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

interface ConnectionControlsProps {
	organizationId: string;
	isConnected: boolean;
	needsReconnect?: boolean;
	workspaceName?: string | null;
}

export function ConnectionControls({
	organizationId,
	isConnected,
	needsReconnect = false,
	workspaceName,
}: ConnectionControlsProps) {
	const router = useRouter();
	const queryClient = useQueryClient();
	const [token, setToken] = useState("");
	const [workspaceUrl, setWorkspaceUrl] = useState("");
	const [instanceUrl, setInstanceUrl] = useState("https://api.plane.so");
	const [error, setError] = useState<string | null>(null);
	const [isConnecting, setIsConnecting] = useState(false);

	const disconnectMutation = useMutation({
		mutationFn: async () => {
			const result = await fetch("/api/trpc/integration.plane.disconnect", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					0: { json: { organizationId } },
				}),
			});
			if (!result.ok) throw new Error("Disconnect failed");
			return result.json();
		},
		onSuccess: () => {
			queryClient.invalidateQueries();
			router.refresh();
		},
	});

	const handleConnect = async () => {
		if (!token.trim()) {
			setError("Please enter your Plane API token.");
			return;
		}
		if (!workspaceUrl.trim()) {
			setError("Please enter your Plane workspace URL or slug.");
			return;
		}
		if (!instanceUrl.trim()) {
			setError("Please enter your Plane instance URL.");
			return;
		}

		setError(null);
		setIsConnecting(true);

		try {
			const response = await fetch(
				`${process.env.NEXT_PUBLIC_API_URL}/api/integrations/plane/connect`,
				{
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						organizationId,
						token: token.trim(),
						workspaceUrl: workspaceUrl.trim(),
						instanceUrl: instanceUrl.trim(),
					}),
				},
			);

			const data = await response.json();

			if (!response.ok) {
				setError(data.error ?? "Failed to connect to Plane");
				return;
			}

			router.refresh();
		} catch {
			setError("Network error. Please try again.");
		} finally {
			setIsConnecting(false);
		}
	};

	const handleDisconnect = () => {
		disconnectMutation.mutate();
	};

	if (isConnected && needsReconnect) {
		return (
			<div className="space-y-3">
				<div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
					<AlertTriangle className="mt-0.5 size-4 shrink-0" />
					<div>Plane connection expired. Reconnect to resume syncing.</div>
				</div>
				<div className="flex gap-2">
					<Button
						variant="destructive"
						onClick={() => {
							setToken("");
							setWorkspaceUrl("");
						}}
					>
						Reconnect Plane
					</Button>
					<AlertDialog>
						<AlertDialogTrigger asChild>
							<Button variant="outline" disabled={disconnectMutation.isPending}>
								<Unplug className="mr-2 size-4" />
								{disconnectMutation.isPending
									? "Disconnecting..."
									: "Disconnect"}
							</Button>
						</AlertDialogTrigger>
						<AlertDialogContent>
							<AlertDialogHeader>
								<AlertDialogTitle>Disconnect Plane?</AlertDialogTitle>
								<AlertDialogDescription>
									This will remove the connection between your organization and
									Plane. You can reconnect at any time.
								</AlertDialogDescription>
							</AlertDialogHeader>
							<AlertDialogFooter>
								<AlertDialogCancel>Cancel</AlertDialogCancel>
								<AlertDialogAction onClick={handleDisconnect}>
									Disconnect
								</AlertDialogAction>
							</AlertDialogFooter>
						</AlertDialogContent>
					</AlertDialog>
				</div>
			</div>
		);
	}

	if (isConnected) {
		return (
			<div className="space-y-3">
				{workspaceName && (
					<p className="text-sm text-muted-foreground">
						Connected to workspace:{" "}
						<span className="font-medium text-foreground">{workspaceName}</span>
					</p>
				)}
				<AlertDialog>
					<AlertDialogTrigger asChild>
						<Button variant="outline" disabled={disconnectMutation.isPending}>
							<Unplug className="mr-2 size-4" />
							{disconnectMutation.isPending ? "Disconnecting..." : "Disconnect"}
						</Button>
					</AlertDialogTrigger>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Disconnect Plane?</AlertDialogTitle>
							<AlertDialogDescription>
								This will remove the connection between your organization and
								Plane. You can reconnect at any time.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction onClick={handleDisconnect}>
								Disconnect
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<label htmlFor="plane-instance-url" className="text-sm font-medium">
					Instance URL
				</label>
				<Input
					id="plane-instance-url"
					placeholder="https://api.plane.so"
					value={instanceUrl}
					onChange={(e) => setInstanceUrl(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					Use https://api.plane.so for Plane Cloud or your public self-hosted
					Plane origin.
				</p>
			</div>
			<div className="space-y-2">
				<label htmlFor="plane-token" className="text-sm font-medium">
					API Token
				</label>
				<Input
					id="plane-token"
					type="password"
					placeholder="Enter your Plane API token"
					value={token}
					onChange={(e) => setToken(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					Find your API token in Plane Settings &gt; API.
				</p>
			</div>
			<div className="space-y-2">
				<label htmlFor="plane-workspace-url" className="text-sm font-medium">
					Workspace URL or slug
				</label>
				<Input
					id="plane-workspace-url"
					placeholder="https://app.plane.so/my-workspace"
					value={workspaceUrl}
					onChange={(e) => setWorkspaceUrl(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					Paste your Plane workspace URL, or enter its slug directly.
				</p>
			</div>
			{error && (
				<div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
					{error}
				</div>
			)}
			<Button onClick={handleConnect} disabled={isConnecting}>
				{isConnecting ? "Connecting..." : "Connect Plane"}
			</Button>
		</div>
	);
}
