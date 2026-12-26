import { useQuery } from "@tanstack/react-query";
import { CircleQuestionMark } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	overviewOptions,
	useOrganizations,
	useSpending,
} from "@/hooks/use-account";
import { accountWebOrigin } from "@/lib/account/client";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";

export function CloudCapabilities({
	user,
	org,
	onOrgChange,
	variant = "default",
}: {
	user: string;
	org: string | null;
	onOrgChange: (org: string | null) => void;
	variant?: "default" | "account";
}) {
	const { t } = useTranslation("account"),
		organizations = useOrganizations();
	const account = variant === "account";
	return (
		<section
			className={cn(
				"min-w-0",
				account ? "border-t border-(--hairline)" : "space-y-3",
			)}
		>
			<div
				className={cn(
					"flex items-center justify-between gap-2",
					account && "border-b border-(--hairline) px-3.5 py-3",
				)}
			>
				<div className="min-w-0">
					<h3 className="text-sm font-medium">
						{account ? t("capabilities.account") : t("capabilities.title")}
					</h3>
					{account ? (
						<p className="mt-0.5 text-muted-foreground text-xs">
							{t("capabilities.accountDescription")}
						</p>
					) : null}
				</div>
				<Select
					value={org ?? "personal"}
					onValueChange={(value) =>
						onOrgChange(value === "personal" ? null : value)
					}
				>
					<SelectTrigger
						className="w-36"
						aria-label={t("capabilities.account")}
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="personal">
							{t("capabilities.personal")}
						</SelectItem>
						{organizations.data?.map((o) => (
							<SelectItem key={o.id} value={o.id}>
								{o.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<CapabilitySummary
				key={`${user}:${org ?? "personal"}`}
				user={user}
				org={org}
				variant={variant}
			/>
		</section>
	);
}
function CapabilitySummary({
	user,
	org,
	variant,
}: {
	user: string;
	org: string | null;
	variant: "default" | "account";
}) {
	const { t } = useTranslation("account"),
		query = useQuery(overviewOptions(user, org)),
		save = useSpending(user, org);
	const account = variant === "account";
	const rows = query.data?.capabilities.filter(
		(row) => row.capability !== "ocr",
	);
	return (
		<div className={cn("space-y-3", account && "space-y-4 p-3.5")}>
			<dl className={cn("grid grid-cols-2", account ? "gap-2.5" : "divide-x")}>
				{account && !rows
					? ["translation", "embedding"].map((capability) => (
							<div
								key={capability}
								className="animate-pulse rounded-lg bg-muted/50 px-3 py-2.5"
							>
								<div className="h-3 w-16 rounded bg-muted" />
								<div className="mt-2 h-5 w-12 rounded bg-muted" />
							</div>
						))
					: null}
				{rows?.map((row) => (
					<div
						key={row.capability}
						className={cn(
							account &&
								"rounded-lg bg-muted/35 px-3.5 py-2.5 ring-1 ring-(--hairline-ring)",
							!account && "px-3 first:pl-0",
						)}
					>
						<dt className="text-muted-foreground text-xs">
							{row.capability === "embedding"
								? t("capabilities.embedding")
								: t("capabilities.translation")}
						</dt>
						<dd
							className={cn(
								"mt-1 font-semibold tracking-tight tabular-nums",
								account ? "text-xl" : "text-lg",
							)}
						>
							{row.remaining.toLocaleString()}
						</dd>
						{account ? (
							<dd className="mt-0.5 text-muted-foreground text-xs">
								{t("capabilities.freeQuota")}
							</dd>
						) : null}
					</div>
				))}
			</dl>
			<div
				className={cn(
					"flex flex-wrap items-center justify-between gap-2",
					account && "border-t border-(--hairline) pt-3",
				)}
			>
				<div className="flex items-center gap-2">
					<Label
						htmlFor="cloud-overage"
						className={cn(
							account ? "text-sm" : "text-muted-foreground text-xs",
						)}
					>
						{t("capabilities.overage")}
					</Label>
					<Switch
						id="cloud-overage"
						disabled={!query.data?.canManage || save.isPending}
						checked={query.data?.spending.allowCreditOverage ?? false}
						onCheckedChange={(allowCreditOverage) => {
							if (query.data)
								save.mutate(
									{ ...query.data.spending, allowCreditOverage },
									{ onError: (error) => notifyError(error.message) },
								);
						}}
					/>
					<Popover>
						<PopoverTrigger asChild>
							<Button
								variant="ghost"
								size="icon-sm"
								className="size-5 rounded-full"
								aria-label={t("capabilities.help")}
							>
								<CircleQuestionMark className="size-3.5" aria-hidden />
							</Button>
						</PopoverTrigger>
						<PopoverContent className="max-w-64 text-xs leading-relaxed">
							{t("capabilities.description")}
						</PopoverContent>
					</Popover>
				</div>
				<Button
					variant="outline"
					size="sm"
					onClick={() =>
						void openExternalUrl(
							`${accountWebOrigin}${org ? `/orgs/${org}/credits` : "/credits"}`,
						)
					}
				>
					{t("capabilities.manage")}
				</Button>
			</div>
			{query.isError && (
				<Button
					variant="outline"
					size="sm"
					onClick={() => void query.refetch()}
				>
					{t("refresh")}
				</Button>
			)}
		</div>
	);
}
