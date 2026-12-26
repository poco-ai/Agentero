import {
	CircleCheck,
	Info,
	LoaderCircle,
	OctagonX,
	TriangleAlert,
} from "lucide-react";
import { useTheme } from "next-themes";
import { Toaster as Sonner, type ToasterProps } from "sonner";

const Toaster = ({ ...props }: ToasterProps) => {
	const { theme = "system" } = useTheme();

	return (
		<Sonner
			theme={theme as ToasterProps["theme"]}
			className="toaster group"
			position="top-right"
			closeButton
			richColors
			expand={false}
			visibleToasts={5}
			// Sit below the custom title bar (~2.5rem) so toasts don't cover traffic lights / tabs.
			offset={{ top: "2.75rem", right: "0.75rem" }}
			icons={{
				success: <CircleCheck className="size-4" />,
				info: <Info className="size-4" />,
				warning: <TriangleAlert className="size-4" />,
				error: <OctagonX className="size-4" />,
				loading: <LoaderCircle className="size-4 animate-spin" />,
			}}
			style={
				{
					"--normal-bg": "var(--popover)",
					"--normal-text": "var(--popover-foreground)",
					"--normal-border": "var(--border)",
					"--border-radius": "var(--radius-card)",
				} as React.CSSProperties
			}
			toastOptions={{
				classNames: {
					toast: "cn-toast shadow-overlay",
				},
			}}
			{...props}
		/>
	);
};

export { Toaster };
