import { createStore } from "zustand/vanilla";
import i18n from "@/i18n";
import {
	type AgentSessionStoreApi,
	agentSessionStore,
} from "@/lib/agent/agent-session-store";
import { listAgentSkills, listAgents } from "@/lib/agent/api";
import {
	canRecheck,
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
import { swarmStore } from "@/lib/agent/swarm-store";
import type { SwarmSnapshot } from "@/lib/agent/swarm-types";
import { basenameOf, matchesVault } from "@/lib/core/path";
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
		const [source, registry, skills] = await Promise.all([
			reviewSource(vault, path, controller.signal),
			listAgents(),
			listAgentSkills(vault),
			state.hydrated ? undefined : state.hydrate(),
		]);
		const launch = swarmLaunchOptions(
			registry,
			options.agentId,
			options.modelId,
		);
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
		const { options, coordinator } = launch;
		const focus = [
			...form.getAll("focusArea"),
			String(form.get("focus") ?? "").trim(),
		]
			.filter(Boolean)
			.join(" · ");
		const input = String(form.get("input") ?? source.input).trim();
		validateReviewInput(input);
		controller.signal.throwIfAborted();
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
		const goal = [
			i18n.t("agent:paperReview.goal"),
			focus,
			form.has("audit") && source.audit && `Citation Audit · ${source.audit}`,
			source.skipped && `Excluded empty sources: ${source.skipped}`,
		]
			.filter(Boolean)
			.join("\n");
		const title = `${i18n.t("agent:paperReview.title")} · ${basenameOf(source.paths[0])}`;
		controller.signal.throwIfAborted();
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
			sourcePaths: source.paths,
			isolatedInput: input,
			maxTurns: 24,
			turnTimeoutSecs: 900,
		});
		if (!session.isActive() || controller.signal.aborted) return;
		const store = draft.session ?? agentSessionStore;
		const chat = createSwarmConversation(
			vault,
			title,
			coordinator.id,
			coordinator.name,
			[
				{
					id: `swarm-goal:${swarm.swarmId}`,
					kind: "user",
					text: `/paper-review ${basenameOf(source.paths[0])} ${focus}`.trim(),
				},
			],
		);
		store.getState().upsertSession(chat, { activate: !!draft.session });
		swarmStore.getState().bindSessionSwarm(chat.id, swarm.swarmId);
		draft.onOpen?.();
		cancelPaperReview();
		openReviewSwarm(swarm.swarmId);
	} catch (err) {
		if (controller.signal.aborted) return;
		paperReviewStore.setState({ draft: { ...draft, busy: false } });
		notifyError(i18n.t("agent:swarm.errors.startFailed"), {
			description: errorMessage(err),
		});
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
