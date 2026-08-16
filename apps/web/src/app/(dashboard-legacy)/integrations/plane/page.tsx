import { Badge } from "@superset/ui/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@superset/ui/card";
import { AlertTriangle, ArrowLeft, CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { TbPlane } from "react-icons/tb";
import { api } from "@/trpc/server";
import { ConnectionControls } from "./components/ConnectionControls";
import { ErrorHandler } from "./components/ErrorHandler";
import { ProjectSelector } from "./components/ProjectSelector";

export default async function PlaneIntegrationPage() {
	const trpc = await api();
	const organization = await trpc.user.myOrganization.query();

	if (!organization) {
		return (
			<div className="flex flex-col items-center justify-center py-16">
				<p className="text-muted-foreground">
					You need to be part of an organization to use integrations.
				</p>
			</div>
		);
	}

	const connection = await trpc.integration.plane.getConnection.query({
		organizationId: organization.id,
	});
	const isConnected = !!connection;
	const needsReconnect = !!connection?.needsReconnect;

	return (
		<div className="space-y-8">
			<ErrorHandler />

			<Link
				href="/integrations"
				className="inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
			>
				<ArrowLeft className="size-4" />
				Back to Integrations
			</Link>

			<div className="flex items-start gap-6">
				<div className="flex size-16 items-center justify-center rounded-xl border bg-card p-3">
					<TbPlane className="size-10" />
				</div>
				<div className="flex-1">
					<div className="flex items-center gap-3">
						<h1 className="text-2xl font-semibold">Plane</h1>
						{needsReconnect ? (
							<Badge variant="destructive" className="gap-1">
								<AlertTriangle className="size-3" />
								Reconnect required
							</Badge>
						) : isConnected ? (
							<Badge variant="default" className="gap-1">
								<CheckCircle2 className="size-3" />
								Connected
							</Badge>
						) : (
							<Badge variant="secondary">Not Connected</Badge>
						)}
					</div>
					<p className="mt-1 text-muted-foreground">
						Sync work items bidirectionally with Plane. Create tasks in Superset
						and have them appear in Plane, or import existing Plane work items.
					</p>
				</div>
			</div>

			<Card>
				<CardHeader>
					<CardTitle>Connection</CardTitle>
					<CardDescription>
						Connect your Plane workspace to sync work items bidirectionally.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<ConnectionControls
						organizationId={organization.id}
						isConnected={isConnected}
						needsReconnect={needsReconnect}
						workspaceName={connection?.workspaceName}
					/>
				</CardContent>
			</Card>

			{isConnected && (
				<Card>
					<CardHeader>
						<CardTitle>Settings</CardTitle>
						<CardDescription>
							Configure how tasks sync between Superset and Plane.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						<div className="space-y-2">
							<p className="text-sm font-medium">
								Default project for new tasks
							</p>
							<ProjectSelector organizationId={organization.id} />
							<p className="text-sm text-muted-foreground">
								Tasks created in Superset will be synced to this Plane project.
							</p>
						</div>
					</CardContent>
				</Card>
			)}

			{isConnected && (
				<Card>
					<CardHeader>
						<CardTitle>Webhook</CardTitle>
						<CardDescription>
							Configure a webhook in your Plane settings to receive real-time
							updates. Use the following URL:
						</CardDescription>
					</CardHeader>
					<CardContent>
						<code className="rounded bg-muted px-3 py-2 text-sm">
							{`${process.env.NEXT_PUBLIC_API_URL ?? ""}/api/integrations/plane/webhook?connectionId=${connection?.id ?? ""}`}
						</code>
						<p className="mt-2 text-sm text-muted-foreground">
							Add this URL as an incoming webhook in your Plane workspace
							settings. Set the secret to your PLANE_WEBHOOK_SECRET environment
							variable value.
						</p>
					</CardContent>
				</Card>
			)}
		</div>
	);
}
