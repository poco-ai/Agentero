import { buttonVariants } from "fumadocs-ui/components/ui/button";
import { Download } from "lucide-react";

export function DownloadButton() {
	return (
		<a
			href="https://agentero.app/"
			className={`${buttonVariants({ variant: "primary" })} w-full justify-center gap-2`}
		>
			<Download className="size-4" />
			下载 Agentero
		</a>
	);
}
