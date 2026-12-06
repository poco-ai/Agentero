import {
	AppWindow,
	Copy,
	FolderOpen,
	MoreHorizontal,
	PanelRightOpen,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { contextPathIcon } from "@/lib/agent/context-path-icon";
import { commands, type PresentedFile } from "@/lib/core/bindings";
import { copyTextToClipboard } from "@/lib/core/clipboard";
import { errorText } from "@/lib/core/error";
import { callApiResult, callResult } from "@/lib/core/ipc";
import { notifyError } from "@/lib/core/notify";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { joinVaultPath } from "@/lib/vault/path";
import { revealInOsLabelKey } from "@/lib/vault/reveal";
import {
	copyFilePath,
	revealFilePath,
} from "@/lib/workspace/file-path-actions";
import { openSidebarCitation } from "@/lib/workspace/sidebar-citations";
import { sidebarFileTarget } from "@/lib/workspace/sidebar-files";

type ArtifactCardProps = {
	file: PresentedFile;
	onOpen?: (file: PresentedFile) => void;
};

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
const MARKDOWN_EXTENSIONS = /\.(md|mdx|markdown)$/i;
const HTML_EXTENSIONS = /\.html?$/i;
const CODE_EXTENSIONS =
	/\.(ts|tsx|js|jsx|rs|toml|py|go|java|c|cpp|h|hpp|css|scss|xml)$/i;
const REFERENCE_EXTENSIONS = /\.(tex|bib)$/i;

function extensionOf(path: string): string {
	return path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? "";
}

function toneForPath(path: string): string {
	const ext = extensionOf(path);
	if (ext === "pdf") {
		return "bg-rose-500/10 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400";
	}
	if (IMAGE_EXTENSIONS.test(path)) {
		return "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400";
	}
	if (HTML_EXTENSIONS.test(path)) {
		return "bg-orange-500/10 text-orange-600 dark:bg-orange-500/15 dark:text-orange-400";
	}
	if (MARKDOWN_EXTENSIONS.test(path)) {
		return "bg-sky-500/10 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400";
	}
	if (ext === "json" || CODE_EXTENSIONS.test(path)) {
		return "bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400";
	}
	if (REFERENCE_EXTENSIONS.test(path)) {
		return "bg-amber-500/10 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400";
	}
	return "bg-muted text-muted-foreground";
}

export function ArtifactCard({ file, onOpen }: ArtifactCardProps) {
	const { t } = useTranslation("agent");
	const { t: tSidebar } = useTranslation("sidebar");
	const absolutePath = joinVaultPath(file.vault, file.path);
	const displayName = file.title?.trim() || basenameOf(file.path);
	const ext = extensionOf(file.path);
	const typeLabel = ext ? ext.toUpperCase() : t("artifacts.file");
	const Icon = contextPathIcon(file.path);
	const canOpenInSidebar = Boolean(sidebarFileTarget(file.vault, file.path));

	const runDesktopAction = (action: () => Promise<unknown>) => {
		void action().catch((error) => notifyError(errorText(error)));
	};

	const openFromCard = () => {
		if (onOpen) {
			onOpen(file);
			return;
		}
		runDesktopAction(() =>
			callResult(() => commands.workspaceOpenSource(file.vault, file.path)),
		);
	};

	const openWithDefaultApp = () => {
		runDesktopAction(() =>
			callApiResult(() => commands.pathOpenDefault(absolutePath)),
		);
	};

	const openInSidebar = () => {
		void openSidebarCitation(file.path, file.vault);
	};

	const reveal = () => {
		runDesktopAction(() => revealFilePath(absolutePath));
	};

	const copyRelativePath = () => {
		void copyTextToClipboard(file.path, {
			successMessage: tSidebar("fileTree.copiedPath"),
			errorMessage: tSidebar("fileTree.copyPathFailed"),
			successNotify: { duration: 2000 },
		});
	};

	return (
		<div className="group/artifact relative flex min-h-16 w-full items-center rounded-xl border border-border/70 bg-card shadow-xs transition-[box-shadow,background-color,border-color] duration-150 ease-out hover:border-border hover:bg-muted/20 hover:shadow-raised focus-within:ring-2 focus-within:ring-ring/40">
			<button
				type="button"
				className="flex min-w-0 flex-1 items-center gap-3 rounded-xl py-2.5 pr-1 pl-3 text-left outline-none"
				title={file.path}
				onClick={openFromCard}
			>
				<span
					className={cn(
						"flex size-10 shrink-0 items-center justify-center rounded-[10px]",
						toneForPath(file.path),
					)}
				>
					<Icon className="size-5" aria-hidden />
				</span>
				<span className="min-w-0 flex-1">
					<span className="block truncate font-medium text-foreground text-sm">
						{displayName}
					</span>
					<span className="mt-0.5 block text-muted-foreground text-xs">
						{typeLabel}
					</span>
				</span>
			</button>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="mr-1.5 shrink-0 text-muted-foreground opacity-70 transition-opacity group-hover/artifact:opacity-100 data-[state=open]:bg-muted data-[state=open]:opacity-100"
						aria-label={t("artifacts.actions")}
					>
						<MoreHorizontal className="size-4" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" sideOffset={6} className="w-52">
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>
							<AppWindow />
							{t("artifacts.openWith")}
						</DropdownMenuSubTrigger>
						<DropdownMenuSubContent>
							<DropdownMenuItem onSelect={openWithDefaultApp}>
								<AppWindow />
								{t("artifacts.openDefault")}
							</DropdownMenuItem>
							<DropdownMenuItem
								disabled={!canOpenInSidebar}
								onSelect={openInSidebar}
							>
								<PanelRightOpen />
								{t("artifacts.openInSidebar")}
							</DropdownMenuItem>
						</DropdownMenuSubContent>
					</DropdownMenuSub>
					<DropdownMenuSeparator />
					<DropdownMenuItem onSelect={reveal}>
						<FolderOpen />
						{tSidebar(revealInOsLabelKey())}
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem onSelect={copyRelativePath}>
						<Copy />
						{t("artifacts.copyRelativePath")}
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => copyFilePath(absolutePath)}>
						<Copy />
						{t("artifacts.copyAbsolutePath")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
