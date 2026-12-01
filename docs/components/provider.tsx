"use client";

import { RootProvider } from "fumadocs-ui/provider/next";
import type { ReactNode } from "react";
import { i18n } from "@/lib/i18n";
import { StaticSearchDialog } from "./search";

export function Provider({ children }: { children: ReactNode }) {
	return (
		<RootProvider
			i18n={i18n}
			search={{
				SearchDialog: StaticSearchDialog,
			}}
			theme={{
				defaultTheme: "light",
			}}
		>
			{children}
		</RootProvider>
	);
}
