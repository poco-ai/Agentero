import {
	AppWindow,
	Copy,
	Ellipsis,
	FolderOpen,
	PanelRightOpen,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { contextPathIcon } from "@/components/agent/path-icon";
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
import { commands, type PresentedFile } from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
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
		return "bg-destructive-surface text-destructive-ink";
	}
	if (IMAGE_EXTENSIONS.test(path)) {
		return "bg-success-surface text-success-ink";
	}
	if (HTML_EXTENSIONS.test(path) || REFERENCE_EXTENSIONS.test(path)) {
		return "bg-warning-surface text-warning-ink";
	}
	if (MARKDOWN_EXTENSIONS.test(path)) {
		return "bg-brand-surface text-brand-ink";
	}
	if (ext === "json" || CODE_EXTENSIONS.test(path)) {
		return "bg-muted text-foreground/80";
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
			callCommand(() => commands.workspaceOpenSource(file.vault, file.path)),
		);
	};

	const openWithDefaultApp = () => {
		runDesktopAction(() =>
			callCommand(() => commands.pathOpenDefault(absolutePath)),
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
		<div className="group/artifact relative flex min-h-16 w-full items-center rounded-(--radius-card) bg-card shadow-raised ring-1 ring-(--hairline-ring) transition-[box-shadow,background-color] duration-(--motion-duration-fast) ease-(--motion-ease-out) hover:bg-muted/20 hover:shadow-overlay focus-within:ring-2 focus-within:ring-ring/45">
			<button
				type="button"
				className="flex min-w-0 flex-1 items-center gap-3 rounded-(--radius-card) py-2.5 pr-1 pl-3 text-left outline-none"
				title={file.path}
				onClick={openFromCard}
			>
				<span
					className={cn(
						"flex size-10 shrink-0 items-center justify-center rounded-lg",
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
						<Ellipsis />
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
