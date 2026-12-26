import { Drawer } from "@base-ui/react/drawer";
import {
	ChevronLeft,
	ChevronRight,
	Folder,
	Laptop,
	ListChecks,
	QrCode,
	Unplug,
	X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { notifyError } from "@/lib/platform/notify";
import type { useBridgeStatus } from "./hooks/use-bridge-status";
import { MobileWorkspace, type WorkspaceLocation } from "./mobile-workspace";

const root: WorkspaceLocation = { path: "", offset: 0, scroll: 0 };

export function MobileSidebar({
	open,
	onOpenChange,
	bridge,
	onForget,
	onResume,
	swipe,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	bridge: ReturnType<typeof useBridgeStatus>;
	onForget: () => void;
	onResume: () => void;
	swipe: boolean;
}) {
	const { t } = useTranslation("mobile");
	const [view, setView] = useState<"files" | "jobs" | "forget" | null>(null);
	const [stack, setStack] = useState([root]);
	const [busy, setBusy] = useState(false);
	const { status, paused, resuming } = bridge;
	const location = stack.at(-1) ?? root;

	function back() {
		if (stack.length > 1) setStack(stack.slice(0, -1));
		else setView(null);
	}

	function requestBack() {
		if (busy) return false;
		if (view) {
			back();
			return false;
		}
		onOpenChange(false);
	}

	useOverlayRegistration("mobile-sidebar", open, requestBack);

	async function disconnect(forget: boolean) {
		setBusy(true);
		try {
			await bridge.disconnect(forget);
			if (forget) onForget();
			onOpenChange(false);
		} catch {
			notifyError(t("errors.connect"));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Drawer.Root
			open={open}
			swipeDirection="left"
			onOpenChange={(next, details) => {
				if (busy) return details.cancel();
				if (
					!next &&
					(details.reason === "escape-key" ||
						details.reason === "close-watcher")
				) {
					if (requestBack() === false) details.cancel();
					return;
				}
				onOpenChange(next);
			}}
			onOpenChangeComplete={(next) => {
				if (!next) {
					setView(null);
					setStack([root]);
				}
			}}
		>
			{swipe && (
				<Drawer.SwipeArea className="fixed inset-y-20 left-0 z-10 w-2 md:hidden" />
			)}
			<Drawer.Portal>
				<Drawer.Backdrop className="mobile-scrim" />
				<Drawer.Viewport className="mobile-viewport">
					<Drawer.Popup
						className="mobile-panel mobile-side"
						initialFocus={false}
					>
						<header className="flex min-h-16 shrink-0 items-center gap-1 px-3">
							{view && (
								<Button
									variant="ghost"
									size="icon"
									aria-label={t("workspace.back")}
									disabled={busy}
									onClick={back}
								>
									<ChevronLeft className="size-5 shrink-0" />
								</Button>
							)}
							<Drawer.Title className="min-w-0 flex-1 truncate pl-2 font-semibold text-lg">
								{!view
									? t("settings.device")
									: view === "forget"
										? t("mobileShell.forget")
										: t(`workspace.${view}`)}
							</Drawer.Title>
							<Drawer.Close
								aria-label={t("settings.closeMenu")}
								className="grid size-11 place-items-center rounded-full text-muted-foreground"
							>
								<X className="size-5 shrink-0" />
							</Drawer.Close>
						</header>
						{view === "jobs" || view === "files" ? (
							<MobileWorkspace
								key={`${location.path}:${location.offset}`}
								connected={status.connected}
								view={view}
								location={location}
								onNavigate={(next, scroll) => {
									const parents = stack.slice(0, -1);
									if (scroll !== undefined)
										parents.push({ ...location, scroll });
									setStack([...parents, next]);
								}}
							/>
						) : view === "forget" ? (
							<div className="grid gap-3 overflow-y-auto px-5 pb-5">
								<p className="font-medium [overflow-wrap:anywhere]">
									{status.hostName}
								</p>
								<Drawer.Description className="mb-3 text-muted-foreground">
									{t("mobileShell.confirm")}
								</Drawer.Description>
								<Button
									disabled={busy}
									variant="destructive"
									onClick={() => disconnect(true)}
								>
									{t("mobileShell.forget")}
								</Button>
								<Button disabled={busy} variant="secondary" onClick={back}>
									{t("connect.cancel")}
								</Button>
							</div>
						) : (
							<div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-4">
								<div className="flex items-start gap-3 rounded-2xl bg-muted/70 p-4">
									<Laptop className="mt-1 size-6 shrink-0" />
									<div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
										<p className="font-semibold text-lg tracking-tight">
											{status.hostName}
										</p>
										<p className="text-sm">
											{[
												status.vaultName,
												t(
													status.connected
														? "settings.connected"
														: paused
															? "settings.paused"
															: "settings.offline",
												),
											]
												.filter(Boolean)
												.join(" · ")}
										</p>
										{status.connected && (
											<p className="mt-3 border-t pt-3 text-muted-foreground text-sm">
												{[
													t(
														status.canWrite === false
															? "settings.read"
															: "settings.write",
													),
													t(
														status.canAgent === false
															? "settings.noAgent"
															: "settings.agent",
													),
												].join(" · ")}
											</p>
										)}
									</div>
								</div>
								<div className="divide-y divide-border/60 border-b pb-3">
									{(["files", "jobs"] as const).map((item) => {
										const Icon = item === "files" ? Folder : ListChecks;
										return (
											<button
												key={item}
												type="button"
												className="flex min-h-13 w-full items-center gap-3 text-left font-medium disabled:opacity-50"
												disabled={!status.connected}
												onClick={() => setView(item)}
											>
												<Icon className="size-5 shrink-0" />
												{t(`workspace.${item}`)}
												<ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
											</button>
										);
									})}
								</div>
								<div>
									<button
										className="flex min-h-12 w-full items-center gap-3 text-left disabled:opacity-50"
										type="button"
										disabled={busy || resuming}
										onClick={() => {
											if (status.connected) void disconnect(false);
											else {
												onResume();
												onOpenChange(false);
											}
										}}
									>
										<Unplug className="size-5 shrink-0" />
										{t(
											status.connected
												? "settings.disconnect"
												: "settings.resume",
										)}
									</button>
									<button
										type="button"
										className="flex min-h-12 w-full items-center gap-3 text-left"
										onClick={() => bridge.requestPairing(null)}
									>
										<QrCode className="size-5 shrink-0" />
										{t("settings.addDevice")}
									</button>
								</div>
								<button
									type="button"
									className="mt-auto min-h-12 text-left text-destructive"
									onClick={() => setView("forget")}
								>
									{t("mobileShell.forget")}
								</button>
							</div>
						)}
					</Drawer.Popup>
				</Drawer.Viewport>
			</Drawer.Portal>
		</Drawer.Root>
	);
}
