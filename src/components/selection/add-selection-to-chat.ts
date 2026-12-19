/**
 * Add-to-chat tail shared by every selection surface (PDF viewer, plaza
 * feed, proxied web papers, text editor): publish the selection as the live
 * Agent chip, pin it, and focus the Agent rail. Surfaces keep their own
 * dismissal / selection-clearing choreography before calling this.
 */

import {
	type PublishSelectionInput,
	pinActiveSelection,
	publishSelection,
	type SelectionRecipient,
} from "@/lib/agent/selection-store";
import { chatInputRecipient } from "@/lib/workspace/agent/chat-input-surface";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";

/**
 * `recipient` pins the click's chat surface. A crop that finishes after the
 * user switched Agent tabs must still reach the tab that started the action.
 */
export function addSelectionToChat(
	payload: PublishSelectionInput,
	recipient: SelectionRecipient = chatInputRecipient(),
): void {
	publishSelection(payload);
	pinActiveSelection(recipient);
	presentAgentComposer({
		preserveCaret: true,
		scopeId: recipient.scopeId,
		recipient,
	});
}
