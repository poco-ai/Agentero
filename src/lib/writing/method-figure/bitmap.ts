import { commands, type WritingImageRequest } from "@/generated/bindings";
import i18n from "@/i18n";
import { readBlobAsDataUrl } from "@/lib/agent/prompt-image";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import type { Ledger, Region } from "./ledger";
import type { FigureContext } from "./manuscript";
import { bounds, cropFrame, describeRegion, outline } from "./selection";

const invalid = () => new Error(i18n.t("latexBuild:figure.invalidRender"));
const png = (canvas: HTMLCanvasElement) => canvas.toDataURL("image/png");

function surface(width: number, height: number) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw invalid();
	return ctx;
}
export async function decodeBitmap(url: string) {
	if (!/^data:image\/(png|jpeg|webp);base64,/i.test(url)) throw invalid();
	const image = new Image();
	image.src = url;
	await image.decode().catch(() => {
		throw invalid();
	});
	if (
		!image.width ||
		!image.height ||
		image.width > 8192 ||
		image.height > 8192 ||
		image.width * image.height > 16_000_000
	)
		throw invalid();
	return image;
}
export async function importBitmap(file: Blob) {
	if (file.size > 16 * 1024 * 1024) throw invalid();
	const image = await decodeBitmap(await readBlobAsDataUrl(file));
	const ctx = surface(image.width, image.height);
	ctx.drawImage(image, 0, 0);
	return png(ctx.canvas);
}

function crop(image: HTMLImageElement, frame: ReturnType<typeof cropFrame>) {
	const { width, height, x, y } = frame;
	const ctx = surface(width, height);
	ctx.drawImage(image, -x, -y);
	return ctx;
}

/** Use an inward-only transition. A model can change every pixel of its
 * result, but no pixels outside the union of the user's masks are replaced. */
export function composite(
	parent: HTMLImageElement,
	generated: HTMLImageElement,
	regions: Region[],
) {
	const { width, height } = parent;
	const frame = cropFrame(regions, width, height);
	const { x, y, width: w, height: h } = frame;
	const ctx = surface(width, height);
	ctx.drawImage(parent, 0, 0);
	const original = ctx.getImageData(x, y, w, h);
	const patch = surface(w, h);
	patch.imageSmoothingQuality = "high";
	patch.drawImage(generated, 0, 0, w, h);
	const edited = patch.getImageData(0, 0, w, h).data;
	patch.clearRect(0, 0, w, h);
	patch.fillStyle = "white";
	for (const region of regions) {
		patch.beginPath();
		for (const p of outline(region))
			patch.lineTo(p.x * width - x, p.y * height - y);
		patch.closePath();
		patch.fill("evenodd");
	}
	const mask = patch.getImageData(0, 0, w, h).data;
	const data = original.data;
	// Model output often has a slightly different paper tone. Estimate the
	// original light background once so erasing dark ink cannot leave a ghost.
	const paper = [0, 0, 0];
	let white = 0;
	const stride = Math.max(1, Math.floor((w * h) / 4096));
	for (let i = 0; i < data.length; i += 4 * stride) {
		if (
			data[i + 3] !== 255 ||
			Math.min(data[i], data[i + 1], data[i + 2]) < 246
		)
			continue;
		for (let k = 0; k < 3; k++) paper[k] += data[i + k];
		white++;
	}
	const lightPaper = white * stride > w * h * 0.3;
	let changed = 0;
	for (let i = 3; i < mask.length; i += 4) {
		if (mask[i] !== 255) continue;
		if (
			lightPaper &&
			edited[i] === 255 &&
			Math.min(edited[i - 3], edited[i - 2], edited[i - 1]) >= 238
		) {
			if (
				Math.min(data[i - 3], data[i - 2], data[i - 1]) >= 246 &&
				data[i] === 255
			)
				continue;
			for (let k = 0; k < 3; k++) edited[i - 3 + k] = paper[k] / white;
		}
		// Four-pixel inward feather. Never sample across a row boundary.
		const column = ((i - 3) / 4) % w;
		let strength = 1;
		for (let d = 1; d <= 4; d++) {
			const step = d * 4;
			if (
				(column >= d && mask[i - step] !== 255) ||
				(column + d < w && mask[i + step] !== 255) ||
				mask[i - step * w] < 255 ||
				mask[i + step * w] < 255
			) {
				strength = d / 5;
				break;
			}
		}
		for (let c = i - 3; c <= i; c++) {
			// A feather on high-contrast lines leaves a visible fragment of erased ink.
			const delta = edited[c] - data[c];
			const diff = Math.abs(delta) > 60 ? delta : delta * strength;
			if (Math.abs(diff) > 24) changed++;
			data[c] += diff;
		}
	}
	if (changed < 4) throw new Error(i18n.t("latexBuild:figure.unchanged"));
	ctx.putImageData(original, x, y);
	return png(ctx.canvas);
}

function imageError(error: ApiError) {
	if (error.message === "writingImage already running")
		return new Error(i18n.t("latexBuild:figure.occupied"));
	if (error.code === "image_keyring")
		return new Error(i18n.t("latexBuild:figure.keyUnavailable"));
	if (
		error.code === "image_key" ||
		error.details === 401 ||
		error.details === 403
	)
		return new Error(i18n.t("latexBuild:figure.badKey"));
	if (error.details === 429 || error.details === 503)
		return new Error(i18n.t("latexBuild:figure.busy"));
	if (error.code === "image_network" || error.details === 504)
		return new Error(i18n.t("latexBuild:figure.network"));
	if (error.code === "image_invalid") return invalid();
	return error;
}
export const imageCredential = (key: string | null = null, remember = false) =>
	callCommand(() => commands.writingImageCredential(key, remember)).catch(
		(e) => {
			throw imageError(e);
		},
	);

export async function siliconFlow(
	vault: string,
	input: WritingImageRequest,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const id = crypto.randomUUID();
	const cancel = () =>
		void callCommand(() => commands.writingImageCancel(id)).catch(
			() => undefined,
		);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const base64 = await callCommand(() =>
			commands.writingImageGenerate(vault, id, input),
		);
		signal.throwIfAborted();
		return `data:image/png;base64,${base64}`;
	} catch (error) {
		throw imageError(error as ApiError);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** Bound agent image payloads while giving small edits their own close-up. */
export async function reviewImages(url: string, regions: Region[]) {
	const image = await decodeBitmap(url);
	function resize(frame: ReturnType<typeof cropFrame>, edge: number) {
		const { width, height, x, y } = frame;
		const scale = edge / Math.max(width, height);
		const ctx = surface(
			Math.max(1, Math.round(width * scale)),
			Math.max(1, Math.round(height * scale)),
		);
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(
			image,
			x,
			y,
			width,
			height,
			0,
			0,
			ctx.canvas.width,
			ctx.canvas.height,
		);
		return png(ctx.canvas);
	}
	return [
		resize(
			cropFrame([], image.width, image.height),
			Math.min(1600, Math.max(image.width, image.height)),
		),
		...regions.slice(0, 4).map((r) => {
			// A critic needs the actual detail. A generation-sized context would
			// bury a long, thin arrow among unrelated symbols and labels.
			const box = bounds(r.points);
			const x = Math.max(0, Math.floor(box.x * image.width) - 6);
			const y = Math.max(0, Math.floor(box.y * image.height) - 6);
			const right = Math.ceil((box.x + box.width) * image.width) + 6;
			const bottom = Math.ceil((box.y + box.height) * image.height) + 6;
			return resize(
				{
					x,
					y,
					width: Math.min(image.width, right) - x,
					height: Math.min(image.height, bottom) - y,
				},
				512,
			);
		}),
	];
}

/** A short direct-model brief for workspaces without a configured agent. */
export function directBrief(context: FigureContext, ledger: Ledger) {
	const plain = (s: string) =>
		s
			.replace(
				/\\(?:begin|end|label|cite|ref|includegraphics)\*?(?:\[[^\]]*\])?\{[^}]*\}/g,
				" ",
			)
			.replace(/\\[a-zA-Z]+\*?|[{}$]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
	const stages = Array.from(
		context.method.matchAll(/\\(?:sub)*section\*?\{([^}]+)\}/g),
		(m) => plain(m[1]).slice(0, 70),
	)
		.filter((n) => n && !/^(?:method|approach|方法)s?$/i.test(n))
		.slice(0, 5);
	const directions = ledger.requirements
		.filter((r) => r.active)
		.map((r) => r.text)
		.join(" ");
	const topic =
		context.caption ||
		context.method.replace(/\\(?:sub)*section\*?\{[^}]+\}/g, "");
	return [
		"A horizontal scientific illustration on white. Show the mechanism as distinct visual examples with clear directional arrows, precise dark type and a restrained palette.",
		stages.length
			? `Stages: ${stages.map((name) => JSON.stringify(name)).join(" then ")}.`
			: "",
		`Depict this idea visually: ${plain(topic).slice(0, 240)}`,
		plain(directions).slice(-1000),
	]
		.filter(Boolean)
		.join(" ");
}

type ImageTurn = {
	brief?: string;
	previous?: string;
	context: FigureContext;
	anchors: string[];
	ledger: Ledger;
	request: string;
	regions: Region[];
	signal: AbortSignal;
};

export type BitmapRequest = Omit<WritingImageRequest, "model">;

export async function drawBitmap(
	input: ImageTurn,
	render: (request: BitmapRequest) => Promise<string>,
) {
	const { context, regions, request, previous, anchors, ledger, signal } =
		input;
	const source = previous ? await decodeBitmap(previous) : undefined;
	const frame = cropFrame(regions, source?.width ?? 16, source?.height ?? 9);
	const images = source
		? [regions.length ? png(crop(source, frame).canvas) : source.src]
		: anchors;
	const requirements = ledger.requirements
		.filter((r) => r.active && !request.split(/\r?\n/).includes(r.text))
		.map((r) => r.text)
		.join("\n")
		.slice(-4000);
	let prompt: string;
	if (source && regions.length) {
		// A clean crop plus normalized positions avoids the model copying
		// guides or numbers into the final illustration.
		const relative = {
			x: frame.x / source.width,
			y: frame.y / source.height,
			width: frame.width / source.width,
			height: frame.height / source.height,
		};
		const edits = regions.map(
			(r, i) =>
				`Region ${i + 1} (${describeRegion(r, relative)}): ${r.note.trim() || request}`,
		);
		prompt = [
			"Edit this scientific illustration in place. Positions are percentages from the top left of this picture. Change only the specified content.",
			...edits,
			request && regions.some((r) => r.note.trim()) ? request : "",
			"Return the entire input picture with identical framing, margins, positions and scale. Preserve every other glyph, arrow, object and background. Do not print the instructions, coordinates, region numbers or any guides.",
		]
			.filter(Boolean)
			.join("\n");
	} else if (source) {
		prompt = `Edit this paper figure in place. ${request}\nPreserve everything else including layout, symbols, unedited text and connections. Keep the same framing. Never draw markup or the caption.\nEarlier constraints (latest change takes priority):\n${requirements}\n`;
	} else {
		prompt = [
			input.brief ?? directBrief(context, ledger),
			anchors.length
				? "Use reference images for palette and density only. Invent an original layout. No text or objects from the reference."
				: "",
			"Only short labels. No overall title, paragraph, captions, footnotes or additional lettering.",
		]
			.filter(Boolean)
			.join(" ");
	}
	signal.throwIfAborted();
	const url = await render({
		images,
		prompt,
		width: frame.width,
		height: frame.height,
	});
	const result = await decodeBitmap(url);
	signal.throwIfAborted();
	return source && regions.length ? composite(source, result, regions) : url;
}
