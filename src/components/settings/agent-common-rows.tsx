import { ChevronDown, LoaderCircle, LogOut } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ProbeDot } from "@/components/settings/provider-card";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "@/components/ui/input-group";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { isTauri } from "@/lib/platform/tauri";
import type {
	AgentPermissionMode,
	AiResponseLanguage,
	AppSettings,
} from "@/lib/settings";
import type { ProbeStatus } from "@/lib/ui/probe-status";
import { SettingsRow } from "./settings-layout";

type Patch = (p: Partial<AppSettings>) => void;

/** Shared network proxy / mirror URL input + enable switch. */
export function NetworkProxyRow({
	htmlFor,
	label,
	description,
	proxyUrl,
	proxyEnabled,
	onProxyUrlChange,
	onCommitProxyUrl,
	onToggleProxy,
	placeholder = "http://127.0.0.1:7890",
}: {
	htmlFor: string;
	label: string;
	description?: string;
	proxyUrl: string;
	proxyEnabled: boolean;
	onProxyUrlChange: (url: string) => void;
	onCommitProxyUrl: () => void;
	onToggleProxy: (enabled: boolean) => void;
	placeholder?: string;
}) {
	return (
		<SettingsRow label={label} description={description} htmlFor={htmlFor}>
			<div className="flex items-center gap-2">
				<Input
					value={proxyUrl}
					onChange={(e) => onProxyUrlChange(e.target.value)}
					onBlur={() => onCommitProxyUrl()}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.currentTarget.blur();
						}
					}}
					placeholder={placeholder}
					spellCheck={false}
					autoComplete="off"
					disabled={!proxyEnabled || !isTauri()}
					className="h-8 w-48 text-xs"
				/>
				<Switch
					id={htmlFor}
					checked={proxyEnabled}
					disabled={!isTauri()}
					onCheckedChange={(v) => onToggleProxy(v)}
				/>
			</div>
		</SettingsRow>
	);
}

/** Resolved quick-fill preset (label already localized by the caller). */
export type InstitutionProxyPresetOption = {
	id: string;
	kind: string;
	prefix: string;
	label: string;
};

/** Institution proxy (EZProxy/WebVPN) prefix + session cookie for paywalled
 * PDF fallback, with a connection test that fetches a known paywalled DOI.
 * The access-type control leads, so CARSI mode can swap the rows below it
 * without moving the control. */
export function InstitutionProxyRow({
	htmlFor,
	label,
	description,
	prefix,
	cookie,
	prefixPlaceholder,
	cookiePlaceholder,
	cookieLabel,
	testLabel,
	testingLabel,
	loginLabel,
	presetsLabel,
	presets,
	typeRow,
	onPrefixChange,
	onCookieChange,
	onPresetSelect,
	onCommit,
	onTest,
	onLogin,
	onClearLogin,
	clearLoginLabel,
	clearingLogin = false,
	testing,
	probeStatus,
	probeLabel,
	probeDetail,
	credentialsHidden = false,
}: {
	htmlFor: string;
	label: string;
	description?: string;
	prefix: string;
	cookie: string;
	prefixPlaceholder?: string;
	cookiePlaceholder?: string;
	cookieLabel: string;
	testLabel: string;
	testingLabel: string;
	loginLabel: string;
	presetsLabel: string;
	presets: readonly InstitutionProxyPresetOption[];
	typeRow?: ReactNode;
	onPrefixChange: (v: string) => void;
	onCookieChange: (v: string) => void;
	onPresetSelect: (preset: InstitutionProxyPresetOption) => void;
	onCommit: () => void;
	onTest: () => void;
	onLogin: () => void;
	onClearLogin?: () => void;
	clearLoginLabel?: string;
	clearingLogin?: boolean;
	testing: boolean;
	probeStatus: ProbeStatus;
	probeLabel: string;
	probeDetail?: string;
	/**
	 * CARSI mode replaces the gateway fields with the publisher list: the
	 * prefix/cookie rows would only duplicate the CARSI logins below.
	 */
	credentialsHidden?: boolean;
}) {
	return (
		<>
			{typeRow}
			{credentialsHidden ? null : (
				<SettingsRow
					label={
						<span className="inline-flex items-center gap-1.5">
							{label}
							<Tooltip>
								<TooltipTrigger asChild>
									<ProbeDot
										status={probeStatus}
										configured
										label={probeLabel}
									/>
								</TooltipTrigger>
								<TooltipContent>
									{probeDetail ? `${probeLabel} · ${probeDetail}` : probeLabel}
								</TooltipContent>
							</Tooltip>
						</span>
					}
					description={description}
					htmlFor={htmlFor}
				>
					<div className="flex items-center gap-2">
						<InputGroup className="h-8 w-64 max-w-[18rem]">
							<InputGroupInput
								id={htmlFor}
								value={prefix}
								onChange={(e) => onPrefixChange(e.target.value)}
								onBlur={() => onCommit()}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.currentTarget.blur();
									}
								}}
								placeholder={prefixPlaceholder}
								spellCheck={false}
								autoComplete="off"
								disabled={!isTauri()}
								className="font-mono text-xs"
							/>
							<InputGroupAddon align="inline-end">
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<InputGroupButton
											size="icon-xs"
											disabled={!isTauri()}
											title={presetsLabel}
											aria-label={presetsLabel}
										>
											<ChevronDown />
										</InputGroupButton>
									</DropdownMenuTrigger>
									<DropdownMenuContent
										align="end"
										className="max-h-72 w-64 overflow-y-auto"
									>
										<DropdownMenuLabel className="text-xs text-muted-foreground">
											{presetsLabel}
										</DropdownMenuLabel>
										{presets.map((preset) => (
											<DropdownMenuItem
												key={preset.id}
												className="flex flex-col items-start gap-0.5"
												onSelect={() => onPresetSelect(preset)}
											>
												<span className="text-xs">{preset.label}</span>
												<span className="font-mono text-micro text-muted-foreground">
													{preset.prefix}
												</span>
											</DropdownMenuItem>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
							</InputGroupAddon>
						</InputGroup>
						<Button
							type="button"
							variant="outline"
							size="xs"
							disabled={!isTauri() || testing || !prefix.trim()}
							onClick={onTest}
						>
							{testing ? testingLabel : testLabel}
						</Button>
					</div>
				</SettingsRow>
			)}
			{credentialsHidden ? null : (
				<SettingsRow label={cookieLabel} htmlFor={`${htmlFor}-cookie`}>
					<div className="flex items-center gap-2">
						<Input
							id={`${htmlFor}-cookie`}
							value={cookie}
							onChange={(e) => onCookieChange(e.target.value)}
							onBlur={() => onCommit()}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.currentTarget.blur();
								}
							}}
							placeholder={cookiePlaceholder}
							spellCheck={false}
							autoComplete="off"
							type="password"
							disabled={!isTauri()}
							className="h-8 w-64 max-w-[18rem] font-mono text-xs"
						/>
						<Button
							type="button"
							variant="outline"
							size="xs"
							disabled={!isTauri() || !prefix.trim()}
							onClick={onLogin}
						>
							{loginLabel}
						</Button>
						{onClearLogin ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										disabled={
											!isTauri() ||
											clearingLogin ||
											(!prefix.trim() && !cookie.trim())
										}
										aria-label={clearLoginLabel}
										onClick={onClearLogin}
									>
										{clearingLogin ? (
											<LoaderCircle className="animate-spin" />
										) : (
											<LogOut />
										)}
									</Button>
								</TooltipTrigger>
								{clearLoginLabel ? (
									<TooltipContent>{clearLoginLabel}</TooltipContent>
								) : null}
							</Tooltip>
						) : null}
					</div>
				</SettingsRow>
			)}
		</>
	);
}

/**
 * Shared app-level agent prefs: permission mode and response language.
 * Id suffixes keep local vs remote panes unique when both could mount.
 */
export function AgentCommonRows({
	settings,
	patch,
	idSuffix = "",
}: {
	settings: AppSettings;
	patch: Patch;
	/** e.g. "" local, "-r" remote — applied to htmlFor / control ids. */
	idSuffix?: string;
}) {
	const { t } = useTranslation("settings");
	const permId = `agent-perm${idSuffix}`;
	const strictScopeId = `agent-strict-context-scope${idSuffix}`;
	const langId = `agent-response-language${idSuffix}`;

	return (
		<>
			<SettingsRow
				label={t("agent.permission.label")}
				description={t("agent.permission.description")}
				htmlFor={permId}
			>
				<Select
					value={settings.agentPermissionMode}
					onValueChange={(v) =>
						patch({ agentPermissionMode: v as AgentPermissionMode })
					}
				>
					<SelectTrigger id={permId} size="sm" className="min-w-[140px]">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="restricted">
							{t("agent.permission.restricted.label")}
						</SelectItem>
						<SelectItem value="ask">
							{t("agent.permission.ask.label")}
						</SelectItem>
						<SelectItem value="auto">
							{t("agent.permission.auto.label")}
						</SelectItem>
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow
				label={t("agent.strictContextScope.label")}
				description={t("agent.strictContextScope.description")}
				htmlFor={strictScopeId}
			>
				<Switch
					id={strictScopeId}
					checked={settings.agentStrictContextScope}
					onCheckedChange={(v) => patch({ agentStrictContextScope: v })}
				/>
			</SettingsRow>
			<SettingsRow label={t("agent.responseLanguage.label")} htmlFor={langId}>
				<Select
					value={settings.aiResponseLanguage}
					onValueChange={(v) =>
						patch({ aiResponseLanguage: v as AiResponseLanguage })
					}
				>
					<SelectTrigger id={langId} size="sm" className="min-w-[140px]">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="auto">
							{t("agent.responseLanguage.auto")}
						</SelectItem>
						<SelectItem value="en">{t("agent.responseLanguage.en")}</SelectItem>
						<SelectItem value="zh-CN">
							{t("agent.responseLanguage.zhCN")}
						</SelectItem>
					</SelectContent>
				</Select>
			</SettingsRow>
		</>
	);
}
