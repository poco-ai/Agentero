import { ArrowLeft, FileText, Folder, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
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
	progress?: number;
};
type View = "jobs" | "files";

export function MobileWorkspace({ connected }: { connected: boolean }) {
	const { t } = useTranslation("mobile");
	const [view, setView] = useState<View | null>(null);
	const [segments, setSegments] = useState<string[]>([]);
	const [offset, setOffset] = useState(0);
	const refresh = useRef<() => void>(() => {});
	const [result, setResult] = useState<Listing | Job[] | null>(null);
	const [failed, setFailed] = useState(false);
	const path = segments.join("/");
	useEffect(() => {
		if (!view || !connected) return;
		let active = true;
		let timer: number | undefined;
		const load = async () => {
			try {
				const data =
					view === "jobs"
						? await bridgeRpc<Job[]>("mobile_jobs")
						: await bridgeRpc<Listing>("mobile_browse", { path, offset });
				if (!active) return;
				setResult(data);
				setFailed(false);
				if (view === "jobs")
					timer = window.setTimeout(() => void load(), 15000);
			} catch {
				if (active) setFailed(true);
			}
		};
		refresh.current = () => {
			window.clearTimeout(timer);
			setResult(null);
			setFailed(false);
			void load();
		};
		setResult(null);
		setFailed(false);
		void load();
		return () => {
			active = false;
			window.clearTimeout(timer);
		};
	}, [view, connected, path, offset]);
	function go(next: string[]) {
		setSegments(next);
		setOffset(0);
	}
	return (
		<div className="mt-4 grid gap-2">
			{(["files", "jobs"] as const).map((item) => (
				<Button
					variant="outline"
					key={item}
					disabled={!connected}
					onClick={() => {
						go([]);
						setView(item);
					}}
				>
					{t(`workspace.${item}`)}
				</Button>
			))}
			<Dialog
				open={!!view}
				onOpenChange={(open) => {
					if (!open) setView(null);
				}}
			>
				<DialogContent className="max-h-[85dvh] overflow-y-auto">
					<DialogTitle>
						{t(view === "jobs" ? "workspace.jobs" : "workspace.files")}
					</DialogTitle>
					<div className="flex min-w-0 items-center gap-2">
						{segments.length > 0 && (
							<Button
								variant="ghost"
								size="icon"
								aria-label={t("workspace.back")}
								onClick={() => go(segments.slice(0, -1))}
							>
								<ArrowLeft />
							</Button>
						)}
						<span className="flex-1 break-all text-xs">
							{path ||
								t(view === "jobs" ? "workspace.jobHint" : "workspace.fileHint")}
						</span>
						<Button
							variant="ghost"
							size="icon"
							aria-label={t("workspace.refresh")}
							disabled={!connected || (!failed && !result)}
							onClick={() => refresh.current()}
						>
							<RefreshCw />
						</Button>
					</div>
					{!connected ? (
						t("settings.offline")
					) : failed ? (
						t("workspace.failed")
					) : !result ? (
						t("workspace.loading")
					) : Array.isArray(result) ? (
						<div>
							{!result.length && t("workspace.empty")}
							{result.map((job) => (
								<div key={job.id} className="space-y-1 border-t py-3 text-sm">
									<div className="flex justify-between gap-2">
										<b>
											{t(`workspace.kinds.${job.kind}`, {
												defaultValue: job.kind,
											})}
										</b>
										<span
											className={
												job.state === "failed" ? "text-destructive" : ""
											}
										>
											{t(`workspace.states.${job.state}`, {
												defaultValue: job.state,
											})}
										</span>
									</div>
									{job.paper && (
										<p className="break-all text-muted-foreground text-xs">
											{job.paper}
										</p>
									)}
									{job.state === "running" && (
										<progress
											className="w-full"
											max={1}
											value={job.progress ?? undefined}
										/>
									)}
								</div>
							))}
						</div>
					) : "text" in result ? (
						<>
							<pre className="min-w-0 select-text whitespace-pre-wrap break-words font-sans text-sm leading-6">
								{result.text}
							</pre>
							{result.truncated && t("workspace.truncated")}
						</>
					) : (
						<div>
							{!result.items.length && t("workspace.empty")}
							{result.items.map((item) => (
								<button
									type="button"
									key={item.name}
									className="flex min-h-11 w-full items-center gap-3 border-t text-left text-sm"
									onClick={() => go([...segments, item.name])}
								>
									{item.file ? (
										<FileText className="size-4 shrink-0" />
									) : (
										<Folder className="size-4 shrink-0" />
									)}
									<span className="break-all">{item.name}</span>
								</button>
							))}
							{offset > 0 && (
								<Button variant="ghost" onClick={() => setOffset(offset - 100)}>
									{t("workspace.prev")}
								</Button>
							)}
							{result.more && (
								<Button variant="ghost" onClick={() => setOffset(offset + 100)}>
									{t("workspace.next")}
								</Button>
							)}
						</div>
					)}
				</DialogContent>
			</Dialog>
		</div>
	);
}
