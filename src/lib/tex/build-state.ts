import { createStore } from "zustand/vanilla";
import { events } from "@/generated/bindings";
import { normalizePath } from "@/lib/core/path";
import { isTauri } from "@/lib/platform/tauri";
import type {
	LatexCompileLog,
	LatexCompileResult,
	LatexDiagnostic,
} from "@/lib/tex/host";

export type PublishedTexPdf = {
	path: string;
	revision: number;
};

export type TexBuildSnapshot = {
	jobId: string | null;
	status: "running" | "succeeded" | "failed" | "cancelled";
	logs: string[];
	diagnostics: LatexDiagnostic[];
	result: LatexCompileResult | null;
	/** Last PDF committed by a succeeded build; survives running/failed/cancelled runs. */
	publishedPdf: PublishedTexPdf | null;
};
export const texBuildStore = createStore<{
	byRoot: Record<string, TexBuildSnapshot>;
	dependencies: Record<string, string[]>;
}>(() => ({ byRoot: {}, dependencies: {} }));

export function beginTexBuild(rootPath: string): void {
	const key = normalizePath(rootPath);
	texBuildStore.setState((state) => ({
		byRoot: {
			...state.byRoot,
			[key]: {
				jobId: null,
				status: "running",
				logs: [],
				diagnostics: [],
				result: null,
				publishedPdf: state.byRoot[key]?.publishedPdf ?? null,
			},
		},
	}));
}

export function finishTexBuild(
	rootPath: string,
	status: TexBuildSnapshot["status"],
	error?: string,
): void {
	const key = normalizePath(rootPath);
	texBuildStore.setState((state) => {
		const snapshot = state.byRoot[key];
		if (!snapshot) return state;
		// compile:finished is the build's own verdict. The job waiter reports
		// "succeeded" whenever the task resolves, which must not hide a failure
		// or a cancel that already landed, or revive a stale running snapshot.
		const next =
			status === "succeeded" &&
			(snapshot.status === "failed" || snapshot.status === "cancelled")
				? snapshot.status
				: status;
		return {
			byRoot: {
				...state.byRoot,
				[key]: {
					...snapshot,
					status: next,
					logs:
						error && !snapshot.logs.join("\n").includes(error)
							? [...snapshot.logs, error]
							: snapshot.logs,
					...(error &&
					!snapshot.diagnostics.some((item) => item.severity === "error")
						? {
								diagnostics: [
									...snapshot.diagnostics,
									{
										path: rootPath,
										line: 1,
										column: 1,
										severity: "error" as const,
										message: error,
										source: "build" as const,
									},
								],
							}
						: {}),
				},
			},
		};
	});
}

export function setTexDependencies(rootPath: string, paths: string[]): void {
	texBuildStore.setState((state) => ({
		dependencies: {
			...state.dependencies,
			[normalizePath(rootPath)]: [
				...new Set([rootPath, ...paths].map(normalizePath)),
			],
		},
	}));
}

export function receiveTexLog(payload: LatexCompileLog): void {
	const key = normalizePath(payload.rootPath);
	const current = texBuildStore.getState().byRoot[key];
	if (
		current?.jobId &&
		current.jobId !== payload.jobId &&
		current.status === "running"
	)
		return;
	const snapshot: TexBuildSnapshot = (current?.jobId === payload.jobId ||
	!current?.jobId
		? current
		: null) ?? {
		jobId: payload.jobId,
		status: "running",
		logs: [],
		diagnostics: [],
		result: null,
		publishedPdf: current?.publishedPdf ?? null,
	};
	texBuildStore.setState((state) => ({
		byRoot: {
			...state.byRoot,
			[key]: {
				...snapshot,
				jobId: payload.jobId,
				logs: [...snapshot.logs, payload.line],
			},
		},
	}));
}

export function receiveTexResult(payload: LatexCompileResult): void {
	const key = normalizePath(payload.rootPath);
	const current = texBuildStore.getState().byRoot[key];
	if (
		current?.jobId &&
		current.jobId !== payload.jobId &&
		current.status === "running"
	)
		return;
	const previousPublished = current?.publishedPdf ?? null;
	const publishedPdf: PublishedTexPdf | null =
		payload.success && payload.pdfPath
			? {
					path: payload.pdfPath,
					revision: (previousPublished?.revision ?? 0) + 1,
				}
			: previousPublished;
	texBuildStore.setState((state) => ({
		byRoot: {
			...state.byRoot,
			[key]: {
				jobId: payload.jobId,
				status: payload.success ? "succeeded" : "failed",
				logs: current?.logs ?? [],
				diagnostics: payload.diagnostics,
				result: payload,
				publishedPdf,
			},
		},
	}));
	setTexDependencies(payload.rootPath, [
		...(texBuildStore.getState().dependencies[key] ?? []),
		...payload.dependencies,
	]);
}

let listeners: Promise<void> | null = null;
let disposeListeners: (() => void) | null = null;
let listenerGeneration = 0;
let pagehideBound = false;

function handlePageHide(): void {
	disposeTexBuildEvents();
}

/** Drop TeX compile snapshots and dependency maps on vault switch. */
export function clearTexBuildVaultState(): void {
	texBuildStore.setState({ byRoot: {}, dependencies: {} });
}

/** Install before enqueueing, so even a very fast compiler cannot outrun the UI. */
export function ensureTexBuildEvents(): Promise<void> {
	if (!isTauri()) return Promise.resolve();
	if (!pagehideBound && typeof window !== "undefined") {
		window.addEventListener("pagehide", handlePageHide);
		pagehideBound = true;
	}
	if (!listeners) {
		const gen = ++listenerGeneration;
		listeners = (async () => {
			const subscriptions = await Promise.allSettled([
				events.compileLog.listen(({ payload }) => receiveTexLog(payload)),
				events.compileFinished.listen(({ payload }) =>
					receiveTexResult(payload),
				),
			]);
			const unlistens = subscriptions.flatMap((result) =>
				result.status === "fulfilled" ? [result.value] : [],
			);
			// Disposed while subscribing, or one subscription failed: release any
			// attached listeners and clear the cached promise so a later call retries.
			if (
				gen !== listenerGeneration ||
				subscriptions.some((result) => result.status === "rejected")
			) {
				for (const off of unlistens) off();
				if (gen === listenerGeneration) listeners = null;
				return;
			}
			disposeListeners = () => {
				for (const off of unlistens) off();
			};
		})().catch((error) => {
			if (gen === listenerGeneration) listeners = null;
			throw error;
		});
	}
	return listeners;
}

/** Tear down the singleton TeX build event listeners. */
export function disposeTexBuildEvents(): void {
	if (pagehideBound && typeof window !== "undefined") {
		window.removeEventListener("pagehide", handlePageHide);
		pagehideBound = false;
	}
	listenerGeneration += 1;
	listeners = null;
	disposeListeners?.();
	disposeListeners = null;
}
