import { z } from "zod";
import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import {
	type AgentSessionStoreApi,
	agentSessionStore,
} from "@/lib/agent/agent-session-store";
import { listAgentSkills, listAgents } from "@/lib/agent/api";
import {
	canRecheck,
	isReviewReport,
	PAPER_REVIEW_SKILL,
	type ReviewDecision,
	type ReviewFinding,
	type ReviewLedger,
	reviewBlock,
	reviewLedger,
	reviewQuote,
} from "@/lib/agent/paper-review";
import {
	createSwarmConversation,
	swarmLaunchOptions,
} from "@/lib/agent/swarm-launch";
import { subscribeSwarmEvents, swarmStore } from "@/lib/agent/swarm-store";
import type { SwarmSnapshot } from "@/lib/agent/swarm-types";
import { basenameOf, matchesVault } from "@/lib/core/path";
import { waitForTerminal } from "@/lib/jobs/job-store";
import {
	enqueueTask,
	registerTaskHandler,
	reportTaskPhase,
	type TaskExecutorContext,
	TaskResultError,
} from "@/lib/jobs/tasks";
import { findLocalPdfPath } from "@/lib/paper/media";
import { errorMessage, notifyError } from "@/lib/platform/notify";
import { isTexPath } from "@/lib/tex/project";
import { vaultInstructions } from "@/lib/vault/instructions";
import { joinVaultPath, vaultRelativePath } from "@/lib/vault/path";
import { isPdfPath } from "@/lib/vault/path-kinds";
import { currentVaultSession } from "@/lib/vault/store";
import {
	applyReviewEdit,
	type ReviewLocation,
	readReviewAnchor,
	reviewSource,
	validateReviewInput,
} from "@/lib/workspace/agent/review-source";
import { openOrActivateSidebarTarget } from "@/lib/workspace/sidebar-tabs";
import { getActiveTab } from "@/lib/workspace/store";

type Options = {
	path?: string;
	focus?: string;
	agentId?: string | null;
	modelId?: string | null;
	session?: AgentSessionStoreApi;
	onOpen?: () => void;
};
type Draft = Options & {
	vault: string;
	controller: AbortController;
	busy: boolean;
	ready?: {
		source: Awaited<ReturnType<typeof reviewSource>>;
		agents: { id: string; name: string }[];
		coordinatorId: string;
		install: boolean;
		history: { id: string; title: string; at: string }[];
	};
};

export const paperReviewStore = createStore<{ draft: Draft | null }>(() => ({
	draft: null,
}));

export function cancelPaperReview() {
	paperReviewStore.getState().draft?.controller.abort();
	paperReviewStore.setState({ draft: null });
}

async function activeManuscript() {
	const tab = getActiveTab();
	if (tab?.kind === "paper") {
		return tab.sourcePdfKey?.startsWith("attachments/")
			? joinVaultPath(tab.path, tab.sourcePdfKey)
			: findLocalPdfPath(tab.path);
	}
	return tab?.texRoot ?? tab?.path;
}

async function prepareReview(
	vault: string,
	path: string,
	signal: AbortSignal,
	agentId?: string | null,
	modelId?: string | null,
) {
	const [source, registry, skills] = await Promise.all([
		reviewSource(vault, path, signal),
		listAgents(),
		listAgentSkills(vault),
	]);
	const launch = swarmLaunchOptions(registry, agentId, modelId);
	if (!launch) throw new Error(i18n.t("agent:swarm.errors.noAgent"));
	const install = !skills.some((s) => s.id === PAPER_REVIEW_SKILL);
	if (install) {
		const plan = await vaultInstructions(vault, "inspect");
		if (
			!plan.packages.some(
				(p) => p.id === PAPER_REVIEW_SKILL && p.status === "new",
			)
		)
			throw new Error(i18n.t("agent:paperReview.missingSkill"));
	}

	return { source, registry, launch, install };
}

const reviewInput = z.object({
	paths: z.array(z.string()).min(1),
	input: z.string(),
	agentId: z.string(),
	agentName: z.string(),
	modelId: z.string().nullable(),
	install: z.boolean(),
	focus: z.string(),
	goal: z.string(),
	sessionKey: z.string().optional(),
});
type ReviewInput = z.infer<typeof reviewInput>;
// Slash-command sessions belong to the originating window, never the job payload.
const sessions = new Map<string, AgentSessionStoreApi>();

function reviewRequest(
	source: Awaited<ReturnType<typeof reviewSource>>,
	launch: NonNullable<ReturnType<typeof swarmLaunchOptions>>,
	install: boolean,
	focus: string,
	input: string,
	audit: boolean,
) {
	validateReviewInput(input);
	return {
		paths: source.paths,
		input,
		install,
		focus,
		agentId: launch.coordinator.id,
		agentName: launch.coordinator.name,
		modelId: launch.options.coordinatorModelId,
		goal: [
			i18n.t("agent:paperReview.goal"),
			focus,
			audit && source.audit && `Citation Audit · ${source.audit}`,
			source.skipped && `Excluded empty sources: ${source.skipped}`,
		]
			.filter(Boolean)
			.join("\n"),
	};
}

export async function prepareCliReview(
	vault: string,
	path: string,
	focus: string,
	agentId?: string,
) {
	const session = currentVaultSession();
	if (!matchesVault(session.vaultPath, vault))
		throw new Error(i18n.t("agent:paperReview.sourceError"));
	const { source, launch, install } = await prepareReview(
		vault,
		path,
		session.signal,
		agentId,
	);
	session.signal.throwIfAborted();
	if (agentId && launch.coordinator.id !== agentId)
		throw new Error(i18n.t("agent:swarm.errors.noAgent"));
	return reviewRequest(
		source,
		launch,
		install,
		focus,
		source.input.trim(),
		false,
	);
}

export async function preparePaperReview(options: Options = {}) {
	const session = currentVaultSession();
	const vault = session.vaultPath;
	if (!vault) return notifyError(i18n.t("agent:paperReview.sourceError"));
	cancelPaperReview();
	const controller = new AbortController();
	const draft: Draft = { ...options, vault, controller, busy: false };
	paperReviewStore.setState({ draft });
	const dispose = session.onDispose(() => {
		if (paperReviewStore.getState().draft?.controller === controller)
			cancelPaperReview();
	});
	try {
		let path = options.path ?? (await activeManuscript());
		if (
			path &&
			!isPdfPath(path) &&
			!isTexPath(path) &&
			vaultRelativePath(vault, path)?.startsWith("papers/")
		) {
			path = await findLocalPdfPath(path);
		}
		if (!path) throw new Error(i18n.t("agent:paperReview.sourceError"));
		const state = swarmStore.getState();
		const [{ source, registry, launch, install }] = await Promise.all([
			prepareReview(
				vault,
				path,
				controller.signal,
				options.agentId,
				options.modelId,
			),
			state.hydrated ? undefined : state.hydrate(),
		]);
		const { swarms, swarmOrder } = swarmStore.getState();
		const history = swarmOrder
			.filter((id) => {
				const s = swarms[id];
				return (
					s?.skillIds?.includes(PAPER_REVIEW_SKILL) &&
					matchesVault(vault, s.vaultPath) &&
					s.sourcePaths?.[0] === source.paths[0]
				);
			})
			.map((id) => ({ id, title: swarms[id].title, at: swarms[id].updatedAt }));
		if (controller.signal.aborted || !session.isActive()) return;
		paperReviewStore.setState({
			draft: {
				...draft,
				ready: {
					source,
					agents: registry.agents
						.filter((a) => a.available)
						.map(({ id, name }) => ({ id, name })),
					coordinatorId: launch.coordinator.id,
					install,
					history,
				},
			},
		});
	} catch (err) {
		if (controller.signal.aborted) return;
		cancelPaperReview();
		notifyError(i18n.t("agent:paperReview.prepareFailed"), {
			description: errorMessage(err),
		});
	} finally {
		controller.signal.addEventListener("abort", dispose, { once: true });
		if (controller.signal.aborted) dispose();
	}
}

export function openReviewSwarm(swarmId: string) {
	swarmStore.getState().openSidePane(swarmId, "overview");
	void openOrActivateSidebarTarget({ kind: "swarm", swarmId });
}

export async function launchPaperReview(form: FormData) {
	const draft = paperReviewStore.getState().draft;
	if (!draft?.ready || draft.busy) return;
	const {
		vault,
		controller,
		ready: { source, install },
	} = draft;
	const session = currentVaultSession();
	if (!matchesVault(vault, session.vaultPath)) return cancelPaperReview();
	paperReviewStore.setState({ draft: { ...draft, busy: true } });
	try {
		const agentId = String(form.get("agent"));
		const launch = swarmLaunchOptions(
			await listAgents(),
			agentId,
			draft.agentId === agentId ? draft.modelId : undefined,
		);
		if (!launch || launch.coordinator.id !== agentId)
			throw new Error(i18n.t("agent:swarm.errors.noAgent"));
		const focus = [
			...form.getAll("focusArea"),
			String(form.get("focus") ?? "").trim(),
		]
			.filter(Boolean)
			.join(" · ");
		const input = String(form.get("input") ?? source.input).trim();
		const request: ReviewInput = reviewRequest(
			source,
			launch,
			install,
			focus,
			input,
			form.has("audit"),
		);
		controller.signal.throwIfAborted();
		session.signal.throwIfAborted();
		const key = draft.session ? crypto.randomUUID() : undefined;
		if (key && draft.session) {
			request.sessionKey = key;
			sessions.set(key, draft.session);
		}
		try {
			const job = await enqueueTask({
				kind: "paperReview",
				vaultPath: vault,
				path: source.paths[0],
				params: request,
			});
			if (key) {
				const release = () => sessions.delete(key);
				void waitForTerminal(job).then(release, release);
			}
		} catch (error) {
			if (key) sessions.delete(key);
			throw error;
		}
		if (controller.signal.aborted || !session.isActive()) return;
		draft.onOpen?.();
		cancelPaperReview();
	} catch (err) {
		if (controller.signal.aborted) return;
		paperReviewStore.setState({ draft: { ...draft, busy: false } });
		notifyError(i18n.t("agent:swarm.errors.startFailed"), {
			description: errorMessage(err),
		});
	}
}

export function registerPaperReviewTaskExecutor() {
	registerTaskHandler("paperReview", runPaperReview);
}

async function runPaperReview(ctx: TaskExecutorContext) {
	const { paths, input, install, focus, goal, agentId, modelId, sessionKey } =
		reviewInput.parse(ctx.params);
	const vault = ctx.vaultPath;
	const session = currentVaultSession();
	if (!matchesVault(vault, session.vaultPath))
		throw new Error(i18n.t("agent:paperReview.sourceError"));
	await reportTaskPhase(ctx, i18n.t("agent:paperReview.start"));
	const launch = swarmLaunchOptions(await listAgents(), agentId, modelId);
	if (
		!launch ||
		launch.coordinator.id !== agentId ||
		launch.options.coordinatorModelId !== modelId
	)
		throw new Error(i18n.t("agent:swarm.errors.noAgent"));
	const { options, coordinator } = launch;
	ctx.signal.throwIfAborted();
	session.signal.throwIfAborted();
	if (install) {
		const plan = await vaultInstructions(vault, "inspect");
		if (
			plan.packages.some(
				(p) => p.id === PAPER_REVIEW_SKILL && p.status === "new",
			)
		)
			await vaultInstructions(vault, "apply", plan, [PAPER_REVIEW_SKILL]);
		if (
			!(await listAgentSkills(vault)).some((s) => s.id === PAPER_REVIEW_SKILL)
		)
			throw new Error(i18n.t("agent:paperReview.missingSkill"));
	}
	const release = subscribeSwarmEvents();
	try {
		const title = `${i18n.t("agent:paperReview.title")} · ${basenameOf(paths[0])}`;
		ctx.signal.throwIfAborted();
		session.signal.throwIfAborted();
		const swarm = await swarmStore.getState().startSwarm({
			...options,
			goal,
			title,
			vaultPath: vault,
			// Only the selected provider receives manuscript text.
			allowedAgentIds: [agentId],
			defaultModels: options.coordinatorModelId
				? { [agentId]: options.coordinatorModelId }
				: {},
			permissionMode: "restricted",
			rolePresets: options.rolePresets.filter((role) => role.readOnly),
			skillIds: [PAPER_REVIEW_SKILL],
			sourcePaths: paths,
			isolatedInput: input,
			maxTurns: 24,
			turnTimeoutSecs: 900,
		});
		const store = (sessionKey && sessions.get(sessionKey)) || agentSessionStore;
		if (session.isActive() && !ctx.signal.aborted) {
			const chat = createSwarmConversation(
				vault,
				title,
				coordinator.id,
				coordinator.name,
				[
					{
						id: `swarm-goal:${swarm.swarmId}`,
						kind: "user",
						text: `/paper-review ${basenameOf(paths[0])} ${focus}`.trim(),
					},
				],
			);
			store.getState().upsertSession(chat, { activate: !!sessionKey });
			swarmStore.getState().bindSessionSwarm(chat.id, swarm.swarmId);
			openReviewSwarm(swarm.swarmId);
		}
		return await waitForFirstReview(swarm.swarmId, ctx);
	} finally {
		release();
	}
}

// The author can continue on the same board after the initial review job settles.
async function waitForFirstReview(id: string, ctx: TaskExecutorContext) {
	const { signal } = ctx;
	let readers = -1;
	const check = () => {
		signal.throwIfAborted();
		const swarm = swarmStore.getState().swarms[id];
		if (!swarm)
			throw new TaskResultError(i18n.t("agent:paperReview.missing"), {
				swarm_id: id,
			});
		const ledger = reviewLedger(swarm, true);
		if (ledger) {
			const { summary, reviews, findings } = ledger;
			return { result: { swarm_id: id, summary, reviews, findings } };
		}
		if (swarm.status !== "running") {
			throw new TaskResultError(i18n.t("agent:paperReview.missing"), {
				swarm_id: id,
				status: swarm.status,
			});
		}
		const reports = new Set(
			swarm.posts
				.filter(
					(p) =>
						isReviewReport(p) && p.from !== "coordinator" && p.from !== "user",
				)
				.map((p) => p.from),
		);
		if (readers !== reports.size) {
			readers = reports.size;
			void ctx
				.report({
					phase: i18n.t(
						readers >= 2
							? "agent:paperReview.synthesis"
							: "agent:paperReview.readers",
					),
					progress: 10 + Math.min(readers, 2) * 35,
				})
				.catch(() => {});
		}
	};
	try {
		return await new Promise<NonNullable<ReturnType<typeof check>>>(
			(resolve, reject) => {
				const update = () => {
					try {
						const result = check();
						if (!result) return;
						cleanup();
						resolve(result);
					} catch (error) {
						cleanup();
						reject(error);
					}
				};
				const unsubscribe = swarmStore.subscribe((state, prev) => {
					if (state.swarms[id] !== prev.swarms[id]) update();
				});
				const cleanup = () => {
					unsubscribe();
					signal.removeEventListener("abort", update);
				};
				signal.addEventListener("abort", update, { once: true });
				update();
				if (!signal.aborted) void swarmStore.getState().refreshSwarm(id);
			},
		);
	} finally {
		if (signal.aborted) await swarmStore.getState().interruptSwarm(id);
	}
}

function liveFinding(swarm: SwarmSnapshot, item: ReviewFinding) {
	const current = swarmStore.getState().swarms[swarm.swarmId];
	const live =
		current && reviewLedger(current)?.findings.find((f) => f.id === item.id);
	if (
		!live ||
		live.status !== item.status ||
		live.request !== item.request ||
		reviewQuote(live) !== reviewQuote(item) ||
		!matchesVault(currentVaultSession().vaultPath, current.vaultPath)
	)
		throw new Error(i18n.t("agent:paperReview.changed"));
	return { current, live };
}

export async function decideReview(
	swarm: SwarmSnapshot,
	item: ReviewFinding,
	decision: ReviewDecision,
	note?: string,
) {
	const { current, live } = liveFinding(swarm, item);
	if (decision === "applied") await applyReviewEdit(current, live);
	await swarmStore
		.getState()
		.sendMessage(
			current.swarmId,
			reviewBlock({ kind: "authorResponse", id: item.id, decision, note }),
			"user",
		);
}

// Send exactly the passage the author can see. Never forward local notes,
// adjacent unredacted source or the author's other outstanding findings.
export async function recheckReview(
	swarm: SwarmSnapshot,
	item: ReviewFinding,
	selected?: string,
) {
	const { current, live } = liveFinding(swarm, item);
	if (!canRecheck(live) || current.status !== "waiting")
		throw new Error(i18n.t("agent:paperReview.changed"));
	const passage = (selected ?? reviewQuote(live)).trim();
	if (passage.length < 6 || passage.length > 2400)
		throw new Error(i18n.t("agent:paperReview.passageHint"));
	const anchor = await readReviewAnchor(current, { ...live, passage });
	if (selected && !anchor.exact && !anchor.page)
		throw new Error(i18n.t("agent:paperReview.changed"));
	const request = reviewBlock({
		kind: "recheck",
		request: crypto.randomUUID(),
		items: [
			{
				id: live.id,
				source: live.source,
				issue: live.issue,
				check: live.check,
				passage: anchor.doc.slice(anchor.from, anchor.to),
			},
		],
	});
	if (request.length > 19000)
		throw new Error(i18n.t("agent:paperReview.tooLong"));
	liveFinding(swarm, item);
	await swarmStore
		.getState()
		.sendMessage(current.swarmId, request, "coordinator");
}

/** The list, detail and exported ledger must agree about stale verdicts. */
export function reviewStatus(
	finding: ReviewFinding,
	location: ReviewLocation | null | undefined,
	running: boolean,
) {
	const t = i18n.getFixedT(null, "agent");
	const { status } = finding;
	if (status === "resolved") {
		if (location === undefined) return t("paperReview.locating");
		if (!location || location.stale) return t("paperReview.outdated");
	}
	if (status === "reviewing" && !running) return t("paperReview.checkFailed");
	if (status === "accepted") return t("paperReview.toEdit");
	return t(`paperReview.${status}`);
}

export function reviewPosition(loc: ReviewLocation | null | undefined) {
	const t = i18n.getFixedT(null, "agent");
	if (loc === undefined) return t("paperReview.locating");
	if (!loc) return t("paperReview.unknown");
	return loc.page
		? t("paperReview.page", { page: loc.page })
		: t("paperReview.line", { line: loc.line });
}

export function reviewLedgerText(
	swarm: SwarmSnapshot,
	ledger: ReviewLedger,
	locations: Record<string, ReviewLocation | null>,
) {
	const t = i18n.getFixedT(null, "agent");
	const findings = ledger.findings.map((f) => {
		const loc = locations[f.id];
		const status = reviewStatus(f, loc, swarm.status === "running");
		const path =
			swarm.sourcePaths?.[
				f.source.startsWith("P") ? 0 : Number(f.source.slice(1)) - 1
			];
		const where = reviewPosition(loc);
		return [
			`## ${f.id} · ${t(`paperReview.${f.severity}`)} · ${status}`,
			`${path ?? f.source} · ${where}`,
			`**${t("paperReview.original")}**\n> ${f.quote.replaceAll("\n", "\n> ")}`,
			...(reviewQuote(f) !== f.quote
				? [
						`**${t("paperReview.revision")}**\n> ${reviewQuote(f).replaceAll("\n", "\n> ")}`,
					]
				: []),
			f.issue,
			f.impact,
			`${t("paperReview.action")} · ${f.action}`,
			`${t("paperReview.check")} · ${f.check}`,
			f.note && `${t("paperReview.note")} · ${f.note}`,
			loc && !loc.stale && f.reason && `${status} · ${f.reason}`,
		]
			.filter(Boolean)
			.join("\n\n");
	});
	return [
		`# ${t("paperReview.simulation")} · ${swarm.title}`,
		ledger.summary,
		`${t("paperReview.readers")} · ${ledger.reviews.map((id) => `#${id}`).join(" · ")}`,
		...findings,
		...ledger.filtered.map(
			(row) => `- ${t(`paperReview.${row.reason}`)} · ${row.detail}`,
		),
	].join("\n\n");
}
