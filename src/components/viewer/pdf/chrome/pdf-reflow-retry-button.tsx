import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export function PdfReflowRetryButton({ onClick }: { onClick: () => void }) {
	const { t } = useTranslation("viewer");
	const label = t("pdf.layoutTranslate.retryReflow");
	return (
		<Button
			type="button"
			size="icon-xs"
			variant="ghost"
			title={label}
			aria-label={label}
			onClick={onClick}
		>
			<RefreshCw className="size-3.5" />
		</Button>
	);
}
