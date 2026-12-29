import { ShieldQuestion, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useAgentResponse } from "@/components/agent/hooks/use-agent-response";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Item, ItemContent } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { type PermissionRequest, respondPermission } from "@/lib/agent";

export function AgentPermissionDialog({
	permissionRequest,
	onDismiss,
}: {
	permissionRequest: PermissionRequest | null;
	/** Clear local state only after the host accepted the response. */
	onDismiss: () => void;
}) {
	const { t } = useTranslation("agent");
	const requestId = permissionRequest?.requestId;
	const { respond, busy, status } = useAgentResponse<string>({
		id: requestId ? `agent-permission:${requestId}` : null,
		modal: true,
		onRespond: async (optionId) => {
			if (!requestId) return false;
			await respondPermission(requestId, optionId);
			return true;
		},
		onResolved: onDismiss,
	});
	const title = useRef<HTMLHeadingElement>(null);
	const previousFocus = useRef<HTMLElement | null>(null);
	// A second approval can replace the first while the modal stays open.
	useLayoutEffect(() => {
		if (requestId) title.current?.focus();
	}, [requestId]);

	if (!permissionRequest) return null;
	const { paths, options } = permissionRequest;
	const hasReject = options.some(({ kind }) => kind === "reject_once");
	const kinds = new Map([
		["allow_once", t("permission.kind.allowOnce")],
		["allow_always", t("permission.kind.allowAlways")],
		["reject_once", t("permission.kind.rejectOnce")],
		["reject_always", t("permission.kind.rejectAlways")],
	]);
	return (
		<Dialog open>
			<DialogContent
				className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 sm:max-w-md"
				showCloseButton={false}
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					const active = title.current?.ownerDocument.activeElement;
					if (active instanceof HTMLElement && active !== title.current)
						previousFocus.current = active;
					title.current?.focus();
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (!title.current)
						previousFocus.current?.focus({ preventScroll: true });
				}}
				onInteractOutside={(event) => event.preventDefault()}
				onEscapeKeyDown={(event) => {
					event.preventDefault();
					if (!event.repeat && !event.isComposing) void respond(null);
				}}
			>
				<DialogHeader className="relative pr-0">
					<DialogTitle
						ref={title}
						tabIndex={-1}
						className="flex min-h-6 items-center gap-2 pr-7 leading-snug outline-none"
					>
						<ShieldQuestion className="size-4" aria-hidden />
						{t("permission.title")}
						{status === "sending" && <Spinner className="ml-auto" />}
					</DialogTitle>
					{hasReject && (
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							className="absolute -top-0.5 -right-1"
							aria-label={t("permission.deny")}
							title={t("permission.deny")}
							disabled={busy}
							onClick={() => void respond(null)}
						>
							<X />
						</Button>
					)}
				</DialogHeader>
				<section
					key={requestId}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: WebKit requires focus to scroll long permission targets with a keyboard.
					tabIndex={0}
					aria-label={t("permission.title")}
					className="agentero-scroll min-h-0 space-y-2 rounded-lg wrap-anywhere outline-none select-text focus-visible:ring-2 focus-visible:ring-ring/50"
				>
					<DialogDescription className="whitespace-pre-wrap">
						{permissionRequest.title || t("permission.defaultAction")}
					</DialogDescription>
					{paths.length > 0 && (
						<Item size="xs" variant="muted">
							<ItemContent className="min-w-0 divide-y divide-border">
								{[...new Set(paths)].map((path) => (
									<code
										key={path}
										className="py-1.5 text-xs leading-relaxed whitespace-pre-wrap first:pt-0 last:pb-0"
									>
										{path}
									</code>
								))}
							</ItemContent>
						</Item>
					)}
				</section>
				{status === "failed" && (
					<Alert variant="destructive">{t("messages.responseFailed")}</Alert>
				)}
				<DialogFooter
					key={`actions:${requestId}`}
					className="agentero-scroll max-h-[48dvh] shrink-0 flex-col gap-1.5 sm:flex-col sm:justify-start"
					aria-busy={busy}
				>
					{options.map(({ optionId, kind, name }) => {
						const label = kinds.get(kind);
						const detail = name.trim();
						return (
							<Button
								key={optionId}
								type="button"
								variant={kind === "allow_once" ? "default" : "outline"}
								className="h-auto min-h-9 flex-col gap-0.5 py-1.5 wrap-anywhere whitespace-normal"
								disabled={busy}
								onClick={() => void respond(optionId)}
							>
								{label || detail || optionId}
								{label &&
									detail &&
									detail.toLowerCase() !== label.toLowerCase() && (
										<span className="max-w-full text-xs font-normal opacity-80">
											{detail}
										</span>
									)}
							</Button>
						);
					})}
					{!hasReject && (
						<Button
							type="button"
							variant="ghost"
							disabled={busy}
							onClick={() => void respond(null)}
						>
							{t("permission.deny")}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
