"use client";

import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { isValidElement, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
	citationLabelFromHref,
	evidenceCitationLabel,
	isCitationStatusLabel,
	rewriteCitationHrefToPdf,
} from "@/lib/agent/citation-href";
import { cn } from "@/lib/core/utils";
import { openExternalUrl } from "@/lib/platform/open-external";
import { openAgentSource } from "@/lib/workspace/agent/open-source";

type AgentCitationLinkProps = ComponentPropsWithoutRef<"a"> & {
	node?: {
		properties?: Record<string, unknown>;
	};
	children?: ReactNode;
	onOpenSource?: (source: string) => void;
};

function hrefFromProps(
	href: string | undefined,
	node: AgentCitationLinkProps["node"],
): string {
	if (href?.trim()) return href.trim();
	const fromNode = node?.properties?.href;
	return typeof fromNode === "string" ? fromNode.trim() : "";
}

/** Flatten simple React children to a label string when possible. */
function labelFromChildren(children: ReactNode): string {
	if (typeof children === "string" || typeof children === "number") {
		return String(children).trim();
	}
	if (Array.isArray(children)) {
		return children.map(labelFromChildren).filter(Boolean).join("").trim();
	}
	if (isValidElement<{ children?: ReactNode }>(children)) {
		return labelFromChildren(children.props.children);
	}
	return "";
}

export function AgentCitationLink({
	href,
	children,
	onOpenSource,
	className: _streamdownClassName,
	node,
	target: _target,
	rel: _rel,
	...props
}: AgentCitationLinkProps) {
	const { t } = useTranslation("aiElements");
	const rawHref = hrefFromProps(href, node);
	const incomplete = rawHref === "streamdown:incomplete-link";
	const resolvedHref = useMemo(() => {
		if (!rawHref || incomplete) return rawHref;
		return rewriteCitationHrefToPdf(rawHref);
	}, [rawHref, incomplete]);

	const isExternal = Boolean(
		resolvedHref && !incomplete && /^https?:\/\//i.test(resolvedHref),
	);
	const handleClick = useCallback(
		(event: React.MouseEvent<HTMLAnchorElement>) => {
			event.preventDefault();
			if (!resolvedHref || incomplete) return;
			openAgentSource(resolvedHref, event, onOpenSource);
		},
		[resolvedHref, incomplete, onOpenSource],
	);
	const handleAuxClick = useCallback(
		(event: React.MouseEvent<HTMLAnchorElement>) => {
			if (event.button !== 1 || !isExternal || !resolvedHref) return;
			event.preventDefault();
			openExternalUrl(resolvedHref);
		},
		[isExternal, resolvedHref],
	);
	const handleDragStart = useCallback(
		(event: React.DragEvent<HTMLAnchorElement>) => {
			event.preventDefault();
		},
		[],
	);
	const externalLinkProps = isExternal
		? { target: "_blank", rel: "noopener noreferrer" }
		: {};

	const rawLabel = labelFromChildren(children);
	const label = useMemo(() => {
		if (rawLabel && !isCitationStatusLabel(rawLabel)) return rawLabel;
		if (resolvedHref && !incomplete) {
			return citationLabelFromHref(resolvedHref) || resolvedHref;
		}
		return rawLabel || t("sources.link");
	}, [rawLabel, resolvedHref, incomplete, t]);

	// Every resolved agent link is a pill. Ignore Streamdown's default
	// `underline text-primary` className so chips stay chip-shaped.
	const link = (
		<Button
			asChild
			variant="secondary"
			size="xs"
			className={cn(
				"inline-flex h-auto max-w-[12rem] rounded-full px-2 py-0.5 align-baseline text-xs",
				incomplete && "cursor-default opacity-70",
			)}
		>
			<a
				href={incomplete ? undefined : resolvedHref || undefined}
				data-incomplete={incomplete || undefined}
				draggable={false}
				{...props}
				{...externalLinkProps}
				onClick={handleClick}
				onAuxClick={handleAuxClick}
				onDragStart={handleDragStart}
			>
				<span className="block min-w-0 truncate">{label}</span>
			</a>
		</Button>
	);
	if (!resolvedHref || incomplete) return link;
	return (
		<HoverCard openDelay={100} closeDelay={100}>
			<HoverCardTrigger asChild>{link}</HoverCardTrigger>
			<HoverCardContent className="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-1">
				<span className="font-medium">{label}</span>
				<a
					href={resolvedHref}
					draggable={false}
					{...externalLinkProps}
					onClick={handleClick}
					onAuxClick={handleAuxClick}
					onDragStart={handleDragStart}
					className="break-all text-xs text-muted-foreground hover:text-foreground"
				>
					{evidenceCitationLabel(resolvedHref) ?? resolvedHref}
				</a>
			</HoverCardContent>
		</HoverCard>
	);
}
