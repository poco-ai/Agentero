import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/site";
import { source } from "@/lib/source";

export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
	return source.getPages().map((page) => ({
		url: `${siteUrl}${page.url.endsWith("/") ? page.url : `${page.url}/`}`,
		changeFrequency: "weekly",
		priority: page.url === "/" ? 1 : 0.8,
	}));
}
