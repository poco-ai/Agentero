import { Cloud } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "@/lib/core/background-tasks";
import { cn } from "@/lib/core/utils";
import { type SyncCloudUsage, syncCloudUsage } from "@/lib/sync/api";

/** Match the capability overview's polling so plan changes show up without a click. */
const CLOUD_USAGE_REFRESH_MS = 30_000;

export function useCloudUsage(
	subject: "user" | "organization",
	orgId?: string,
	revision = 0,
	enabled = true,
) {
	const [usage, setUsage] = useState<SyncCloudUsage | null>(null);
	useEffect(() => {
		// Refetch when the account signs in or out.
		void revision;
		if (!enabled) {
			setUsage(null);
			return;
		}
		let cancelled = false;
		const load = () => {
			void syncCloudUsage(subject, orgId)
				.then((next) => {
					if (!cancelled) setUsage(next);
				})
				.catch(() => {
					// Keep the last known numbers on a transient failure; the
					// next poll or manual refresh retries.
				});
		};
		load();
		const timer = window.setInterval(load, CLOUD_USAGE_REFRESH_MS);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [subject, orgId, revision, enabled]);
	return usage;
}

export function CloudUsageLine({
	subject,
	orgId,
	namespace = "settings",
	revision = 0,
	variant = "default",
}: {
	subject: "user" | "organization";
	orgId?: string;
	namespace?: "settings" | "account";
	revision?: number;
	variant?: "default" | "account";
}) {
	const { t } = useTranslation(namespace);
	const usage = useCloudUsage(subject, orgId, revision);
	if (!usage) return null;
	if (!usage.signedIn) {
		return (
			<p
				className={cn(
					"text-muted-foreground text-xs",
					variant === "account" && "px-3.5 py-3",
				)}
			>
				{t("cloudSync.signInRequired")}
			</p>
		);
	}
	const limit =
		usage.limit < 0 ? t("cloudSync.unlimited") : formatBytes(usage.limit);
	const used = t("cloudSync.usedOf", {
		used: formatBytes(usage.used),
		limit,
	});
	if (variant === "account") {
		const percentage =
			usage.limit > 0 ? Math.min(100, (usage.used / usage.limit) * 100) : 0;
		return (
			<div className="space-y-2.5 px-3.5 py-3">
				<div className="flex items-center gap-3">
					<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
						<Cloud className="size-4" />
					</span>
					<p className="min-w-0 flex-1 text-sm font-medium">
						{t("cloudSync.title")}
					</p>
					<p className="shrink-0 text-muted-foreground text-xs tabular-nums">
						{used}
					</p>
				</div>
				{usage.limit > 0 ? (
					<div
						role="progressbar"
						aria-label={t("cloudSync.title")}
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(percentage)}
						className="h-1.5 overflow-hidden rounded-full bg-muted"
					>
						<div
							className="h-full rounded-full bg-primary/70 transition-[width] duration-300 ease-out motion-reduce:transition-none"
							style={{ width: `${percentage}%` }}
						/>
					</div>
				) : null}
				{usage.limit === 0 ? (
					<p className="text-muted-foreground text-xs">
						{t("cloudSync.notIncluded")}
					</p>
				) : null}
			</div>
		);
	}
	return (
		<div className="space-y-1">
			<p className="text-sm">{used}</p>
			{usage.limit === 0 ? (
				<p className="text-muted-foreground text-xs">
					{t("cloudSync.notIncluded")}
				</p>
			) : null}
		</div>
	);
}
