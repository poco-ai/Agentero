/**
 * Composer "+" menu. One surface for every input the triggers already accept:
 * images / library import, Vault papers and files, Plaza entries, skills, and
 * agent commands. Hovering a group swaps the searchable list on the right.
 */

import {
	Check,
	ChevronRight,
	FileText,
	FileUp,
	ImageIcon,
	type LucideIcon,
	Plus,
	Rss,
	ScrollText,
	Search,
	Sparkles,
	SquareTerminal,
} from "lucide-react";
import type {
	ComponentProps,
	KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PromptInputButton } from "@/components/agent/composer/prompt-input";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import type { AgentSkill } from "@/lib/agent";
import {
	type ComposerAddCommandItem,
	type ComposerAddMenuData,
	type ComposerAddPathItem,
	type ComposerAddSection,
	type ComposerAddSkillItem,
	filterComposerAddMenuItems,
} from "@/lib/agent/composer-add-menu";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { importLocalPdf } from "@/lib/paper/import-actions";
import { useComposerImageAttach } from "./composer-attachments";
import { cleanSkillDisplayName } from "./composer-inline-dom";

const SECTIONS: ComposerAddSection[] = [
	"papers",
	"files",
	"rss",
	"skills",
	"commands",
];

type AddMenuLabelKey =
	| "composer.addMenu.papers"
	| "composer.addMenu.files"
	| "composer.addMenu.rss"
	| "composer.addMenu.skills"
	| "composer.addMenu.commands";

const SECTION_META: Record<
	ComposerAddSection,
	{ icon: LucideIcon; labelKey: AddMenuLabelKey }
> = {
	papers: { icon: ScrollText, labelKey: "composer.addMenu.papers" },
	files: { icon: FileText, labelKey: "composer.addMenu.files" },
	rss: { icon: Rss, labelKey: "composer.addMenu.rss" },
	skills: { icon: Sparkles, labelKey: "composer.addMenu.skills" },
	commands: { icon: SquareTerminal, labelKey: "composer.addMenu.commands" },
};

type RootMenuItem =
	| { kind: "image" }
	| { kind: "importPdf" }
	| { kind: "section"; section: ComposerAddSection };

const ROOT_MENU_ITEMS: RootMenuItem[] = [
	{ kind: "image" },
	{ kind: "importPdf" },
	...SECTIONS.map((section) => ({ kind: "section" as const, section })),
];
const FIRST_SECTION_INDEX = 2;

function MenuRow({
	className,
	active,
	...props
}: ComponentProps<"button"> & { active?: boolean }) {
	return (
		<button
			type="button"
			data-add-active={active ? "true" : undefined}
			className={cn(
				"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none select-none hover:bg-muted focus-visible:bg-muted disabled:pointer-events-none disabled:opacity-50",
				active && "bg-muted",
				className,
			)}
			{...props}
		/>
	);
}

function RowText({ label, hint }: { label: string; hint?: string | null }) {
	return (
		<span className="flex min-w-0 flex-1 flex-col">
			<span className="truncate">{label}</span>
			{hint ? (
				<span className="truncate text-muted-foreground text-xs">{hint}</span>
			) : null}
		</span>
	);
}

function PathRows({
	items,
	activeIndex,
	attachedLabel,
	emptyLabel,
	directoryPaths,
	paperPaths,
	onActive,
	onPick,
}: {
	items: ComposerAddPathItem[];
	activeIndex: number;
	attachedLabel: string;
	emptyLabel: string;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	onActive: (index: number) => void;
	onPick: (item: ComposerAddPathItem) => void;
}) {
	if (items.length === 0) {
		return (
			<div className="px-2 py-3 text-muted-foreground text-xs">
				{emptyLabel}
			</div>
		);
	}
	return items.map((item, index) => (
		<MenuRow
			key={item.path}
			active={activeIndex === index}
			disabled={item.attached}
			onFocus={() => onActive(index)}
			onMouseEnter={() => onActive(index)}
			onClick={() => onPick(item)}
			title={item.attached ? attachedLabel : item.path}
		>
			<ContextPathIcon
				path={item.path}
				directoryPaths={directoryPaths}
				paperPaths={paperPaths}
			/>
			<RowText label={item.label} hint={item.hint} />
			{item.attached ? (
				<Check className="size-3.5 shrink-0 text-muted-foreground" />
			) : null}
		</MenuRow>
	));
}

export function ComposerAddMenu({
	disabled,
	data,
	directoryPaths,
	paperPaths,
	onAttachPath,
	onAttachSkill,
	onAttachCommand,
}: {
	disabled?: boolean;
	data: ComposerAddMenuData;
	directoryPaths: ReadonlySet<string>;
	paperPaths: ReadonlySet<string>;
	onAttachPath: (path: string) => void;
	onAttachSkill: (skill: AgentSkill) => void;
	onAttachCommand: (command: AcpCommand) => void;
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const [level, setLevel] = useState<"root" | "sub">("root");
	const [rootIndex, setRootIndex] = useState(0);
	const [section, setSection] = useState<ComposerAddSection | null>(null);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const menuRef = useRef<HTMLDivElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const pickedRef = useRef(false);
	const { attachImages, picking } = useComposerImageAttach(disabled);

	const sectionLabel = section
		? t(SECTION_META[section].labelKey)
		: t("composer.addMenu.tooltip");

	const papers = useMemo(
		() => filterComposerAddMenuItems(data.papers, query),
		[data.papers, query],
	);
	const files = useMemo(
		() => filterComposerAddMenuItems(data.files, query),
		[data.files, query],
	);
	const rss = useMemo(
		() => filterComposerAddMenuItems(data.rss, query),
		[data.rss, query],
	);
	const skills = useMemo(
		() => filterComposerAddMenuItems(data.skills, query),
		[data.skills, query],
	);
	const commands = useMemo(
		() => filterComposerAddMenuItems(data.commands, query),
		[data.commands, query],
	);
	const visibleCount =
		section === "papers"
			? papers.length
			: section === "files"
				? files.length
				: section === "rss"
					? rss.length
					: section === "skills"
						? skills.length
						: section === "commands"
							? commands.length
							: 0;

	/**
	 * `picked` keeps Radix from restoring focus to the "+" trigger after an
	 * insertion — the composer's pending caret owns focus then.
	 */
	const close = (picked = false) => {
		pickedRef.current = picked;
		setOpen(false);
	};

	const showSection = (next: ComposerAddSection) => {
		if (section !== next) {
			setQuery("");
			setActiveIndex(0);
			window.requestAnimationFrame(() => {
				if (listRef.current) listRef.current.scrollTop = 0;
			});
		}
		setSection(next);
	};

	const enterSection = (next: ComposerAddSection, index: number) => {
		setRootIndex(index);
		showSection(next);
		setLevel("sub");
		window.requestAnimationFrame(() =>
			searchRef.current?.focus({ preventScroll: true }),
		);
	};

	const backToRoot = () => {
		setLevel("root");
		setSection(null);
		setQuery("");
		setActiveIndex(0);
		window.requestAnimationFrame(() => {
			menuRef.current
				?.querySelector<HTMLElement>(`[data-add-root-index="${rootIndex}"]`)
				?.focus({ preventScroll: true });
		});
	};

	const scrollActiveIntoView = () => {
		window.requestAnimationFrame(() => {
			const list = listRef.current;
			const active = list?.querySelector<HTMLElement>(
				'[data-add-active="true"]',
			);
			if (!list || !active) return;
			// Scroll the list only; scrollIntoView would also move the page and
			// make the anchored popover jump.
			const listRect = list.getBoundingClientRect();
			const activeRect = active.getBoundingClientRect();
			if (activeRect.top < listRect.top) {
				list.scrollTop -= listRect.top - activeRect.top;
			} else if (activeRect.bottom > listRect.bottom) {
				list.scrollTop += activeRect.bottom - listRect.bottom;
			}
		});
	};

	const activateImage = () => {
		close();
		void attachImages();
	};

	const activateImportPdf = () => {
		close();
		void importLocalPdf();
	};

	const selectRoot = (index: number) => {
		setRootIndex(index);
	};

	const previewRoot = (index: number) => {
		setRootIndex(index);
		const item = ROOT_MENU_ITEMS[index];
		if (!item) return;
		if (item.kind === "section") {
			showSection(item.section);
		} else if (level === "root") {
			setSection(null);
		}
	};

	const moveRoot = (delta: number) => {
		const count = ROOT_MENU_ITEMS.length;
		setRootIndex((rootIndex + delta + count) % count);
		// Up/down only move the first-level selection; right/enter opens it.
		setSection(null);
		setQuery("");
		setActiveIndex(0);
	};

	const moveSub = (delta: number) => {
		if (visibleCount === 0) return;
		setActiveIndex((index) => (index + delta + visibleCount) % visibleCount);
		scrollActiveIntoView();
	};

	const activateRoot = () => {
		const item = ROOT_MENU_ITEMS[rootIndex];
		if (!item) return;
		if (item.kind === "image") {
			activateImage();
			return;
		}
		if (item.kind === "importPdf") {
			activateImportPdf();
			return;
		}
		enterSection(item.section, rootIndex);
	};

	const pickPath = (item: ComposerAddPathItem) => {
		if (item.attached) return;
		close(true);
		onAttachPath(item.path);
	};

	const pickSkill = (item: ComposerAddSkillItem) => {
		if (item.attached) return;
		close(true);
		onAttachSkill(item.skill);
	};

	const pickCommand = (item: ComposerAddCommandItem) => {
		close(true);
		onAttachCommand(item.command);
	};

	const pickActive = () => {
		switch (section) {
			case "papers":
				if (papers[activeIndex]) pickPath(papers[activeIndex]);
				return;
			case "files":
				if (files[activeIndex]) pickPath(files[activeIndex]);
				return;
			case "rss":
				if (rss[activeIndex]) pickPath(rss[activeIndex]);
				return;
			case "skills":
				if (skills[activeIndex]) pickSkill(skills[activeIndex]);
				return;
			case "commands":
				if (commands[activeIndex]) pickCommand(commands[activeIndex]);
				return;
		}
	};

	const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const editingSearch = event.target === searchRef.current;
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				if (level === "root") moveRoot(1);
				else moveSub(1);
				return;
			case "ArrowUp":
				event.preventDefault();
				if (level === "root") moveRoot(-1);
				else moveSub(-1);
				return;
			case "ArrowRight":
				if (level === "root") {
					const item = ROOT_MENU_ITEMS[rootIndex];
					if (item?.kind === "section") {
						event.preventDefault();
						enterSection(item.section, rootIndex);
					}
				}
				return;
			case "ArrowLeft": {
				if (level !== "sub") return;
				const input = searchRef.current;
				if (editingSearch && input) {
					const start = input.selectionStart ?? 0;
					const end = input.selectionEnd ?? 0;
					// Keep the caret usable while filtering; leave at the edge.
					if (start !== end || start > 0) return;
				}
				event.preventDefault();
				backToRoot();
				return;
			}
			case "Enter":
				event.preventDefault();
				if (level === "root") activateRoot();
				else pickActive();
				return;
			case "Escape":
				event.preventDefault();
				close();
				return;
			default:
				return;
		}
	};

	const renderList = () => {
		switch (section) {
			case "papers":
				return (
					<PathRows
						items={papers}
						activeIndex={activeIndex}
						attachedLabel={t("composer.addMenu.attached")}
						emptyLabel={t("composer.addMenu.empty")}
						directoryPaths={directoryPaths}
						paperPaths={paperPaths}
						onActive={setActiveIndex}
						onPick={pickPath}
					/>
				);
			case "files":
				return (
					<PathRows
						items={files}
						activeIndex={activeIndex}
						attachedLabel={t("composer.addMenu.attached")}
						emptyLabel={t("composer.addMenu.empty")}
						directoryPaths={directoryPaths}
						paperPaths={paperPaths}
						onActive={setActiveIndex}
						onPick={pickPath}
					/>
				);
			case "rss":
				return (
					<PathRows
						items={rss}
						activeIndex={activeIndex}
						attachedLabel={t("composer.addMenu.attached")}
						emptyLabel={t("composer.addMenu.empty")}
						directoryPaths={directoryPaths}
						paperPaths={paperPaths}
						onActive={setActiveIndex}
						onPick={pickPath}
					/>
				);
			case "skills":
				if (skills.length === 0) {
					return (
						<div className="px-2 py-3 text-muted-foreground text-xs">
							{t("composer.addMenu.empty")}
						</div>
					);
				}
				return skills.map((item, index) => (
					<MenuRow
						key={item.skill.id}
						active={activeIndex === index}
						disabled={item.attached}
						onFocus={() => setActiveIndex(index)}
						onMouseEnter={() => setActiveIndex(index)}
						onClick={() => pickSkill(item)}
						title={item.attached ? t("composer.addMenu.attached") : item.label}
					>
						<Sparkles className="size-3.5 shrink-0 text-muted-foreground" />
						<RowText
							label={cleanSkillDisplayName(item.label)}
							hint={item.hint}
						/>
						{item.attached ? (
							<Check className="size-3.5 shrink-0 text-muted-foreground" />
						) : null}
					</MenuRow>
				));
			case "commands":
				if (commands.length === 0) {
					return (
						<div className="px-2 py-3 text-muted-foreground text-xs">
							{t("composer.addMenu.empty")}
						</div>
					);
				}
				return commands.map((item, index) => (
					<MenuRow
						key={item.command.id}
						active={activeIndex === index}
						onFocus={() => setActiveIndex(index)}
						onMouseEnter={() => setActiveIndex(index)}
						onClick={() => pickCommand(item)}
						title={item.command.name}
					>
						<span className="shrink-0 font-mono text-muted-foreground">
							{item.prefix}
						</span>
						<RowText label={item.command.title} hint={item.hint} />
					</MenuRow>
				));
			default:
				return null;
		}
	};

	return (
		<Popover
			open={open}
			modal={false}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					// First level only until the pointer or arrows pick a group.
					setLevel("root");
					setRootIndex(0);
					setQuery("");
					setActiveIndex(0);
					setSection(null);
				}
			}}
		>
			<PopoverTrigger asChild>
				<PromptInputButton
					className="size-7 text-foreground"
					disabled={disabled}
					aria-label={t("composer.addMenu.tooltip")}
					title={t("composer.addMenu.tooltip")}
				>
					<Plus className="size-3.5" />
				</PromptInputButton>
			</PopoverTrigger>
			<PopoverContent
				side="top"
				align="start"
				sideOffset={8}
				aria-label={t("composer.addMenu.tooltip")}
				onKeyDown={onMenuKeyDown}
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					menuRef.current?.focus({ preventScroll: true });
				}}
				onCloseAutoFocus={(event) => {
					if (!pickedRef.current) return;
					pickedRef.current = false;
					event.preventDefault();
				}}
				className={cn(
					"max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0",
					// Width follows the visible pane; height is owned by the first
					// level so opening the second level never resizes the menu.
					section ? "w-[28rem]" : "w-40",
				)}
			>
				<div
					ref={menuRef}
					tabIndex={-1}
					className="relative w-full outline-none"
				>
					<div className="w-40 p-1">
						<MenuRow
							active={rootIndex === 0}
							disabled={disabled || picking}
							data-add-root-index={0}
							onFocus={() => selectRoot(0)}
							onMouseEnter={() => previewRoot(0)}
							onClick={activateImage}
						>
							{picking ? (
								<Spinner className="size-3.5" />
							) : (
								<ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
							)}
							<span className="min-w-0 flex-1 truncate">
								{t("composer.addMenu.image")}
							</span>
						</MenuRow>
						<MenuRow
							active={rootIndex === 1}
							disabled={disabled}
							data-add-root-index={1}
							onFocus={() => selectRoot(1)}
							onMouseEnter={() => previewRoot(1)}
							onClick={activateImportPdf}
						>
							<FileUp className="size-3.5 shrink-0 text-muted-foreground" />
							<span className="min-w-0 flex-1 truncate">
								{t("composer.addMenu.importPdf")}
							</span>
						</MenuRow>
						<div className="mx-1 my-1 h-px bg-border/60" />
						{SECTIONS.map((id, offset) => {
							const meta = SECTION_META[id];
							const Icon = meta.icon;
							const rootItemIndex = FIRST_SECTION_INDEX + offset;
							return (
								<MenuRow
									key={id}
									active={rootIndex === rootItemIndex}
									data-add-root-index={rootItemIndex}
									onMouseEnter={() => previewRoot(rootItemIndex)}
									onFocus={() => selectRoot(rootItemIndex)}
									onClick={() => enterSection(id, rootItemIndex)}
								>
									<Icon className="size-3.5 shrink-0 text-muted-foreground" />
									<span className="min-w-0 flex-1 truncate">
										{t(meta.labelKey)}
									</span>
									<ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" />
								</MenuRow>
							);
						})}
					</div>
					{section ? (
						<div className="absolute inset-y-0 right-0 left-40 flex flex-col border-border/60 border-l bg-popover">
							<div className="flex shrink-0 items-center gap-2 border-border/60 border-b px-2.5 py-2">
								<Search className="size-3.5 shrink-0 text-muted-foreground" />
								<input
									ref={searchRef}
									value={query}
									onFocus={() => setLevel("sub")}
									onChange={(event) => {
										setQuery(event.target.value);
										setActiveIndex(0);
										scrollActiveIntoView();
									}}
									placeholder={t("composer.addMenu.search", {
										section: sectionLabel,
									})}
									className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
								/>
							</div>
							<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1">
								{renderList()}
							</div>
						</div>
					) : null}
				</div>
			</PopoverContent>
		</Popover>
	);
}
