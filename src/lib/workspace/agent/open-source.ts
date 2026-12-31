import { cleanCitationHref } from "@/lib/agent/citation-href";
import { type LinkModifiers, openWebLink } from "@/lib/workspace/open-web-link";

/** Keep the host panel's own navigation for vault paths and evidence links. */
export function openAgentSource(
	source: string,
	event: LinkModifiers,
	onOpenSource?: (source: string) => void,
): void {
	const href = cleanCitationHref(source);
	if (/^https?:\/\//i.test(href)) openWebLink(href, event);
	else onOpenSource?.(source);
}
