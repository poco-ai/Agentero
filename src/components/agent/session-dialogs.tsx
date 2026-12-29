import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useAgentSessionStoreApi } from "@/hooks/use-agent-scope";
import { useImeGuard } from "@/hooks/use-ime-guard";
import type { AgentSessionStoreApi } from "@/lib/agent/agent-session-store";
import type { AcpDeleteSessionResult } from "@/lib/agent/api";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";

type SessionDialogProps = {
	title: string;
	onClose: () => void;
	returnFocus?: HTMLElement | null;
};

function restoreFocus(event: Event, element?: HTMLElement | null) {
	if (!element?.isConnected) return;
	event.preventDefault();
	element.focus({ preventScroll: true });
}

export function SessionRenameDialog({
	title,
	onClose,
	returnFocus,
	onRename,
}: SessionDialogProps & { onRename: (value: string) => void }) {
	const { t } = useTranslation(["agent", "common"]);
	const [draft, setDraft] = useState(title);
	const { compositionProps, isBlockedByIme } = useImeGuard();
	const input = useRef<HTMLInputElement>(null);
	const save = () => {
		const value = draft.trim();
		if (!value) return;
		if (value !== title) onRename(value);
		onClose();
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				data-history-rename=""
				aria-describedby={undefined}
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					input.current?.select();
				}}
				onCloseAutoFocus={(event) => restoreFocus(event, returnFocus)}
				onEscapeKeyDown={(event) => {
					if (isBlockedByIme(event)) event.preventDefault();
				}}
			>
				<DialogHeader>
					<DialogTitle>{t("history.rename")}</DialogTitle>
				</DialogHeader>
				<Input
					ref={input}
					value={draft}
					aria-label={t("history.renameAria")}
					onChange={(event) => setDraft(event.target.value)}
					{...compositionProps}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !isBlockedByIme(event)) {
							event.preventDefault();
							save();
						}
					}}
				/>
				<DialogFooter>
					<Button type="button" variant="ghost" onClick={onClose}>
						{t("common:cancel")}
					</Button>
					<Button type="button" disabled={!draft.trim()} onClick={save}>
						{t("common:save")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function SessionDeleteDialog({
	title,
	sessionId,
	store,
	onClose,
	returnFocus,
	onDelete,
}: SessionDialogProps & {
	sessionId: string;
	store?: AgentSessionStoreApi | null;
	onDelete: () => Promise<AcpDeleteSessionResult | undefined>;
}) {
	const scope = useAgentSessionStoreApi();
	const owner = store === undefined ? scope : store;
	useLayoutEffect(() => {
		if (!owner) return;
		owner.setState({ pendingDeleteId: sessionId });
		return () => {
			if (owner.getState().pendingDeleteId === sessionId)
				owner.setState({ pendingDeleteId: null });
		};
	}, [owner, sessionId]);
	const { t } = useTranslation(["agent", "common"]);
	const [deleting, setDeleting] = useState(false);
	const locked = useRef(false);
	const confirm = async () => {
		if (locked.current) return;
		locked.current = true;
		setDeleting(true);
		try {
			const result = await onDelete();
			// The host may hide its local entry even when a provider keeps its copy.
			if (result?.agentError) {
				notifyError(t("history.deleteAgentFailed"), {
					description: result.agentError,
				});
			}
			onClose();
		} catch (error) {
			locked.current = false;
			setDeleting(false);
			notifyError(errorText(error) || t("history.deleteFailed"));
		}
	};
	return (
		<AlertDialog
			open
			onOpenChange={(open) => {
				if (!open && !locked.current) onClose();
			}}
		>
			<AlertDialogContent
				size="sm"
				data-history-delete-confirm=""
				className="z-(--z-modal) max-w-[calc(100vw-2rem)] shadow-dialog"
				onCloseAutoFocus={(event) => restoreFocus(event, returnFocus)}
			>
				<AlertDialogHeader>
					<AlertDialogTitle>{t("history.deleteConfirmTitle")}</AlertDialogTitle>
					<AlertDialogDescription className="line-clamp-3 [overflow-wrap:anywhere]">
						{title}
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel disabled={deleting}>
						{t("common:cancel")}
					</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						disabled={deleting}
						onClick={(event) => {
							event.preventDefault();
							void confirm();
						}}
					>
						{deleting && <Spinner />}
						{t("history.delete")}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
