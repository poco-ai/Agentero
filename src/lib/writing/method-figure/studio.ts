import { createStore } from "zustand/vanilla";
import type {
	WritingImageCredential,
	WritingImageModel,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { type PermissionRequest, respondPermission } from "@/lib/agent/api";
import { pickComposerImageFiles } from "@/lib/agent/prompt-image";
import { errorText } from "@/lib/core/error";
import { basenameOf, dirnameOf, matchesVault } from "@/lib/core/path";
import { mapLimit } from "@/lib/core/utils";
import { createLinkedAbortController } from "@/lib/lifecycle/scope";
import { notifyError } from "@/lib/platform/notify";
import {
	subscribeTexBuffers,
	subscribeTexProjectChanges,
} from "@/lib/tex/project-index";
import { readVaultBytes } from "@/lib/vault/fs";
import { joinVaultPath } from "@/lib/vault/path";
import { currentVaultSession } from "@/lib/vault/store";
import { safeProjectRel } from "@/lib/writing/history";
import {
	directBrief,
	drawBitmap,
	imageCredential,
	importBitmap,
	siliconFlow,
} from "./bitmap";
import { figureDraft, openFigureHistory } from "./history";
import {
	type FigureFormat,
	type FigureVersion,
	type Ledger,
	localFormat,
	passesReview,
	type Region,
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
import { regionRequest } from "./selection";
import {
	type FigureStage,
	figureAgents,
	planBitmap,
	renderExternalImage,
	reviewBitmap,
	runFigureTurn,
} from "./swarm";

type Stage = FigureStage | "waiting" | "loading" | "saving" | "inserting";
type State = {
	model: WritingImageModel | "external";
	credential: WritingImageCredential;
	autoReview: boolean;
	plan: boolean;
	fresh: boolean;
	regions: Region[];
	reviewError?: string;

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

function editModel(version?: FigureVersion) {
	if (version?.model === "external" || version?.format === "external")
		return "external";
	return version?.model === "qwenEdit" ? "qwenEdit" : "senseNova";
}
export function figureSelection(s: State) {
	const version = s.ledger?.versions.find((v) => v.id === s.view);
	const base = s.ledger?.versions.find((v) => v.id === s.ledger?.base);
	const target =
		s.target === undefined
			? s.manuscript?.suggested
			: s.manuscript?.targets.find((t) => t.key === s.target && t.graphic);
	const context = {
		method: s.method ?? s.manuscript?.method ?? "",
		caption: target?.caption ?? s.caption,
	};
	const canAddCaption =
		!target &&
		version?.format === "image" &&
		version.context === contextKey({ ...context, caption: "" });
	const key = contextKey(context);
	const verified = version?.verifiedContext === key && version.context !== key;
	const missingTarget = !!s.target && !target;
	const stale =
		missingTarget ||
		(!!version && !verified && !canAddCaption && version.context !== key);
	// Rechecking the prose does not resolve a failed visual review.
	const approved =
		!!version &&
		!stale &&
		((s.ledger?.best === version.id && s.ledger.authorChoice === version.id) ||
			passesReview(version));
	return {
		version,
		approved,
		base,
		target,
		context,
		stale,
		canAddCaption,
		verified,
		missingTarget,
	};
}

export function createFigureStudio(vault: string, root: string) {
	let activePath = root;
	const store = createStore<State>(() => ({
		caption: "",
		request: "",
		format: "image",
		model: "senseNova",
		credential: "missing",
		autoReview: true,
		plan: true,
		fresh: false,
		regions: [],
		refs: [],
		selected: [],
		previews: {},
		permissions: [],
	}));
	const { getState: get, setState: set } = store;
	const drafts = figureDraft(root);
	function resume(version?: FigureVersion) {
		const draft = version && drafts.read(version.id);
		return {
			format:
				draft || version?.format === "external"
					? ("image" as const)
					: (version?.format ?? "image"),
			model: draft?.model ?? editModel(version),
			regions: draft?.regions ?? [],
			request: draft?.request ?? "",
		};
	}
	let history: Awaited<ReturnType<typeof openFigureHistory>> | undefined;
	let lifetime: AbortSignal;
	let cancel: AbortController | undefined;
	let revision = 0;
	let poolRevision = 0;
	let prepared: { key: string; brief: string } | undefined;
	function report(error: unknown) {
		const message = errorText(error);
		set({ error: message });
		notifyError(message, { description: basenameOf(dirnameOf(root)) });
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
		signal.throwIfAborted();
		const next = Object.fromEntries(
			Object.entries(previews).filter(([id]) => keys.includes(id)),
		);
		for (const [key, url] of loaded) if (url) next[key] = url;
		set({ previews: next, selected: keys });
	}
	async function initialize(signal: AbortSignal) {
		set({ stage: "loading", error: undefined });
		try {
			const [session, agents, credential] = await Promise.all([
				openFigureHistory(vault, root),
				figureAgents(vault).catch(() => undefined),
				imageCredential().catch(() => "missing" as const),
				sync(signal),
			]);
			if (signal.aborted) return;
			history = session;
			const ledger = session.initial;
			const view = ledger.base ?? undefined;
			const shown = ledger.versions.find((v) => v.id === view);
			set({
				ledger,
				view,
				agents,
				method: ledger.method,
				caption: ledger.caption ?? "",
				target: ledger.target,
				...resume(shown),
				credential,
				autoReview: !!agents,
				plan: !!agents,
				fresh: false,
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
			await selectRefs(ledger.references ?? [], signal);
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
		// Only committed gestures enter the store. Do not serialize the live
		// pointer path, rendered images, manuscript, or any credentials.
		const unsubscribe = store.subscribe((s, prior) => {
			if (
				!s.view ||
				s.stage === "loading" ||
				s.fresh ||
				s.format !== "image" ||
				s.model === "moss"
			)
				return;
			if (
				prior.view === s.view &&
				prior.request === s.request &&
				prior.regions === s.regions &&
				prior.model === s.model
			)
				return;
			drafts.save(s.view, {
				model: s.model,
				regions: s.regions,
				request: s.request,
			});
		});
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
			unsubscribe();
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
			if (!lifetime.aborted && cancel === linked.controller)
				set({ stage: undefined, permissions: [], preview: undefined });
			linked.dispose();
			if (cancel === linked.controller) cancel = undefined;
		}
	}

	async function save(ledger: Ledger, signal: AbortSignal, preview?: string) {
		if (!history) throw new Error(i18n.t("latexBuild:figure.conflict"));
		await history.save(ledger, signal, preview);
		if (!lifetime.aborted) set({ ledger });
	}

	async function review(
		ledger: Ledger,
		version: FigureVersion,
		preview: string,
		signal: AbortSignal,
	) {
		const { context, stale } = figureSelection(get());
		if (stale) throw new Error(i18n.t("latexBuild:figure.targetChanged"));
		set({ stage: "reviewing", reviewError: undefined });
		const agents = await figureAgents(vault);
		signal.throwIfAborted();
		const checked = await reviewBitmap(
			{ vault, ledger, context, signal },
			version,
			preview,
			agents,
		);
		signal.throwIfAborted();
		if (contextKey(figureSelection(get()).context) !== contextKey(context))
			throw new Error(i18n.t("latexBuild:figure.targetChanged"));
		checked.context = contextKey(context);
		delete checked.verifiedContext;
		checked.requirements = ledger.requirements
			.filter((r) => r.active)
			.map((r) => r.id);
		const versions = ledger.versions.map((v) =>
			v.id === checked.id ? checked : v,
		);
		const promote = passesReview(checked);
		await save(
			{
				...ledger,
				versions,
				...(promote ? { best: version.id, base: version.id } : {}),
			},
			signal,
		);
	}

	async function saveImage(
		ledger: Ledger,
		signal: AbortSignal,
		preview: string,
		request: string,
		generated: boolean,
		s: State,
		brief?: string,
	) {
		const { context, version: parent, target } = figureSelection(s);
		const version: FigureVersion = {
			id: crypto.randomUUID(),
			parent: generated ? (parent?.id ?? null) : null,
			format: "image",
			model: generated ? s.model : undefined,
			brief,
			regions: generated ? s.regions : [],
			source: request || context.caption || i18n.t("latexBuild:figure.draft"),
			request: generated ? s.request.trim() : request,
			context: contextKey(context),
			requirements: ledger.requirements
				.filter((r) => r.active)
				.map((r) => r.id),
			references:
				generated &&
				(!parent || s.fresh) &&
				(s.model !== "moss" || (s.plan && s.agents))
					? s.selected
					: [],
			forgotten: [],
			missing: [],
			review: null,
			drift: false,
		};
		const current = {
			...recordVersion(ledger, version),
			base: version.id,
			target: target?.key ?? s.target,
			caption: s.caption,
			method: s.method,
		};
		await save(current, signal, preview);
		if (parent && generated && !s.fresh) drafts.save(parent.id);
		if (lifetime.aborted) return;
		set({
			view: version.id,
			fresh: false,
			format: "image",
			model: s.model === "moss" ? "senseNova" : s.model,
			request: generated ? "" : s.request,
			regions: [],
			reviewError: undefined,
		});
		if (generated && s.autoReview && !signal.aborted) {
			try {
				await review(current, version, preview, signal);
			} catch (error) {
				if (!signal.aborted) set({ reviewError: errorText(error) });
			}
		}
	}

	async function loadImage(
		ledger: Ledger,
		signal: AbortSignal,
		from: File | "project" | "picker",
	) {
		const s = get();
		const { target } = figureSelection(s);
		let file: Blob | undefined;
		if (from === "project") {
			const rel = target?.graphic?.path.replace(/^\.\//, "");
			if (
				!rel ||
				safeProjectRel(rel) !== rel ||
				/[:\\]/.test(rel) ||
				!/[.](?:png|jpe?g|webp)$/i.test(rel)
			)
				throw new Error(i18n.t("latexBuild:figure.invalidRender"));
			const data = await readVaultBytes(joinVaultPath(dirnameOf(root), rel));
			file = new Blob([data], {
				type: /[.]png$/i.test(rel)
					? "image/png"
					: /[.]webp$/i.test(rel)
						? "image/webp"
						: "image/jpeg",
			});
		} else
			file =
				from === "picker"
					? (
							await pickComposerImageFiles({
								remainingSlots: 1,
								extensions: ["png", "jpg", "jpeg", "webp"],
								title: i18n.t("latexBuild:figure.upload"),
							})
						)?.[0]
					: from;
		if (!file) return;
		const preview = await importBitmap(file);
		signal.throwIfAborted();
		await saveImage(
			ledger,
			signal,
			preview,
			i18n.t("latexBuild:figure.original"),
			false,
			s,
		);
	}
	async function generate(
		ledger: Ledger,
		signal: AbortSignal,
		labels?: string[],
	) {
		await sync(signal);
		signal.throwIfAborted();
		const s = get();
		const { context, target, version, stale } = figureSelection(s);
		const proof =
			labels && version?.plan
				? pipelineLabels(version.plan, labels)
				: undefined;
		if (labels && stale)
			throw new Error(i18n.t("latexBuild:figure.targetChanged"));
		if (labels && !proof?.changes.length) return;
		const image = !proof && s.format === "image";
		const request = proof
			? proof.changes.join("\n")
			: image
				? regionRequest(s.regions, s.request)
				: s.request.trim();
		if (
			(s.target && !target) ||
			(!image && (!context.method.trim() || !context.caption.trim()))
		)
			throw new Error(i18n.t("latexBuild:figure.targetChanged"));
		if (
			image &&
			((!!version && !s.fresh && !request.trim()) ||
				((!version || s.fresh) && !context.method.trim() && !request.trim()) ||
				s.regions.some((r) => !r.note.trim() && !s.request.trim()))
		)
			return;
		const urls =
			proof ||
			(image &&
				((version && !s.fresh) ||
					(s.model === "moss" && !(s.plan && s.agents))))
				? []
				: s.selected.map((key) => s.previews[key]);
		if (urls.some((url) => !url))
			throw new Error(i18n.t("latexBuild:figure.missingRef"));
		const anchors = await Promise.all(urls.map(styleReference));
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
		let parent = version;
		let previous =
			parent && !proof && !(image && s.fresh)
				? await history?.preview(parent)
				: undefined;
		const onPermission = (event: PermissionRequest) =>
			set((state) => ({ permissions: [...state.permissions, event] }));
		if (image) {
			if ((parent && !previous && !s.fresh) || (s.regions.length && !previous))
				throw new Error(i18n.t("latexBuild:figure.conflict"));
			// The host has one typed result channel. Queue across editor windows
			// before planning to avoid paying for an unusable second plan.
			const draw = async () => {
				signal.throwIfAborted();
				let brief: string | undefined;
				if (!previous) {
					if (s.plan && s.agents) {
						const key = JSON.stringify([
							contextKey(context),
							current.requirements,
							s.selected,
							s.request,
							s.agents.artist.id,
							s.agents.artist.modelId,
						]);
						if (prepared?.key === key) brief = prepared.brief;
						else {
							set({ stage: "planning" });
							brief = await planBitmap(
								{
									vault,
									signal,
									context,
									ledger: current,
									request: s.request.trim(),
									anchors,
								},
								s.agents,
							);
							prepared = { key, brief };
						}
					} else brief = directBrief(context, current);
					signal.throwIfAborted();
				}
				set({ stage: "drawing" });
				const preview = await drawBitmap(
					{
						brief,
						previous,
						context,
						anchors: s.plan && s.agents ? [] : anchors,
						ledger: current,
						request: s.request.trim(),
						regions: s.regions,
						signal,
					},
					async (input) =>
						s.model === "external"
							? renderExternalImage(
									{ vault, signal, onPermission },
									input,
									await figureAgents(vault),
								)
							: siliconFlow(vault, { ...input, model: s.model }, signal),
				);

				prepared = undefined;
				return { preview, brief };
			};
			set({ stage: "waiting" });
			const { preview, brief } =
				navigator.locks && s.model !== "external"
					? await navigator.locks.request(
							"agentero:writing-image",
							{ signal },
							draw,
						)
					: await draw();
			signal.throwIfAborted();
			await saveImage(current, signal, preview, request, true, s, brief);
			return;
		}
		const agents = await figureAgents(vault);
		set({ agents });
		await save(current, signal);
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
					onPermission,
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
				regions: [],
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
		// Opening a different section in this project must not dispose a paid turn.
		follow(path: string) {
			if (activePath === path) return;
			activePath = path;
			if (lifetime && !lifetime.aborted)
				void sync(lifetime).catch((error) => {
					if (!lifetime.aborted) report(error);
				});
		},
		generate: () => perform("drawing", generate),
		review: () =>
			perform("reviewing", async (ledger, signal) => {
				const { version } = figureSelection(get());
				if (version && history)
					await review(ledger, version, await history.preview(version), signal);
			}),
		loadImage: (from: File | "project" | "picker") =>
			perform("saving", (ledger, signal) => loadImage(ledger, signal, from)),
		async connected() {
			// Another project may have connected after this panel was opened.
			const credential = await imageCredential().catch(
				() => "missing" as const,
			);
			if (lifetime.aborted) return false;
			set({ credential });
			return credential !== "missing";
		},
		async credential(key: string, remember: boolean) {
			try {
				const credential = await imageCredential(key, remember);
				set({ credential, error: undefined });
				return true;
			} catch (error) {
				report(error);
				return false;
			}
		},
		followManuscript() {
			set({ method: undefined });
			if (get().ledger?.method !== undefined)
				void perform("saving", (ledger, signal) =>
					save({ ...ledger, method: undefined }, signal),
				);
		},
		verifyContext: () =>
			perform("saving", async (ledger, signal) => {
				const s = get();
				const { version, context, target, missingTarget } = figureSelection(s);
				if (!version || missingTarget || !context.caption.trim()) return;
				const { manuscript } = await loadManuscript(root, activePath);
				signal.throwIfAborted();
				const latest = figureSelection({ ...s, manuscript });
				const verifiedContext = contextKey(context);
				if (
					latest.missingTarget ||
					latest.target?.key !== target?.key ||
					latest.target?.graphic?.path !== target?.graphic?.path ||
					contextKey(latest.context) !== verifiedContext
				) {
					set({ manuscript });
					throw new Error(i18n.t("latexBuild:figure.targetChanged"));
				}
				// The human checked the same pixels against updated prose. Keep the
				// original critique, version number and designated best intact.
				await save(
					{
						...ledger,
						method: s.method,
						caption: s.caption,
						target: target?.key ?? s.target,
						versions: ledger.versions.map((v) =>
							v.id === version.id ? { ...v, verifiedContext } : v,
						),
					},
					signal,
				);
			}),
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
		hasDraft: (id: string) => !!drafts.read(id),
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
				set({
					view: id,
					fresh: false,
					...(get().view === id && !get().fresh ? {} : resume(version)),
					reviewError: undefined,
				});
			}),
		retry: () =>
			perform("saving", async (ledger, signal) => {
				const { version } = figureSelection(get());
				if (
					!version?.parent ||
					!version.regions?.length ||
					get().regions.length
				)
					return;
				const parent = ledger.versions.find((v) => v.id === version.parent);
				if (!parent) return;
				await save({ ...ledger, base: parent.id }, signal);
				signal.throwIfAborted();
				// A return to the parent must not overwrite work left on that branch.
				const draft = drafts.read(parent.id);
				set({
					view: parent.id,
					format: "image",
					fresh: false,
					regions: draft?.regions ?? version.regions,
					request: draft?.request ?? version.request,
					model: draft?.model ?? editModel(version),
					reviewError: undefined,
				});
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
			confirmedId?: string,
		) =>
			perform("inserting", async (_, signal) => {
				const s = get();
				const { version, target, context, verified, approved, stale } =
					figureSelection(s);
				if (
					!history ||
					!version ||
					stale ||
					(!approved && version.id !== confirmedId)
				)
					return;
				const { index, manuscript } = await loadManuscript(root, activePath);
				signal.throwIfAborted();
				const current = figureSelection({ ...s, manuscript });
				if (
					current.stale ||
					!context.caption.trim() ||
					contextKey(current.context) !== contextKey(context) ||
					current.target?.key !== target?.key ||
					current.target?.graphic?.path !== target?.graphic?.path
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
					if (
						s.ledger &&
						(inserted.key !== s.ledger.target || s.ledger.caption !== s.caption)
					) {
						// The author can add the initial caption after creating the bitmap.
						// Bind the inserted revision to the escaped caption actually in TeX.
						const bind = !target && version.format === "image";
						const versions = bind
							? s.ledger.versions.map((v) =>
									v.id === version.id
										? {
												...v,
												[verified ? "verifiedContext" : "context"]: contextKey({
													...context,
													caption: inserted.caption,
												}),
											}
										: v,
								)
							: s.ledger.versions;
						await save(
							{
								...s.ledger,
								target: inserted.key,
								caption: s.caption,
								versions,
							},
							signal,
						);
					}
				}
			}),
	};
}
