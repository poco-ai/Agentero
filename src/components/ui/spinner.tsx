import { LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
	const { t } = useTranslation("common");
	return (
		<LoaderCircle
			data-slot="spinner"
			role="status"
			aria-label={t("loading")}
			className={cn("size-4 animate-spin", className)}
			{...props}
		/>
	);
}

export { Spinner };
