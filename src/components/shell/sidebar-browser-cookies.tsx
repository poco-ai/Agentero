import { LogicalPosition } from "@tauri-apps/api/dpi";
import { Menu } from "@tauri-apps/api/menu";
import {
	CircleAlert,
	CircleQuestionMark,
	Clock,
	Ellipsis,
	FileUp,
	Globe,
	LoaderCircle,
	Trash2,
} from "lucide-react";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Trans, useTranslation } from "react-i18next";
import { type ApiError, callCommand, toCommandError } from "@/lib/platform/ipc";

function SiteFavicon({ domain }: { domain: string }) {
	const [failed, setFailed] = useState(false);
	if (failed)
		return (
			<Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
		);
	return (
		<img
			src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`}
			alt=""
			aria-hidden
			className="size-3.5 shrink-0 rounded-sm object-contain"
			onError={() => setFailed(true)}
		/>
	);
}

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@/components/ui/hover-card";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
	type BrowserCookieCommand,
	type BrowserCookieDomain,
	type BrowserCookiePreview,
	commands,
} from "@/generated/bindings";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { errorText } from "@/lib/core/error";
import { backgroundTasksStore } from "@/lib/jobs/background-tasks";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import {
	isCookieImportRunning,
	runCookieImport,
	startCookieImportProjection,
} from "@/lib/web-view/cookie-import-task";

const COOKIE_EDITOR_EXTENSION_ID = "dhdfnoenjedcedipmdoeibpnmpojjpce";

function cookieCommand(viewId: string, command: BrowserCookieCommand) {
	return callCommand(() =>
		commands.sidebarBrowserCookieCommand(viewId, command),
	);
}

export function isBrowserCookieError(error: ApiError) {
	return (
		error.code === "browser_cookie_snapshot_unavailable" ||
		error.code === "browser_cookie_key_unavailable"
	);
}

export function BrowserCookieRecovery({
	error,
	viewId,
	retry,
}: {
	error: ApiError;
	viewId: string;
	retry: () => void;
}) {
	const { t } = useTranslation(["app", "common"]);
	const [busy, setBusy] = useState(false);
	const recoverable = error.code === "browser_cookie_snapshot_unavailable";
	async function recover() {
		if (busy || !recoverable) return;
		setBusy(true);
		try {
			await cookieCommand(viewId, { kind: "recover" });
			retry();
		} catch (failure) {
			const blocked =
				toCommandError(failure).code === "browser_cookie_key_unavailable";
			notifyError(
				t(
					blocked
						? "sidebarBrowser.keyUnavailable"
						: "sidebarBrowser.backupFailed",
				),
			);
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="flex max-w-xs flex-col gap-3 text-xs text-muted-foreground">
			<p role="status" className="leading-relaxed">
				{t(
					recoverable
						? "sidebarBrowser.snapshotUnavailable"
						: "sidebarBrowser.keyUnavailable",
				)}
			</p>
			<div className="flex flex-wrap justify-center gap-2">
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={retry}
				>
					{t("common:tryAgain")}
				</Button>
				{recoverable && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={busy}
						onClick={() => void recover()}
					>
						{busy && <LoaderCircle className="animate-spin" aria-hidden />}
						{t("sidebarBrowser.backupAndRestart")}
					</Button>
				)}
			</div>
		</div>
	);
}

export function SidebarBrowserCookies({
	viewId = "",
	url = "",
	onReset,
	presentation = "menu",
}: {
	viewId?: string;
	url?: string;
	onReset?: () => void;
	presentation?: "menu" | "settings";
}) {
	const { t } = useTranslation(["app", "common", "settings"]);
	const menu = useRef<Menu | null>(null);
	const openingMenu = useRef(false);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			void menu.current?.close().catch(() => undefined);
		};
	}, []);
	const [busy, setBusy] = useState(false);
	const [sites, setSites] = useState<BrowserCookieDomain[] | null>(null);
	const [listing, setListing] = useState(false);
	const [restoreError, setRestoreError] = useState<ApiError>();
	const listGeneration = useRef(0);
	const refreshSites = useCallback(async () => {
		if (presentation !== "settings") return;
		const generation = ++listGeneration.current;
		setListing(true);
		try {
			const result = await cookieCommand(viewId, { kind: "list" });
			if (
				mounted.current &&
				generation === listGeneration.current &&
				result.kind === "sites"
			) {
				setRestoreError(undefined);
				setSites(result.data);
			}
		} catch (error) {
			if (!mounted.current || generation !== listGeneration.current) return;
			const failure = toCommandError(error);
			setSites(null);
			if (isBrowserCookieError(failure)) {
				setRestoreError(failure);
			} else {
				setRestoreError(undefined);
				notifyError(t("sidebarBrowser.cookieFailed"), {
					description: errorText(error),
				});
			}
		} finally {
			if (mounted.current && generation === listGeneration.current)
				setListing(false);
		}
	}, [presentation, t, viewId]);
	useEffect(() => {
		if (presentation !== "settings") return;
		const refresh = () => void refreshSites();
		refresh();
		window.addEventListener("focus", refresh);
		return () => {
			listGeneration.current += 1;
			window.removeEventListener("focus", refresh);
		};
	}, [presentation, refreshSites]);
	const [preview, setPreview] = useState<BrowserCookiePreview | null>(null);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const importHost = useRef("");
	const submittedToken = useRef<string | null>(null);
	useEffect(startCookieImportProjection, []);
	const [clear, setClear] = useState<
		"clearSite" | "clearAll" | "reset" | { domain: string } | null
	>(null);
	const closePreview = () => {
		if (busy) return;
		setPreview(null);
	};
	useOverlayRegistration(
		`browser-cookie-preview-${viewId}`,
		preview !== null,
		closePreview,
	);
	useOverlayRegistration(
		`browser-cookie-clear-${viewId}`,
		clear !== null,
		() => {
			if (!busy) setClear(null);
		},
	);
	useOverlayRegistration(`browser-cookie-busy-${viewId}`, busy, () => {});
	useEffect(() => {
		if (!preview) return;
		const host = importHost.current;
		setSelected(
			new Set(
				preview.domains
					.filter(
						(entry) =>
							host === entry.domain || host.endsWith(`.${entry.domain}`),
					)
					.map((entry) => entry.domain),
			),
		);
		return () => {
			// The task owns this selection while its native listeners become ready.
			if (submittedToken.current === preview.token) {
				submittedToken.current = null;
				return;
			}
			void cookieCommand(viewId, {
				kind: "discard",
				token: preview.token,
			}).catch(() => undefined);
		};
	}, [preview, viewId]);

	const pick = async () => {
		importHost.current = url ? new URL(url).hostname : "";
		setBusy(true);
		try {
			const result = await cookieCommand(viewId, {
				kind: "pick",
				title: t("sidebarBrowser.importCookies"),
			});
			if (result.kind === "preview" && result.data) setPreview(result.data);
		} catch (error) {
			notifyError(t("sidebarBrowser.cookieFailed"), {
				description: errorText(error),
			});
		} finally {
			setBusy(false);
		}
	};
	const openMenu = async (button: HTMLButtonElement) => {
		if (openingMenu.current || busy) return;
		const bounds = button.getBoundingClientRect();
		openingMenu.current = true;
		try {
			await menu.current?.close();
			menu.current = await Menu.new({
				items: [
					{
						text: t("sidebarBrowser.importCookies"),
						action: () => void pick(),
					},
					{ item: "Separator" },
					{
						text: t("sidebarBrowser.clearSiteCookies"),
						enabled: Boolean(url),
						action: () => setClear("clearSite"),
					},
					{
						text: t("sidebarBrowser.clearAllCookies"),
						action: () => setClear("clearAll"),
					},
					{ item: "Separator" },
					{
						text: t("sidebarBrowser.resetBrowser"),
						action: () => setClear("reset"),
					},
				],
			});
			if (!mounted.current) {
				await menu.current.close();
				return;
			}
			await menu.current.popup(new LogicalPosition(bounds.left, bounds.bottom));
		} catch (error) {
			notifyError(t("sidebarBrowser.cookieFailed"), {
				description: errorText(error),
			});
		} finally {
			openingMenu.current = false;
		}
	};
	const importing = useSyncExternalStore(
		backgroundTasksStore.subscribe,
		isCookieImportRunning,
		() => false,
	);
	const importCookies = () => {
		if (!preview || !selected.size || importing) return;
		const token = preview.token;
		submittedToken.current = token;
		const domains = [...selected];
		setPreview(null);
		runCookieImport(viewId, token, domains, () => void refreshSites());
	};
	const clearCookies = async () => {
		if (!clear || busy) return;
		setBusy(true);
		try {
			const result = await cookieCommand(
				viewId,
				typeof clear === "string"
					? { kind: clear }
					: { kind: "clearDomain", domain: clear.domain },
			);
			if (result.kind === "reset") onReset?.();
			if (result.kind === "cleared")
				notifySuccess(
					t("sidebarBrowser.cookieClearResult", { count: result.data.removed }),
				);
			setClear(null);
			await refreshSites();
		} catch (error) {
			notifyError(t("sidebarBrowser.cookieFailed"), {
				description: errorText(error),
			});
		} finally {
			setBusy(false);
		}
	};
	const toggle = (domain: string, checked: boolean) => {
		setSelected((old) => {
			const next = new Set(old);
			if (checked) next.add(domain);
			else next.delete(domain);
			return next;
		});
	};
	const issueCounts = new Map<
		"invalid" | "expired" | "partitioned" | "unsupported",
		number
	>();
	for (const issue of preview?.issues ?? [])
		if (
			issue.reason === "invalid" ||
			issue.reason === "expired" ||
			issue.reason === "partitioned" ||
			issue.reason === "unsupported"
		)
			issueCounts.set(issue.reason, (issueCounts.get(issue.reason) ?? 0) + 1);
	return (
		<>
			{presentation === "menu" ? (
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					disabled={busy}
					aria-label={t("sidebarBrowser.browserMenu")}
					aria-haspopup="menu"
					onClick={(event) => void openMenu(event.currentTarget)}
					onKeyDown={(event) => {
						if (event.key === "ArrowDown") {
							event.preventDefault();
							void openMenu(event.currentTarget);
						}
					}}
				>
					<Ellipsis aria-hidden />
				</Button>
			) : (
				<div aria-busy={busy || listing}>
					<div
						data-settings-row
						className="flex items-center justify-between gap-4 border-(--hairline) border-b px-3.5 py-2.5 min-h-10"
					>
						<span
							data-settings-label
							className="flex items-center gap-1 font-normal text-sm leading-snug text-foreground"
						>
							{t("settings:general.browser.importLabel")}
							{/* HoverCard keeps the panel open under the pointer so the steps stay selectable and the ID clickable. */}
							<HoverCard openDelay={200} closeDelay={150}>
								<HoverCardTrigger asChild>
									<button
										type="button"
										className="apple-press inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
										aria-label={t("settings:general.browser.importHelp")}
									>
										<CircleQuestionMark className="size-3.5" aria-hidden />
									</button>
								</HoverCardTrigger>
								<HoverCardContent className="w-80 select-text text-xs">
									<p className="mb-1.5">
										{t("settings:general.browser.importHelpIntro")}
									</p>
									<ol className="list-decimal space-y-0.5 pl-4">
										<li>
											<Trans
												t={t}
												i18nKey="settings:general.browser.importHelpStep1"
												values={{ id: COOKIE_EDITOR_EXTENSION_ID }}
												components={{
													id: (
														<button
															type="button"
															className="cursor-pointer break-all rounded-md bg-muted/60 px-[0.3em] py-[0.2em] font-mono select-text outline-none transition-colors duration-(--motion-duration-micro) hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
															title={t(
																"settings:general.browser.importHelpCopyId",
															)}
															onClick={() =>
																void copyTextToClipboard(
																	COOKIE_EDITOR_EXTENSION_ID,
																	{
																		successMessage: t(
																			"settings:general.browser.importHelpCopied",
																		),
																		errorMessage: t(
																			"settings:general.browser.importHelpCopyFailed",
																		),
																	},
																)
															}
														/>
													),
												}}
											/>
										</li>
										<li>{t("settings:general.browser.importHelpStep2")}</li>
										<li>{t("settings:general.browser.importHelpStep3")}</li>
									</ol>
								</HoverCardContent>
							</HoverCard>
						</span>
						<div className="flex shrink-0 items-center gap-2">
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={importing || Boolean(restoreError)}
								onClick={() => void pick()}
							>
								{importing ? (
									<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
								) : (
									<FileUp className="size-3.5" aria-hidden />
								)}
								{t("settings:general.browser.fromFile")}
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={busy || sites === null}
								onClick={() => setClear("clearAll")}
							>
								<Trash2 className="size-3.5" aria-hidden />
								{t("settings:general.browser.clearAll")}
							</Button>
						</div>
					</div>
					<p className="px-3.5 py-2 text-xs text-muted-foreground">
						{t("settings:general.browser.persistence")}
					</p>
					{restoreError ? (
						<div className="flex justify-center border-(--hairline) border-t p-4 text-center">
							<BrowserCookieRecovery
								error={restoreError}
								viewId={viewId}
								retry={() => void refreshSites()}
							/>
						</div>
					) : sites?.length ? (
						<ScrollArea className="max-h-60 border-(--hairline) border-t [&_[data-slot=scroll-area-viewport]]:max-h-60">
							<ul
								aria-label={t("settings:general.browser.sites")}
								className="divide-y divide-(--hairline)"
							>
								{sites.map((site) => (
									<li
										key={site.domain}
										className="flex items-center gap-2.5 px-3.5 py-2"
									>
										<SiteFavicon domain={site.domain} />
										<span
											className="min-w-0 flex-1 truncate text-sm"
											title={site.domain}
										>
											{site.domain}
										</span>
										<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
											{t("settings:general.browser.cookieCount", {
												count: site.count,
											})}
										</span>
										<Button
											type="button"
											variant="ghost"
											size="icon-xs"
											disabled={busy}
											aria-label={t("settings:general.browser.clearDomain", {
												domain: site.domain,
											})}
											onClick={() => setClear({ domain: site.domain })}
										>
											<Trash2 aria-hidden />
										</Button>
									</li>
								))}
							</ul>
						</ScrollArea>
					) : sites !== null ? (
						<p className="border-(--hairline) border-t px-3.5 py-4 text-sm text-muted-foreground">
							{t("settings:general.browser.empty")}
						</p>
					) : listing ? (
						<div className="flex justify-center border-(--hairline) border-t p-4">
							<LoaderCircle
								className="size-4 animate-spin text-muted-foreground"
								aria-label={t("common:loading")}
							/>
						</div>
					) : null}
				</div>
			)}
			<Dialog
				open={preview !== null}
				onOpenChange={(open) => {
					if (!open) closePreview();
				}}
			>
				<DialogContent className="w-[min(36rem,calc(100vw-2rem))]">
					<DialogHeader>
						<DialogTitle>{t("sidebarBrowser.importCookies")}</DialogTitle>
						<DialogDescription>
							{t("sidebarBrowser.cookieSharedStore")}
						</DialogDescription>
					</DialogHeader>
					{preview?.format === "netscape" ? (
						<p className="text-muted-foreground text-sm">
							{t("sidebarBrowser.netscapeLimitations")}
						</p>
					) : null}

					<ScrollArea className="max-h-[40vh] overflow-hidden [&_[data-slot=scroll-area-viewport]]:max-h-[40vh] [&_[data-slot=scroll-area-viewport]]:overflow-x-hidden">
						<div className="space-y-2 pr-1">
							{preview?.domains.map((entry) => (
								<label
									key={entry.domain}
									htmlFor={`browser-cookie-${viewId}-${entry.domain}`}
									className="flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2"
								>
									<Checkbox
										id={`browser-cookie-${viewId}-${entry.domain}`}
										checked={selected.has(entry.domain)}
										disabled={busy}
										onCheckedChange={(checked) =>
											toggle(entry.domain, checked === true)
										}
									/>
									<span className="min-w-0 flex-1 truncate text-sm">
										{entry.domain}
									</span>
									<span className="text-muted-foreground text-xs">
										{entry.count}
									</span>
								</label>
							))}
						</div>
					</ScrollArea>
					{issueCounts.size ? (
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
							{[...issueCounts].map(([reason, count]) => (
								<span key={reason} className="inline-flex items-center gap-1">
									{reason === "expired" ? (
										<Clock className="size-3" aria-hidden />
									) : (
										<CircleAlert className="size-3" aria-hidden />
									)}
									{t(`sidebarBrowser.cookieIssues.${reason}`, { count })}
								</span>
							))}
						</div>
					) : null}
					<DialogFooter className="items-center justify-between sm:justify-between">
						<div className="flex gap-1">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={
									busy || !preview || selected.size === preview.domains.length
								}
								onClick={() =>
									preview &&
									setSelected(new Set(preview.domains.map((e) => e.domain)))
								}
							>
								{t("sidebarBrowser.selectAllDomains")}
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={busy || !selected.size}
								onClick={() => setSelected(new Set())}
							>
								{t("sidebarBrowser.deselectAllDomains")}
							</Button>
						</div>
						<Button
							disabled={busy || !selected.size}
							onClick={() => void importCookies()}
						>
							{busy ? (
								<LoaderCircle className="size-4 animate-spin" aria-hidden />
							) : (
								<FileUp className="size-4" aria-hidden />
							)}
							{t("sidebarBrowser.importCookiesConfirm")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<Dialog
				open={clear !== null}
				onOpenChange={(open) => {
					if (!open && !busy) setClear(null);
				}}
			>
				<DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
					<DialogHeader>
						<DialogTitle>
							{clear && typeof clear === "object"
								? t("settings:general.browser.clearDomain", {
										domain: clear.domain,
									})
								: clear === "reset"
									? t("sidebarBrowser.resetBrowser")
									: clear === "clearSite"
										? t("sidebarBrowser.clearSiteCookies")
										: t("sidebarBrowser.clearAllCookies")}
						</DialogTitle>
						<DialogDescription>
							{clear && typeof clear === "object"
								? t("settings:general.browser.clearDomainDescription", {
										domain: clear.domain,
									})
								: clear === "reset"
									? t("sidebarBrowser.resetBrowserDescription")
									: t("sidebarBrowser.clearCookiesDescription")}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="ghost"
							disabled={busy}
							onClick={() => setClear(null)}
						>
							{t("common:cancel")}
						</Button>
						<Button
							variant="destructive"
							disabled={busy}
							onClick={() => void clearCookies()}
						>
							{busy ? (
								<LoaderCircle className="size-4 animate-spin" aria-hidden />
							) : null}
							{t("sidebarBrowser.confirmClear")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
