import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import { type PermissionRequest, respondPermission } from "@/lib/agent/api";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import { mapLimit } from "@/lib/core/utils";
import { createLinkedAbortController } from "@/lib/lifecycle/scope";
import { notifyError } from "@/lib/platform/notify";
import {
	subscribeTexBuffers,
	subscribeTexProjectChanges,
} from "@/lib/tex/project-index";
import { currentVaultSession } from "@/lib/vault/store";
import { openFigureHistory } from "./history";
import {
	type FigureFormat,
	type FigureVersion,
	type Ledger,
	localFormat,
	passesReview,
	recordVersion,
	withRequest,
} from "./ledger";
import {
	contextKey,
	figureTexChanges,
	loadManuscript,
	type Manuscript,
	type TexChange,
} from "./manuscript";
import { pipelineLabels } from "./pipeline";
import {
	findReferences,
	type Reference,
	referencePreview,
	styleReference,
} from "./references";
import { type FigureStage, figureAgents, runFigureTurn } from "./swarm";

type Stage = FigureStage | "loading" | "saving" | "inserting";
type State = {
	ledger?: Ledger;
	manuscript?: Manuscript;
	target?: string;
	method?: string;
	caption: string;
	request: string;
	format: FigureFormat;
	refs: Reference[];
	selected: string[];
	previews: Record<string, string>;
	agents?: Awaited<ReturnType<typeof figureAgents>>;
	view?: string;
	preview?: string;
	stage?: Stage;
	error?: string;
	permissions: PermissionRequest[];
};

export function figureSelection(s: State) {
	const version = s.ledger?.versions.find((v) => v.id === s.view);
	const base = s.ledger?.versions.find((v) => v.id === s.ledger?.base);
	const target =
		s.target === undefined
			? s.manuscript?.suggested
			: s.manuscript?.targets.find((t) => t.key === s.target);
	const context = {
		method: s.method ?? s.manuscript?.method ?? "",
		caption: target?.caption ?? s.caption,
	};
	const stale = !!version && version.context !== contextKey(context);
	return { version, base, target, context, stale };
}

export function createFigureStudio(
	vault: string,
	root: string,
	activePath: string,
) {
	const store = createStore<State>(() => ({
		caption: "",
		request: "",
		format: "pipeline",
		refs: [],
		selected: [],
		previews: {},
		permissions: [],
	}));
	const { getState: get, setState: set } = store;
	let history: Awaited<ReturnType<typeof openFigureHistory>> | undefined;
	let lifetime: AbortSignal;
	let cancel: AbortController | undefined;
	let revision = 0;
	let poolRevision = 0;
	function report(error: unknown) {
		const message = errorText(error);
		set({ error: message });
		notifyError(message);
	}
	async function sync(signal: AbortSignal) {
		const current = ++revision;
		const { manuscript } = await loadManuscript(root, activePath);
		if (!signal.aborted && current === revision) set({ manuscript });
	}
	async function selectRefs(keys: string[], signal: AbortSignal) {
		const { refs, previews } = get();
		const missing = refs.filter(
			(r) => keys.includes(r.key) && !previews[r.key],
		);
		const loaded = await mapLimit(
			missing,
			2,
			async (r) =>
				[
					r.key,
					await referencePreview(vault, r, signal).catch(() => null),
				] as const,
		);
		if (signal.aborted) return;
		const next = Object.fromEntries(
			Object.entries(previews).filter(([id]) => keys.includes(id)),
		);
		for (const [key, url] of loaded) if (url) next[key] = url;
		set({ previews: next, selected: keys });
	}
	async function initialize(signal: AbortSignal) {
		set({ stage: "loading", error: undefined });
		try {
			const [session, agents] = await Promise.all([
				openFigureHistory(vault, root),
				figureAgents(vault).catch(() => undefined),
				sync(signal),
			]);
			if (signal.aborted) return;
			history = session;
			const ledger = session.initial;
			const view = ledger.base ?? undefined;
			set({
				ledger,
				view,
				agents,
				method: ledger.method,
				caption: ledger.caption ?? "",
				target: ledger.target,
				format:
					ledger.versions.find((v) => v.id === view)?.format ?? "pipeline",
			});
			const poolId = ++poolRevision;
			const pool = await findReferences(
				vault,
				get().manuscript?.method ?? "",
				ledger.references ?? [],
				signal,
			).catch(() => undefined);
			if (signal.aborted) return;
			const refs = pool?.initial ?? [];
			set({ refs });
			void pool
				?.remaining?.()
				.then((full) => {
					if (!signal.aborted && poolId === poolRevision) set({ refs: full });
				})
				.catch(() => undefined);
			const defaults = refs
				.filter((r) => r.venue && r.score >= 16)
				.slice(0, 2)
				.map((r) => r.key);
			await selectRefs(ledger.references ?? defaults, signal);
			if (!signal.aborted && ledger.references === null)
				set({ selected: defaults.filter((id) => get().previews[id]) });
		} catch (error) {
			if (!signal.aborted) report(error);
		} finally {
			if (!signal.aborted) set({ stage: undefined });
		}
	}
	function connect() {
		const session = currentVaultSession();
		const linked = createLinkedAbortController(session.signal);
		const { signal, controller } = linked;
		lifetime = signal;
		if (!matchesVault(vault, session.vaultPath)) return linked.dispose;
		void initialize(signal);
		let timer: ReturnType<typeof setTimeout>;
		const refresh = () => {
			clearTimeout(timer);
			timer = setTimeout(
				() =>
					void sync(signal).catch((error) => {
						if (!signal.aborted) report(error);
					}),
				350,
			);
		};
		const buffers = subscribeTexBuffers(refresh);
		const files = subscribeTexProjectChanges(refresh);
		const abort = () => controller.abort();
		window.addEventListener("pagehide", abort);
		return () => {
			abort();
			linked.dispose();
			buffers();
			files();
			clearTimeout(timer);
			window.removeEventListener("pagehide", abort);
		};
	}
	async function perform(
		stage: Stage,
		action: (ledger: Ledger, signal: AbortSignal) => Promise<void>,
	) {
		const { ledger, stage: busy } = get();
		if (!ledger || busy || !history || lifetime.aborted) return;
		const linked = createLinkedAbortController(lifetime);
		cancel = linked.controller;
		set({ stage, error: undefined });
		try {
			await action(ledger, linked.signal);
		} catch (error) {
			if (!linked.signal.aborted) report(error);
		} finally {
			if (!lifetime.aborted)
				set({ stage: undefined, permissions: [], preview: undefined });
			linked.dispose();
			cancel = undefined;
		}
	}

	async function save(ledger: Ledger, signal: AbortSignal, preview?: string) {
		if (!history) throw new Error(i18n.t("latexBuild:figure.conflict"));
		await history.save(ledger, signal, preview);
		if (!lifetime.aborted) set({ ledger });
	}

	async function generate(
		ledger: Ledger,
		signal: AbortSignal,
		labels?: string[],
	) {
		await sync(signal);
		const s = get();
		const { context, base, target, version, stale } = figureSelection(s);
		const proof =
			labels && version?.plan
				? pipelineLabels(version.plan, labels)
				: undefined;
		if (labels && stale)
			throw new Error(i18n.t("latexBuild:figure.targetChanged"));
		if (labels && !proof?.changes.length) return;
		const request = proof ? proof.changes.join("\n") : s.request.trim();
		if (
			!context.method.trim() ||
			!context.caption.trim() ||
			(s.target && !target)
		)
			throw new Error(i18n.t("latexBuild:figure.targetChanged"));
		const urls = proof ? [] : s.selected.map((key) => s.previews[key]);
		if (urls.some((url) => !url))
			throw new Error(i18n.t("latexBuild:figure.missingRef"));
		const anchors = await Promise.all(urls.map(styleReference));
		const agents = await figureAgents(vault);
		set({ agents });
		let current = withRequest(
			{
				...ledger,
				references: s.selected,
				caption: s.caption,
				method: s.method,
				target: target?.key ?? s.target,
			},
			proof ? "" : request,
		);
		await save(current, signal);
		let parent = proof ? version : base;
		let previous =
			parent && !proof ? await history?.preview(parent) : undefined;
		let repair: string | undefined;
		for (let attempt = 0; attempt < 2; attempt++) {
			signal.throwIfAborted();
			const result = await runFigureTurn(
				{
					vault,
					ledger: current,
					format: proof ? "pipeline" : s.format,
					request,
					proof: proof?.source,
					context,
					anchors,
					parent,
					previous,
					signal,
					repair,
					onStage: (stage) => set({ stage }),
					onPermission: (event) =>
						set((state) => ({ permissions: [...state.permissions, event] })),
					onPreview: (preview) => set({ preview }),
				},
				agents,
			).catch((error) => {
				if (!repair || signal.aborted) throw error;
				set({
					error: i18n.t("latexBuild:figure.keptCandidate", {
						message: errorText(error),
					}),
				});
				return null;
			});
			if (!result) break;
			const { version, preview } = result;
			current = recordVersion(current, version);
			await save(current, signal, preview);
			set({
				view: version.id,
				preview: undefined,
				request: proof ? s.request : "",
			});
			if (result.error) throw result.error;
			if (proof || passesReview(version) || !localFormat(version.format)) break;
			repair = JSON.stringify({
				issues: version.review?.issues,
				missing: version.missing,
				lostLabels: version.lostLabels,
				forgotten: version.forgotten,
				scores: version.review,
				drift: version.drift,
			});
			parent = version;
			previous = preview;
		}
	}

	return {
		store,
		connect,
		generate: () => perform("drawing", generate),
		proofread: (labels: string[]) =>
			perform("rendering", (ledger, signal) =>
				generate(ledger, signal, labels),
			),
		cancel: () => cancel?.abort(),
		reload: () => initialize(lifetime),
		preview: async (version: FigureVersion) => history?.preview(version),
		toggleRule: (id: number) =>
			perform("saving", async (ledger, signal) => {
				await save(
					{
						...ledger,
						requirements: ledger.requirements.map((r) =>
							r.id === id ? { ...r, active: !r.active } : r,
						),
					},
					signal,
				);
			}),
		chooseReferences: (keys: string[]) =>
			perform("saving", async (ledger, signal) => {
				await selectRefs(keys, signal);
				await save({ ...ledger, references: keys }, signal);
			}),
		restore: (id: string, approve = false) =>
			perform("saving", async (ledger, signal) => {
				const version = ledger.versions.find((v) => v.id === id);
				if (!version) return;
				await save(
					{
						...ledger,
						base: id,
						...(approve ? { best: id, authorChoice: id } : {}),
					},
					signal,
				);
				set({ view: id, format: version.format });
			}),
		async respond(option: string | null) {
			const permission = get().permissions[0];
			if (!permission) return;
			try {
				await respondPermission(permission.requestId, option);
				set((s) => ({
					permissions: s.permissions.filter(
						(p) => p.requestId !== permission.requestId,
					),
				}));
			} catch (error) {
				report(error);
			}
		},
		insert: (
			apply: (changes: TexChange[], signal: AbortSignal) => Promise<void>,
		) =>
			perform("inserting", async (_, signal) => {
				const s = get();
				const { version, target, context } = figureSelection(s);
				if (
					!history ||
					!version ||
					(!passesReview(version) && version.id !== s.ledger?.best)
				)
					return;
				const { index, manuscript } = await loadManuscript(root, activePath);
				const current = figureSelection({ ...s, manuscript });
				if (
					current.stale ||
					(s.target && !target) ||
					!context.caption.trim() ||
					current.target?.key !== target?.key
				)
					throw new Error(i18n.t("latexBuild:figure.targetChanged"));
				const asset = await history.publish(version);
				signal.throwIfAborted();
				await apply(
					figureTexChanges(index, target, context.caption, asset),
					signal,
				);
				await sync(signal);
				const inserted = get().manuscript?.targets.find(
					(t) => t.graphic?.path === asset,
				);
				if (inserted) {
					set({ target: inserted.key });
					if (s.ledger && inserted.key !== s.ledger.target)
						await save({ ...s.ledger, target: inserted.key }, signal);
				}
			}),
	};
}
