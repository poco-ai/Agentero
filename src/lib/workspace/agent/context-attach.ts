import i18n from "@/i18n";
import {
	pinSelection,
	type SelectionRecipient,
} from "@/lib/agent/selection-store";
import { queueVisualDraftForRecipient } from "@/lib/agent/visual-context-store";
import { matchesVault } from "@/lib/core/path";
import { notifyError } from "@/lib/platform/notify";
import { currentWindowLabel } from "@/lib/platform/window-label";
import { uiStore } from "@/lib/shell/ui-store";
import {
	type ComposerAttachment,
	emitWindowEventTo,
	listenTargetedWindowEvent,
	WINDOW_EVENTS,
} from "@/lib/shell/window-events";
import { currentVaultSession } from "@/lib/vault/store";
import { chatInputRecipient } from "@/lib/workspace/agent/chat-input-surface";
import { featureWindowLabel } from "@/lib/workspace/feature-window";

const popout = featureWindowLabel("agent");
const accepted = new Set<string>();
type LocalDelivery = {
	recipient: SelectionRecipient;
	paths: string[];
	session: ReturnType<typeof currentVaultSession>;
};
let pending: LocalDelivery | undefined;
let local: ((delivery: LocalDelivery) => boolean) | undefined;

/** Keep paths local unless a detached rail owns this click. */
export function broadcastAgentAttachContext(paths: string[]) {
	const recipient = chatInputRecipient();
	const delivery = {
		recipient,
		paths: paths.filter(Boolean),
		session: currentVaultSession(),
	};
	if (!delivery.paths.length) return;
	if (
		recipient.scopeId === null &&
		uiStore.getState().featurePoppedOut.agent &&
		currentWindowLabel() !== popout
	) {
		void deliverToPopout({ paths: delivery.paths, selections: [] });
		return;
	}
	if (!local?.(delivery)) pending = delivery;
}

/** Ask which live composer will accept before sending any file or selection. */
export async function deliverToPopout(
	input: ComposerAttachment,
): Promise<boolean> {
	const session = currentVaultSession();
	const vaultPath = session.vaultPath;
	if (!vaultPath) return false;
	const requestId = crypto.randomUUID();
	const envelope = { requestId, vaultPath, sourceLabel: currentWindowLabel() };
	const delivered = await new Promise<boolean>((resolve) => {
		let sent = false;
		const finish = (ok: boolean) => {
			clearTimeout(timer);
			listen();
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), 3000);
		const listen = listenTargetedWindowEvent(
			WINDOW_EVENTS.agentComposerReceipt,
			(receipt) => {
				if (receipt.requestId !== requestId || !session.isActive()) return;
				if (receipt.kind !== "ready") {
					finish(sent && receipt.kind === "accepted");
					return;
				}
				if (sent) return;
				sent = true;
				void emitWindowEventTo(
					popout,
					WINDOW_EVENTS.agentFeatureComposerInput,
					{
						...envelope,
						kind: "deliver",
						instance: receipt.instance,
						sessionId: receipt.sessionId,
						input,
					},
				);
			},
		);
		void listen.ready.then(
			() => {
				if (!session.isActive()) return finish(false);
				void emitWindowEventTo(
					popout,
					WINDOW_EVENTS.agentFeatureComposerInput,
					{ ...envelope, kind: "probe" },
				);
			},
			() => finish(false),
		);
	});
	if (!delivered && session.isActive())
		notifyError(i18n.t("app:windows.agentMoveFailed"));
	return delivered;
}

export function subscribeComposerAttachments(
	recipient: SelectionRecipient,
	attach: (paths: string[]) => void,
) {
	const session = currentVaultSession();
	const receive = (delivery: LocalDelivery) => {
		if (
			!session.isActive() ||
			!delivery.session.isActive() ||
			delivery.recipient.scopeId !== recipient.scopeId ||
			delivery.recipient.sessionId !== recipient.sessionId
		)
			return false;
		attach(delivery.paths);
		return true;
	};
	local = receive;
	if (pending && (!pending.session.isActive() || receive(pending)))
		pending = undefined;
	const instance = crypto.randomUUID();
	const off =
		currentWindowLabel() === popout && recipient.scopeId === null
			? listenTargetedWindowEvent(
					WINDOW_EVENTS.agentFeatureComposerInput,
					(message) => {
						const { requestId, sourceLabel } = message;
						const reply = (kind: "accepted" | "rejected") =>
							void emitWindowEventTo(
								sourceLabel,
								WINDOW_EVENTS.agentComposerReceipt,
								{ requestId, kind },
							);
						if (
							!session.isActive() ||
							!matchesVault(session.vaultPath, message.vaultPath) ||
							chatInputRecipient().sessionId !== recipient.sessionId
						)
							return reply("rejected");
						if (message.kind === "probe") {
							void emitWindowEventTo(
								sourceLabel,
								WINDOW_EVENTS.agentComposerReceipt,
								{
									kind: "ready",
									requestId,
									instance,
									sessionId: recipient.sessionId,
								},
							);
							return;
						}
						if (
							message.instance !== instance ||
							message.sessionId !== recipient.sessionId
						)
							return reply("rejected");
						if (!accepted.has(requestId)) {
							for (const selection of message.input.selections)
								pinSelection(selection, recipient);
							for (const draft of message.input.visualDrafts ?? [])
								queueVisualDraftForRecipient(draft, recipient);
							attach(message.input.paths ?? []);
							accepted.add(requestId);
							if (accepted.size > 128)
								accepted.delete(accepted.values().next().value as string);
						}
						reply("accepted");
					},
				)
			: undefined;
	return () => {
		if (local === receive) local = undefined;
		off?.();
	};
}
