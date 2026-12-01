import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { Metadata } from "next";
import { DownloadButton } from "@/components/download-button";
import { Provider } from "@/components/provider";
import { baseOptions } from "@/lib/layout.shared";
import { ogImage, siteDescription, siteName, siteUrl } from "@/lib/site";
import { pageTree } from "@/lib/source";
import "./global.css";

export const metadata: Metadata = {
	metadataBase: new URL(siteUrl),
	title: {
		default: siteName,
		template: `%s - ${siteName}`,
	},
	description: siteDescription,
	icons: {
		icon: "/assets/agentero-app-icon.svg",
	},
	openGraph: {
		type: "website",
		siteName,
		locale: "zh_CN",
		url: "/",
		images: [
			{
				url: ogImage,
				width: 1200,
				height: 675,
			},
		],
	},
	twitter: {
		card: "summary_large_image",
		images: [ogImage],
	},
};

export default function Layout({ children }: LayoutProps<"/">) {
	return (
		<html lang="zh-CN" suppressHydrationWarning>
			<body className="flex min-h-screen flex-col">
				<Provider>
					<DocsLayout
						tree={pageTree}
						sidebar={{ banner: <DownloadButton /> }}
						{...baseOptions()}
					>
						{children}
					</DocsLayout>
				</Provider>
			</body>
		</html>
	);
}
