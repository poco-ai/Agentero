import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import type {
	InstructionAction,
	InstructionDiff,
	InstructionPlan,
} from "@/generated/bindings";
import { normalizeRelPath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";

function Patch({ text }: { text: string }) {
	// The actual path is shown above the patch. Omit diffy's placeholder names.
	const body = text.replace(/^--- original\r?\n\+\+\+ modified\r?\n/, "");
	return (
		<pre
			dir="ltr"
			className="whitespace-pre-wrap break-all rounded-md bg-muted/40 py-1.5 text-xs leading-relaxed"
		>
			{Array.from(body.matchAll(/^(.*)$/gm), ({ 0: line, index: offset }) => (
				<span
					key={offset}
					className={cn(
						"block px-2",
						line.startsWith("+") && "bg-success-surface",
						line.startsWith("-") && "bg-destructive-surface",
						line.startsWith("@@") && "text-muted-foreground",
					)}
				>
					{line}
				</span>
			))}
		</pre>
	);
}

export function InstructionPreview({
	plan,
	selected,
	busy,
	onClose,
	restoreFocus,
	onAction,
}: {
	plan: InstructionPlan;
	selected: string[];
	busy: boolean;
	onClose: () => void;
	restoreFocus: () => void;
	onAction: (action: InstructionAction) => void;
}) {
	const { t } = useTranslation("settings", { keyPrefix: "agent.instructions" });
	const [index, setIndex] = useState(0);
	const id = selected[index];
	const batch = selected.length > 1;
	const item = batch ? undefined : plan.packages.find((p) => p.id === id);
	// A skill can own multiple files. Paging only changes the visible patch,
	// never the selection or digest used for a batch action.
	const matches = (diff: InstructionDiff) => {
		if (!batch) return true;
		const path = normalizeRelPath(diff.path);
		return path === id || path.startsWith(`.agents/skills/${id}/`);
	};
	const since = plan.since.filter(matches);
	const diffs = plan.diffs.filter(matches);
	const canMerge =
		item?.status === "modified" &&
		item.managed &&
		(!item.version || (item.current != null && item.current < item.version)) &&
		!diffs.some((d) => d.conflict) &&
		diffs.some((d) => d.update);
	const canApply = selected.every((selectedId) =>
		plan.packages.some(
			(p) =>
				p.id === selectedId &&
				(batch
					? p.status === "update"
					: ["new", "missing", "removed", "update"].includes(p.status)),
		),
	);

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<DialogContent
				aria-describedby={undefined}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					restoreFocus();
				}}
				className="flex max-h-[85vh] flex-col gap-3 pt-3 sm:max-w-2xl"
			>
				<DialogHeader className="min-h-7 flex-row items-center justify-between gap-2">
					<DialogTitle
						className="min-w-0 break-all leading-snug"
						aria-live="polite"
					>
						{id}
					</DialogTitle>
					{batch && (
						<div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs tabular-nums">
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("previous")}
								disabled={index === 0}
								onClick={() => setIndex(index - 1)}
							>
								<ChevronLeft />
							</Button>
							{index + 1} / {selected.length}
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("next")}
								disabled={index === selected.length - 1}
								onClick={() => setIndex(index + 1)}
							>
								<ChevronRight />
							</Button>
						</div>
					)}
				</DialogHeader>
				<div className="min-h-0 space-y-3 overflow-auto text-xs" key={id}>
					{since.map((d) => (
						<div key={d.path} className="space-y-1">
							<p className="break-all font-medium">
								{t("since")} · {d.path}
							</p>
							<Patch text={d.update} />
						</div>
					))}
					{diffs.map((d) => (
						<div className="space-y-1" key={d.path}>
							{d.path !== id && (
								<p className="break-all font-medium">{d.path}</p>
							)}
							{d.local && (
								<details>
									<summary>{t("local")}</summary>
									<Patch text={d.local} />
								</details>
							)}
							{d.update &&
								(d.local || d.merge || since.length > 0 ? (
									<details open>
										<summary>{t("target")}</summary>
										<Patch text={d.update} />
									</details>
								) : (
									<Patch text={d.update} />
								))}
							{d.merge && (
								<details open>
									<summary
										className={d.conflict ? "text-destructive-ink" : undefined}
									>
										{d.conflict ? t("conflict") : t("proposal")}
									</summary>
									<Patch text={d.merge} />
								</details>
							)}
						</div>
					))}
					{!diffs.length && !since.length && (
						<p className="text-muted-foreground text-sm">{t("current")}</p>
					)}
				</div>
				{!plan.readonly && (
					<DialogFooter className="flex-wrap gap-2">
						{item &&
							(["unmanaged", "skipped"].includes(item.status) ||
								(!item.managed && item.status === "current")) && (
								<Button
									size="sm"
									variant="outline"
									disabled={busy}
									onClick={() => onAction("manage")}
								>
									{t("manage")}
								</Button>
							)}
						{item && item.status !== "unmanaged" && (
							<Button
								size="sm"
								variant="outline"
								disabled={busy}
								onClick={() => onAction("keep")}
							>
								{t("keep")}
							</Button>
						)}
						{item &&
							!["current", "unmanaged", "skipped"].includes(item.status) && (
								<Button
									size="sm"
									variant="outline"
									disabled={busy}
									onClick={() => onAction("skip")}
								>
									{t("skip")}
								</Button>
							)}
						{canMerge && (
							<Button
								size="sm"
								disabled={busy}
								onClick={() => onAction("merge")}
							>
								{t("merge")}
							</Button>
						)}
						{canApply && (
							<Button
								size="sm"
								disabled={busy}
								onClick={() => onAction("apply")}
							>
								{batch
									? t("applyAll", { count: selected.length })
									: item?.status === "new"
										? t("install")
										: t("apply")}
							</Button>
						)}
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}
