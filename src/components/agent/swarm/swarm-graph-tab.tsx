import { Button } from "@/components/ui/button";
import { isPaperReview, reviewPostText } from "@/lib/agent/paper-review";
/**
 * Graph tab of the right-side Swarm panel (modeled after Antigravity's
 * Swarm Graph):
 * - Direct pointer-draggable timeline scrubber (`|◀ < ▶ >`, click/drag track,
 *   `● Live` snap, step readout `7 of 12 · #7 at 0:26 (+42m 41s)`)
 * - `Hive | Mentions` segmented switch, `Even pacing` / `Real time` selector,
 *   and `1×` / `2×` / `4×` speed toggle
 * - Strict temporal fidelity: members that did not yet exist at the scrubbed
 *   timestamp are NOT rendered
 * - Zero `<foreignObject>` inside scaled SVG (macOS WKWebView safe): logos are
 *   rendered in a pixel-exact `%`-positioned HTML overlay inside a 1:1
 *   `aspect-square` container so icons never drift or overflow hex boundaries
 * - Top-right canvas zoom controls (`−`, `+`, `Reset`), partial-progress
 *   Coordinator hex border, curved Bézier message arcs, and bottom legend
 * - Scrollable Scrubbed Post Card directly beneath the legend showing the
 *   full Markdown message for the active timeline step
 */

import {
	ArrowRight,
	ChevronLeft,
	ChevronRight,
	Maximize2,
	Minus,
	Pause,
	Play,
	Plus,
	SkipBack,
} from "lucide-react";
import {
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import { MessageResponse } from "@/components/agent/message";
import {
	formatElapsedDuration,
	isWorkerTaskDone,
	SWARM_MARKDOWN_SAFE_CLASS,
	SwarmHiveIcon,
	SwarmSemanticTagBadge,
} from "@/components/agent/swarm/swarm-primitives";
import { attachWheelStepListener } from "@/components/shared/range-slider";
import type { SwarmGraphMode } from "@/lib/agent/swarm-store";
import {
	extractPostHeadline,
	isSwarmMemberActive,
	parsePostSemanticTag,
	type SwarmMemberSnapshot,
	type SwarmPost,
	type SwarmSnapshot,
} from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";

const VIEWBOX_SIZE = 420;
const CENTER_X = VIEWBOX_SIZE / 2;
const CENTER_Y = VIEWBOX_SIZE / 2;
const HEX_RADIUS = 62;
const HEX_HEIGHT = HEX_RADIUS * Math.sqrt(3);
const HEX_GAP = 10;
const HEX_DIST = HEX_HEIGHT + HEX_GAP;

const SQRT3_OVER_2 = Math.sqrt(3) / 2;
const ZOOM_MIN = 0.75;
const ZOOM_MAX = 1.75;
const ZOOM_STEP = 0.2;

/** Neighbor center offsets for a flat-topped honeycomb (clockwise from top). */
const NEIGHBOR_DIRECTIONS: ReadonlyArray<{ dx: number; dy: number }> = [
	{ dx: 0, dy: -HEX_DIST }, // 0: Top
	{ dx: HEX_DIST * SQRT3_OVER_2, dy: -HEX_DIST / 2 }, // 1: Top-Right
	{ dx: HEX_DIST * SQRT3_OVER_2, dy: HEX_DIST / 2 }, // 2: Bottom-Right
	{ dx: 0, dy: HEX_DIST }, // 3: Bottom
	{ dx: -HEX_DIST * SQRT3_OVER_2, dy: HEX_DIST / 2 }, // 4: Bottom-Left
	{ dx: -HEX_DIST * SQRT3_OVER_2, dy: -HEX_DIST / 2 }, // 5: Top-Left
];

/** Balanced honeycomb slot indices for 1..6 outer cells. */
const SLOT_LAYOUTS: Record<number, readonly number[]> = {
	1: [0],
	2: [2, 4],
	3: [0, 2, 4],
	4: [1, 2, 4, 5],
	5: [0, 1, 2, 4, 5],
	6: [0, 1, 2, 3, 4, 5],
};

function flatTopHexPoints(cx: number, cy: number, radius: number): string {
	const pts: string[] = [];
	for (let i = 0; i < 6; i += 1) {
		const angle = (Math.PI / 3) * i;
		const x = cx + radius * Math.cos(angle);
		const y = cy + radius * Math.sin(angle);
		pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
	}
	return pts.join(" ");
}

/** Wide/CJK-aware label truncation so text stays strictly inside SVG hex cells. */
function truncateSvgLabel(value: string, maxUnits: number): string {
	const clean = value.trim();
	let units = 0;
	let cutIndex = 0;
	for (const ch of clean) {
		const cp = ch.codePointAt(0) ?? 0;
		const weight = cp > 0x2e7f ? 1.75 : 1;
		if (units + weight > maxUnits) {
			return `${clean.slice(0, Math.max(1, cutIndex)).trimEnd()}…`;
		}
		units += weight;
		cutIndex += ch.length;
	}
	return clean;
}

function formatClockTime(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "";
	try {
		return new Intl.DateTimeFormat(undefined, {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		}).format(new Date(ms));
	} catch {
		return "";
	}
}

type CellTone = "sent" | "done" | "waiting" | "failing" | "neutral";
type PlaybackPacing = "even" | "realtime";

type HiveCell = {
	id: string;
	cx: number;
	cy: number;
	isCoordinator: boolean;
	title: string;
	members: SwarmMemberSnapshot[];
	primaryMemberName: string | null;
	doneCount: number;
	totalCount: number;
	tone: CellTone;
};

type ConnectorEdge = {
	id: string;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	d: string;
	kind: "sent" | "waiting";
};

type MentionNode = {
	name: string;
	member: SwarmMemberSnapshot;
	x: number;
	y: number;
	tone: CellTone;
};

type MentionEdge = {
	id: string;
	from: string;
	to: string;
	count: number;
	active: boolean;
	bidirectional: boolean;
};

function strokeClassesForTone(tone: CellTone): {
	strokeClass: string;
	strokeWidth: number;
	dashed: boolean;
} {
	switch (tone) {
		case "sent":
			return {
				strokeClass: "stroke-foreground/75",
				strokeWidth: 2.1,
				dashed: false,
			};
		case "done":
			return { strokeClass: "stroke-success", strokeWidth: 1.9, dashed: false };
		case "waiting":
			return { strokeClass: "stroke-warning", strokeWidth: 1.8, dashed: true };
		case "failing":
			return {
				strokeClass: "stroke-destructive",
				strokeWidth: 2,
				dashed: false,
			};
		default:
			return {
				strokeClass: "stroke-foreground/20",
				strokeWidth: 1.4,
				dashed: false,
			};
	}
}

function buildCurvedEdge(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	padStart: number,
	padEnd: number,
	curveBend: number,
): { x1: number; y1: number; x2: number; y2: number; d: string } | null {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len = Math.hypot(dx, dy);
	if (len <= padStart + padEnd + 4) return null;
	const ux = dx / len;
	const uy = dy / len;
	const nx = -uy;
	const ny = ux;
	const sx = x1 + ux * padStart;
	const sy = y1 + uy * padStart;
	const ex = x2 - ux * padEnd;
	const ey = y2 - uy * padEnd;
	const mx = (sx + ex) / 2 + nx * curveBend;
	const my = (sy + ey) / 2 + ny * curveBend;
	return {
		x1: sx,
		y1: sy,
		x2: ex,
		y2: ey,
		d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
	};
}

function buildMentionCurvePath(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	curveOffset: number,
): { d: string; labelX: number; labelY: number } {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len = Math.hypot(dx, dy) || 1;
	const ux = dx / len;
	const uy = dy / len;
	const nx = -uy;
	const ny = ux;
	const startPad = 27;
	const endPad = 30;
	const sx = x1 + ux * startPad;
	const sy = y1 + uy * startPad;
	const ex = x2 - ux * endPad;
	const ey = y2 - uy * endPad;
	const mx = (sx + ex) / 2 + nx * curveOffset;
	const my = (sy + ey) / 2 + ny * curveOffset;
	const labelX = 0.25 * sx + 0.5 * mx + 0.25 * ex;
	const labelY = 0.25 * sy + 0.5 * my + 0.25 * ey;
	return {
		d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
		labelX,
		labelY,
	};
}

export type SwarmGraphTabProps = {
	swarm: SwarmSnapshot;
	onSelectMember: (memberName: string) => void;
	onOpenSource?: (ref: string) => void;
	className?: string;
};

export const SwarmGraphTab = memo(function SwarmGraphTab({
	swarm,
	onSelectMember,
	onOpenSource,
	className,
}: SwarmGraphTabProps) {
	const { t } = useTranslation("agent");
	const markerUid = useId().replace(/:/g, "");
	const sentArrowId = `swarm-arrow-sent-${markerUid}`;
	const waitArrowId = `swarm-arrow-wait-${markerUid}`;
	const mutedArrowId = `swarm-arrow-muted-${markerUid}`;

	const trackRef = useRef<HTMLDivElement>(null);
	const [mode, setMode] = useState<SwarmGraphMode>("hive");
	const [isLive, setIsLive] = useState(true);
	const [scrubStep, setScrubStep] = useState<number>(swarm.posts.length);
	const [draggingScrub, setDraggingScrub] = useState(false);
	const [playing, setPlaying] = useState(false);
	const [pacing, setPacing] = useState<PlaybackPacing>("even");
	const [speed, setSpeed] = useState<1 | 2 | 4>(1);
	const [zoom, setZoom] = useState<number>(1);

	const totalPosts = swarm.posts.length;

	// Reset playback & zoom state when switching to a different swarm.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset per swarm id
	useEffect(() => {
		setIsLive(true);
		setPlaying(false);
		setZoom(1);
		setScrubStep(swarm.posts.length);
	}, [swarm.swarmId]);

	const effectiveStep = isLive
		? totalPosts
		: Math.min(Math.max(1, scrubStep), Math.max(1, totalPosts));
	const clampedStep = totalPosts === 0 ? 0 : effectiveStep;

	// Auto-advance playback (supports Even pacing or Real-time proportional pacing).
	useEffect(() => {
		if (!playing || totalPosts <= 1) return;
		if (clampedStep >= totalPosts) {
			setPlaying(false);
			setIsLive(true);
			return;
		}
		let delayMs = Math.round(1200 / speed);
		if (pacing === "realtime") {
			const curIso = swarm.posts[clampedStep - 1]?.createdAt;
			const nextIso = swarm.posts[clampedStep]?.createdAt;
			const curMs = curIso ? Date.parse(curIso) : Number.NaN;
			const nextMs = nextIso ? Date.parse(nextIso) : Number.NaN;
			if (Number.isFinite(curMs) && Number.isFinite(nextMs)) {
				const rawDelta = Math.max(0, nextMs - curMs);
				delayMs = Math.min(
					3200,
					Math.max(280, Math.round(rawDelta / (speed * 4))),
				);
			}
		}
		const timer = window.setTimeout(() => {
			const next = clampedStep + 1;
			setScrubStep(next);
			if (next >= totalPosts) {
				setPlaying(false);
				setIsLive(true);
			}
		}, delayMs);
		return () => window.clearTimeout(timer);
	}, [clampedStep, pacing, playing, speed, swarm.posts, totalPosts]);

	const visiblePosts = useMemo(
		() => (clampedStep > 0 ? swarm.posts.slice(0, clampedStep) : []),
		[clampedStep, swarm.posts],
	);

	const activePost: SwarmPost | null =
		clampedStep > 0 ? (swarm.posts[clampedStep - 1] ?? null) : null;

	const swarmStartIso = swarm.posts[0]?.createdAt || swarm.createdAt;
	const durationLabel = useMemo(() => {
		if (swarm.posts.length === 0) return "0s";
		const lastIso =
			swarm.posts[swarm.posts.length - 1]?.createdAt || swarm.updatedAt;
		return formatElapsedDuration(swarmStartIso, lastIso);
	}, [swarm.posts, swarm.updatedAt, swarmStartIso]);

	const activePostElapsed = useMemo(() => {
		if (!activePost) return "0s";
		return formatElapsedDuration(swarmStartIso, activePost.createdAt);
	}, [activePost, swarmStartIso]);

	const activePostClock = useMemo(
		() => (activePost ? formatClockTime(activePost.createdAt) : ""),
		[activePost],
	);

	// Evaluate per-member state strictly for members that already exist at `clampedStep`.
	const graphSnapshot = useMemo(() => {
		const coordinator = swarm.members.find((m) => m.isCoordinator) ?? null;
		const allWorkers = swarm.members.filter((m) => !m.isCoordinator);

		const seenMembers = new Set<string>();
		if (coordinator) seenMembers.add(coordinator.name);
		const lastIncomingFrom = new Map<
			string,
			{ from: string; postId: number }
		>();
		const lastOutgoingId = new Map<string, number>();

		for (const post of visiblePosts) {
			seenMembers.add(post.from);
			lastOutgoingId.set(post.from, post.id);
			for (const recipient of post.to) {
				if (recipient === "all") {
					// Only deliver broadcasts to members already present at this step.
					for (const name of seenMembers) {
						if (name !== post.from && name !== coordinator?.name) {
							lastIncomingFrom.set(name, { from: post.from, postId: post.id });
						}
					}
				} else {
					seenMembers.add(recipient);
					lastIncomingFrom.set(recipient, { from: post.from, postId: post.id });
				}
			}
		}

		// Temporal fidelity: at an earlier scrubbed step, do NOT show workers
		// that had not been spawned / seen yet.
		const workers = isLive
			? allWorkers
			: allWorkers.filter((w) => seenMembers.has(w.name));

		const memberDone = new Map<string, boolean>();
		const memberTone = new Map<string, CellTone>();
		const memberWaitingOn = new Map<string, string>();
		let workersDone = 0;

		for (const worker of workers) {
			const done = isWorkerTaskDone(
				worker,
				visiblePosts,
				isLive ? swarm.status : undefined,
			);
			memberDone.set(worker.name, done);
			if (done) workersDone += 1;

			let failedAtStep = isLive && worker.status === "failing";
			for (let i = visiblePosts.length - 1; i >= 0; i -= 1) {
				const p = visiblePosts[i];
				if (p.from !== worker.name) continue;
				const { tag } = parsePostSemanticTag(p.content);
				if (tag === "FAIL") failedAtStep = true;
				break;
			}

			const incoming = lastIncomingFrom.get(worker.name);
			const lastOut = lastOutgoingId.get(worker.name) ?? 0;
			const pendingReply = Boolean(incoming && incoming.postId > lastOut);
			const liveWorking = isLive && isSwarmMemberActive(worker.status);

			let tone: CellTone = "neutral";
			if (activePost?.from === worker.name) {
				tone = "sent";
			} else if (failedAtStep) {
				tone = "failing";
			} else if (done) {
				tone = "done";
			} else if (pendingReply || liveWorking) {
				tone = "waiting";
				if (incoming?.from && incoming.from !== worker.name) {
					memberWaitingOn.set(worker.name, incoming.from);
				} else if (coordinator) {
					memberWaitingOn.set(worker.name, coordinator.name);
				}
			}
			memberTone.set(worker.name, tone);
		}

		// Coordinator tone
		let coordinatorTone: CellTone = "neutral";
		if (coordinator) {
			const allWorkersDone =
				(workers.length > 0 && workersDone === workers.length) ||
				(isLive && swarm.status === "done");
			if (activePost?.from === coordinator.name) {
				coordinatorTone = "sent";
			} else if (isLive && coordinator.status === "failing") {
				coordinatorTone = "failing";
			} else if (allWorkersDone) {
				coordinatorTone = "done";
			} else if (
				(isLive && isSwarmMemberActive(coordinator.status)) ||
				memberWaitingOn.size > 0
			) {
				coordinatorTone = "waiting";
			}
			memberTone.set(coordinator.name, coordinatorTone);
		}

		// Build Hive cells (center + up to 6 outer honeycomb cells from existing workers)
		const cells: HiveCell[] = [];
		const memberToCellId = new Map<string, string>();

		const centerId = "cell-coordinator";
		cells.push({
			id: centerId,
			cx: CENTER_X,
			cy: CENTER_Y,
			isCoordinator: true,
			title: t("swarm.members.coordinator"),
			members: coordinator ? [coordinator] : [],
			primaryMemberName: coordinator?.name ?? null,
			doneCount: workersDone,
			totalCount: workers.length,
			tone: coordinatorTone,
		});
		if (coordinator) {
			memberToCellId.set(coordinator.name, centerId);
		}

		const buckets: SwarmMemberSnapshot[][] = [];
		if (workers.length <= 6) {
			for (const w of workers) buckets.push([w]);
		} else {
			for (let i = 0; i < 5; i += 1) {
				buckets.push([workers[i]]);
			}
			buckets.push(workers.slice(5));
		}

		const slotOrder = SLOT_LAYOUTS[buckets.length] ?? [];
		for (let i = 0; i < buckets.length; i += 1) {
			const group = buckets[i];
			const slotIndex = slotOrder[i] ?? i % 6;
			const dir = NEIGHBOR_DIRECTIONS[slotIndex];
			const cx = CENTER_X + dir.dx;
			const cy = CENTER_Y + dir.dy;
			const cellId = `cell-w-${i}`;

			let groupDone = 0;
			let hasSent = false;
			let hasFailing = false;
			let hasWaiting = false;

			for (const member of group) {
				memberToCellId.set(member.name, cellId);
				if (memberDone.get(member.name)) groupDone += 1;
				const mt = memberTone.get(member.name) ?? "neutral";
				if (mt === "sent") hasSent = true;
				if (mt === "failing") hasFailing = true;
				if (mt === "waiting") hasWaiting = true;
			}

			let cellTone: CellTone = "neutral";
			if (hasSent) cellTone = "sent";
			else if (hasFailing) cellTone = "failing";
			else if (groupDone === group.length && group.length > 0)
				cellTone = "done";
			else if (hasWaiting) cellTone = "waiting";

			const single = group.length === 1 ? group[0] : null;
			const title = single
				? single.roleName?.trim() ||
					extractPostHeadline(single.brief).headline ||
					single.name
				: `+${group.length}`;

			cells.push({
				id: cellId,
				cx,
				cy,
				isCoordinator: false,
				title,
				members: group,
				primaryMemberName: group[0]?.name ?? null,
				doneCount: groupDone,
				totalCount: group.length,
				tone: cellTone,
			});
		}

		// Compute Hive curved connectors (active message + waiting-on)
		const cellById = new Map<string, HiveCell>();
		for (const cell of cells) cellById.set(cell.id, cell);

		const hiveEdges: ConnectorEdge[] = [];
		const addedPairs = new Set<string>();

		if (activePost) {
			const fromId = memberToCellId.get(activePost.from);
			const fromCell = fromId ? cellById.get(fromId) : undefined;
			const targets = activePost.to.includes("all")
				? workers.map((w) => w.name)
				: activePost.to;
			if (fromCell) {
				for (const targetName of targets) {
					const toId = memberToCellId.get(targetName);
					if (!toId || toId === fromId) continue;
					const toCell = cellById.get(toId);
					if (!toCell) continue;
					const pairKey = `sent:${fromId}->${toId}`;
					if (addedPairs.has(pairKey)) continue;
					addedPairs.add(pairKey);
					const seg = buildCurvedEdge(
						fromCell.cx,
						fromCell.cy,
						toCell.cx,
						toCell.cy,
						HEX_RADIUS * 0.76,
						HEX_RADIUS * 0.84,
						12,
					);
					if (seg) {
						hiveEdges.push({ id: pairKey, ...seg, kind: "sent" });
					}
				}
			}
		}

		for (const [workerName, sourceName] of memberWaitingOn.entries()) {
			const fromId = memberToCellId.get(sourceName);
			const toId = memberToCellId.get(workerName);
			if (!fromId || !toId || fromId === toId) continue;
			if (addedPairs.has(`sent:${fromId}->${toId}`)) continue;
			const pairKey = `wait:${fromId}->${toId}`;
			if (addedPairs.has(pairKey)) continue;
			addedPairs.add(pairKey);
			const fromCell = cellById.get(fromId);
			const toCell = cellById.get(toId);
			if (!fromCell || !toCell) continue;
			const seg = buildCurvedEdge(
				fromCell.cx,
				fromCell.cy,
				toCell.cx,
				toCell.cy,
				HEX_RADIUS * 0.78,
				HEX_RADIUS * 0.86,
				0,
			);
			if (seg) {
				hiveEdges.push({ id: pairKey, ...seg, kind: "waiting" });
			}
		}

		// Build Mentions radial graph strictly from members present at this step
		const orderedMembers = coordinator ? [coordinator, ...workers] : workers;
		const mentionNodes: MentionNode[] = orderedMembers.map((member, index) => {
			const count = orderedMembers.length;
			if (count === 1) {
				return {
					name: member.name,
					member,
					x: CENTER_X,
					y: CENTER_Y,
					tone: memberTone.get(member.name) ?? "neutral",
				};
			}
			const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
			const ringRadius = count <= 3 ? 118 : 134;
			return {
				name: member.name,
				member,
				x: CENTER_X + ringRadius * Math.cos(angle),
				y: CENTER_Y + ringRadius * Math.sin(angle),
				tone: memberTone.get(member.name) ?? "neutral",
			};
		});

		const nodeSet = new Set(mentionNodes.map((n) => n.name));
		const edgeCounts = new Map<string, number>();
		const activeEdgeKeys = new Set<string>();

		for (const post of visiblePosts) {
			if (!nodeSet.has(post.from)) continue;
			const targets = post.to.includes("all")
				? workers.map((w) => w.name)
				: post.to;
			for (const recipient of targets) {
				if (!nodeSet.has(recipient) || recipient === post.from) continue;
				const key = `${post.from}->${recipient}`;
				edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
				if (activePost && post.id === activePost.id) {
					activeEdgeKeys.add(key);
				}
			}
		}

		const mentionEdges: MentionEdge[] = [];
		for (const [key, count] of edgeCounts.entries()) {
			const [from, to] = key.split("->");
			mentionEdges.push({
				id: key,
				from,
				to,
				count,
				active: activeEdgeKeys.has(key),
				bidirectional: edgeCounts.has(`${to}->${from}`),
			});
		}

		return {
			cells,
			hiveEdges,
			mentionNodes,
			mentionEdges,
			workersDone,
			totalWorkers: workers.length,
		};
	}, [activePost, isLive, swarm.members, swarm.status, t, visiblePosts]);

	const nodeByName = useMemo(() => {
		const map = new Map<string, MentionNode>();
		for (const node of graphSnapshot.mentionNodes) {
			map.set(node.name, node);
		}
		return map;
	}, [graphSnapshot.mentionNodes]);

	const activePostParsed = useMemo(() => {
		if (!activePost) return null;
		const content = isPaperReview(swarm)
			? reviewPostText(activePost)
			: activePost.content;
		const parsed = parsePostSemanticTag(content);
		return {
			post: activePost,
			tag: parsed.tag,
			body: parsed.body || content,
		};
	}, [activePost, swarm]);

	const memberSet = useMemo(
		() => new Set(swarm.members.map((m) => m.name)),
		[swarm.members],
	);

	const handleScrub = useCallback(
		(nextStep: number) => {
			if (totalPosts === 0) return;
			const bounded = Math.min(totalPosts, Math.max(1, nextStep));
			setPlaying(false);
			setScrubStep(bounded);
			setIsLive(bounded >= totalPosts);
		},
		[totalPosts],
	);

	const stepFromClientX = useCallback(
		(clientX: number): number => {
			const el = trackRef.current;
			if (!el || totalPosts <= 1) return Math.max(1, totalPosts);
			const rect = el.getBoundingClientRect();
			if (rect.width <= 0) return Math.max(1, totalPosts);
			const ratio = Math.min(
				1,
				Math.max(0, (clientX - rect.left) / rect.width),
			);
			return 1 + Math.round(ratio * (totalPosts - 1));
		},
		[totalPosts],
	);

	const handleTrackPointerDown = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			if (totalPosts <= 1 || e.button !== 0) return;
			e.preventDefault();
			e.currentTarget.setPointerCapture(e.pointerId);
			setDraggingScrub(true);
			handleScrub(stepFromClientX(e.clientX));
		},
		[handleScrub, stepFromClientX, totalPosts],
	);

	const handleTrackPointerMove = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			if (
				!draggingScrub ||
				!e.currentTarget.hasPointerCapture(e.pointerId) ||
				totalPosts <= 1
			) {
				return;
			}
			handleScrub(stepFromClientX(e.clientX));
		},
		[draggingScrub, handleScrub, stepFromClientX, totalPosts],
	);

	const handleTrackPointerUp = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			if (e.currentTarget.hasPointerCapture(e.pointerId)) {
				e.currentTarget.releasePointerCapture(e.pointerId);
			}
			setDraggingScrub(false);
		},
		[],
	);

	const handleTrackKeyDown = useCallback(
		(e: ReactKeyboardEvent<HTMLDivElement>) => {
			if (totalPosts <= 1) return;
			if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
				e.preventDefault();
				handleScrub(clampedStep - 1);
			} else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
				e.preventDefault();
				handleScrub(clampedStep + 1);
			} else if (e.key === "Home") {
				e.preventDefault();
				handleScrub(1);
			} else if (e.key === "End") {
				e.preventDefault();
				handleScrub(totalPosts);
			}
		},
		[clampedStep, handleScrub, totalPosts],
	);

	const canScrub = totalPosts > 1;
	const scrubWheelRef = useRef({ clampedStep, totalPosts, handleScrub });
	scrubWheelRef.current = { clampedStep, totalPosts, handleScrub };

	useEffect(() => {
		const el = trackRef.current;
		if (!el || !canScrub) return;

		return attachWheelStepListener(el, (direction) => {
			const latest = scrubWheelRef.current;
			const next = Math.min(
				latest.totalPosts,
				Math.max(1, latest.clampedStep + direction),
			);
			if (next === latest.clampedStep) return;
			latest.clampedStep = next;
			latest.handleScrub(next);
		});
	}, [canScrub]);

	const handleReset = () => {
		if (totalPosts === 0) return;
		setPlaying(false);
		setIsLive(false);
		setScrubStep(1);
	};

	const handleStepBack = () => {
		if (totalPosts === 0) return;
		handleScrub(clampedStep - 1);
	};

	const handleStepForward = () => {
		if (totalPosts === 0) return;
		handleScrub(clampedStep + 1);
	};

	const handleTogglePlay = () => {
		if (totalPosts <= 1) return;
		if (playing) {
			setPlaying(false);
			return;
		}
		if (isLive || clampedStep >= totalPosts) {
			setIsLive(false);
			setScrubStep(1);
		}
		setPlaying(true);
	};

	const handleSnapLive = () => {
		setPlaying(false);
		setIsLive(true);
		setScrubStep(totalPosts);
	};

	const cycleSpeed = () => {
		setSpeed((prev) => (prev === 1 ? 2 : prev === 2 ? 4 : 1));
	};

	const progressPct =
		totalPosts <= 1
			? 100
			: Math.round(((Math.max(1, clampedStep) - 1) / (totalPosts - 1)) * 100);

	return (
		<div
			className={cn(
				"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
				className,
			)}
		>
			{/* Draggable Timeline Scrubber & Playback Controls */}
			<div className="shrink-0 space-y-2 border-b border-foreground/[0.06] px-3.5 py-2.5 min-w-0">
				{/* Row 1: Transport + Pointer-Draggable Timeline + Live Snap */}
				<div className="flex min-w-0 items-center gap-1.5">
					<div className="flex shrink-0 items-center gap-0.5">
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={totalPosts <= 1 || (!isLive && clampedStep <= 1)}
							aria-label={t("swarm.graph.reset")}
							onClick={handleReset}
							className="apple-press flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							<SkipBack className="size-3.5" aria-hidden />
						</Button>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={totalPosts <= 1 || (!isLive && clampedStep <= 1)}
							aria-label={t("swarm.graph.stepBack")}
							onClick={handleStepBack}
							className="apple-press flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							<ChevronLeft className="size-3.5" aria-hidden />
						</Button>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={totalPosts <= 1}
							aria-label={
								playing ? t("swarm.graph.pause") : t("swarm.graph.play")
							}
							onClick={handleTogglePlay}
							className="apple-press flex size-7 items-center justify-center rounded-lg bg-foreground/[0.08] text-foreground outline-none hover:bg-foreground/[0.13] focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							{playing ? (
								<Pause className="size-3.5 fill-current" aria-hidden />
							) : (
								<Play
									className="size-3.5 translate-x-[0.5px] fill-current"
									aria-hidden
								/>
							)}
						</Button>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={totalPosts <= 1 || clampedStep >= totalPosts}
							aria-label={t("swarm.graph.stepForward")}
							onClick={handleStepForward}
							className="apple-press flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							<ChevronRight className="size-3.5" aria-hidden />
						</Button>
					</div>

					{/* Direct Pointer-Draggable Timeline Scrubber */}
					<div
						ref={trackRef}
						role="slider"
						tabIndex={totalPosts > 1 ? 0 : -1}
						aria-label={t("swarm.graph.postsOver", {
							count: totalPosts,
							duration: durationLabel,
						})}
						aria-valuemin={totalPosts > 0 ? 1 : 0}
						aria-valuemax={totalPosts}
						aria-valuenow={clampedStep}
						aria-disabled={totalPosts <= 1}
						onPointerDown={handleTrackPointerDown}
						onPointerMove={handleTrackPointerMove}
						onPointerUp={handleTrackPointerUp}
						onPointerCancel={handleTrackPointerUp}
						onKeyDown={handleTrackKeyDown}
						className={cn(
							"group/scrub relative flex h-7 min-w-0 flex-1 touch-none select-none items-center rounded-lg px-2 outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
							totalPosts > 1
								? "cursor-ew-resize hover:bg-foreground/[0.04]"
								: "cursor-default opacity-60",
							draggingScrub && "bg-foreground/[0.05] ring-1 ring-foreground/20",
						)}
					>
						<div
							className={cn(
								"pointer-events-none relative h-1 w-full rounded-full bg-foreground/[0.14] transition-colors duration-(--motion-duration-fast) ease-(--motion-ease-out) group-hover/scrub:bg-foreground/[0.20]",
								draggingScrub && "bg-foreground/[0.20]",
							)}
						>
							<div
								className="h-full rounded-full bg-foreground/85"
								style={{ width: `${progressPct}%` }}
							/>
							<span
								aria-hidden
								className={cn(
									"absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-card shadow-raised ring-[0.5px] ring-(--hairline-ring) transition-[transform,box-shadow] duration-(--motion-duration-micro) ease-(--motion-ease-out) group-hover/scrub:shadow-overlay group-hover/scrub:ring-foreground/[0.18] dark:bg-foreground motion-reduce:transition-none",
									draggingScrub &&
										"scale-[0.94] shadow-overlay ring-foreground/[0.18]",
								)}
								style={{ left: `${progressPct}%` }}
							/>
						</div>
					</div>

					{/* Live Snap Pill */}
					<Button
						variant="ghost"
						size="xs"
						type="button"
						onClick={handleSnapLive}
						className={cn(
							"apple-press inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-caption font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
							isLive
								? "bg-success/12 text-foreground"
								: "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
						)}
					>
						<span
							aria-hidden
							className={cn(
								"size-1.5 rounded-full",
								isLive ? "bg-success" : "bg-muted-foreground/50",
							)}
						/>
						<span>{t("swarm.live")}</span>
					</Button>
				</div>

				{/* Row 2: Step Counter / Timestamp + Hive/Mentions Segmented Control */}
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
					<span className="min-w-0 truncate text-caption tabular-nums text-muted-foreground">
						{activePost ? (
							<>
								<span className="font-semibold text-foreground">
									{clampedStep}
								</span>{" "}
								{activePostClock
									? t("swarm.graph.stepSummary", {
											total: totalPosts,
											postId: activePost.id,
											clock: activePostClock,
											elapsed: activePostElapsed,
										})
									: t("swarm.graph.stepSummaryShort", {
											total: totalPosts,
											postId: activePost.id,
										})}
							</>
						) : (
							t("swarm.graph.postsOver", {
								count: totalPosts,
								duration: durationLabel,
							})
						)}
					</span>

					<div
						role="tablist"
						className="inline-flex shrink-0 items-center rounded-lg bg-foreground/[0.055] p-0.5 ring-1 ring-inset ring-foreground/[0.07]"
					>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							role="tab"
							aria-selected={mode === "hive"}
							onClick={() => setMode("hive")}
							className={cn(
								"apple-press rounded-md px-2 py-0.5 text-caption font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
								mode === "hive"
									? "bg-background text-foreground shadow-xs dark:bg-card"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{t("swarm.graph.hive")}
						</Button>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							role="tab"
							aria-selected={mode === "mentions"}
							onClick={() => setMode("mentions")}
							className={cn(
								"apple-press rounded-md px-2 py-0.5 text-caption font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
								mode === "mentions"
									? "bg-background text-foreground shadow-xs dark:bg-card"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{t("swarm.graph.mentions")}
						</Button>
					</div>
				</div>

				{/* Row 3: Pacing & Speed */}
				<div className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
					<Button
						variant="ghost"
						size="xs"
						type="button"
						onClick={() =>
							setPacing((p) => (p === "even" ? "realtime" : "even"))
						}
						className="apple-press inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-caption text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
					>
						{pacing === "even"
							? t("swarm.graph.evenPacing")
							: t("swarm.graph.realTimePacing")}
					</Button>
					<Button
						variant="ghost"
						size="xs"
						type="button"
						onClick={cycleSpeed}
						className="apple-press inline-flex h-5 shrink-0 items-center rounded-md px-1.5 font-mono text-caption font-medium tabular-nums text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
					>
						{speed}×
					</Button>
				</div>
			</div>

			{/* Scrollable Body: Zoomable Graph Stage + Legend + Scrubbed Post Card */}
			<div className="agentero-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain">
				{/* Graph Stage with Top-Right Zoom Controls (ZERO foreignObject!) */}
				<div className="relative flex shrink-0 flex-col items-center justify-center overflow-hidden px-3 pt-2 pb-2">
					{/* Floating Zoom Controls */}
					<div className="absolute top-2 right-3 z-10 flex items-center gap-0.5 rounded-lg bg-sidebar/80 p-0.5 backdrop-blur-xs">
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={zoom <= ZOOM_MIN}
							aria-label={t("swarm.graph.zoomOut")}
							onClick={() =>
								setZoom((z) =>
									Math.max(ZOOM_MIN, Number((z - ZOOM_STEP).toFixed(2))),
								)
							}
							className="apple-press flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							<Minus className="size-3.5" aria-hidden />
						</Button>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={zoom >= ZOOM_MAX}
							aria-label={t("swarm.graph.zoomIn")}
							onClick={() =>
								setZoom((z) =>
									Math.min(ZOOM_MAX, Number((z + ZOOM_STEP).toFixed(2))),
								)
							}
							className="apple-press flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							<Plus className="size-3.5" aria-hidden />
						</Button>
						<Button
							variant="ghost"
							size="xs"
							type="button"
							disabled={zoom === 1}
							aria-label={t("swarm.graph.resetZoom")}
							onClick={() => setZoom(1)}
							className="apple-press flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							<Maximize2 className="size-3" aria-hidden />
						</Button>
					</div>

					{/* 1:1 Aspect-Square Stage: Pure SVG + Exact %-Positioned HTML Logo Overlay */}
					<div className="w-full max-w-[340px] min-w-0 overflow-hidden">
						<div
							className="relative aspect-square w-full origin-center transition-transform duration-150 ease-out motion-reduce:transition-none"
							style={zoom !== 1 ? { transform: `scale(${zoom})` } : undefined}
						>
							{/* Layer 1: Pure SVG Geometry & Text (no foreignObject) */}
							<svg
								viewBox={`0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`}
								className="absolute inset-0 block h-full w-full select-none"
								role="img"
								aria-label={
									mode === "hive"
										? t("swarm.graph.hive")
										: t("swarm.graph.mentions")
								}
							>
								<defs>
									<marker
										id={sentArrowId}
										viewBox="0 0 10 10"
										refX="8"
										refY="5"
										markerWidth="6"
										markerHeight="6"
										orient="auto-start-reverse"
									>
										<path
											d="M 1 2 L 8 5 L 1 8 z"
											className="fill-foreground/80"
										/>
									</marker>
									<marker
										id={waitArrowId}
										viewBox="0 0 10 10"
										refX="8"
										refY="5"
										markerWidth="6"
										markerHeight="6"
										orient="auto-start-reverse"
									>
										<path d="M 1 2 L 8 5 L 1 8 z" className="fill-warning" />
									</marker>
									<marker
										id={mutedArrowId}
										viewBox="0 0 10 10"
										refX="8"
										refY="5"
										markerWidth="5"
										markerHeight="5"
										orient="auto-start-reverse"
									>
										<path
											d="M 1 2 L 8 5 L 1 8 z"
											className="fill-muted-foreground/45"
										/>
									</marker>
								</defs>

								{mode === "hive" ? (
									<>
										{graphSnapshot.cells.map((cell) => {
											const style = strokeClassesForTone(cell.tone);
											const targetMemberName = cell.primaryMemberName;
											const primaryMember = cell.members[0];
											const points = flatTopHexPoints(
												cell.cx,
												cell.cy,
												HEX_RADIUS,
											);
											const showPartialProgress =
												cell.isCoordinator &&
												cell.totalCount > 0 &&
												cell.doneCount > 0 &&
												cell.doneCount < cell.totalCount;
											const progressArcPct = showPartialProgress
												? Math.round((cell.doneCount / cell.totalCount) * 100)
												: 0;

											const hexContent = (
												<>
													<polygon
														points={points}
														strokeLinejoin="round"
														strokeWidth={
															showPartialProgress ? 1.5 : style.strokeWidth
														}
														strokeDasharray={
															!showPartialProgress && style.dashed
																? "5 3.5"
																: undefined
														}
														className={cn(
															"fill-background/85 transition-colors duration-150 motion-reduce:transition-none dark:fill-card/75",
															targetMemberName &&
																"group-hover:fill-background group-focus-visible:fill-background dark:group-hover:fill-card",
															showPartialProgress
																? "stroke-foreground/20"
																: style.strokeClass,
														)}
													/>
													{showPartialProgress ? (
														<polygon
															points={points}
															fill="none"
															strokeLinejoin="round"
															strokeLinecap="round"
															strokeWidth={2}
															pathLength={100}
															strokeDasharray={`${progressArcPct} ${100 - progressArcPct}`}
															className="pointer-events-none stroke-success"
														/>
													) : null}

													{cell.isCoordinator ? (
														<>
															<text
																x={cell.cx}
																y={cell.cy + 18}
																textAnchor="middle"
																className="pointer-events-none fill-foreground text-[11.5px] font-semibold"
															>
																{truncateSvgLabel(cell.title, 14)}
															</text>
															<text
																x={cell.cx}
																y={cell.cy + 33}
																textAnchor="middle"
																className="pointer-events-none fill-muted-foreground text-[10px]"
															>
																{cell.totalCount > 0
																	? t("swarm.graph.doneRatio", {
																			done: cell.doneCount,
																			total: cell.totalCount,
																		})
																	: t("swarm.live")}
															</text>
														</>
													) : cell.members.length === 1 && primaryMember ? (
														<>
															<text
																x={cell.cx}
																y={cell.cy - 28}
																textAnchor="middle"
																className="pointer-events-none fill-foreground text-[10.5px] font-semibold"
															>
																{truncateSvgLabel(cell.title, 13)}
															</text>
															<text
																x={cell.cx}
																y={cell.cy - 14}
																textAnchor="middle"
																className="pointer-events-none fill-muted-foreground text-[9.5px]"
															>
																{`${cell.doneCount}/${cell.totalCount}`}
															</text>
															<text
																x={cell.cx}
																y={cell.cy + 36}
																textAnchor="middle"
																className="pointer-events-none fill-muted-foreground font-mono text-[9.5px]"
															>
																{truncateSvgLabel(primaryMember.name, 13)}
															</text>
														</>
													) : (
														<>
															<text
																x={cell.cx}
																y={cell.cy - 28}
																textAnchor="middle"
																className="pointer-events-none fill-foreground text-[10.5px] font-semibold"
															>
																{cell.title}
															</text>
															<text
																x={cell.cx}
																y={cell.cy - 14}
																textAnchor="middle"
																className="pointer-events-none fill-muted-foreground text-[9.5px]"
															>
																{`${cell.doneCount}/${cell.totalCount}`}
															</text>
															<text
																x={cell.cx}
																y={cell.cy + 36}
																textAnchor="middle"
																className="pointer-events-none fill-muted-foreground font-mono text-[9px]"
															>
																{truncateSvgLabel(
																	cell.members
																		.slice(0, 2)
																		.map((m) => m.name)
																		.join(" · "),
																	14,
																)}
															</text>
														</>
													)}
												</>
											);

											if (!targetMemberName) {
												return <g key={cell.id}>{hexContent}</g>;
											}

											return (
												<a
													key={cell.id}
													href={`#swarm-member-${targetMemberName}`}
													aria-label={
														cell.isCoordinator
															? t("swarm.members.coordinator")
															: `@${targetMemberName}`
													}
													onClick={(e) => {
														e.preventDefault();
														onSelectMember(targetMemberName);
													}}
													className="group cursor-pointer outline-none"
												>
													{hexContent}
												</a>
											);
										})}

										{/* Directed Curved Message / Waiting Connectors */}
										<g className="pointer-events-none">
											{graphSnapshot.hiveEdges.map((edge) => (
												<path
													key={edge.id}
													d={edge.d}
													fill="none"
													strokeWidth={edge.kind === "sent" ? 2.1 : 1.7}
													strokeDasharray={
														edge.kind === "waiting" ? "4 3" : undefined
													}
													markerEnd={
														edge.kind === "sent"
															? `url(#${sentArrowId})`
															: `url(#${waitArrowId})`
													}
													className={
														edge.kind === "sent"
															? "stroke-foreground/75"
															: "stroke-warning"
													}
												/>
											))}
										</g>
									</>
								) : (
									/* MENTIONS MODE: Radial directed node-link graph */
									<>
										<g className="pointer-events-none">
											{graphSnapshot.mentionEdges.map((edge) => {
												const fromNode = nodeByName.get(edge.from);
												const toNode = nodeByName.get(edge.to);
												if (!fromNode || !toNode) return null;
												const curveOffset = edge.bidirectional ? 26 : 12;
												const { d, labelX, labelY } = buildMentionCurvePath(
													fromNode.x,
													fromNode.y,
													toNode.x,
													toNode.y,
													curveOffset,
												);
												const width = Math.min(3.2, 1.25 + edge.count * 0.35);

												return (
													<g key={edge.id}>
														<path
															d={d}
															fill="none"
															strokeWidth={
																edge.active ? Math.max(2.3, width) : width
															}
															markerEnd={
																edge.active
																	? `url(#${sentArrowId})`
																	: `url(#${mutedArrowId})`
															}
															className={
																edge.active
																	? "stroke-foreground/75"
																	: "stroke-foreground/20"
															}
														/>
														{edge.count > 1 || edge.active ? (
															<g>
																<circle
																	cx={labelX}
																	cy={labelY}
																	r={8.5}
																	className={
																		edge.active
																			? "fill-primary"
																			: "fill-sidebar stroke-foreground/15"
																	}
																	strokeWidth={1}
																/>
																<text
																	x={labelX}
																	y={labelY + 3.2}
																	textAnchor="middle"
																	className={
																		edge.active
																			? "fill-primary-foreground font-mono text-[9px] font-semibold"
																			: "fill-muted-foreground font-mono text-[9px]"
																	}
																>
																	{edge.count}
																</text>
															</g>
														) : null}
													</g>
												);
											})}
										</g>

										{graphSnapshot.mentionNodes.map((node) => {
											const style = strokeClassesForTone(node.tone);
											return (
												<a
													key={node.name}
													href={`#swarm-member-${node.name}`}
													aria-label={`@${node.name}`}
													onClick={(e) => {
														e.preventDefault();
														onSelectMember(node.name);
													}}
													className="group cursor-pointer outline-none"
												>
													<circle
														cx={node.x}
														cy={node.y}
														r={24}
														strokeWidth={style.strokeWidth}
														strokeDasharray={style.dashed ? "4.5 3" : undefined}
														className={cn(
															"fill-background/90 transition-colors group-hover:fill-background dark:fill-card/85",
															style.strokeClass,
														)}
													/>
													<text
														x={node.x}
														y={node.y + 37}
														textAnchor="middle"
														className="pointer-events-none fill-foreground/90 font-mono text-[10px] font-medium"
													>
														{truncateSvgLabel(
															node.member.isCoordinator
																? t("swarm.members.coordinator")
																: `@${node.name}`,
															13,
														)}
													</text>
												</a>
											);
										})}
									</>
								)}
							</svg>

							{/* Layer 2: Exact %-Positioned HTML Logo Overlay (WKWebView-safe, never overflows) */}
							<div aria-hidden className="pointer-events-none absolute inset-0">
								{mode === "hive"
									? graphSnapshot.cells.map((cell) => {
											const primaryMember = cell.members[0];
											if (cell.isCoordinator) {
												return (
													<div
														key={`logo-${cell.id}`}
														style={{
															left: `${(cell.cx / VIEWBOX_SIZE) * 100}%`,
															top: `${((cell.cy - 16) / VIEWBOX_SIZE) * 100}%`,
														}}
														className="absolute flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-lg bg-foreground/[0.08] text-foreground/85"
													>
														{primaryMember ? (
															<AgentLogo
																template={primaryMember.agentTemplate}
																plain
																className="size-4.5"
																iconClassName="size-4.5"
															/>
														) : (
															<SwarmHiveIcon className="size-4.5" />
														)}
													</div>
												);
											}
											if (cell.members.length === 1 && primaryMember) {
												const retired =
													isLive && primaryMember.status === "stopped";
												return (
													<div
														key={`logo-${cell.id}`}
														style={{
															left: `${(cell.cx / VIEWBOX_SIZE) * 100}%`,
															top: `${((cell.cy + 8) / VIEWBOX_SIZE) * 100}%`,
														}}
														className={cn(
															"absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-md bg-foreground/[0.07]",
															retired && "opacity-55 grayscale",
														)}
													>
														<AgentLogo
															template={primaryMember.agentTemplate}
															plain
															className="size-4"
															iconClassName="size-3.5"
														/>
													</div>
												);
											}
											return (
												<div
													key={`logo-${cell.id}`}
													style={{
														left: `${(cell.cx / VIEWBOX_SIZE) * 100}%`,
														top: `${((cell.cy + 8) / VIEWBOX_SIZE) * 100}%`,
													}}
													className="absolute flex -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-1"
												>
													{cell.members.slice(0, 3).map((member) => (
														<span
															key={member.name}
															className={cn(
																"flex size-5 items-center justify-center rounded bg-foreground/[0.07]",
																isLive &&
																	member.status === "stopped" &&
																	"opacity-55 grayscale",
															)}
														>
															<AgentLogo
																template={member.agentTemplate}
																plain
																className="size-3.5"
																iconClassName="size-3"
															/>
														</span>
													))}
												</div>
											);
										})
									: graphSnapshot.mentionNodes.map((node) => (
											<div
												key={`mlogo-${node.name}`}
												style={{
													left: `${(node.x / VIEWBOX_SIZE) * 100}%`,
													top: `${(node.y / VIEWBOX_SIZE) * 100}%`,
												}}
												className={cn(
													"absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center",
													isLive &&
														node.member.status === "stopped" &&
														!node.member.isCoordinator &&
														"opacity-55 grayscale",
												)}
											>
												<AgentLogo
													template={node.member.agentTemplate}
													plain
													className="size-4.5"
													iconClassName="size-4"
												/>
											</div>
										))}
							</div>
						</div>
					</div>
				</div>

				{/* Legend Row */}
				<div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-foreground/[0.06] px-3.5 py-2 text-caption text-muted-foreground">
					<span className="inline-flex items-center gap-1.5">
						<span aria-hidden className="h-0.5 w-3.5 rounded-full bg-success" />
						<span>{t("swarm.graph.legendDone")}</span>
					</span>
					<span className="inline-flex items-center gap-1.5">
						<span
							aria-hidden
							className="h-0.5 w-3.5 rounded-full bg-foreground/75"
						/>
						<span>{t("swarm.graph.legendSent")}</span>
					</span>
					<span className="inline-flex items-center gap-1.5">
						<svg
							viewBox="0 0 18 8"
							className="h-2 w-4 shrink-0 text-warning"
							aria-hidden
						>
							<title>{t("swarm.graph.legendWaiting")}</title>
							<line
								x1="0"
								y1="4"
								x2="13"
								y2="4"
								stroke="currentColor"
								strokeWidth="1.6"
								strokeDasharray="3 2"
							/>
							<path d="M 12 1.5 L 17.5 4 L 12 6.5 Z" fill="currentColor" />
						</svg>
						<span>{t("swarm.graph.legendWaiting")}</span>
					</span>
				</div>

				{/* Scrollable Scrubbed Post Card (updates live as timeline drags) */}
				{activePostParsed ? (
					<div className="shrink-0 px-3.5 pt-1 pb-3 min-w-0">
						<article
							data-swarm-graph-post={activePostParsed.post.id}
							className="flex max-h-52 min-w-0 flex-col overflow-hidden rounded-xl border border-foreground/[0.08] bg-background/65 dark:bg-card/55"
						>
							<div className="flex shrink-0 items-baseline justify-between gap-2 border-b border-foreground/[0.06] px-3 py-2 text-xs min-w-0">
								<div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
									{memberSet.has(activePostParsed.post.from) ? (
										<Button
											variant="ghost"
											size="xs"
											type="button"
											onClick={() => onSelectMember(activePostParsed.post.from)}
											className="min-w-0 truncate font-semibold text-foreground hover:underline outline-none focus-visible:underline"
										>
											{activePostParsed.post.from}
										</Button>
									) : (
										<span className="min-w-0 truncate font-semibold text-foreground">
											{activePostParsed.post.from}
										</span>
									)}

									{activePostParsed.post.to.length > 0 ? (
										<span className="inline-flex min-w-0 flex-wrap items-center gap-x-1 text-muted-foreground">
											<ArrowRight
												className="size-2.5 shrink-0 opacity-65"
												aria-hidden
											/>
											{activePostParsed.post.to.map((recipient) =>
												memberSet.has(recipient) ? (
													<Button
														variant="ghost"
														size="xs"
														key={recipient}
														type="button"
														onClick={() => onSelectMember(recipient)}
														className="truncate hover:text-foreground outline-none focus-visible:underline"
													>
														@{recipient}
													</Button>
												) : (
													<span key={recipient} className="truncate">
														@{recipient}
													</span>
												),
											)}
										</span>
									) : null}

									{activePostParsed.tag ? (
										<SwarmSemanticTagBadge tag={activePostParsed.tag} />
									) : null}
								</div>

								<span className="shrink-0 whitespace-nowrap font-mono text-caption tabular-nums text-muted-foreground/75">
									{activePostClock || `#${activePostParsed.post.id}`}
								</span>
							</div>

							<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-2.5">
								<MessageResponse
									className={SWARM_MARKDOWN_SAFE_CLASS}
									onOpenSource={onOpenSource}
								>
									{activePostParsed.body}
								</MessageResponse>
							</div>
						</article>
					</div>
				) : null}
			</div>
		</div>
	);
});
