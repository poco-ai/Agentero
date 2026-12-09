import { useTranslation } from "react-i18next";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { ServersPane } from "./servers-pane";

export function ServersDialog({
	open,
	onOpenChange,
	vaultPath,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath: string;
}) {
	const { t } = useTranslation("settings");

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle>{t("servers.title")}</DialogTitle>
					<DialogDescription>{t("servers.hint")}</DialogDescription>
				</DialogHeader>
				<ServersPane vaultPath={vaultPath} />
			</DialogContent>
		</Dialog>
	);
}
