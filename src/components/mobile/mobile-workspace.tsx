import { ChevronRight, FileText, Folder, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { bridgeRpc } from "@/lib/bridge/client";

type Entry = { file: boolean; name: string };
type Listing =
	| { items: Entry[]; more: boolean }
	| { text: string; truncated: boolean };
type Job = {
	id: string;
	state: string;
	kind: string;
	paper?: string;
	progress?: number | null;
};
export type WorkspaceLocation = {
	path: string;
	offset: number;
	scroll: number;
};

export function MobileWorkspace({
	connected,
	view,
	location,
	onNavigate,
}: {
	connected: boolean;
	view: "jobs" | "files";
	location: WorkspaceLocation;
	onNavigate: (next: WorkspaceLocation, scroll?: number) => void;
}) {
	const { t } = useTranslation("mobile");
	const list = useRef<HTMLDivElement>(null);
	const [result, setResult] = useState<Listing | Job[] | null>(null);
	const [failed, setFailed] = useState(false);
	const [loading, setLoading] = useState(false);
	const refresh = useRef<() => void>(null);
	const { path, offset, scroll } = location;

	useEffect(() => {
		if (!connected) return;
		let active = true;
		let timer: number | undefined;
		const load = async () => {
			window.clearTimeout(timer);
			setLoading(true);
			try {
				const data =
					view === "jobs"
						? await bridgeRpc<Job[]>("mobile_jobs")
						: await bridgeRpc<Listing>("mobile_browse", { path, offset });
				if (!active) return;
				setResult(data);
				setFailed(false);
			} catch {
				if (active) setFailed(true);
			} finally {
				if (active) {
					setLoading(false);
					if (view === "jobs") timer = window.setTimeout(load, 15000);
				}
			}
		};
		refresh.current = load;
		void load();
		return () => {
			refresh.current = null;
			active = false;
			window.clearTimeout(timer);
		};
	}, [view, connected, path, offset]);

	const ready = !!result;
	useEffect(() => {
		if (ready && list.current) list.current.scrollTop = scroll;
	}, [ready, scroll]);

	return (
		<>
			<div className="flex shrink-0 items-center gap-2 border-b px-5 pb-3">
				<span className="max-h-[20dvh] min-w-0 flex-1 overflow-y-auto text-muted-foreground text-sm [overflow-wrap:anywhere]">
					{path ||
						t(view === "jobs" ? "workspace.jobHint" : "workspace.fileHint")}
				</span>
				<Button
					variant="ghost"
					size="icon"
					aria-label={t("workspace.refresh")}
					disabled={!connected || loading}
					onClick={() => refresh.current?.()}
				>
					<RefreshCw className={loading ? "motion-safe:animate-spin" : ""} />
				</Button>
			</div>
			<div
				ref={list}
				className="min-h-0 overflow-y-auto overscroll-contain px-5 pt-3 pb-5"
			>
				{(!connected || failed || !result) && (
					<p role="status" className="py-4 text-muted-foreground text-sm">
						{t(
							!connected
								? "settings.offline"
								: failed
									? "workspace.failed"
									: "workspace.loading",
						)}
					</p>
				)}
				{result &&
					(Array.isArray(result) ? (
						<JobList jobs={result} />
					) : "text" in result ? (
						<>
							<pre className="select-text whitespace-pre-wrap font-sans text-base leading-relaxed [overflow-wrap:anywhere]">
								{result.text}
							</pre>
							{result.truncated && (
								<p className="mt-5 text-muted-foreground text-sm">
									{t("workspace.truncated")}
								</p>
							)}
						</>
					) : (
						<>
							{!result.items.length && t("workspace.empty")}
							{result.items.map((item) => {
								const Icon = item.file ? FileText : Folder;
								return (
									<button
										key={item.name}
										type="button"
										className="flex min-h-14 w-full items-center gap-3 border-(--hairline) border-b py-2 text-left"
										disabled={!connected}
										onClick={() =>
											onNavigate(
												{
													path: [path, item.name].filter(Boolean).join("/"),
													offset: 0,
													scroll: 0,
												},
												list.current?.scrollTop ?? 0,
											)
										}
									>
										<span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted">
											<Icon className="size-5" />
										</span>
										<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
											{item.name}
										</span>
										<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
									</button>
								);
							})}
							<div className="mt-3 flex flex-wrap justify-between">
								{offset > 0 && (
									<Button
										disabled={!connected}
										variant="ghost"
										onClick={() =>
											onNavigate({ path, offset: offset - 100, scroll: 0 })
										}
									>
										{t("workspace.prev")}
									</Button>
								)}
								{result.more && (
									<Button
										disabled={!connected}
										className="ml-auto"
										variant="ghost"
										onClick={() =>
											onNavigate({ path, offset: offset + 100, scroll: 0 })
										}
									>
										{t("workspace.next")}
									</Button>
								)}
							</div>
						</>
					))}
			</div>
		</>
	);
}

function JobList({ jobs }: { jobs: Job[] }) {
	const { t } = useTranslation("mobile");
	if (!jobs.length) return <p>{t("workspace.empty")}</p>;
	const order = ["attention", "active", "finished"] as const;
	const groups: Record<(typeof order)[number], Job[]> = {
		attention: [],
		active: [],
		finished: [],
	};
	for (const job of jobs) {
		const key =
			job.state === "failed"
				? "attention"
				: ["running", "queued"].includes(job.state)
					? "active"
					: "finished";
		groups[key].push(job);
	}

	return order.map(
		(group) =>
			groups[group].length > 0 && (
				<section className="mb-5" key={group}>
					<h3 className="font-semibold text-lg tracking-tight">
						{t(`workspace.${group}`)} · {groups[group].length}
					</h3>
					{group === "attention" && (
						<p className="mt-1 text-muted-foreground text-sm">
							{t("workspace.checkDesktop")}
						</p>
					)}
					{groups[group].map((job) => {
						const label = t(`workspace.kinds.${job.kind}`, {
							defaultValue: job.kind,
						});
						return (
							<div
								key={job.id}
								className="space-y-2 border-(--hairline) border-b py-3 text-sm [overflow-wrap:anywhere]"
							>
								<div className="flex flex-wrap justify-between gap-1">
									<span className="font-medium text-base">{label}</span>
									<span
										className={
											job.state === "failed"
												? "text-destructive"
												: "text-muted-foreground"
										}
									>
										{t(`workspace.states.${job.state}`, {
											defaultValue: job.state,
										})}
										{job.state === "running" && job.progress != null && (
											<span className="ml-1 tabular-nums">
												{Math.floor(job.progress)}%
											</span>
										)}
									</span>
								</div>
								{job.paper && (
									<p className="text-muted-foreground [overflow-wrap:anywhere]">
										{job.paper}
									</p>
								)}
								{job.state === "running" && (
									<progress
										aria-label={label}
										className="block h-1.5 w-full overflow-hidden rounded-full accent-primary"
										max={100}
										value={job.progress ?? undefined}
									/>
								)}
							</div>
						);
					})}
				</section>
			),
	);
}
