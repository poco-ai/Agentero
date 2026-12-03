/**
 * User-facing experiment phases.
 *
 * The node has more internal states than a user needs: `submitted`/`held` are
 * both "waiting for the machine", `collecting` is still "working". Collapse
 * them here so every surface speaks the same five phases.
 */

import {
	CircleCheck,
	CircleDashed,
	CircleSlash,
	CircleX,
	Loader2,
} from "lucide-react";
import type { TaskRecordWire } from "@/lib/core/bindings";

export const PHASE_ORDER = [
	"queued",
	"running",
	"done",
	"failed",
	"cancelled",
] as const;

export type ExperimentPhase = (typeof PHASE_ORDER)[number];

export function phaseOf(status: string): ExperimentPhase {
	switch (status) {
		case "running":
		case "collecting":
			return "running";
		case "succeeded":
			return "done";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		default:
			// submitted / held / queued: waiting for a free machine.
			return "queued";
	}
}

export function phaseLabelKey(phase: ExperimentPhase) {
	return `phase.${phase}` as const;
}

export function phaseIcon(phase: ExperimentPhase) {
	switch (phase) {
		case "running":
			return (
				<Loader2
					className="size-3.5 shrink-0 animate-spin text-primary"
					aria-hidden
				/>
			);
		case "queued":
			return (
				<CircleDashed
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
			);
		case "done":
			return (
				<CircleCheck
					className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
					aria-hidden
				/>
			);
		case "failed":
			return (
				<CircleX className="size-3.5 shrink-0 text-destructive" aria-hidden />
			);
		case "cancelled":
			return (
				<CircleSlash
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
			);
	}
}

export function isTerminalPhase(phase: ExperimentPhase) {
	return phase === "done" || phase === "failed" || phase === "cancelled";
}

/** Coarse elapsed/finished label; times are RFC 3339 strings. */
export function timeLabel(record: TaskRecordWire) {
	const timestamps = record.timestamps ?? {};
	const end = timestamps.endedAt ? Date.parse(timestamps.endedAt) : null;
	const start = timestamps.startedAt
		? Date.parse(timestamps.startedAt)
		: Date.parse(record.createdAt);
	if (!Number.isFinite(start)) return null;
	const seconds = Math.max(0, Math.round(((end ?? Date.now()) - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export function nodeLabel(record: TaskRecordWire): string {
	return record.node.destination || record.node.vaultPath || "";
}
