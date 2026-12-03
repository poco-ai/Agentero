import { useQuery } from "@tanstack/react-query";
import { CircleHelp } from "lucide-react";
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
import { accountWebOrigin } from "@/features/account/client";
import { useOrganizations } from "@/features/account/data";
import { overviewOptions, useSpending } from "@/features/capabilities/data";
import { notifyError } from "@/lib/core/notify";
import { openExternalUrl } from "@/lib/core/open-external";

export function CloudCapabilities({
	user,
	org,
	onOrgChange,
}: {
	user: string;
	org: string | null;
	onOrgChange: (org: string | null) => void;
}) {
	const { t } = useTranslation("account"),
		organizations = useOrganizations();
	return (
		<section className="min-w-0 space-y-3">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-sm font-medium">{t("capabilities.title")}</h3>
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
			/>
		</section>
	);
}
function CapabilitySummary({
	user,
	org,
}: {
	user: string;
	org: string | null;
}) {
	const { t } = useTranslation("account"),
		query = useQuery(overviewOptions(user, org)),
		save = useSpending(user, org);
	return (
		<div className="space-y-3">
			<dl className="grid grid-cols-2 divide-x">
				{query.data?.capabilities
					.filter((row) => row.capability !== "ocr")
					.map((row) => (
						<div key={row.capability} className="px-3 first:pl-0">
							<dt className="text-xs text-muted-foreground">
								{row.capability === "embedding"
									? t("capabilities.embedding")
									: t("capabilities.translation")}
							</dt>
							<dd className="mt-0.5 text-lg font-medium tabular-nums">
								{row.remaining.toLocaleString()}
							</dd>
						</div>
					))}
			</dl>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<Label
						htmlFor="cloud-overage"
						className="text-xs text-muted-foreground"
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
								size="icon"
								className="size-6"
								aria-label={t("capabilities.help")}
							>
								<CircleHelp className="size-3.5" />
							</Button>
						</PopoverTrigger>
						<PopoverContent className="text-xs">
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
