import { authQueryKeys } from "@better-auth-ui/core";
import { QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { TFunction } from "i18next";
import {
	ArrowUpRight,
	Building2,
	Cloud,
	LogIn,
	LogOut,
	Pencil,
	RefreshCw,
	ShieldCheck,
	Users,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	cancelAuth,
	onAuthError,
	onAuthenticated,
	onSignedOut,
	requestAuth,
	signOut,
} from "tauri-plugin-better-auth/client";
import { CloudCapabilities } from "@/components/settings/capabilities";
import { CloudUsageLine } from "@/components/settings/cloud-usage";
import {
	PageTitle,
	SettingsGroup,
	SettingsSectionLabel,
	settingsCardClassName,
} from "@/components/settings/settings-layout";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
	accountQueryClient,
	clearAccountCache,
	useAccountSession,
	useOrganizations,
} from "@/hooks/use-account";
import { accountWebOrigin } from "@/lib/account/client";
import { apiErrorMessage } from "@/lib/account/errors";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";

function openWeb(path: string, t: TFunction<"account">) {
	void openUrl(`${accountWebOrigin}${path}`).catch((error) =>
		notifyError(apiErrorMessage(t, error)),
	);
}

function SignedInAccount({ revision }: { revision: number }) {
	const { t } = useTranslation("account");
	const session = useAccountSession();
	const organizations = useOrganizations();
	const [org, setOrg] = useState<string | null>(null);
	const user = session.data?.user;
	if (!user) return null;
	const initial = (user.name || user.email || "?").slice(0, 1).toUpperCase();
	const isAdmin = "role" in user && user.role === "admin";
	return (
		<div className="space-y-5">
			<section className={settingsCardClassName}>
				<div className="flex items-center gap-4 p-4">
					<Avatar size="lg" className="size-14 shadow-sm">
						{user.image ? <AvatarImage src={user.image} alt="" /> : null}
						<AvatarFallback className="bg-primary/10 text-lg text-primary">
							{initial}
						</AvatarFallback>
					</Avatar>
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2">
							<h3 className="truncate font-semibold text-base tracking-tight">
								{user.name || user.email}
							</h3>
							<span className="inline-flex items-center gap-1.5 rounded-full bg-success-surface px-2 py-0.5 font-medium text-success-ink text-xs">
								<span className="size-1.5 rounded-full bg-success" />
								{t("signedIn")}
							</span>
						</div>
						{user.name ? (
							<p className="mt-1 truncate text-muted-foreground text-sm">
								{user.email}
							</p>
						) : null}
					</div>
					<Button
						variant="outline"
						size="sm"
						className="shrink-0 bg-background/60"
						onClick={() => openWeb("/account", t)}
					>
						<Pencil data-icon="inline-start" />
						{t("editProfile")}
					</Button>
				</div>
			</section>

			<SettingsSectionLabel>{t("capabilities.title")}</SettingsSectionLabel>
			<SettingsGroup>
				<CloudUsageLine
					subject="user"
					namespace="account"
					revision={revision}
					variant="account"
				/>
				<CloudCapabilities
					user={user.id}
					org={org}
					onOrgChange={setOrg}
					variant="account"
				/>
			</SettingsGroup>

			<SettingsSectionLabel>{t("teams")}</SettingsSectionLabel>
			<SettingsGroup>
				<div className="flex items-center justify-between gap-3 border-b border-(--hairline) px-3.5 py-3">
					<div className="flex min-w-0 items-center gap-2.5">
						<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
							<Users className="size-4" />
						</span>
						<p className="truncate text-sm font-medium">
							{t("teamMembership")}
						</p>
					</div>
					<Button
						variant="ghost"
						size="sm"
						className="shrink-0"
						onClick={() => openWeb("/teams", t)}
					>
						{t("manageTeams")}
						<ArrowUpRight data-icon="inline-end" />
					</Button>
				</div>
				{organizations.isPending ? (
					<p
						className="px-3.5 py-3 text-muted-foreground text-sm"
						role="status"
					>
						{t("loadingTeams")}
					</p>
				) : organizations.data?.length ? (
					<ul className="divide-y divide-border/50">
						{organizations.data.map((organization) => (
							<li
								key={organization.id}
								className="flex items-center gap-3 px-3.5 py-2.5"
							>
								<span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/40 text-muted-foreground ring-1 ring-(--hairline-ring)">
									<Building2 className="size-4" />
								</span>
								<span className="min-w-0 flex-1 truncate text-sm">
									{organization.name}
								</span>
								<span className="shrink-0 text-muted-foreground text-xs">
									{t("team")}
								</span>
							</li>
						))}
					</ul>
				) : (
					<div className="flex items-center gap-3 px-3.5 py-4">
						<span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground">
							<Building2 className="size-4" />
						</span>
						<p className="text-muted-foreground text-sm">{t("noTeams")}</p>
					</div>
				)}
			</SettingsGroup>

			<SettingsSectionLabel>{t("session")}</SettingsSectionLabel>
			<SettingsGroup>
				<div className="flex items-center justify-between gap-4 px-3.5 py-3">
					<div className="flex min-w-0 items-center gap-2.5">
						<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
							<LogOut className="size-4" />
						</span>
						<div className="min-w-0">
							<p className="text-sm font-medium">{t("signOut")}</p>
							<p className="mt-0.5 text-muted-foreground text-xs">
								{t("signOutDescription")}
							</p>
						</div>
					</div>
					<Button
						variant="outline"
						size="sm"
						className="shrink-0 text-destructive-ink"
						onClick={() =>
							void signOut().catch((error) =>
								notifyError(apiErrorMessage(t, error)),
							)
						}
					>
						{t("signOut")}
					</Button>
				</div>
				{isAdmin ? (
					<button
						type="button"
						className={cn(
							"flex w-full items-center gap-3 border-t border-(--hairline) px-3.5 py-3 text-left",
							"transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:ring-inset",
						)}
						onClick={() => openWeb("/admin/users", t)}
					>
						<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
							<ShieldCheck className="size-4" />
						</span>
						<span className="min-w-0 flex-1 text-sm font-medium">
							{t("administration")}
						</span>
						<ArrowUpRight className="size-4 text-muted-foreground" />
					</button>
				) : null}
			</SettingsGroup>
		</div>
	);
}

function SignedOutAccount() {
	const { t } = useTranslation("account");
	return (
		<section
			className={cn(
				settingsCardClassName,
				"flex flex-col items-center px-6 py-10 text-center",
			)}
		>
			<span className="mb-5 flex size-16 items-center justify-center rounded-2xl bg-background/80 text-primary shadow-raised ring-1 ring-(--hairline-ring)">
				<Cloud className="size-8" strokeWidth={1.5} />
			</span>
			<h3 className="font-semibold text-lg tracking-tight">
				{t("signInTitle")}
			</h3>
			<p className="mt-2 max-w-sm text-muted-foreground text-sm leading-relaxed">
				{t("signInDescription")}
			</p>
		</section>
	);
}

function AccountContent() {
	const { t } = useTranslation("account");
	const session = useAccountSession();
	const [pending, setPending] = useState(false);
	const [revision, setRevision] = useState(0);
	// The sync usage line is plain state, not a React Query entry, so the
	// refresh action has to bump its revision as well.
	const refresh = () => {
		setRevision((value) => value + 1);
		void accountQueryClient.invalidateQueries();
	};
	useEffect(() => {
		if (!isTauri()) return;
		let disposed = false;
		const cleanup: Array<() => void> = [];
		const register = (promise: Promise<() => void>) =>
			void promise.then((stop) => (disposed ? stop() : cleanup.push(stop)));
		register(
			onAuthenticated(() => {
				clearAccountCache();
				setPending(false);
				void accountQueryClient.invalidateQueries({
					queryKey: authQueryKeys.session,
				});
			}),
		);
		register(
			onSignedOut(() => {
				clearAccountCache();
				setPending(false);
			}),
		);
		register(
			onAuthError((error) => {
				setPending(false);
				if (!error.code.includes("CANCEL"))
					notifyError(apiErrorMessage(t, error));
			}),
		);
		return () => {
			disposed = true;
			cleanup.forEach((stop) => {
				stop();
			});
		};
	}, [t]);
	const start = async () => {
		setPending(true);
		try {
			const result = await requestAuth();
			if (!result.opened) await openUrl(result.url);
		} catch (error) {
			setPending(false);
			notifyError(apiErrorMessage(t, error));
		}
	};
	return (
		<>
			<PageTitle
				title={t("title")}
				actions={
					<Button
						size="icon-sm"
						variant="ghost"
						aria-label={t("refresh")}
						disabled={session.isPending}
						onClick={() => void refresh()}
					>
						<RefreshCw
							className={cn("size-3.5", session.isFetching && "animate-spin")}
							aria-hidden
						/>
					</Button>
				}
			/>
			{!session.data ? (
				<div className="space-y-4">
					<SignedOutAccount />
					<div className="flex flex-wrap items-center justify-center gap-2">
						<Button
							disabled={pending || session.isPending}
							onClick={() => void start()}
						>
							<LogIn data-icon="inline-start" />
							{t(pending ? "waiting" : "signIn")}
						</Button>
						{pending && (
							<Button
								variant="outline"
								onClick={() =>
									void cancelAuth()
										.then(() => setPending(false))
										.catch((error) => notifyError(apiErrorMessage(t, error)))
								}
							>
								{t("common.cancel")}
							</Button>
						)}
					</div>
				</div>
			) : (
				<SignedInAccount revision={revision} />
			)}
		</>
	);
}

export function AccountPane() {
	return (
		<QueryClientProvider client={accountQueryClient}>
			<AccountContent />
		</QueryClientProvider>
	);
}
