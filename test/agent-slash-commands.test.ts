import { describe, expect, it } from "vitest";
import {
	type AcpCommand,
	acpCommandInvocation,
	BUILTIN_SWARM_COMMAND_ID,
	buildSlashOptions,
	createSwarmSlashCommand,
	filterSlashCommands,
	findCommandDescription,
	mapAcpCommands,
	mapSkillSlashCommands,
	matchAcpCommandText,
	mergeBuiltInSlashCommands,
	normalizeAcpCommandName,
} from "@/lib/agent/slash-commands";

describe("agent-slash-commands", () => {
	it("maps ACP commands and strips leading slashes", () => {
		const commands = mapAcpCommands([
			{
				name: "/search",
				description: "Search the web",
				input: { hint: "query" },
			},
			{ name: "  /read  ", description: "Read papers", input: null },
		]);
		expect(commands).toEqual<AcpCommand[]>([
			{
				id: "acp:search",
				name: "search",
				prefix: "/",
				kind: "command",
				title: "search",
				description: "Search the web",
				inputHint: "query",
			},
			{
				id: "acp:read",
				name: "read",
				prefix: "/",
				kind: "command",
				title: "read",
				description: "Read papers",
				inputHint: undefined,
			},
		]);
	});

	it("keeps the advertised $ prefix for ACP skills", () => {
		const commands = mapAcpCommands([
			{
				name: "$deep-research",
				description: "Runs a deep research",
				input: null,
			},
			{
				name: "/$idea-evaluator",
				description: "Evaluates an idea",
				input: null,
			},
			{ name: "  $$git-master  ", description: "Git expert", input: null },
		]);
		expect(commands.map((c) => c.name)).toEqual([
			"deep-research",
			"idea-evaluator",
			"git-master",
		]);
		expect(commands.map((c) => c.title)).toEqual([
			"deep-research",
			"idea-evaluator",
			"git-master",
		]);
		expect(commands.map((c) => c.prefix)).toEqual(["$", "/", "$"]);
		expect(commands.map(acpCommandInvocation)).toEqual([
			"$deep-research",
			"/idea-evaluator",
			"$git-master",
		]);
	});

	it("resolves / and $ to the same advertised invocation", () => {
		const commands = mapAcpCommands([
			{ name: "$deep-research", description: "Research", input: null },
			{ name: "/summary", description: "Summarize", input: null },
		]);
		expect(matchAcpCommandText(commands, "$deep-research")?.text).toBe(
			"$deep-research",
		);
		expect(matchAcpCommandText(commands, "/deep-research")?.text).toBe(
			"$deep-research",
		);
		expect(
			matchAcpCommandText(commands, "/deep-research with args")?.text,
		).toBe("$deep-research with args");
		expect(matchAcpCommandText(commands, "/summary")?.text).toBe("/summary");
		expect(matchAcpCommandText(commands, "/$summary")?.text).toBe("/summary");
		expect(matchAcpCommandText(commands, "$missing")).toBeNull();
		expect(matchAcpCommandText(commands, "plain text")).toBeNull();
	});

	it("matches filter queries with either advertised prefix", () => {
		const commands = mapAcpCommands([
			{ name: "$deep-research", description: "Research", input: null },
			{ name: "/summary", description: "Summarize", input: null },
		]);
		expect(filterSlashCommands(commands, "$deep").map((c) => c.name)).toEqual([
			"deep-research",
		]);
		expect(filterSlashCommands(commands, "/deep").map((c) => c.name)).toEqual([
			"deep-research",
		]);
	});

	it("offers local skills from the slash menu and avoids ACP duplicates", () => {
		const skills = [
			{
				id: "paper-reader",
				name: "Paper Reader",
				description: "Read papers",
			},
			{
				id: "deep-research",
				name: "Deep Research",
				description: "Research deeply",
			},
		];
		expect(mapSkillSlashCommands(skills, "").map((c) => c.id)).toEqual([
			"skill:paper-reader",
			"skill:deep-research",
		]);
		expect(mapSkillSlashCommands(skills, "/paper").map((c) => c.title)).toEqual(
			["Paper Reader"],
		);
		expect(mapSkillSlashCommands(skills, "$deep").map((c) => c.kind)).toEqual([
			"skill",
		]);
		expect(
			mapSkillSlashCommands(skills, "", {
				excludeIds: new Set(["deep-research"]),
			}).map((c) => c.id),
		).toEqual(["skill:paper-reader"]);
		expect(
			mapSkillSlashCommands(skills, "", {
				excludeNames: new Set(["paper-reader"]),
			}).map((c) => c.id),
		).toEqual(["skill:deep-research"]);
	});

	it("builds / candidates from ACP commands plus local skills", () => {
		const commands = mapAcpCommands([
			{ name: "/summary", description: "Summarize", input: null },
		]);
		const skills = [
			{ id: "paper-reader", name: "Paper Reader", description: "Read papers" },
			{
				id: "deep-research",
				name: "Deep Research",
				description: "Research deeply",
			},
		];
		expect(buildSlashOptions(commands, skills, "").map((c) => c.id)).toEqual([
			"acp:summary",
			"skill:paper-reader",
			"skill:deep-research",
		]);
		expect(
			buildSlashOptions(commands, skills, "deep").map((c) => c.id),
		).toEqual(["skill:deep-research"]);
		expect(
			buildSlashOptions(commands, skills, "", {
				selectedSkillIds: new Set(["paper-reader"]),
			}).map((c) => c.id),
		).toEqual(["acp:summary", "skill:deep-research"]);
	});

	it("normalizeAcpCommandName strips mixed / and $ prefixes", () => {
		expect(normalizeAcpCommandName("$foo")).toBe("foo");
		expect(normalizeAcpCommandName("/$foo")).toBe("foo");
		expect(normalizeAcpCommandName("/foo")).toBe("foo");
		expect(normalizeAcpCommandName("  /$bar  ")).toBe("bar");
		expect(normalizeAcpCommandName("plain")).toBe("plain");
	});

	it("filters out empty ACP command names", () => {
		const commands = mapAcpCommands([
			{ name: "", description: "Empty", input: null },
			{ name: "/valid", description: "Valid", input: null },
			{ name: "$", description: "Only dollar", input: null },
			{ name: "/$", description: "Only markers", input: null },
		]);
		expect(commands).toHaveLength(1);
		expect(commands[0].name).toBe("valid");
	});

	it("filters commands by query across name, title and description", () => {
		const commands = mapAcpCommands([
			{ name: "summary", description: "Summarize the paper", input: null },
			{ name: "qa", description: "Ask a question", input: null },
		]);
		const result = filterSlashCommands(commands, "sum");
		expect(result.map((c) => c.name)).toContain("summary");
		expect(result.map((c) => c.name)).not.toContain("qa");
	});

	it("returns all commands when query is empty", () => {
		const commands = mapAcpCommands([
			{ name: "one", description: "First", input: null },
			{ name: "two", description: "Second", input: null },
		]);
		const result = filterSlashCommands(commands, "");
		expect(result).toHaveLength(2);
	});

	it("is case-insensitive", () => {
		const commands = mapAcpCommands([
			{ name: "Summary", description: "SUMMARY", input: null },
		]);
		const result = filterSlashCommands(commands, "SUM");
		expect(result).toHaveLength(1);
	});

	it("keeps >15 commands unclipped and limits default results to 30", () => {
		const commands18 = mapAcpCommands(
			Array.from({ length: 18 }, (_, i) => ({
				name: `cmd-${i}`,
				description: `Command ${i}`,
				input: null,
			})),
		);
		expect(filterSlashCommands(commands18, "")).toHaveLength(18);

		const commands35 = mapAcpCommands(
			Array.from({ length: 35 }, (_, i) => ({
				name: `cmd-${i}`,
				description: `Command ${i}`,
				input: null,
			})),
		);
		expect(filterSlashCommands(commands35, "")).toHaveLength(30);
		expect(filterSlashCommands(commands35, "", 5)).toHaveLength(5);
	});

	it("ranks exact, prefix, substring/title, and description matches in order", () => {
		const commands = mapAcpCommands([
			{
				name: "review",
				description: "Review git diff carefully",
				input: null,
			},
			{
				name: "audit",
				description: "Inspect another diff report",
				input: null,
			},
			{
				name: "git-diff",
				description: "Show git changes",
				input: null,
			},
			{
				name: "diff-summary",
				description: "Summarize changes",
				input: null,
			},
			{
				name: "diff",
				description: "Show working tree changes",
				input: null,
			},
		]);
		expect(filterSlashCommands(commands, "diff").map((c) => c.name)).toEqual([
			"diff",
			"diff-summary",
			"git-diff",
			"review",
			"audit",
		]);
	});

	it("preserves >15 built-in and ACP commands in buildSlashOptions", () => {
		const swarmCmd = createSwarmSlashCommand({
			description: "Coordinate multiple agents",
			inputHint: "goal",
		});
		const acpCommands = mapAcpCommands(
			Array.from({ length: 17 }, (_, i) => ({
				name: `/cmd-${i}`,
				description: `Command ${i}`,
				input: null,
			})),
		);
		const skills = [
			{ id: "paper-reader", name: "Paper Reader", description: "Read papers" },
		];
		const options = buildSlashOptions(acpCommands, skills, "", {
			builtInCommands: [swarmCmd],
		});
		expect(options).toHaveLength(19);
		expect(options[0]?.id).toBe(BUILTIN_SWARM_COMMAND_ID);
		expect(options[17]?.name).toBe("cmd-16");
		expect(options[18]?.id).toBe("skill:paper-reader");
	});

	it("injects built-in /swarm and deduplicates if the ACP agent advertises swarm", () => {
		const swarmCmd = createSwarmSlashCommand({
			description: "Coordinate multiple agents",
			inputHint: "goal",
		});
		expect(swarmCmd).toEqual<AcpCommand>({
			id: BUILTIN_SWARM_COMMAND_ID,
			name: "swarm",
			prefix: "/",
			kind: "command",
			title: "swarm",
			description: "Coordinate multiple agents",
			inputHint: "goal",
		});

		const acpSummary = mapAcpCommands([
			{ name: "/summary", description: "Summarize", input: null },
		]);
		const merged = buildSlashOptions(acpSummary, [], "sw", {
			builtInCommands: [swarmCmd],
		});
		expect(merged.map((c) => c.id)).toEqual([BUILTIN_SWARM_COMMAND_ID]);

		const acpWithSwarm = mapAcpCommands([
			{ name: "/swarm", description: "Native swarm", input: null },
			{ name: "/summary", description: "Summarize", input: null },
		]);
		const deduped = mergeBuiltInSlashCommands(acpWithSwarm, [swarmCmd]);
		expect(deduped.map((c) => c.id)).toEqual(["acp:swarm", "acp:summary"]);
	});

	it("resolves non-skill command descriptions by raw or normalized name", () => {
		const commands: AcpCommand[] = [
			...mapAcpCommands([
				{ name: "/review", description: "Review local diff", input: null },
			]),
			...mapSkillSlashCommands(
				[
					{
						id: "paper-html-explainer",
						name: "paper-html-explainer",
						description: "Skill entry should be skipped",
					},
				],
				"",
			),
		];
		expect(findCommandDescription(commands, "/review")).toBe(
			"Review local diff",
		);
		expect(findCommandDescription(commands, "review")).toBe(
			"Review local diff",
		);
		expect(
			findCommandDescription(commands, "$paper-html-explainer"),
		).toBeUndefined();
		expect(findCommandDescription(undefined, "/review")).toBeUndefined();
	});
});
