import { Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
	HelpLabel,
	SettingsGroup,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { formatLocaleTimestamp } from "@/i18n";
import { cn } from "@/lib/core/utils";
import {
	emptySyncConfig,
	type SyncBackendConfig,
	type SyncMirrorStatus,
} from "@/lib/sync/api";
import { sameMirrorTarget } from "@/lib/sync/sync-config-controller";

/** Read-only mirrors: published after each primary pass, never read back. */
export function MirrorSection({
	mirrors,
	statuses,
	live,
	onChange,
}: {
	mirrors: SyncBackendConfig[];
	statuses: SyncMirrorStatus[];
	live: Record<
		number,
		{ status: "started" | "published" | "error"; error?: string }
	>;
	onChange: (next: SyncBackendConfig[]) => void;
}) {
	const { t } = useTranslation("settings");
	const patch = (index: number, partial: Partial<SyncBackendConfig>) =>
		onChange(
			mirrors.map((mirror, i) =>
				i === index ? { ...mirror, ...partial } : mirror,
			),
		);

	const field = (
		index: number,
		key: keyof SyncBackendConfig,
		label: string,
		type: "text" | "password" = "text",
		placeholder?: string,
	) => (
		<Input
			key={String(key)}
			type={type}
			value={String(mirrors[index][key] ?? "")}
			onChange={(event) =>
				patch(index, {
					[key]: event.target.value,
				} as Partial<SyncBackendConfig>)
			}
			placeholder={placeholder}
			aria-label={label}
			className="h-8 text-xs"
		/>
	);

	return (
		<>
			<div className="mt-4 mb-1.5 flex items-center justify-between gap-2 px-1">
				<SettingsSectionLabel className="mb-0 px-0">
					<HelpLabel label={t("sync.mirrors")} help={t("sync.mirrorsHint")} />
				</SettingsSectionLabel>
				<Button
					type="button"
					size="xs"
					variant="outline"
					onClick={() => onChange([...mirrors, emptySyncConfig("webdav")])}
					disabled={mirrors.length >= 3}
				>
					<Plus data-icon="inline-start" aria-hidden />
					{t("sync.mirrorAdd")}
				</Button>
			</div>
			{mirrors.length > 0 ? (
				<SettingsGroup>
					{mirrors.map((mirror, index) => {
						const status = statuses.find((entry) =>
							sameMirrorTarget(entry.config, mirror),
						);
						const liveState = live[index];
						const liveStatus = liveState?.status;
						const dot =
							liveStatus === "error" || status?.lastError
								? "bg-destructive"
								: liveStatus === "started"
									? "bg-brand"
									: liveStatus === "published" || status?.lastSyncAt
										? "bg-success"
										: "bg-muted-foreground/35";
						const statusLabel =
							liveStatus === "started"
								? t("sync.mirrorPublishing")
								: liveStatus === "error"
									? (liveState?.error ?? t("sync.mirrorError"))
									: status?.lastError
										? t("sync.mirrorError")
										: status?.lastSyncAt
											? t("sync.mirrorLastPublished", {
													time: formatLocaleTimestamp(status.lastSyncAt),
												})
											: t("sync.mirrorNeverPublished");
						const statusTitle =
							liveStatus === "error"
								? (liveState?.error ?? statusLabel)
								: (status?.lastError ?? statusLabel);
						return (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: controlled rows, append/remove only
								key={`${mirror.backend}-${index}`}
								className="space-y-2 border-(--hairline) border-t px-3.5 py-2.5 first:border-t-0"
							>
								<div className="flex flex-wrap items-center gap-2">
									<Select
										value={mirror.backend}
										onValueChange={(value) => {
											if (
												value !== "s3" &&
												value !== "webdav" &&
												value !== "git"
											) {
												return;
											}
											patch(index, { ...emptySyncConfig(value) });
										}}
									>
										<SelectTrigger
											size="sm"
											className="w-36"
											aria-label={t("sync.mirrorBackend")}
										>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="webdav">
												{t("sync.backendWebdav")}
											</SelectItem>
											<SelectItem value="git">
												{t("sync.backendGit")}
											</SelectItem>
											<SelectItem value="s3">{t("sync.backendS3")}</SelectItem>
										</SelectContent>
									</Select>
									<span
										role="status"
										aria-label={statusLabel}
										title={statusTitle}
										className={cn("size-2 rounded-full", dot)}
									/>
									<span className="text-muted-foreground text-xs">
										{t("sync.mirrorReadOnly")}
									</span>
									<Button
										type="button"
										size="icon-sm"
										variant="ghost"
										className="ml-auto text-muted-foreground hover:text-destructive-ink"
										aria-label={t("sync.mirrorRemove")}
										onClick={() =>
											onChange(mirrors.filter((_, i) => i !== index))
										}
									>
										<Trash2 className="size-3.5" aria-hidden />
									</Button>
								</div>
								<div className="grid gap-2 sm:grid-cols-2">
									{mirror.backend === "webdav" ? (
										<>
											{field(
												index,
												"webdavUrl",
												t("sync.serverUrl"),
												"text",
												"https://dav.example.com/dav/agentero/",
											)}
											{field(index, "webdavUsername", t("sync.username"))}
											{field(
												index,
												"webdavPassword",
												t("sync.password"),
												"password",
											)}
										</>
									) : mirror.backend === "git" ? (
										<>
											{field(
												index,
												"gitRemote",
												t("sync.gitRemote"),
												"text",
												"git@github.com:you/vault.git",
											)}
											{field(index, "gitBranch", t("sync.gitBranch"))}
										</>
									) : (
										<>
											{field(index, "endpoint", t("sync.endpoint"))}
											{field(index, "bucket", t("sync.bucket"))}
											{field(index, "prefix", t("sync.prefix"))}
											{field(index, "accessKey", t("sync.accessKey"))}
											{field(
												index,
												"secretKey",
												t("sync.secretKey"),
												"password",
											)}
											{field(
												index,
												"userAgent",
												t("sync.userAgent"),
												"text",
												t("sync.mirrorUserAgentPlaceholder"),
											)}
											<Input
												key="minRequestIntervalMs"
												type="number"
												min={0}
												max={60000}
												step={100}
												value={
													mirror.minRequestIntervalMs
														? String(mirror.minRequestIntervalMs)
														: ""
												}
												onChange={(event) => {
													const raw = event.target.value.trim();
													if (!raw) {
														patch(index, { minRequestIntervalMs: undefined });
														return;
													}
													const parsed = Number.parseInt(raw, 10);
													patch(index, {
														minRequestIntervalMs:
															Number.isNaN(parsed) || parsed <= 0
																? undefined
																: parsed,
													});
												}}
												placeholder={t("sync.minRequestIntervalMs")}
												aria-label={t("sync.minRequestIntervalMs")}
												title={t("sync.minRequestIntervalMsHint")}
												className="h-8 text-xs"
											/>
										</>
									)}
								</div>
							</div>
						);
					})}
				</SettingsGroup>
			) : null}
		</>
	);
}
