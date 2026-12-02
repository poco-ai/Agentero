import { Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TreeRowActionButton } from "@/components/sidebar/tree-row-action-button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { accountSurfaceEnabled } from "@/features/account/visibility";
import { isMobileApp } from "@/lib/core/tauri";
import { joinVaultPath } from "@/lib/vault";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { NewProjectForm } from "./new-project-form";
import { CloudProjectPicker } from "./writing-cloud-controls";

export function NewProjectButton({
	vaultPath,
	parent,
}: {
	vaultPath: string;
	parent?: string;
}) {
	const { t } = useTranslation("sidebar");
	const [open, setOpen] = useState(false);
	const cloudEnabled =
		accountSurfaceEnabled && !isMobileApp() && !isRemoteVaultHandle(vaultPath);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<TreeRowActionButton
				label={t("writing.newProject")}
				trigger={(button) => <PopoverTrigger asChild>{button}</PopoverTrigger>}
			>
				<Plus className="size-3.5" aria-hidden />
			</TreeRowActionButton>
			<PopoverContent align="start" className="w-72">
				<NewProjectForm
					vaultPath={vaultPath}
					parent={parent}
					startOpen
					onCreated={() => setOpen(false)}
				/>
				{cloudEnabled ? (
					<>
						<Separator />
						<CloudProjectPicker
							vault={vaultPath}
							collection={parent ?? joinVaultPath(vaultPath, "thesis")}
							onOpened={() => setOpen(false)}
						/>
					</>
				) : null}
			</PopoverContent>
		</Popover>
	);
}
