/**
 * Compatibility re-export of the Tier-1 notification port (`@/lib/platform/notify`).
 * New code in `src/lib/` should import from `@/lib/platform/notify` directly so
 * lower tiers never depend on `src/lib/shell/`.
 */

export {
	type ActionOptions,
	dismissNotify,
	errorMessage,
	isLikelyNetworkFailure,
	type NotifyOptions,
	type NotifySink,
	type NotifySinkPayload,
	type NotifyToastKind,
	notifyAction,
	notifyError,
	notifyInfo,
	notifyReminder,
	notifySuccess,
	notifyUndo,
	notifyWarning,
	type ReminderOptions,
	registerNotifySink,
	setNetworkFailureReporter,
	type UndoOptions,
} from "@/lib/platform/notify";
