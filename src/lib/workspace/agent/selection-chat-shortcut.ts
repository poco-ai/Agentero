import { runSelectionAddToChat } from "@/lib/agent/selection-quick-chat";
import { pinActiveSelection } from "@/lib/agent/selection-store";
import { chatInputRecipient } from "@/lib/workspace/agent/chat-input-surface";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { toggleSidebarTabs } from "@/lib/workspace/sidebar-tabs";

export function runChatShortcut(explicitSelection = false) {
	if (runSelectionAddToChat()) return;
	const recipient = chatInputRecipient();
	if (pinActiveSelection(recipient) || explicitSelection) {
		presentAgentComposer({
			preserveCaret: true,
			scopeId: recipient.scopeId,
			recipient,
		});
	} else {
		toggleSidebarTabs();
	}
}
