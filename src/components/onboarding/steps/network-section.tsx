import { LoaderCircle, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/core/utils";
import type {
	NetworkDoctorReport,
	NetworkEndpointDiagnostic,
	NetworkStatus,
} from "@/lib/doctor/api";

function StatusDot({ status }: { status: NetworkStatus }) {
	return (
		<span
			className={cn(
				"mt-0.5 size-2 shrink-0 rounded-full",
				status === "reachable" && "bg-success",
				status === "timeout" && "bg-warning",
				status === "unreachable" && "bg-destructive",
			)}
			aria-hidden
		/>
	);
}

function EndpointRowShimmer() {
	return (
		<div
			className="flex items-center justify-between gap-3 border-(--hairline) border-b px-3.5 py-2.5 last:border-b-0"
			aria-hidden
		>
			<div className="flex items-center gap-2.5">
				<Skeleton className="library-shimmer size-2 shrink-0 rounded-full" />
				<Skeleton className="library-shimmer h-3.5 w-24" />
			</div>
			<Skeleton className="library-shimmer h-3 w-14" />
		</div>
	);
}

function EndpointRow({ endpoint }: { endpoint: NetworkEndpointDiagnostic }) {
	const { t } = useTranslation("settings");
	const reachable = endpoint.status === "reachable";
	const hintKey =
		endpoint.status === "timeout"
			? "doctor.network.hints.timeout"
			: endpoint.status === "unreachable"
				? "doctor.network.hints.unreachable"
				: null;
	return (
		<div className="flex items-start gap-2.5 border-(--hairline) border-b px-3.5 py-2.5 last:border-b-0">
			<StatusDot status={endpoint.status} />
			<div className="min-w-0 flex-1">
				<div className="flex items-baseline justify-between gap-3">
					<p className="font-medium text-sm">
						{t(`doctor.network.endpoints.${endpoint.id}`)}
					</p>
					<p
						className={cn(
							"shrink-0 text-xs",
							reachable ? "text-success-ink" : "text-warning-ink",
						)}
					>
						{reachable
							? t("doctor.network.latency", { ms: endpoint.latencyMs })
							: t(`doctor.network.status.${endpoint.status}`)}
					</p>
				</div>
				{!reachable && hintKey ? (
					<div className="mt-1 space-y-0.5">
						{endpoint.detail ? (
							<p className="whitespace-pre-wrap break-words text-muted-foreground text-xs">
								{endpoint.detail}
							</p>
						) : null}
						<p className="text-muted-foreground text-xs">{t(hintKey)}</p>
					</div>
				) : null}
			</div>
		</div>
	);
}

export function NetworkSection({
	report,
	loading,
	error,
}: {
	report: NetworkDoctorReport | null;
	loading: boolean;
	error?: string | null;
}) {
	const { t } = useTranslation("settings");
	const endpoints = report?.endpoints ?? [];
	const proxy = report?.proxy;
	const showShimmer = loading && !error && endpoints.length === 0;
	return (
		<section>
			<h3 className="flex items-center gap-2 font-medium text-sm">
				{t("doctor.networkTitle")}
				{loading && (
					<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
				)}
			</h3>
			<p className="mb-3 text-xs text-muted-foreground">
				{t("doctor.networkHint")}
			</p>
			<div className="rounded-lg border border-(--hairline) bg-card">
				{error ? (
					<div className="flex items-start gap-2.5 px-3.5 py-2.5">
						<TriangleAlert
							className="mt-0.5 size-3.5 shrink-0 text-warning-ink"
							aria-hidden
						/>
						<p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs">
							{error}
						</p>
					</div>
				) : showShimmer ? (
					<div
						role="status"
						aria-busy="true"
						aria-label={t("doctor.network.probing")}
					>
						<EndpointRowShimmer />
						<EndpointRowShimmer />
						<EndpointRowShimmer />
					</div>
				) : endpoints.length > 0 ? (
					<>
						{endpoints.map((endpoint) => (
							<EndpointRow key={endpoint.id} endpoint={endpoint} />
						))}
						{proxy ? (
							<div className="px-3.5 py-2.5">
								<p className="text-muted-foreground text-xs">
									{t("doctor.network.proxy", { proxy })}
								</p>
							</div>
						) : null}
					</>
				) : (
					<div className="px-3.5 py-2.5">
						<p className="text-muted-foreground text-xs">
							{t("doctor.network.none")}
						</p>
					</div>
				)}
			</div>
		</section>
	);
}
