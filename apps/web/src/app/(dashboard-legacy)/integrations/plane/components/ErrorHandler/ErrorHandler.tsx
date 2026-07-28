"use client";

import { toast } from "@superset/ui/sonner";
import { useSearchParams } from "next/navigation";
import { useEffect } from "react";

const ERROR_MESSAGES: Record<string, string> = {
	invalid_token: "Invalid API token. Please check your Plane API token.",
	invalid_instance_url: "Invalid instance URL. Please check the URL.",
	connection_failed: "Failed to connect to Plane. Please try again.",
	missing_params: "Missing required parameters. Please try again.",
};

export function ErrorHandler() {
	const searchParams = useSearchParams();

	useEffect(() => {
		const error = searchParams.get("error");
		if (!error) return;

		const message = ERROR_MESSAGES[error] ?? "Something went wrong.";

		window.history.replaceState({}, "", "/integrations/plane");
		const id = setTimeout(() => toast.error(message), 0);
		return () => clearTimeout(id);
	}, [searchParams]);

	return null;
}
