import {
	DocsBody,
	DocsDescription,
	DocsPage,
	DocsTitle,
} from "fumadocs-ui/layouts/docs/page";
import { createRelativeLink } from "fumadocs-ui/mdx";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getMDXComponents } from "@/components/mdx";
import { ogImage, siteName } from "@/lib/site";
import { source } from "@/lib/source";

function canonicalUrl(url: string) {
	return url.endsWith("/") ? url : `${url}/`;
}

function pageTitle(title: string, url: string) {
	return url === "/" ? title : `${title} - ${siteName}`;
}

export default async function Page(props: PageProps<"/[[...slug]]">) {
	const params = await props.params;
	const page = source.getPage(params.slug);
	if (!page) notFound();

	const { body: MDX, toc } = await page.data.load();

	return (
		<DocsPage
			toc={toc}
			full={page.data.full}
			footer={{ enabled: false }}
			tableOfContent={{ enabled: page.slugs.length > 0 }}
		>
			<DocsTitle>{page.data.title}</DocsTitle>
			<DocsDescription>{page.data.description}</DocsDescription>
			<DocsBody>
				<MDX
					components={getMDXComponents({
						a: createRelativeLink(source, page),
					})}
				/>
			</DocsBody>
		</DocsPage>
	);
}

export async function generateStaticParams() {
	return source.generateParams();
}

export async function generateMetadata(
	props: PageProps<"/[[...slug]]">,
): Promise<Metadata> {
	const params = await props.params;
	const page = source.getPage(params.slug);
	if (!page) notFound();

	const title = page.data.meta_title ?? page.data.title;
	const description = page.data.description;
	const url = canonicalUrl(page.url);
	const ogTitle = pageTitle(title, page.url);

	return {
		title: page.url === "/" ? { absolute: title } : title,
		description,
		alternates: {
			canonical: url,
		},
		openGraph: {
			type: "website",
			siteName,
			locale: "zh_CN",
			title: ogTitle,
			description,
			url,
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
			title: ogTitle,
			description,
			images: [ogImage],
		},
	};
}
