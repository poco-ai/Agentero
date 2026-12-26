import { Cloud, CloudOff, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	getSession,
	onAuthenticated,
	onSignedOut,
	requestAuth,
} from "tauri-plugin-better-auth/client";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { accountWebOrigin } from "@/lib/account/client";
import { errorText } from "@/lib/core/error";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { isMobileApp } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { openWritingFile } from "@/lib/workspace/navigation";
import { flushAllTextEditors } from "@/lib/workspace/text-editor-flush";
import { type CloudProject, listCloudProjects } from "@/lib/writing/cloud/api";
import {
	downloadWritingCheckout,
	publishWritingCheckout,
} from "@/lib/writing/cloud/checkout";
import { useWritingCloudContext } from "./writing-cloud-context";

function useCloudAccount(open: boolean) {
	const [signedIn, setSignedIn] = useState<boolean | null>(null);
	useEffect(() => {
		if (!open) return;
		let live = true;
		const subscriptions = [
			onAuthenticated(() => {
				if (live) setSignedIn(true);
			}),
			onSignedOut(() => {
				if (live) setSignedIn(false);
			}),
		];
		void getSession({ cachedOnly: true }).then(
			(session) => {
				if (live) setSignedIn(Boolean(session));
			},
			() => {
				if (live) setSignedIn(false);
			},
		);
		return () => {
			live = false;
			for (const subscription of subscriptions)
				void subscription.then((stop) => stop()).catch(() => {});
		};
	}, [open]);
	return signedIn;
}

function CloudSignIn({ className }: { className?: string }) {
	const { t } = useTranslation("sidebar");
	const [link, setLink] = useState<string | null>(null);
	return link ? (
		<Button asChild type="button" className={className}>
			<a href={link} target="_blank" rel="noreferrer">
				{t("writing.cloudSignIn")}
			</a>
		</Button>
	) : (
		<Button
			type="button"
			className={className}
			onClick={() =>
				void requestAuth()
					.then((result) => {
						if (!result.opened) setLink(result.url);
					})
					.catch((error) => notifyError(errorText(error)))
			}
		>
			{t("writing.cloudSignIn")}
		</Button>
	);
}

const statusKeys = {
	connecting: "writing.cloudConnecting",
	offline: "writing.cloudOffline",
	saving: "writing.cloudSaving",
	saved: "writing.cloudSaved",
	denied: "writing.cloudDenied",
	error: "writing.cloudError",
} as const;

export function WritingCloudControl({
	vault,
	directory,
}: {
	vault: string;
	directory: string;
}) {
	const { t } = useTranslation("sidebar");
	const { session, state, pending } = useWritingCloudContext();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const signedIn = useCloudAccount(open);
	if (isMobileApp() || isRemoteVaultHandle(vault)) return null;
	const label = state ? t(statusKeys[state.status]) : t("writing.cloudProject");
	async function action() {
		setBusy(true);
		try {
			if (session) {
				await session.detach();
				notifySuccess(t("writing.cloudDetached"));
			} else {
				if (!(await flushAllTextEditors()))
					throw new Error(t("writing.cloudFileChanged"));
				await publishWritingCheckout(vault, directory);
				notifySuccess(t("writing.cloudPublished"));
			}
			setOpen(false);
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setBusy(false);
		}
	}
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="shrink-0 text-muted-foreground"
					aria-label={label}
					disabled={pending}
				>
					{state?.status === "offline" || state?.status === "denied" ? (
						<CloudOff aria-hidden />
					) : (
						<Cloud aria-hidden />
					)}
					{t("writing.cloudCollaborate")}
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-md">
				<DialogTitle>{t("writing.cloudProject")}</DialogTitle>
				<DialogDescription>
					{session ? label : t("writing.cloudPublishDescription")}
				</DialogDescription>
				{state?.conflict ? (
					<p className="text-sm">{t("writing.cloudConflicts")}</p>
				) : null}
				<DialogFooter>
					{signedIn === false ? <CloudSignIn /> : null}
					{signedIn && session ? (
						<Button asChild type="button" variant="outline">
							<a
								href={`${accountWebOrigin}/writing/${session.projectId}`}
								target="_blank"
								rel="noreferrer"
							>
								{t("writing.cloudOpenWeb")}
							</a>
						</Button>
					) : null}
					{signedIn ? (
						<Button
							type="button"
							disabled={busy || (Boolean(session) && state?.status !== "saved")}
							variant={session ? "outline" : "default"}
							onClick={() => void action()}
						>
							{busy ? (
								<LoaderCircle className="animate-spin" aria-hidden />
							) : null}
							{t(session ? "writing.cloudDetach" : "writing.cloudPublish")}
						</Button>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** Active cloud projects as a picker; choosing one downloads and opens it. */
export function CloudProjectPicker({
	vault,
	collection,
	onOpened,
}: {
	vault: string;
	collection: string;
	onOpened?: () => void;
}) {
	const { t } = useTranslation("sidebar");
	const signedIn = useCloudAccount(true);
	const [projects, setProjects] = useState<CloudProject[] | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		if (!signedIn) return;
		let live = true;
		void listCloudProjects()
			.then((next) => {
				if (live)
					setProjects(next.filter((project) => project.status === "active"));
			})
			.catch((error) => {
				if (!live) return;
				notifyError(errorText(error));
				setProjects([]);
			});
		return () => {
			live = false;
		};
	}, [signedIn]);
	if (signedIn === false) return <CloudSignIn className="w-full" />;
	if (!projects) {
		return (
			<div className="text-muted-foreground flex h-8 items-center gap-2 px-1 text-xs">
				<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
				{t("writing.loading")}
			</div>
		);
	}
	if (projects.length === 0) {
		return (
			<p className="text-muted-foreground px-1 text-xs">
				{t("writing.cloudEmpty")}
			</p>
		);
	}
	async function open(project: CloudProject) {
		if (busy) return;
		setBusy(true);
		try {
			const root = await downloadWritingCheckout(
				vault,
				collection,
				project,
				project.name,
			);
			onOpened?.();
			openWritingFile(root, root);
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setBusy(false);
		}
	}
	return (
		<Select
			value=""
			disabled={busy}
			onValueChange={(id) => {
				const project = projects.find((item) => item.id === id);
				if (project) void open(project);
			}}
		>
			<SelectTrigger
				className="h-8 w-full text-sm"
				aria-label={t("writing.cloudDownload")}
			>
				{busy ? (
					<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
				) : null}
				<SelectValue placeholder={t("writing.cloudDownload")} />
			</SelectTrigger>
			<SelectContent>
				{projects.map((project) => (
					<SelectItem key={project.id} value={project.id}>
						{project.name}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
