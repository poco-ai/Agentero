import { Check, FolderInput, Loader2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { MoveDestinationPicker } from "@/components/sidebar/file-tree/move-destination-picker";
import { Button } from "@/components/ui/button";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useVaultStore } from "@/hooks/use-app-stores";
import { matchesVault } from "@/lib/core/path";
import { currentLookupParentDir } from "@/lib/paper/library-actions";
import type { ReviewCandidate } from "@/lib/paper/openreview-discovery";
import { importOpenReviewPaper } from "@/lib/plaza/import";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";

type ImportState = "pending" | "done";
export function useReviewImports(vaultPath: string | null) {
	const [state, setState] = useState(() => new Map<string, ImportState>());
	const [lastFolder, setLastFolder] = useState<string | null>(null);
	const [scope, setScope] = useState(vaultPath);
	if ((scope || vaultPath) && !matchesVault(scope, vaultPath)) {
		setScope(vaultPath);
		setState(new Map());
		setLastFolder(null);
	}
	function update(url: string, value?: ImportState) {
		setState((prev) => {
			const next = new Map(prev);
			if (value) next.set(url, value);
			else next.delete(url);
			return next;
		});
	}
	return (candidate: ReviewCandidate, imported = false) => (
		<ImportButton
			vaultPath={vaultPath}
			selected={lastFolder}
			status={imported ? "done" : state.get(candidate.url)}
			onConfirm={async (folder) => {
				if (!vaultPath || state.has(candidate.url)) return;
				const session = currentVaultSession();
				setLastFolder(folder);
				update(candidate.url, "pending");
				const done = await importOpenReviewPaper(
					vaultPath,
					candidate.url,
					candidate.title,
					folder,
				);
				if (session.isActive())
					update(candidate.url, done ? "done" : undefined);
			}}
		/>
	);
}

function ImportButton({
	vaultPath,
	status,
	selected,
	onConfirm,
}: {
	vaultPath: string | null;
	status?: ImportState;
	selected: string | null;
	onConfirm: (folder: string) => Promise<void>;
}) {
	const { t } = useTranslation("sidebar");
	const id = useId();
	const tree = useVaultStore((s) => s.tree);
	const [open, setOpen] = useState(false);
	const [folder, setFolder] = useState("");
	const disabled = !!status || !vaultPath || isRemoteVaultHandle(vaultPath);
	return (
		<Popover
			open={open}
			onOpenChange={(value) => {
				setOpen(value);
				setFolder("");
			}}
		>
			<PopoverTrigger asChild>
				<Button type="button" variant="outline" size="xs" disabled={disabled}>
					{status === "done" ? (
						<Check aria-hidden />
					) : status === "pending" ? (
						<Loader2 className="animate-spin" aria-hidden />
					) : (
						<FolderInput aria-hidden />
					)}
					{t(
						status === "done"
							? "plaza.paperActions.imported"
							: status === "pending"
								? "plaza.huggingfacePage.importing"
								: "openReviewDiscovery.importForum",
					)}
				</Button>
			</PopoverTrigger>
			{open && (
				<MoveDestinationPicker
					vaultPath={vaultPath}
					nodes={tree}
					sourcePaths={[]}
					selectedFolder={selected ?? currentLookupParentDir()}
					newFolder={folder}
					busy={false}
					onNewFolderChange={setFolder}
					onConfirm={(path) => {
						setOpen(false);
						return onConfirm(path);
					}}
					title={t("plaza.importToFolder")}
					idPrefix={id}
					side="bottom"
				/>
			)}
		</Popover>
	);
}
