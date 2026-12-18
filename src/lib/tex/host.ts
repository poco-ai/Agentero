/** Desktop LaTeX commands. The editor stores partially specified presets. */
import {
	commands,
	type LatexBuildOptions as HostBuildOptions,
	type SyncTexLocation as HostLocation,
} from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

export type {
	CompileLogEvent as LatexCompileLog,
	LatexArtifacts,
	LatexCompileResult,
	LatexCompileResult as LatexBuildFinishedEvent,
	LatexDiagnostic,
	LatexProjectInfo,
	SyncTexSource,
} from "@/generated/bindings";

export type LatexTool = {
	command: string;
	args: string[];
	env?: Record<string, string>;
	cwd?: string;
};
export type LatexRecipe = { name: string; tools: LatexTool[] };
export type LatexBuildOptions = {
	recipe?: LatexRecipe | null;
	outDir?: string;
	auxDir?: string;
	jobname?: string;
	force?: boolean;
	clean?: boolean;
};
export function hostBuildOptions(
	build?: LatexBuildOptions | null,
): HostBuildOptions | null {
	if (!build) return null;
	const { recipe } = build;
	return {
		...build,
		outDir: build.outDir ?? null,
		auxDir: build.auxDir ?? null,
		jobname: build.jobname ?? null,
		recipe: recipe
			? {
					...recipe,
					tools: recipe.tools.map((tool) => ({
						...tool,
						env: tool.env ?? null,
						cwd: tool.cwd ?? null,
					})),
				}
			: null,
	};
}

export const getLatexArtifacts = (
	rootPath: string,
	build?: LatexBuildOptions | null,
) =>
	callCommand(() =>
		commands.latexBuildArtifacts(rootPath, hostBuildOptions(build)),
	);
export const inspectLatexProject = (
	texPath: string,
	vaultPath: string,
	rootPath?: string | null,
	build?: LatexBuildOptions | null,
) =>
	callCommand(() =>
		commands.latexProjectInspect(
			texPath,
			vaultPath,
			rootPath ?? null,
			hostBuildOptions(build),
		),
	);
// Specta exposes non-finite Rust floats as null. Only usable boxes cross
// the viewer boundary.
export type SyncTexLocation = {
	[K in keyof HostLocation]: NonNullable<HostLocation[K]>;
};
export const syncTexForward = (
	pdfPath: string,
	texPath: string,
	line: number,
	column = 1,
) =>
	callCommand(() =>
		commands.latexSynctexForward(pdfPath, texPath, line, column),
	);
export const syncTexBackward = (
	pdfPath: string,
	page: number,
	x: number,
	y: number,
) => callCommand(() => commands.latexSynctexBackward(pdfPath, page, x, y));
export async function cleanLatexArtifacts(
	rootPath: string,
	build?: LatexBuildOptions | null,
): Promise<void> {
	await callCommand(() =>
		commands.latexClean(rootPath, hostBuildOptions(build)),
	);
}
