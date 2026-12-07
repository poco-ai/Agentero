import defaultMdxComponents from "fumadocs-ui/mdx";
import { Step, Steps } from "fumadocs-ui/components/steps";
import { ImageZoom } from "fumadocs-ui/components/image-zoom";
import { isValidElement, type ComponentProps, type ComponentType } from "react";
import type { MDXComponents } from "mdx/types";
import { Video } from "./video";

const IMAGE_RE = /\.(webp|png|jpe?g|gif|svg)$/i;

export function getMDXComponents(components?: MDXComponents) {
	const base = { ...defaultMdxComponents, Step, Steps, Video, ...components };
	const BaseLink = base.a as ComponentType<ComponentProps<"a">> | undefined;

	function DocLink({ href, children, ...props }: ComponentProps<"a">) {
		if (href && IMAGE_RE.test(href)) {
			const child = Array.isArray(children) ? children.find(isValidElement) : children;
			const imgProps = (isValidElement(child) ? child.props : {}) as {
				alt?: string;
			};
			return (
				<span className="doc-shot">
					<ImageZoom src={href} alt={imgProps.alt ?? ""} caption={imgProps.alt}>
						{child}
					</ImageZoom>
					{imgProps.alt ? (
						<span className="doc-shot-caption">{imgProps.alt}</span>
					) : null}
				</span>
			);
		}
		if (BaseLink) {
			return (
				<BaseLink href={href} {...props}>
					{children}
				</BaseLink>
			);
		}
		return (
			<a href={href} {...props}>
				{children}
			</a>
		);
	}

	return { ...base, a: DocLink } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
	type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
