import type { IDockviewHeaderActionsProps } from "dockview-react";
import { FileText } from "lucide-react";
import {
	createContext,
	type ReactNode,
	type RefObject,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { subscribeTauriFileDrop } from "@/lib/agent/tauri-file-drop";
import { isWindows } from "@/lib/platform/tauri";
import {
	clearVaultFileDragPaths,
	endVaultFileDrag,
	vaultFileDragPaths,
	vaultFileDragPurpose,
} from "@/lib/vault/vault-file-drag";
import { openTab } from "@/lib/workspace/actions";

type PaperPreview = {
	title: string;
	thumbnail: string | undefined;
	count: number;
};

type TabDrop = {
	groupId: string;
	title: string;
	count: number;
};

const TabDropContext = createContext<TabDrop | null>(null);

export function PaperDropTab({
	group,
	activePanel,
	panels,
}: IDockviewHeaderActionsProps) {
	const drop = useContext(TabDropContext);
	const reference = activePanel ?? panels[0];
	return (
		<div
			data-paper-drop-group={group.id}
			data-paper-drop-reference={group.locked ? undefined : reference?.id}
		>
			{drop?.groupId === group.id ? (
				<div
					aria-hidden
					data-paper-drop-placeholder
					className="pointer-events-none mx-1 flex h-7 max-w-48 items-center gap-1.5 rounded-t-md border border-primary/60 border-dashed bg-primary/8 px-2.5 text-primary text-xs motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-(--motion-duration-fast)"
				>
					<FileText className="size-3.5 shrink-0" />
					<span className="min-w-0 truncate">{drop.title}</span>
					{drop.count > 1 ? (
						<span className="shrink-0 tabular-nums">+{drop.count - 1}</span>
					) : null}
				</div>
			) : null}
		</div>
	);
}

export function WorkspacePaperDrag({
	workspaceRef,
	children,
}: {
	workspaceRef: RefObject<HTMLDivElement | null>;
	children: ReactNode;
}) {
	const blankRef = useRef<HTMLCanvasElement>(null);
	const ghostRef = useRef<HTMLDivElement>(null);
	const [ghostHost] = useState(() => document.createElement("div"));
	const [preview, setPreview] = useState<PaperPreview | null>(null);
	const [tabDrop, setTabDrop] = useState<TabDrop | null>(null);

	useEffect(() => {
		document.body.append(ghostHost);
		let source: PaperPreview | null = null;
		const hide = () => {
			if (ghostRef.current) ghostRef.current.hidden = true;
			if (ghostHost.parentElement !== document.body)
				document.body.append(ghostHost);
			setTabDrop(null);
		};
		const reset = () => {
			if (!source) return;
			source = null;
			hide();
			setPreview(null);
		};
		const currentPaths = () =>
			vaultFileDragPurpose() === "library-card" ? vaultFileDragPaths() : null;

		const targetAt = (clientX: number, clientY: number) => {
			const hit = document.elementFromPoint(clientX, clientY);
			if (!hit || !workspaceRef.current?.contains(hit)) return null;
			return hit;
		};
		const tabAt = (target: Element | null) => {
			const marker = target
				?.closest(".dv-tabs-and-actions-container")
				?.querySelector<HTMLElement>("[data-paper-drop-reference]");
			const referencePanelId = marker?.dataset.paperDropReference;
			const groupId = marker?.dataset.paperDropGroup;
			return groupId && referencePanelId ? { groupId, referencePanelId } : null;
		};

		const update = (clientX: number, clientY: number) => {
			const ghost = ghostRef.current;
			if (!source || !ghost) return false;
			const target = targetAt(clientX, clientY);
			const tab = tabAt(target);
			const compact = Boolean(tab || target?.closest("[data-library-toolbar]"));
			const folderSlot = target
				?.closest("[data-library-card][data-library-drop-path]")
				?.querySelector<HTMLElement>("[data-library-folder-preview-slot]");
			const ghostParent = folderSlot ?? document.body;
			if (ghostHost.parentElement !== ghostParent)
				ghostParent.append(ghostHost);
			const origin = folderSlot?.getBoundingClientRect();
			ghost.toggleAttribute("data-compact", compact);
			ghost.toggleAttribute("data-in-folder", Boolean(folderSlot));
			ghost.style.setProperty(
				"--paper-drag-x",
				`${clientX - (origin?.left ?? 0)}px`,
			);
			ghost.style.top = `${clientY - (origin?.top ?? 0)}px`;
			ghost.hidden = false;
			const { title, count } = source;
			setTabDrop((previous) =>
				!tab
					? null
					: previous?.groupId === tab.groupId
						? previous
						: { groupId: tab.groupId, title, count },
			);
			return Boolean(tab);
		};
		const openAt = (paths: string[], clientX: number, clientY: number) => {
			const tab = tabAt(targetAt(clientX, clientY));
			if (!tab) return false;
			clearVaultFileDragPaths();
			endVaultFileDrag();
			for (const path of paths) {
				openTab(path, {
					inactive: true,
					preferMode: "pdf",
					placement: {
						direction: "within",
						referencePanelId: tab.referencePanelId,
					},
				});
			}
			return true;
		};

		const onStart = (event: DragEvent) => {
			if (event.defaultPrevented || !(event.target instanceof Element)) return;
			const card = event.target.closest<HTMLElement>(
				"[data-library-paper-title]",
			);
			const title = card?.dataset.libraryPaperTitle;
			const paths = currentPaths();
			const ghost = ghostRef.current;
			const blank = blankRef.current;
			if (
				!card ||
				!title ||
				!paths?.length ||
				!ghost ||
				!blank ||
				!event.dataTransfer
			)
				return;
			if (!workspaceRef.current?.contains(card)) return;
			const bounds = card.getBoundingClientRect();
			event.dataTransfer.setDragImage(blank, 0, 0);
			ghost.style.setProperty("--paper-drag-width", `${bounds.width}px`);
			ghost.style.setProperty("--paper-drag-height", `${bounds.height}px`);
			ghost.style.setProperty(
				"--paper-drag-grab-x",
				`${bounds.left - event.clientX}px`,
			);
			ghost.style.setProperty(
				"--paper-drag-grab-y",
				`${bounds.top - event.clientY}px`,
			);
			source = {
				title,
				count: paths.length,
				thumbnail: card.querySelector("img")?.src,
			};
			setPreview(source);
			update(event.clientX, event.clientY);
		};
		const onOver = (event: DragEvent) => {
			if (!source || !currentPaths() || !update(event.clientX, event.clientY))
				return;
			event.preventDefault();
			event.stopPropagation();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		};
		const onDrop = (event: DragEvent) => {
			if (!source) return;
			const paths = currentPaths();
			const opened = paths && openAt(paths, event.clientX, event.clientY);
			reset();
			if (opened) {
				event.preventDefault();
				event.stopPropagation();
			}
		};
		const onLeave = (event: DragEvent) => {
			if (
				source &&
				!event.relatedTarget &&
				!document.elementFromPoint(event.clientX, event.clientY)
			)
				hide();
		};
		const unsubscribe = subscribeTauriFileDrop(
			(payload) => {
				if (payload.type === "leave") {
					if (source) hide();
					return false;
				}
				const paths = currentPaths();
				if (!paths?.length) return false;
				const scale = isWindows() ? window.devicePixelRatio || 1 : 1;
				const clientX = payload.position.x / scale;
				const clientY = payload.position.y / scale;
				if (payload.type === "drop") {
					const opened =
						payload.paths.length === 0 && openAt(paths, clientX, clientY);
					reset();
					return opened;
				}
				update(clientX, clientY);
				return false;
			},
			{ priority: 2 },
		);

		window.addEventListener("dragstart", onStart);
		window.addEventListener("dragover", onOver, true);
		window.addEventListener("dragleave", onLeave, true);
		window.addEventListener("drop", onDrop, true);
		window.addEventListener("dragend", reset, true);
		return () => {
			unsubscribe();
			ghostHost.remove();
			window.removeEventListener("dragstart", onStart);
			window.removeEventListener("dragover", onOver, true);
			window.removeEventListener("dragleave", onLeave, true);
			window.removeEventListener("drop", onDrop, true);
			window.removeEventListener("dragend", reset, true);
		};
	}, [ghostHost, workspaceRef]);

	return (
		<TabDropContext.Provider value={tabDrop}>
			{children}
			{createPortal(
				<canvas
					ref={blankRef}
					width={1}
					height={1}
					aria-hidden
					className="pointer-events-none fixed start-0 top-0 size-px"
				/>,
				document.body,
			)}
			{createPortal(
				<div
					ref={ghostRef}
					data-drag-preview=""
					hidden
					aria-hidden
					className="group pointer-events-none fixed left-(--paper-drag-x) z-(--z-drag) h-(--paper-drag-height) w-(--paper-drag-width) translate-x-(--paper-drag-grab-x) translate-y-(--paper-drag-grab-y) overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-raised data-[compact]:left-[min(var(--paper-drag-x),calc(100vw-13rem))] data-[compact]:h-7 data-[compact]:w-48 data-[compact]:translate-x-3 data-[compact]:-translate-y-1/2 data-[in-folder]:absolute data-[in-folder]:z-auto motion-safe:transition-[width,height] motion-safe:duration-(--motion-duration-fast) motion-safe:ease-(--motion-ease-out)"
				>
					{preview ? (
						<>
							<div className="w-(--paper-drag-width) px-1 pt-1 group-data-[compact]:opacity-0 motion-safe:transition-opacity motion-safe:duration-(--motion-duration-fast)">
								{preview.thumbnail ? (
									<img
										src={preview.thumbnail}
										alt=""
										className="aspect-4/3 w-full rounded-md bg-muted object-cover object-top"
									/>
								) : (
									<div className="flex aspect-4/3 w-full items-center justify-center rounded-md bg-muted">
										<FileText className="size-7 text-muted-foreground" />
									</div>
								)}
								<div className="line-clamp-2 px-1 py-1.5 text-sm">
									{preview.title}
								</div>
							</div>
							<div className="absolute inset-x-0 top-0 flex h-7 items-center gap-1.5 px-2.5 text-xs opacity-0 group-data-[compact]:opacity-100 motion-safe:transition-opacity motion-safe:duration-(--motion-duration-fast)">
								<FileText className="size-3.5 shrink-0 text-muted-foreground" />
								<span className="min-w-0 truncate">{preview.title}</span>
								{preview.count > 1 ? (
									<span className="shrink-0 tabular-nums">
										+{preview.count - 1}
									</span>
								) : null}
							</div>
						</>
					) : null}
				</div>,
				ghostHost,
			)}
		</TabDropContext.Provider>
	);
}
