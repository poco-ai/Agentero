/**
 * Collapsible, resizable document structure panel for the active writing
 * project. Child files merge into one collapsible heading tree so the outline
 * mirrors the compiled PDF. Labels stay out of the tree by default (shown in
 * section tooltips) and can be toggled on alongside figures and tables.
 */

import {
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	Hash,
	Image,
	ListFilter,
	Table2,
} from "lucide-react";
import {
	Fragment,
	type KeyboardEvent,
	memo,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { basenameOf, dirnameOf, normalizePath } from "@/lib/core/path";
import { parseTexTitle } from "@/lib/core/plain-title";
import { cn } from "@/lib/core/utils";
import { getKatexHtml } from "@/lib/math/katex-cache";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { trackTexProject } from "@/lib/tex/auto-build";
import { ensureTexBuildEvents } from "@/lib/tex/build-state";
import { texSettingsStore } from "@/lib/tex/config";
import {
	activeOutlineSectionId,
	buildOutlineTree,
	collectCollapsibleOutlineIds,
	type TexOutlineTreeNode,
	visibleOutlineActiveId,
} from "@/lib/tex/outline";
import {
	type TexOutlineSnapshot,
	texOutlineStore,
} from "@/lib/tex/outline-bridge";
import {
	loadTexProjectIndex,
	subscribeTexProjectChanges,
} from "@/lib/tex/project-index";
import { normalizePathKey } from "@/lib/vault/path";
import { normalizeTabPath } from "@/lib/workspace/tabs";
import { navigateTexSource } from "@/lib/workspace/tex/editor-navigation";

const HEADER_HEIGHT = 32;
const DEFAULT_CONTENT_HEIGHT = 260;
const MIN_CONTENT_HEIGHT = 120;
const MAX_STORED_HEIGHT = 1200;
const MAX_HEIGHT_RATIO = 0.6;

type WritingOutlinePrefs = {
	open: boolean;
	heightPx: number;
	showFloats: boolean;
	showLabels: boolean;
};

const DEFAULT_PREFS: WritingOutlinePrefs = {
	open: true,
	heightPx: DEFAULT_CONTENT_HEIGHT,
	showFloats: false,
	showLabels: false,
};

function readOutlinePrefs(): WritingOutlinePrefs {
	try {
		if (typeof localStorage === "undefined") return DEFAULT_PREFS;
		const raw = localStorage.getItem(STORAGE_KEYS.writingOutline);
		if (!raw) return DEFAULT_PREFS;
		const parsed = JSON.parse(raw) as Partial<WritingOutlinePrefs>;
		return {
			open: typeof parsed.open === "boolean" ? parsed.open : DEFAULT_PREFS.open,
			heightPx:
				typeof parsed.heightPx === "number" && Number.isFinite(parsed.heightPx)
					? Math.round(
							Math.min(
								MAX_STORED_HEIGHT,
								Math.max(MIN_CONTENT_HEIGHT, parsed.heightPx),
							),
						)
					: DEFAULT_PREFS.heightPx,
			showFloats:
				typeof parsed.showFloats === "boolean"
					? parsed.showFloats
					: DEFAULT_PREFS.showFloats,
			showLabels:
				typeof parsed.showLabels === "boolean"
					? parsed.showLabels
					: DEFAULT_PREFS.showLabels,
		};
	} catch {
		return DEFAULT_PREFS;
	}
}

function writeOutlinePrefs(prefs: WritingOutlinePrefs): void {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.setItem(STORAGE_KEYS.writingOutline, JSON.stringify(prefs));
	} catch {
		// Ignore quota / private-mode storage errors.
	}
}

function clampOutlineHeightPx(
	desiredPx: number,
	containerHeightPx?: number,
): number {
	const base = Number.isFinite(desiredPx) ? desiredPx : DEFAULT_CONTENT_HEIGHT;
	const maxHeight =
		typeof containerHeightPx === "number" &&
		Number.isFinite(containerHeightPx) &&
		containerHeightPx > 0
			? Math.max(
					MIN_CONTENT_HEIGHT,
					Math.floor(containerHeightPx * MAX_HEIGHT_RATIO),
				)
			: MAX_STORED_HEIGHT;
	return Math.round(Math.min(maxHeight, Math.max(MIN_CONTENT_HEIGHT, base)));
}

function formatLocation(
	itemPath: string | undefined,
	line: number,
	rootDir: string,
	multiFile: boolean,
): string {
	if (!multiFile || !itemPath) return `L${line}`;
	const normItem = normalizePath(itemPath);
	const normDir = normalizePath(rootDir);
	const rel =
		normDir && normItem.toLowerCase().startsWith(`${normDir.toLowerCase()}/`)
			? normItem.slice(normDir.length + 1)
			: basenameOf(itemPath);
	return `${rel}:${line}`;
}

function nodeTooltip(
	node: TexOutlineTreeNode,
	rootDir: string,
	multiFile: boolean,
	showLabels: boolean,
): string {
	const parts = [node.item.title];
	if (!showLabels && node.labels.length > 0) {
		parts.push(node.labels.map((label) => `#${label.title}`).join(", "));
	}
	parts.push(
		formatLocation(node.item.path, node.item.line, rootDir, multiFile),
	);
	return parts.join("\n");
}

function isInsideDir(path: string, dirKey: string): boolean {
	if (!dirKey) return false;
	const key = normalizePathKey(path);
	return key === dirKey || key.startsWith(`${dirKey}/`);
}

export function WritingOutline({
	texPath,
	panelId,
}: {
	texPath: string;
	panelId?: string | null;
}) {
	const { t } = useTranslation("sidebar");
	const snapshot = useStore(texOutlineStore, (state) => state.snapshot);
	const texPathKey = normalizeTabPath(texPath);
	// A per-file snapshot (no rootPath) is not the merged tree; ignore it.
	const belongs =
		snapshot != null &&
		(snapshot.path === texPathKey ||
			normalizePathKey(snapshot.rootPath ?? "") === texPathKey);
	const outline = belongs ? snapshot : null;

	// A file switch briefly drops the project-wide snapshot. Keep rendering the
	// last complete tree for this project until the new index arrives.
	const lastFullRef = useRef<{
		rootKey: string;
		rootDirKey: string;
		snapshot: TexOutlineSnapshot;
	} | null>(null);
	useEffect(() => {
		if (outline?.rootPath) {
			lastFullRef.current = {
				rootKey: normalizePathKey(outline.rootPath),
				rootDirKey: normalizePathKey(dirnameOf(outline.rootPath)),
				snapshot: outline,
			};
		}
	}, [outline]);
	const cached =
		lastFullRef.current != null &&
		(lastFullRef.current.rootKey === texPathKey ||
			(outline == null && isInsideDir(texPath, lastFullRef.current.rootDirKey)))
			? lastFullRef.current.snapshot
			: null;

	// Non-TeX files (e.g. `.bib`, `.sty`, assets) and files in project
	// subfolders do not publish to `texOutlineStore`, so fetch the main
	// project index directly whenever no live project snapshot is mounted.
	const [loaded, setLoaded] = useState<{
		targetKey: string;
		rootKey: string;
		rootDirKey: string;
		snapshot: TexOutlineSnapshot;
	} | null>(null);
	const loadedRootDirRef = useRef("");
	loadedRootDirRef.current = loaded?.rootDirKey ?? "";
	const hasLiveProjectOutline = Boolean(outline?.rootPath);
	useEffect(() => {
		if (hasLiveProjectOutline) return;
		let cancelled = false;
		let generation = 0;
		const dirKey = normalizePathKey(dirnameOf(texPath));
		const load = () => {
			const current = ++generation;
			void loadTexProjectIndex(texPath)
				.then((index) => {
					if (cancelled || current !== generation) return;
					const next: TexOutlineSnapshot = {
						path: "",
						items: index.outline,
						cursorLine: 0,
						rootPath: index.rootPath,
					};
					const rootKey = normalizePathKey(index.rootPath);
					const rootDirKey = normalizePathKey(dirnameOf(index.rootPath));
					loadedRootDirRef.current = rootDirKey;
					lastFullRef.current = { rootKey, rootDirKey, snapshot: next };
					setLoaded({
						targetKey: texPathKey,
						rootKey,
						rootDirKey,
						snapshot: next,
					});
				})
				.catch(() => {
					// Keep the panel empty cleanly when no desktop host / root exists.
				});
		};
		load();
		const unsubscribeFiles = subscribeTexProjectChanges((paths) => {
			if (
				paths.some(
					(changed) =>
						isInsideDir(changed, dirKey) ||
						(loadedRootDirRef.current !== "" &&
							isInsideDir(changed, loadedRootDirRef.current)),
				)
			) {
				load();
			}
		});
		const unsubscribeSettings = texSettingsStore.subscribe(
			(state, previous) => {
				if (
					state.roots === previous.roots &&
					state.projects === previous.projects
				)
					return;
				load();
			},
		);
		return () => {
			cancelled = true;
			unsubscribeFiles();
			unsubscribeSettings();
		};
	}, [hasLiveProjectOutline, texPath, texPathKey]);

	const matchingLoaded =
		loaded != null &&
		(loaded.targetKey === texPathKey ||
			loaded.rootKey === texPathKey ||
			isInsideDir(texPath, loaded.rootDirKey))
			? loaded.snapshot
			: null;
	const shown = outline?.rootPath
		? outline
		: (cached ?? matchingLoaded ?? outline);
	const rootPath = shown?.rootPath ?? outline?.rootPath ?? texPath;
	const rootKey = normalizePathKey(rootPath);
	const rootDir = dirnameOf(rootPath);

	const [prefs, setPrefs] = useState<WritingOutlinePrefs>(readOutlinePrefs);
	const updatePrefs = (patch: Partial<WritingOutlinePrefs>) => {
		setPrefs((previous) => {
			const next = { ...previous, ...patch };
			writeOutlinePrefs(next);
			return next;
		});
	};

	const [dragHeight, setDragHeight] = useState<number | null>(null);
	const [containerHeight, setContainerHeight] = useState<number | undefined>(
		undefined,
	);
	const [isDragging, setIsDragging] = useState(false);
	const panelRef = useRef<HTMLElement>(null);
	const dragRef = useRef<{
		startY: number;
		startHeight: number;
		collapseOnRelease: boolean;
		currentHeight: number;
	} | null>(null);

	useEffect(() => {
		const parent = panelRef.current?.parentElement;
		if (!parent || typeof ResizeObserver === "undefined") return;
		const measure = () => {
			const h = parent.clientHeight;
			if (h > 0) setContainerHeight(h);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(parent);
		return () => observer.disconnect();
	}, []);

	const contentHeight = clampOutlineHeightPx(
		dragHeight ?? prefs.heightPx,
		containerHeight,
	);

	const onHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return;
		dragRef.current = {
			startY: e.clientY,
			startHeight: contentHeight,
			collapseOnRelease: false,
			currentHeight: contentHeight,
		};
		setIsDragging(true);
		e.currentTarget.setPointerCapture(e.pointerId);
	};

	const onHandlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		const next = drag.startHeight + (drag.startY - e.clientY);
		drag.collapseOnRelease = next < MIN_CONTENT_HEIGHT - 24;
		const clamped = clampOutlineHeightPx(next, containerHeight);
		drag.currentHeight = clamped;
		setDragHeight(clamped);
	};

	const onHandlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		dragRef.current = null;
		setIsDragging(false);
		setDragHeight(null);
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		if (drag.collapseOnRelease) {
			updatePrefs({ open: false });
		} else {
			updatePrefs({ heightPx: drag.currentHeight });
		}
	};

	const onHandleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		const step = e.shiftKey ? 48 : 16;
		let next: number | null = null;
		if (e.key === "ArrowUp") {
			next = clampOutlineHeightPx(contentHeight + step, containerHeight);
		} else if (e.key === "ArrowDown") {
			next = clampOutlineHeightPx(contentHeight - step, containerHeight);
		}
		if (next == null) return;
		e.preventDefault();
		if (e.key === "ArrowDown" && contentHeight <= MIN_CONTENT_HEIGHT) {
			updatePrefs({ open: false });
			return;
		}
		updatePrefs({ heightPx: next });
	};

	// Keep collapsed node IDs scoped to each project root.
	const [collapsedByRoot, setCollapsedByRoot] = useState<
		Record<string, ReadonlySet<string>>
	>({});
	const collapsedIds = useMemo(
		() => collapsedByRoot[rootKey] ?? new Set<string>(),
		[collapsedByRoot, rootKey],
	);
	const toggleCollapsed = (id: string) => {
		setCollapsedByRoot((previous) => {
			const nextSet = new Set(previous[rootKey] ?? []);
			if (nextSet.has(id)) nextSet.delete(id);
			else nextSet.add(id);
			return { ...previous, [rootKey]: nextSet };
		});
	};

	const tree = useMemo(
		() =>
			buildOutlineTree(shown?.items ?? [], {
				showFloats: prefs.showFloats,
				showLabels: prefs.showLabels,
			}),
		[shown?.items, prefs.showFloats, prefs.showLabels],
	);

	const multiFile = useMemo(() => {
		const paths = new Set<string>();
		for (const item of shown?.items ?? []) {
			if (item.path) paths.add(normalizePathKey(item.path));
			if (paths.size > 1) return true;
		}
		return false;
	}, [shown?.items]);

	const collapsibleIds = useMemo(
		() => collectCollapsibleOutlineIds(tree),
		[tree],
	);
	const hasExpandedSection = collapsibleIds.some((id) => !collapsedIds.has(id));
	const toggleExpandAll = () => {
		setCollapsedByRoot((previous) => ({
			...previous,
			[rootKey]: hasExpandedSection ? new Set(collapsibleIds) : new Set(),
		}));
	};

	// Keep the clicked section highlighted while its file is swapping in.
	const [pinnedId, setPinnedId] = useState<string | null>(null);
	useEffect(() => {
		if (outline) setPinnedId(null);
	}, [outline]);
	const rawActiveId =
		outline != null
			? activeOutlineSectionId(outline.items, outline.cursorLine, outline.path)
			: pinnedId;
	const activeId = useMemo(
		() => visibleOutlineActiveId(tree, rawActiveId, collapsedIds),
		[tree, rawActiveId, collapsedIds],
	);

	useEffect(() => {
		void ensureTexBuildEvents();
		void trackTexProject(rootPath);
	}, [rootPath]);

	const handleNavigate = (node: TexOutlineTreeNode) => {
		const section = node.item.kind === "section";
		if (section) setPinnedId(node.item.id);
		navigateTexSource(node.item.path ?? texPath, node.item.line, 1, {
			panelId: panelId ?? undefined,
			projectRoot: rootPath,
		});
	};

	const filterActive = prefs.showFloats || prefs.showLabels;

	return (
		<nav
			ref={panelRef}
			aria-label={t("latexPanel.structure")}
			data-writing-outline
			className={cn(
				"relative flex min-h-0 shrink-0 flex-col overflow-hidden border-t",
				!isDragging &&
					"transition-[height] duration-200 ease-[cubic-bezier(0.25,1,0.5,1)]",
			)}
			style={{
				height: prefs.open ? contentHeight + HEADER_HEIGHT : HEADER_HEIGHT,
			}}
		>
			{prefs.open ? (
				// biome-ignore lint/a11y/useSemanticElements: a focusable drag separator cannot be a native <hr>
				<div
					role="separator"
					aria-orientation="horizontal"
					aria-label={t("latexPanel.resizeStructure")}
					aria-valuenow={Math.round(contentHeight)}
					aria-valuemin={MIN_CONTENT_HEIGHT}
					title={t("latexPanel.resizeStructure")}
					tabIndex={0}
					onPointerDown={onHandlePointerDown}
					onPointerMove={onHandlePointerMove}
					onPointerUp={onHandlePointerUp}
					onPointerCancel={onHandlePointerUp}
					onLostPointerCapture={() => {
						if (!dragRef.current) return;
						dragRef.current = null;
						setDragHeight(null);
						setIsDragging(false);
					}}
					onKeyDown={onHandleKeyDown}
					className={cn(
						"absolute inset-x-0 -top-[3px] z-10 h-[7px] cursor-row-resize outline-none",
						"after:absolute after:inset-x-0 after:top-[3px] after:h-px after:content-['']",
						"hover:after:bg-foreground/25 focus-visible:after:bg-foreground/35",
					)}
				/>
			) : null}
			<Collapsible
				open={prefs.open}
				onOpenChange={(open) => updatePrefs({ open })}
				className="flex min-h-0 flex-1 flex-col"
			>
				<div className="flex h-8 min-h-8 shrink-0 items-center gap-0.5 pr-1.5">
					<CollapsibleTrigger
						className={cn(
							"flex min-w-0 flex-1 items-center gap-1.5 px-2 text-left outline-none",
							"text-muted-foreground text-sm font-medium transition-colors",
							"hover:text-foreground",
							"focus-visible:ring-1 focus-visible:ring-ring",
						)}
					>
						<ChevronRight
							className={cn(
								"size-3.5 shrink-0 transition-transform duration-150",
								prefs.open && "rotate-90",
							)}
							aria-hidden
						/>
						<span className="truncate">{t("latexPanel.structure")}</span>
					</CollapsibleTrigger>
					{prefs.open ? (
						<div className="flex shrink-0 items-center gap-0.5">
							{collapsibleIds.length > 0 ? (
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									className="text-muted-foreground hover:text-foreground"
									aria-label={
										hasExpandedSection
											? t("latexPanel.collapseAll")
											: t("latexPanel.expandAll")
									}
									title={
										hasExpandedSection
											? t("latexPanel.collapseAll")
											: t("latexPanel.expandAll")
									}
									onClick={toggleExpandAll}
								>
									{hasExpandedSection ? (
										<ChevronsDownUp className="size-3.5" aria-hidden />
									) : (
										<ChevronsUpDown className="size-3.5" aria-hidden />
									)}
								</Button>
							) : null}
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button
										type="button"
										variant="ghost"
										size="icon-xs"
										className={cn(
											"text-muted-foreground hover:text-foreground",
											filterActive && "text-brand hover:text-brand",
										)}
										aria-label={t("latexPanel.filterStructure")}
										title={t("latexPanel.filterStructure")}
									>
										<ListFilter className="size-3.5" aria-hidden />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end" className="min-w-36">
									<DropdownMenuCheckboxItem
										checked={prefs.showFloats}
										onCheckedChange={(checked) =>
											updatePrefs({ showFloats: checked === true })
										}
									>
										<Image
											className="size-3.5 text-muted-foreground"
											aria-hidden
										/>
										{t("latexPanel.showFloats")}
									</DropdownMenuCheckboxItem>
									<DropdownMenuCheckboxItem
										checked={prefs.showLabels}
										onCheckedChange={(checked) =>
											updatePrefs({ showLabels: checked === true })
										}
									>
										<Hash
											className="size-3.5 text-muted-foreground"
											aria-hidden
										/>
										{t("latexPanel.showLabels")}
									</DropdownMenuCheckboxItem>
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
					) : null}
				</div>
				<CollapsibleContent
					forceMount
					aria-hidden={!prefs.open}
					className={cn(
						"flex min-h-0 flex-1 flex-col",
						!prefs.open && "pointer-events-none",
					)}
				>
					<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pt-0.5 pb-2.5">
						{shown == null ? null : tree.length === 0 ? (
							<p className="px-2 py-2 text-muted-foreground text-xs">
								{t("latexPanel.emptyStructure")}
							</p>
						) : (
							<ul className="flex flex-col gap-px">
								{tree.map((node, index) => (
									<OutlineNodeRow
										key={node.item.id}
										node={node}
										isFirstTopLevel={index === 0}
										activeId={activeId}
										collapsedIds={collapsedIds}
										onToggle={toggleCollapsed}
										onNavigate={handleNavigate}
										rootDir={rootDir}
										multiFile={multiFile}
										showLabels={prefs.showLabels}
									/>
								))}
							</ul>
						)}
					</div>
				</CollapsibleContent>
			</Collapsible>
		</nav>
	);
}

const OUTLINE_KATEX_OPTIONS = {
	displayMode: false,
	throwOnError: false,
	errorColor: "#cc0000",
	strict: "ignore" as const,
	trust: false,
	output: "html" as const,
};

function renderInlineMath(tex: string): string {
	try {
		return getKatexHtml(tex, OUTLINE_KATEX_OPTIONS);
	} catch {
		return tex;
	}
}

const OutlineTitle = memo(function OutlineTitle({
	title,
	rawTitle,
	parseLatex,
}: {
	title: string;
	rawTitle?: string;
	parseLatex: boolean;
}) {
	const segments = useMemo(() => {
		if (!parseLatex) return null;
		const parsed = parseTexTitle(rawTitle ?? title);
		if (parsed.length === 0) return null;
		if (parsed.length === 1 && parsed[0]?.kind === "text") return parsed;
		return parsed;
	}, [parseLatex, rawTitle, title]);

	if (!segments) {
		return <span className="min-w-0 flex-1 truncate">{title}</span>;
	}
	if (segments.length === 1 && segments[0]?.kind === "text") {
		return <span className="min-w-0 flex-1 truncate">{segments[0].value}</span>;
	}
	return (
		<span className="min-w-0 flex-1 truncate [&_.katex]:text-[1em] [&_.katex]:leading-none [&_.katex-html]:inline">
			{segments.map((segment, index) => {
				const key = `${segment.kind}:${index}:${segment.value}`;
				if (segment.kind === "text") {
					return <Fragment key={key}>{segment.value}</Fragment>;
				}
				if (segment.kind === "code") {
					return (
						<code
							key={key}
							className="rounded-[3px] bg-muted/85 px-1 py-px font-mono text-[0.9em] text-foreground/90"
						>
							{segment.value}
						</code>
					);
				}
				const html = renderInlineMath(segment.value);
				return (
					<span
						key={key}
						className="math-text__tex"
						// KaTeX HTML from local TeX with trust:false — not user HTML.
						// biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX renderToString
						dangerouslySetInnerHTML={{ __html: html }}
					/>
				);
			})}
		</span>
	);
});

function OutlineNodeRow({
	node,
	isFirstTopLevel,
	activeId,
	collapsedIds,
	onToggle,
	onNavigate,
	rootDir,
	multiFile,
	showLabels,
}: {
	node: TexOutlineTreeNode;
	isFirstTopLevel: boolean;
	activeId: string | null;
	collapsedIds: ReadonlySet<string>;
	onToggle: (id: string) => void;
	onNavigate: (node: TexOutlineTreeNode) => void;
	rootDir: string;
	multiFile: boolean;
	showLabels: boolean;
}) {
	const { t } = useTranslation("sidebar");
	const { item, depth, children } = node;
	const hasChildren = children.length > 0;
	const isCollapsed = hasChildren && collapsedIds.has(item.id);
	const isSection = item.kind === "section";
	const isCurrent = isSection && item.id === activeId;
	const Icon =
		item.kind === "figure"
			? Image
			: item.kind === "table"
				? Table2
				: item.kind === "label"
					? Hash
					: null;
	const tooltip = nodeTooltip(node, rootDir, multiFile, showLabels);

	return (
		<li className={cn(isSection && depth === 0 && !isFirstTopLevel && "mt-1")}>
			<div
				className={cn(
					"group relative flex min-h-6.5 w-full items-center gap-0.5 rounded-md pl-1 pr-1.5 transition-colors duration-(--motion-duration-micro) ease-(--motion-ease-out)",
					isCurrent
						? "bg-sidebar-accent text-foreground before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full before:bg-brand"
						: "text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground",
				)}
			>
				{hasChildren ? (
					<button
						type="button"
						aria-expanded={!isCollapsed}
						aria-label={t(
							isCollapsed
								? "latexPanel.expandSection"
								: "latexPanel.collapseSection",
							{ title: item.title },
						)}
						onClick={(event) => {
							event.stopPropagation();
							onToggle(item.id);
						}}
						className={cn(
							"flex size-4 shrink-0 items-center justify-center rounded-sm",
							"text-muted-foreground/70 transition-colors hover:bg-background/60 hover:text-foreground",
							"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
						)}
					>
						<ChevronRight
							className={cn(
								"size-3 transition-transform duration-150",
								!isCollapsed && "rotate-90",
							)}
							aria-hidden
						/>
					</button>
				) : Icon ? (
					<span
						className="flex size-4 shrink-0 items-center justify-center"
						aria-hidden
					>
						<Icon
							className={cn(
								"shrink-0",
								item.kind === "label"
									? "size-3 text-muted-foreground/55"
									: "size-3.5 text-muted-foreground/70",
							)}
						/>
					</span>
				) : (
					<span className="size-4 shrink-0" aria-hidden />
				)}
				<button
					type="button"
					aria-current={isCurrent ? "location" : undefined}
					title={tooltip}
					onClick={() => onNavigate(node)}
					className={cn(
						"flex min-w-0 flex-1 items-center rounded-sm py-1 text-left outline-none",
						"focus-visible:ring-1 focus-visible:ring-ring",
						isSection
							? depth === 0
								? cn(
										"text-[13px] leading-snug",
										isCurrent
											? "font-semibold text-foreground"
											: "font-medium text-foreground/95",
									)
								: depth === 1
									? cn(
											"text-xs leading-snug",
											isCurrent && "font-medium text-foreground",
										)
									: cn(
											"text-xs leading-snug",
											isCurrent
												? "font-medium text-foreground"
												: "text-muted-foreground/85",
										)
							: item.kind === "label"
								? "font-mono text-[11px] leading-snug text-muted-foreground/65 group-hover:text-muted-foreground"
								: "text-[11px] leading-snug text-muted-foreground/80 group-hover:text-foreground/90",
					)}
				>
					<OutlineTitle
						title={item.title}
						rawTitle={item.rawTitle}
						parseLatex={item.kind !== "label"}
					/>
				</button>
			</div>
			{hasChildren && !isCollapsed ? (
				<ul className="ml-3 flex flex-col gap-px border-l border-border/50 pl-1">
					{children.map((child) => (
						<OutlineNodeRow
							key={child.item.id}
							node={child}
							isFirstTopLevel={false}
							activeId={activeId}
							collapsedIds={collapsedIds}
							onToggle={onToggle}
							onNavigate={onNavigate}
							rootDir={rootDir}
							multiFile={multiFile}
							showLabels={showLabels}
						/>
					))}
				</ul>
			) : null}
		</li>
	);
}
