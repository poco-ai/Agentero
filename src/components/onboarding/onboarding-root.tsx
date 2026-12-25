import {
	ArrowRight,
	BookOpen,
	BookOpenCheck,
	FileInput,
	RefreshCw,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { AgentStepHandle } from "@/components/onboarding/steps/agent-step";
import { AgentStep } from "@/components/onboarding/steps/agent-step";
import { LayoutStep } from "@/components/onboarding/steps/layout-step";
import { ProxyStep } from "@/components/onboarding/steps/proxy-step";
import { ThemeStep } from "@/components/onboarding/steps/theme-step";
import { TranslateStep } from "@/components/onboarding/steps/translate-step";
import { VaultChoiceStep } from "@/components/onboarding/steps/vault-choice-step";
import { WelcomeStep } from "@/components/onboarding/steps/welcome-step";
import { ThemeModeSwitch } from "@/components/onboarding/theme-mode-switch";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { useSettings, useVaultStore } from "@/hooks/use-app-stores";
import { cn } from "@/lib/core/utils";
import { listenOnboardingRequest } from "@/lib/onboarding/api";
import { perfActive } from "@/lib/platform/perf";
import { isMobileApp, isTauri } from "@/lib/platform/tauri";
import { patchSettings } from "@/lib/settings/store";
import { bumpLookupOpenSignal, setZoteroOpen } from "@/lib/shell/ui-store";
import { vaultStore } from "@/lib/vault/store";
import {
	createNewVault,
	openLocalVaultPath,
} from "@/lib/workspace/vault-actions";
import type { OnboardingStepId } from "./flow";
import { onboardingFlow } from "./flow";
import {
	closeOnboarding,
	onboardingStore,
	requestOnboarding,
} from "./onboarding-store";

const useOnboardingStepper = onboardingFlow.useStepper;

function FlowDots({ index, labels }: { index: number; labels: string[] }) {
	const { t } = useTranslation("common");
	return (
		<fieldset className="flex items-center gap-1.5">
			<legend className="sr-only">{t("steps")}</legend>
			{labels.map((label, i) => (
				<span
					key={label}
					role="status"
					aria-label={label}
					className={cn(
						"h-1.5 rounded-full transition-all",
						i === index
							? "w-5 bg-primary"
							: i < index
								? "w-1.5 bg-primary/50"
								: "w-1.5 bg-muted-foreground/25",
					)}
				/>
			))}
		</fieldset>
	);
}

export function OnboardingRoot() {
	const settings = useSettings((s) => s);
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const recentVaults = useVaultStore((s) => s.recentVaults);
	const open = useStore(onboardingStore, (s) => s.open);
	const forceOpen = useStore(onboardingStore, (s) => s.forceOpen);
	const [vaultReady, setVaultReady] = useState(false);
	const nextAction = useRef<(() => void) | null>(null);
	const finishVaultSetup = (action?: () => void) => {
		nextAction.current = action ?? null;
		setVaultReady(false);
		patchSettings({ onboardingDone: true });
	};

	// Settings → main event: force the wizard open on demand.
	useEffect(() => {
		let cancelled = false;
		let unlisten: (() => void) | undefined;
		void listenOnboardingRequest(() => {
			if (!cancelled) requestOnboarding();
		}).then((off) => {
			if (cancelled) off();
			else unlisten = off;
		});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, []);

	const shouldAutoShow = useMemo(
		() =>
			isTauri() &&
			!isMobileApp() &&
			!perfActive() &&
			!settings.onboardingDone &&
			!vaultPath &&
			recentVaults.length === 0,
		[settings.onboardingDone, vaultPath, recentVaults.length],
	);

	// Auto-show for fresh installs; close once completed or vault active.
	useEffect(() => {
		if (shouldAutoShow) {
			requestOnboarding();
		} else if (!forceOpen) {
			closeOnboarding();
		}
	}, [shouldAutoShow, forceOpen]);

	// Hard guarantee: once a vault is active the wizard must never cover it.
	useEffect(() => {
		if (vaultPath) closeOnboarding();
	}, [vaultPath]);

	if (!open && !vaultReady) return null;

	return (
		<>
			{open ? (
				<OnboardingDialog onVaultCreated={() => setVaultReady(true)} />
			) : null}
			<VaultReadyDialog
				open={vaultReady}
				onOpenChange={(next) => {
					if (!next) finishVaultSetup();
				}}
				onClosed={() => {
					nextAction.current?.();
					nextAction.current = null;
					onboardingStore.setState({ vaultSetupPending: false });
				}}
				onImportPaper={() => finishVaultSetup(bumpLookupOpenSignal)}
				onImport={() => {
					closeOnboarding();
					finishVaultSetup(() => setZoteroOpen(true));
				}}
				onLater={() => finishVaultSetup()}
			/>
		</>
	);
}

function OnboardingDialog({ onVaultCreated }: { onVaultCreated: () => void }) {
	const { t } = useTranslation("onboarding");
	const reduceMotion = useReducedMotion();
	const stepper = useOnboardingStepper();
	const settings = useSettings((s) => s);
	const patch = patchSettings;
	const agentStepRef = useRef<AgentStepHandle>(null);
	/** Per-step "choice made" gate for the footer Next button. */
	const [gate, setGate] = useState<{
		id: OnboardingStepId;
		allowed: boolean;
	} | null>(null);
	const reportGate = useCallback((id: OnboardingStepId, allowed: boolean) => {
		setGate((prev) =>
			prev?.id === id && prev.allowed === allowed ? prev : { id, allowed },
		);
	}, []);

	const stepLabels = stepper.steps.map((step) => t(`steps.${step.id}`));
	const dotIndex = stepper.steps.findIndex(
		(step) => step.id === stepper.current.id,
	);

	const gated = ["translate", "layout"].includes(stepper.current.id);
	const canNext = gated
		? gate?.id === stepper.current.id && gate.allowed
		: true;
	const nextLabel = stepper.isLast
		? t("actions.finish")
		: stepper.isFirst
			? t("actions.start")
			: t("actions.next");

	const onNext = () => {
		if (stepper.isLast) {
			finish();
			return;
		}
		void stepper.next();
	};

	const onBack = () => {
		void stepper.prev();
	};

	const finish = () => {
		patch({ onboardingDone: true });
		void import("@/lib/activity").then(({ track }) => {
			track("onboarding.complete");
		});
		closeOnboarding();
	};

	const onCreateVault = () => {
		if (onboardingStore.getState().vaultSetupPending) return;
		onboardingStore.setState({ vaultSetupPending: true });
		void (async () => {
			const before = vaultStore.getState().vaultPath;
			await createNewVault();
			const after = vaultStore.getState().vaultPath;
			if (after && after !== before) onVaultCreated();
			else onboardingStore.setState({ vaultSetupPending: false });
		})();
	};

	const renderStep = () => {
		switch (stepper.current.id) {
			case "welcome":
				return <WelcomeStep />;
			case "theme":
				return <ThemeStep settings={settings} patch={patch} />;
			case "proxy":
				return <ProxyStep settings={settings} patch={patch} />;
			case "agent":
				return <AgentStep ref={agentStepRef} />;
			case "translate":
				return (
					<TranslateStep
						settings={settings}
						patch={patch}
						onUseDefault={() => void stepper.next()}
						onNextChange={reportGate}
					/>
				);
			case "layout":
				return (
					<LayoutStep
						settings={settings}
						patch={patch}
						onUseDefault={() => void stepper.next()}
						onNextChange={reportGate}
					/>
				);
			case "vault":
				return (
					<VaultChoiceStep
						onCreate={onCreateVault}
						onRestoreCloudVault={(dir) => {
							finish();
							void openLocalVaultPath(dir);
						}}
					/>
				);
		}
	};

	const currentCopy = (() => {
		switch (stepper.current.id) {
			case "theme":
				return { title: t("theme.title"), desc: t("theme.desc") };
			case "proxy":
				return { title: t("proxy.title"), desc: t("proxy.desc") };
			case "agent":
				return { title: t("agent.title"), desc: t("agent.desc") };
			case "translate":
				return { title: t("translate.title"), desc: t("translate.desc") };
			case "layout":
				return { title: t("layout.title"), desc: undefined };
			case "vault":
				return { title: t("vault.title"), desc: t("vault.desc") };
			default:
				return undefined;
		}
	})();
	const stepTitle = currentCopy?.title ?? t(`steps.${stepper.current.id}`);
	const stepDesc = currentCopy?.desc;

	return (
		<div className="fixed inset-0 z-40 flex select-none items-center justify-center bg-background p-6">
			<div
				aria-hidden
				className="pointer-events-none absolute inset-0 overflow-hidden"
			>
				<div className="absolute -top-32 -left-24 size-96 rounded-full bg-primary/10 blur-3xl" />
				<div className="absolute -right-24 -bottom-32 size-96 rounded-full bg-primary/10 blur-3xl" />
			</div>

			<div className="relative flex w-full max-w-xl flex-col overflow-hidden rounded-(--radius-dialog) bg-card shadow-dialog ring-1 ring-(--hairline-ring)">
				{/* Header: current step title + per-step action */}
				<div className="flex items-start justify-between gap-3 px-6 pt-5">
					<div className="min-w-0 max-w-md">
						{stepper.current.id === "welcome" ? null : (
							<>
								<span className="font-medium text-sm">{stepTitle}</span>
								{stepDesc ? (
									<p className="mt-1 text-muted-foreground text-xs leading-relaxed">
										{stepDesc}
									</p>
								) : null}
							</>
						)}
					</div>
					{stepper.current.id === "theme" ? (
						<ThemeModeSwitch
							value={settings.theme}
							onChange={(next) => patch({ theme: next })}
						/>
					) : null}
					{stepper.current.id === "agent" ? (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() => agentStepRef.current?.rescan()}
						>
							<RefreshCw data-icon="inline-start" />
							{t("agent.rescan")}
						</Button>
					) : null}
				</div>

				<div className="agentero-scroll max-h-[24rem] overflow-y-auto px-6 py-5">
					<AnimatePresence mode="wait" initial={false}>
						<motion.div
							key={stepper.current.id}
							initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 10 }}
							animate={{ opacity: 1, y: 0 }}
							exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -10 }}
							transition={{
								duration: reduceMotion ? 0.12 : 0.16,
								ease: "easeOut",
							}}
						>
							{renderStep()}
						</motion.div>
					</AnimatePresence>
				</div>

				{/* Footer: back + progress + next */}
				<div className="relative flex items-center justify-between gap-3 border-(--hairline) border-t px-6 py-4">
					{stepper.isFirst ? (
						<div className="w-20" aria-hidden />
					) : (
						<Button type="button" variant="ghost" onClick={onBack}>
							{t("actions.back")}
						</Button>
					)}
					{stepper.isFirst ? null : (
						<div className="absolute left-1/2 flex -translate-x-1/2 items-center">
							<FlowDots index={dotIndex} labels={stepLabels} />
						</div>
					)}
					<Button type="button" disabled={!canNext} onClick={onNext}>
						{nextLabel}
						{stepper.isFirst ? <ArrowRight data-icon="inline-end" /> : null}
					</Button>
				</div>
			</div>
		</div>
	);
}

function VaultReadyDialog({
	onClosed,
	open,
	onOpenChange,
	onImportPaper,
	onImport,
	onLater,
}: {
	onClosed: () => void;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onImportPaper: () => void;
	onImport: () => void;
	onLater: () => void;
}) {
	const { t } = useTranslation("onboarding");
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="sm:max-w-lg"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					onClosed();
				}}
			>
				<DialogHeader>
					<BookOpenCheck className="mb-2 size-8 text-primary" aria-hidden />
					<DialogTitle>{t("vault.readyTitle")}</DialogTitle>
					<DialogDescription>{t("vault.readyDesc")}</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3 sm:grid-cols-2">
					<Button
						variant="outline"
						className="h-14 justify-start gap-3"
						onClick={onImportPaper}
					>
						<FileInput className="size-4" aria-hidden />
						{t("vault.importPaper")}
					</Button>
					<Button
						variant="outline"
						className="h-14 justify-start gap-3"
						onClick={onImport}
					>
						<BookOpen className="size-4" aria-hidden />
						{t("vault.zotero")}
					</Button>
				</div>
				<DialogFooter>
					<Button type="button" variant="ghost" onClick={onLater}>
						{t("vault.explore")}
						<ArrowRight data-icon="inline-end" />
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
