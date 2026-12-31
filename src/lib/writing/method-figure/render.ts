import DOMPurify from "dompurify";
import i18n from "@/i18n";
import type { AgentResultPayload } from "@/lib/agent/api";
import { readBlobAsDataUrl } from "@/lib/agent/prompt-image";
import { matchesVault } from "@/lib/core/path";
import { getMermaidConfig } from "@/lib/markdown/mermaid-theme";
import { readVaultBytes, readVaultFile } from "@/lib/vault/fs";
import { joinVaultPath } from "@/lib/vault/path";
import { type FigureFormat, formats, sourceLimit } from "./ledger";
import { pipelineSvg } from "./pipeline";

const invalid = () => new Error(i18n.t("latexBuild:figure.invalidRender"));

/** Never mount model HTML or run generated programs. Save only the cleaned SVG. */
export function cleanSvg(raw: string) {
	if (
		/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|@import|url\s*\(\s*['"]?(?!#|['"]#)/i.test(
			raw,
		)
	)
		throw invalid();
	// Common model shorthand breaks the SVG namespace in an HTML parser.
	const xml = raw.replace(
		/<(sub|sup)>([^<>]*)<\/\1>/gi,
		(_, tag: string, text: string) =>
			`<tspan baseline-shift="${tag === "sub" ? "sub" : "super"}" font-size="75%">${text}</tspan>`,
	);
	const document = new DOMParser().parseFromString(xml, "image/svg+xml");
	const svg = document.documentElement;
	if (
		svg.localName !== "svg" ||
		document.querySelector(
			"parsererror,script,foreignObject,image,animate,set,animateTransform",
		)
	)
		throw invalid();
	for (const node of [svg, ...svg.querySelectorAll("*")]) {
		for (const attr of node.attributes) {
			if (
				/^on/i.test(attr.name) ||
				(attr.localName === "href" && !attr.value.startsWith("#"))
			)
				throw invalid();
		}
	}
	const cleaned = DOMPurify.sanitize(svg.outerHTML, {
		USE_PROFILES: { svg: true },
		FORBID_TAGS: ["foreignObject", "image", "script", "animate", "set"],
	});
	const safe = new DOMParser().parseFromString(
		cleaned,
		"image/svg+xml",
	).documentElement;
	if (safe.localName !== "svg") throw invalid();
	safe.setAttribute("xmlns", "http://www.w3.org/2000/svg");
	const box = safe
		.getAttribute("viewBox")
		?.trim()
		.split(/[\s,]+/)
		.map(Number);
	const width = box?.[2] ?? Number.parseFloat(safe.getAttribute("width") ?? "");
	const height =
		box?.[3] ?? Number.parseFloat(safe.getAttribute("height") ?? "");
	if (
		!(
			width > 0 &&
			height > 0 &&
			width <= 16000 &&
			height <= 16000 &&
			width / height <= 10 &&
			height / width <= 5
		)
	)
		throw invalid();
	if (!box) safe.setAttribute("viewBox", `0 0 ${width} ${height}`);
	safe.setAttribute("width", String(width));
	safe.setAttribute("height", String(height));
	const text = Array.from(safe.querySelectorAll("text"), (el) =>
		Array.from(el.childNodes, (child) =>
			child instanceof Element && child.getAttribute("baseline-shift") === "sub"
				? `_${child.textContent}`
				: child.textContent,
		).join(""),
	).join(" ");
	return { svg: safe.outerHTML, text };
}

async function renderMermaid(source: string) {
	if (
		!/^(?:graph|flowchart)\s+(?:TD|TB|LR|RL|BT)\b/i.test(source) ||
		/%%\s*\{|^\s*---|^\s*click\b|@import|url\s*\(/im.test(source)
	)
		throw invalid();
	const { mermaid } = await import("@streamdown/mermaid");
	const config = getMermaidConfig("light");
	const result = await mermaid
		.getMermaid({
			...config,
			securityLevel: "strict",
			htmlLabels: false,
			flowchart: { ...config.flowchart, htmlLabels: false, useMaxWidth: false },
		})
		.render(`method-${crypto.randomUUID()}`, source);
	return cleanSvg(result.svg);
}

async function rasterize(blob: Blob) {
	const url = URL.createObjectURL(blob);
	try {
		const img = new Image();
		img.src = url;
		await img.decode();
		const canvas = document.createElement("canvas");
		const scale = Math.min(2800 / img.naturalWidth, 2800 / img.naturalHeight);
		canvas.width = Math.round(img.naturalWidth * scale);
		canvas.height = Math.round(img.naturalHeight * scale);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw invalid();
		ctx.fillStyle = "white";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
		return await new Promise<Blob>((resolve, reject) =>
			canvas.toBlob(
				(data) => (data ? resolve(data) : reject(invalid())),
				"image/png",
			),
		);
	} finally {
		URL.revokeObjectURL(url);
	}
}

export function externalPrefix(id: string) {
	return `outputs/method-figures/${id}`;
}

async function publishedImage(
	vault: string,
	id: string,
	result: AgentResultPayload | undefined,
	format: FigureFormat,
	source: string,
) {
	const receipt = (extension: string) => {
		const rel = `${externalPrefix(id)}.${extension}`;
		if (
			!result?.artifacts?.some(
				(file) =>
					matchesVault(vault, file.vault) &&
					file.path.replaceAll("\\", "/") === rel,
			)
		) {
			throw new Error(
				i18n.t("latexBuild:figure.missingArtifact", { path: rel }),
			);
		}
		return joinVaultPath(vault, rel);
	};
	if (
		format !== "external" &&
		(await readVaultFile(receipt(formats[format])))
			.trim()
			.replaceAll("\r\n", "\n") !== source.trim().replaceAll("\r\n", "\n")
	)
		throw invalid();
	const bytes = await readVaultBytes(receipt("png"));
	if (
		bytes.length < 24 ||
		bytes.length > 10 * 1024 * 1024 ||
		!bytes
			.subarray(0, 8)
			.every((b, i) => b === [137, 80, 78, 71, 13, 10, 26, 10][i])
	)
		throw invalid();
	const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = header.getUint32(16),
		height = header.getUint32(20);
	if (
		width * height > 16_000_000 ||
		!width ||
		!height ||
		width > 8192 ||
		height > 8192
	)
		throw invalid();
	return new Blob([bytes], { type: "image/png" });
}

export async function renderFigure(
	vault: string,
	format: FigureFormat,
	id: string,
	source: string,
	result: AgentResultPayload | undefined,
) {
	if (!source.trim() || source.length > sourceLimit) throw invalid();
	const guided = format === "pipeline" ? pipelineSvg(source) : null;
	const vector =
		format === "svg" || guided
			? cleanSvg(guided?.svg ?? source)
			: format === "mermaid"
				? await renderMermaid(source)
				: null;
	const blob = vector
		? new Blob([vector.svg], { type: "image/svg+xml;charset=utf-8" })
		: await publishedImage(vault, id, result, format, source);
	const png = await rasterize(blob);
	return {
		source: (format === "svg" || guided) && vector ? vector.svg : source,
		plan: guided?.plan,
		text: vector?.text,
		preview: await readBlobAsDataUrl(png),
	};
}
