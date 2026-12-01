/**
 * Bottom-center undo pill for the last reversible library action (drag-move,
 * delete). Mirrors the selection pill's position; shows a countdown ring,
 * an Undo button (⌘/Ctrl+Z), and a dismiss button.
 */
import { Undo2, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	dismissVaultUndo,
	runVaultUndo,
	vaultUndoStore,
} from "@/lib/vault/undo-store";

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function CountdownRing({
	createdAt,
	durationMs,
}: {
	createdAt: number;
	durationMs: number;
}) {
	const [remaining, setRemaining] = useState(() =>
		Math.max(0, 1 - (Date.now() - createdAt) / durationMs),
	);
	useEffect(() => {
		const tick = () =>
			setRemaining(Math.max(0, 1 - (Date.now() - createdAt) / durationMs));
		tick();
		const timer = setInterval(tick, 100);
		return () => clearInterval(timer);
	}, [createdAt, durationMs]);
	return (
		// biome-ignore lint/a11y/noSvgWithoutTitle: decorative countdown; the pill's status text carries the meaning
		<svg
			viewBox="0 0 18 18"
			className="size-4.5 shrink-0 -rotate-90"
			aria-hidden
		>
			<circle
				cx="9"
				cy="9"
				r={RING_RADIUS}
				fill="none"
				strokeWidth="2"
				className="stroke-border"
			/>
			<circle
				cx="9"
				cy="9"
				r={RING_RADIUS}
				fill="none"
				strokeWidth="2"
				strokeLinecap="round"
				strokeDasharray={RING_CIRCUMFERENCE}
				strokeDashoffset={RING_CIRCUMFERENCE * (1 - remaining)}
				className="stroke-primary transition-[stroke-dashoffset] duration-100 ease-linear"
			/>
		</svg>
	);
}

export function LibraryUndoBar() {
	const { t } = useTranslation("sidebar");
	const entry = useStore(vaultUndoStore, (s) => s.entry);
	const busy = useStore(vaultUndoStore, (s) => s.busy);
	if (!entry) return null;
	const undoLabel = t("papersLibrary.undo.action");
	return (
		<div className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center px-3">
			<div
				role="status"
				aria-live="polite"
				className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border/60 bg-popover/95 py-1 pr-1 pl-3 shadow-raised backdrop-blur"
			>
				<CountdownRing
					key={entry.id}
					createdAt={entry.createdAt}
					durationMs={entry.durationMs}
				/>
				<span className="max-w-64 truncate text-muted-foreground text-xs">
					{entry.label}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={busy}
					className="h-6 gap-1 px-2 text-xs"
					onClick={() => void runVaultUndo()}
				>
					<Undo2 className="size-3.5" aria-hidden />
					{undoLabel}
					<kbd className="ml-0.5 text-[0.625rem] text-muted-foreground/80">
						{t("papersLibrary.undo.shortcut")}
					</kbd>
				</Button>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={t("papersLibrary.undo.dismiss")}
							onClick={dismissVaultUndo}
						>
							<XIcon className="size-3.5" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="top">
						{t("papersLibrary.undo.dismiss")}
					</TooltipContent>
				</Tooltip>
			</div>
		</div>
	);
}
