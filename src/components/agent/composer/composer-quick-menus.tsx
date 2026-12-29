import { Sparkles } from "lucide-react";
import { type ComponentProps, useEffect, useRef } from "react";
import { cleanSkillDisplayName } from "@/components/agent/composer/composer-inline-dom";
import { COMPOSER_MENU_SURFACE } from "@/components/agent/composer/composer-menu-surface";
import { PopoverContent } from "@/components/ui/popover";
import type { AgentSkill } from "@/lib/agent";
import type { AcpCommand } from "@/lib/agent/slash-commands";
import { cn } from "@/lib/core/utils";
import { AGENT_COMPOSER_INPUT_ATTR } from "@/lib/workspace/agent/composer-focus";

const menuContentProps: Pick<
	ComponentProps<typeof PopoverContent>,
	| "onOpenAutoFocus"
	| "onCloseAutoFocus"
	| "onMouseDown"
	| "onEscapeKeyDown"
	| "onWheel"
	| "onInteractOutside"
> = {
	onOpenAutoFocus: (event) => event.preventDefault(),
	onCloseAutoFocus: (event) => event.preventDefault(),
	onMouseDown: (event) => event.preventDefault(),
	onEscapeKeyDown: (event) => event.preventDefault(),
	onWheel: (event) => event.stopPropagation(),
	onInteractOutside: (event) => {
		if (
			event.target instanceof HTMLElement &&
			event.target.closest(
				`[${AGENT_COMPOSER_INPUT_ATTR}], [data-composer-inline-editor], [data-composer-trigger-button]`,
			)
		) {
			event.preventDefault();
		}
	},
};

/** Both menus must render inside the composer `Popover` subtree — `PopoverContent` needs its context. */
export function ComposerSkillMenu({
	baseId,
	skillOptions,
	skillActiveIndex,
	onAttachSkill,
	onSkillActiveIndexChange,
}: {
	baseId: string;
	skillOptions: AgentSkill[];
	skillActiveIndex: number;
	onAttachSkill: (skill: AgentSkill) => void;
	onSkillActiveIndexChange: (index: number) => void;
}) {
	return (
		<PopoverContent
			id={`${baseId}-skill-menu`}
			role="listbox"
			side="top"
			align="start"
			sideOffset={8}
			{...menuContentProps}
			className={COMPOSER_MENU_SURFACE}
		>
			{skillOptions.map((skill, index) => (
				<button
					key={skill.id}
					id={`${baseId}-skill-option-${index}`}
					type="button"
					role="option"
					aria-selected={skillActiveIndex === index}
					className={cn(
						"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm focus-visible:outline-none",
						skillActiveIndex === index ? "bg-muted" : "hover:bg-muted/70",
					)}
					onMouseEnter={() => onSkillActiveIndexChange(index)}
					onClick={() => onAttachSkill(skill)}
				>
					<Sparkles
						className="size-3.5 shrink-0 text-muted-foreground"
						aria-hidden
					/>
					<span className="min-w-0 flex-1 truncate">
						{cleanSkillDisplayName(skill.name)}
					</span>
					{skill.description ? (
						<span className="max-w-40 truncate text-muted-foreground text-xs">
							{skill.description}
						</span>
					) : null}
				</button>
			))}
		</PopoverContent>
	);
}

export function ComposerSlashMenu({
	baseId,
	slashOptions,
	slashActiveIndex,
	onAttachSlashCommand,
	onSlashActiveIndexChange,
}: {
	baseId: string;
	slashOptions: AcpCommand[];
	slashActiveIndex: number;
	onAttachSlashCommand: (command: AcpCommand) => void;
	onSlashActiveIndexChange: (index: number) => void;
}) {
	const listRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (slashOptions.length === 0) return;
		const activeItem = listRef.current?.children[slashActiveIndex];
		activeItem?.scrollIntoView({ block: "nearest" });
	}, [slashActiveIndex, slashOptions.length]);

	return (
		<PopoverContent
			ref={listRef}
			id={`${baseId}-slash-menu`}
			role="listbox"
			side="top"
			align="start"
			sideOffset={8}
			{...menuContentProps}
			className={cn(
				COMPOSER_MENU_SURFACE,
				"max-h-[min(22rem,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain",
			)}
		>
			{slashOptions.map((command, index) => {
				const isSkill = command.kind === "skill";
				return (
					<button
						key={command.id}
						id={`${baseId}-slash-option-${index}`}
						type="button"
						role="option"
						aria-selected={slashActiveIndex === index}
						className={cn(
							"flex w-full shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm focus-visible:outline-none",
							slashActiveIndex === index ? "bg-muted" : "hover:bg-muted/70",
						)}
						onMouseEnter={() => onSlashActiveIndexChange(index)}
						onClick={() => onAttachSlashCommand(command)}
					>
						{isSkill ? (
							<Sparkles
								className="size-3.5 shrink-0 text-muted-foreground"
								aria-hidden
							/>
						) : (
							<span className="shrink-0 font-mono text-muted-foreground">
								{command.prefix}
							</span>
						)}
						<span className="flex min-w-0 flex-1 items-center truncate">
							<span className="shrink-0 whitespace-nowrap">
								{isSkill ? cleanSkillDisplayName(command.title) : command.title}
							</span>
						</span>
						{command.description ? (
							<span className="min-w-0 max-w-40 flex-1 truncate text-muted-foreground text-xs">
								{command.description}
							</span>
						) : null}
					</button>
				);
			})}
		</PopoverContent>
	);
}
