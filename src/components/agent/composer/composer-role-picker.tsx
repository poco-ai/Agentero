import { useAgentRolesStore } from "@/hooks/use-app-stores";
/**
 * Dynamic Agent & Role Preset Picker for the Composer footer.
 *
 * Apple-design craft:
 *  - Pill trigger with subtle active-role wayfinding tint (`apple-press`)
 *  - Translucent frosted popover (`apple-glass-popover`, concentric `rounded-2xl` / `rounded-xl`)
 *  - Smooth hover & star-favorite feedback with restrained optical typography
 */

import {
	BookOpen,
	Bot,
	Check,
	ChevronDown,
	Code2,
	PenLine,
	Plus,
	Search,
	Settings2,
	Sparkles,
	Star,
	Trash2,
	X,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	type AgentRoleIcon,
	type AgentRolePreset,
	agentRolesStore,
	resolveAgentForRole,
} from "@/lib/agent/agent-roles";
import type { AgentOption } from "@/lib/agent/chat-state";
import { cn } from "@/lib/core/utils";

export function RoleIcon({
	icon,
	className,
}: {
	icon: AgentRoleIcon;
	className?: string;
}) {
	switch (icon) {
		case "pen-line":
			return <PenLine className={className} />;
		case "book-open":
			return <BookOpen className={className} />;
		case "code":
			return <Code2 className={className} />;
		case "search":
			return <Search className={className} />;
		case "bot":
			return <Bot className={className} />;
		default:
			return <Sparkles className={className} />;
	}
}

const ICON_CHOICES: AgentRoleIcon[] = [
	"pen-line",
	"book-open",
	"code",
	"search",
	"sparkles",
	"bot",
];

export type ComposerRolePickerProps = {
	options: AgentOption[];
	selectedAgent: AgentOption | undefined;
	activeRoleId: string | null;
	disabled?: boolean;
	onSelectAgent: (opt: AgentOption) => void;
	onSelectRole: (
		role: AgentRolePreset | null,
		resolvedAgent: AgentOption | null,
	) => void;
	onOpenAgentSettings?: () => void;
};

export const ComposerRolePicker = memo(function ComposerRolePicker({
	options,
	selectedAgent,
	activeRoleId,
	disabled = false,
	onSelectAgent,
	onSelectRole,
	onOpenAgentSettings,
}: ComposerRolePickerProps) {
	const { t } = useTranslation("agent");
	const roles = useAgentRolesStore((s) => s.roles);
	const favoriteAgentIds = useAgentRolesStore((s) => s.favoriteAgentIds);
	const [open, setOpen] = useState(false);
	const [editingRole, setEditingRole] = useState<
		(Partial<AgentRolePreset> & { isNew?: boolean }) | null
	>(null);

	const activeRole = useMemo(
		() => roles.find((r) => r.id === activeRoleId) ?? null,
		[roles, activeRoleId],
	);

	const sortedOptions = useMemo(() => {
		const favSet = new Set(favoriteAgentIds);
		return [...options].sort((a, b) => {
			const af = a.id && favSet.has(a.id) ? 1 : 0;
			const bf = b.id && favSet.has(b.id) ? 1 : 0;
			if (af !== bf) return bf - af;
			return a.name.localeCompare(b.name);
		});
	}, [options, favoriteAgentIds]);

	const handleSaveRole = () => {
		if (!editingRole?.name?.trim()) return;
		const saved = agentRolesStore.getState().upsertRole({
			id: editingRole.id,
			name: editingRole.name.trim(),
			description: editingRole.description?.trim() || undefined,
			icon: editingRole.icon ?? "sparkles",
			agentId: editingRole.agentId ?? null,
			modelId: editingRole.modelId?.trim() || null,
			instructions: editingRole.instructions?.trim() || undefined,
			builtin: editingRole.builtin,
		});
		const resolved = resolveAgentForRole(saved, options);
		onSelectRole(saved, resolved);
		setEditingRole(null);
	};

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setEditingRole(null);
			}}
		>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<button
							type="button"
							disabled={disabled}
							className={cn(
								"apple-press inline-flex h-7 max-w-48 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring",
								activeRole
									? "bg-brand/[0.09] text-foreground ring-1 ring-inset ring-brand/20 hover:bg-brand/[0.14]"
									: "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
								"data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground",
								disabled && "cursor-not-allowed opacity-50",
							)}
						>
							{selectedAgent?.template ? (
								<AgentLogo
									template={selectedAgent.template}
									className="size-3.5 shrink-0"
								/>
							) : (
								<Bot className="size-3.5 shrink-0" />
							)}
							<span className="truncate tracking-[-0.004em]">
								{activeRole
									? `${activeRole.name} · ${selectedAgent?.name ?? t("defaultName")}`
									: (selectedAgent?.name ?? t("defaultName"))}
							</span>
							<ChevronDown className="size-3 shrink-0 opacity-65 transition-transform duration-150 group-data-[state=open]:rotate-180" />
						</button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent side="top" className="text-xs">
					{activeRole
						? `${activeRole.name} (${selectedAgent?.name ?? t("defaultName")}) · ${t("roles.shortcutHint")}`
						: `${t("switchAgent")} · ${t("roles.shortcutHint")}`}
				</TooltipContent>
			</Tooltip>

			<PopoverContent
				align="start"
				side="top"
				sideOffset={8}
				className="apple-glass-popover w-84 rounded-2xl border-foreground/[0.08] p-3"
			>
				{editingRole ? (
					<div className="content-arrive space-y-2.5">
						<div className="flex items-center justify-between px-0.5">
							<span className="text-sm font-medium tracking-[-0.008em] text-foreground">
								{editingRole.isNew
									? t("roles.createTitle")
									: t("roles.editTitle")}
							</span>
							<button
								type="button"
								onClick={() => setEditingRole(null)}
								className="apple-press flex size-6 items-center justify-center rounded-lg text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
							>
								<X className="size-3.5" />
							</button>
						</div>
						<Input
							value={editingRole.name ?? ""}
							onChange={(e) =>
								setEditingRole((prev) =>
									prev ? { ...prev, name: e.target.value } : prev,
								)
							}
							placeholder={t("roles.namePlaceholder")}
							className="h-8 rounded-lg bg-background/85 text-xs"
							autoFocus
						/>
						<div className="flex items-center gap-1">
							{ICON_CHOICES.map((ic) => (
								<button
									key={ic}
									type="button"
									onClick={() =>
										setEditingRole((prev) =>
											prev ? { ...prev, icon: ic } : prev,
										)
									}
									className={cn(
										"apple-press flex size-7 items-center justify-center rounded-lg transition-colors",
										editingRole.icon === ic
											? "bg-brand/12 text-brand ring-1 ring-inset ring-brand/30"
											: "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
									)}
								>
									<RoleIcon icon={ic} className="size-3.5" />
								</button>
							))}
						</div>
						<div className="space-y-1.5">
							<div className="text-caption font-medium tracking-[0.01em] text-muted-foreground">
								{t("roles.bindAgent")}
							</div>
							<div className="flex flex-wrap gap-1">
								<button
									type="button"
									onClick={() =>
										setEditingRole((prev) =>
											prev ? { ...prev, agentId: null } : prev,
										)
									}
									className={cn(
										"apple-press rounded-full px-2.5 py-1 text-caption font-medium transition-colors",
										!editingRole.agentId
											? "bg-brand/12 text-foreground ring-1 ring-inset ring-brand/30"
											: "bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground",
									)}
								>
									{t("roles.autoAgent")}
								</button>
								{options.map((opt) => (
									<button
										key={opt.key}
										type="button"
										onClick={() =>
											setEditingRole((prev) =>
												prev ? { ...prev, agentId: opt.id } : prev,
											)
										}
										className={cn(
											"apple-press inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-caption font-medium transition-colors",
											editingRole.agentId === opt.id
												? "bg-brand/12 text-foreground ring-1 ring-inset ring-brand/30"
												: "bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground",
										)}
									>
										{opt.template ? (
											<AgentLogo
												template={opt.template}
												className="size-3 shrink-0"
											/>
										) : null}
										<span>{opt.name}</span>
									</button>
								))}
							</div>
						</div>
						<Textarea
							value={editingRole.instructions ?? ""}
							onChange={(e) =>
								setEditingRole((prev) =>
									prev ? { ...prev, instructions: e.target.value } : prev,
								)
							}
							placeholder={t("roles.instructionsPlaceholder")}
							rows={3}
							className="resize-none rounded-xl bg-background/85 text-xs"
						/>
						<div className="flex items-center justify-between pt-0.5">
							{editingRole.id && !editingRole.builtin ? (
								<Button
									type="button"
									variant="ghost"
									size="xs"
									className="rounded-lg text-destructive hover:text-destructive"
									onClick={() => {
										if (editingRole.id) {
											agentRolesStore.getState().deleteRole(editingRole.id);
											if (activeRoleId === editingRole.id) {
												onSelectRole(null, null);
											}
										}
										setEditingRole(null);
									}}
								>
									<Trash2 className="mr-1 size-3" />
									{t("history.delete")}
								</Button>
							) : (
								<span />
							)}
							<Button
								type="button"
								size="xs"
								className="apple-press rounded-lg"
								disabled={!editingRole.name?.trim()}
								onClick={handleSaveRole}
							>
								{t("roles.save")}
							</Button>
						</div>
					</div>
				) : (
					<div className="space-y-3">
						{/* Role Presets */}
						<div className="space-y-1">
							<div className="flex items-center justify-between px-1.5">
								<span className="text-caption font-medium tracking-[0.015em] text-muted-foreground">
									{t("roles.sectionTitle")}
								</span>
								<div className="flex items-center gap-1">
									{activeRole ? (
										<button
											type="button"
											onClick={() => {
												onSelectRole(null, null);
												setOpen(false);
											}}
											className="apple-press rounded-md px-1.5 py-0.5 text-caption text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
										>
											{t("roles.clear")}
										</button>
									) : null}
									<button
										type="button"
										aria-label={t("roles.createTitle")}
										onClick={() =>
											setEditingRole({
												isNew: true,
												name: "",
												icon: "sparkles",
												agentId: selectedAgent?.id ?? null,
												instructions: "",
											})
										}
										className="apple-press flex size-5.5 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
									>
										<Plus className="size-3.5" />
									</button>
								</div>
							</div>
							<div className="space-y-0.5">
								{roles.map((role) => {
									const resolved = resolveAgentForRole(role, options);
									const isActive = activeRoleId === role.id;
									return (
										<div
											key={role.id}
											className={cn(
												"group flex items-center gap-1 rounded-xl px-2 py-1.5 transition-colors duration-100",
												isActive
													? "bg-brand/[0.1] text-foreground ring-1 ring-inset ring-brand/20"
													: "hover:bg-foreground/[0.05]",
											)}
										>
											<button
												type="button"
												onClick={() => {
													onSelectRole(isActive ? null : role, resolved);
													setOpen(false);
												}}
												className="apple-press flex min-w-0 flex-1 items-center gap-2 text-left"
											>
												<span
													className={cn(
														"flex size-6 shrink-0 items-center justify-center rounded-lg",
														isActive
															? "bg-brand/15 text-brand"
															: "bg-foreground/[0.05] text-muted-foreground",
													)}
												>
													<RoleIcon icon={role.icon} className="size-3.5" />
												</span>
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 text-xs font-medium tracking-[-0.004em]">
														<span className="truncate">{role.name}</span>
														{resolved ? (
															<span className="truncate text-caption font-normal text-muted-foreground">
																→ {resolved.name}
															</span>
														) : null}
													</div>
												</div>
												{isActive ? (
													<Check className="size-3.5 shrink-0 text-brand" />
												) : null}
											</button>
											<button
												type="button"
												aria-label={t("roles.editTitle")}
												onClick={(e) => {
													e.stopPropagation();
													setEditingRole({ ...role, isNew: false });
												}}
												className="apple-press flex size-5.5 shrink-0 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-background/80 hover:text-foreground"
											>
												<Settings2 className="size-3" />
											</button>
										</div>
									);
								})}
							</div>
						</div>

						{/* Harnesses / Agents */}
						<div className="space-y-1 border-t border-foreground/[0.07] pt-2.5">
							<div className="flex items-center justify-between px-1.5">
								<span className="text-caption font-medium tracking-[0.015em] text-muted-foreground">
									{t("agentMenu.title")}
								</span>
								{onOpenAgentSettings ? (
									<button
										type="button"
										onClick={() => {
											setOpen(false);
											onOpenAgentSettings();
										}}
										className="text-caption text-muted-foreground transition-colors hover:text-foreground"
									>
										{t("agentMenu.openSettings")}
									</button>
								) : null}
							</div>
							<div className="max-h-44 space-y-0.5 overflow-y-auto">
								{sortedOptions.map((opt) => {
									const isSelected = opt.key === selectedAgent?.key;
									const isFav = Boolean(
										opt.id && favoriteAgentIds.includes(opt.id),
									);
									return (
										<div
											key={opt.key}
											className={cn(
												"group flex items-center gap-1 rounded-xl px-2 py-1.5 transition-colors duration-100",
												isSelected
													? "bg-foreground/[0.07] text-foreground"
													: "hover:bg-foreground/[0.045]",
											)}
										>
											<button
												type="button"
												onClick={() => {
													onSelectAgent(opt);
													setOpen(false);
												}}
												className="apple-press flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
											>
												{opt.template ? (
													<AgentLogo
														template={opt.template}
														className="size-3.5 shrink-0"
													/>
												) : (
													<Bot className="size-3.5 shrink-0 text-muted-foreground" />
												)}
												<span className="min-w-0 flex-1 truncate font-medium tracking-[-0.004em]">
													{opt.name}
												</span>
												{isSelected ? (
													<Check className="size-3.5 shrink-0 text-brand" />
												) : null}
											</button>
											{opt.id ? (
												<button
													type="button"
													aria-label={t("roles.favorite")}
													onClick={(e) => {
														e.stopPropagation();
														if (opt.id) {
															agentRolesStore
																.getState()
																.toggleFavoriteAgent(opt.id);
														}
													}}
													className={cn(
														"apple-press flex size-5.5 shrink-0 items-center justify-center rounded-lg transition-opacity hover:bg-background/80",
														isFav
															? "text-warning opacity-100"
															: "text-muted-foreground opacity-0 group-hover:opacity-100",
													)}
												>
													<Star
														className={cn("size-3", isFav && "fill-current")}
													/>
												</button>
											) : null}
										</div>
									);
								})}
							</div>
						</div>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
});
