export type AcpCommandPrefix = "/" | "$";

/** Stable id for Agentero's built-in `/swarm` orchestration command. */
export const BUILTIN_SWARM_COMMAND_ID = "agentero:swarm";

export type AcpCommand = {
	id: string;
	/** Name without the advertised prefix. */
	name: string;
	/** Prefix the agent advertised; Composer must send this exact form. */
	prefix: AcpCommandPrefix;
	/**
	 * Slash-menu source. ACP commands are sent as text; local skills attach the
	 * skill token so the Host can inject the SKILL.md body and skillIds.
	 */
	kind?: "command" | "skill";
	title: string;
	description: string;
	inputHint?: string;
};

/**
 * Normalize an ACP available-command name for identity and matching.
 * Agents may advertise names with leading `/` and/or `$` (e.g. skills as `$name`).
 * The advertised prefix is preserved separately on {@link AcpCommand}.
 */
export function normalizeAcpCommandName(raw: string): string {
	return raw.trim().replace(/^[/$]+/, "");
}

/** Resolve a non-skill slash command's description by raw or normalized name. */
export function findCommandDescription(
	commands: readonly AcpCommand[] | undefined,
	name: string,
): string | undefined {
	if (!commands?.length) return undefined;
	const normalized = normalizeAcpCommandName(name);
	if (!normalized) return undefined;
	return (
		commands
			.find(
				(command) =>
					command.kind !== "skill" &&
					normalizeAcpCommandName(command.name) === normalized,
			)
			?.description?.trim() || undefined
	);
}

/** Canonical invocation for a command: the prefix the agent advertised. */
export function acpCommandInvocation(
	command: Pick<AcpCommand, "name" | "prefix">,
): string {
	return `${command.prefix}${command.name}`;
}

export function mapAcpCommands(
	commands: Array<{
		name: string;
		description: string;
		input?: { hint: string } | null;
	}>,
): AcpCommand[] {
	const mapped: AcpCommand[] = [];
	const seen = new Set<string>();
	for (const command of commands) {
		const raw = command.name.trim();
		const name = normalizeAcpCommandName(raw);
		if (!name || seen.has(name)) continue;
		seen.add(name);
		mapped.push({
			id: `acp:${name}`,
			name,
			prefix: raw.startsWith("$") ? "$" : "/",
			kind: "command",
			title: name,
			description: command.description.trim(),
			inputHint: command.input?.hint?.trim() || undefined,
		});
	}
	return mapped;
}

export type AcpCommandMatch = {
	command: AcpCommand;
	/** Canonical invocation with the original trailing arguments. */
	text: string;
};

/**
 * Match a sent line against the agent's commands. Both advertised prefixes
 * resolve to the same command, so `/skill` and `$skill` both produce the
 * canonical `$skill` text the agent accepts.
 */
export function matchAcpCommandText(
	commands: AcpCommand[],
	text: string,
): AcpCommandMatch | null {
	const match = /^([/$])(\S+)([\s\S]*)$/.exec(text.trimStart());
	if (!match) return null;
	const name = normalizeAcpCommandName(match[2] ?? "");
	const command = commands.find((candidate) => candidate.name === name);
	if (!command) return null;
	return {
		command,
		text: `${acpCommandInvocation(command)}${match[3] ?? ""}`,
	};
}

function slashCommandMatchRank(command: AcpCommand, q: string): number {
	const name = command.name.toLowerCase();
	if (name === q) return 0;
	if (name.startsWith(q)) return 1;
	const title = command.title.toLowerCase();
	if (name.includes(q) || title.includes(q)) return 2;
	if (command.description.toLowerCase().includes(q)) return 3;
	return -1;
}

export function filterSlashCommands(
	commands: AcpCommand[],
	query: string,
	limit = 30,
): AcpCommand[] {
	const q = normalizeAcpCommandName(query).toLowerCase().trim();
	if (!q) return commands.slice(0, limit);
	const ranked: Array<{ command: AcpCommand; rank: number; index: number }> =
		[];
	for (let index = 0; index < commands.length; index++) {
		const command = commands[index];
		const rank = slashCommandMatchRank(command, q);
		if (rank >= 0) ranked.push({ command, rank, index });
	}
	ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
	return ranked.slice(0, limit).map((entry) => entry.command);
}

export type LocalSkillCandidate = {
	id: string;
	name: string;
	description: string;
};

/**
 * Local SKILL.md entries offered by the `/` menu as well as `$`. They are
 * synthetic slash options: selecting one must attach the skill token, not send
 * a literal command. ACP commands with the same name win to avoid duplicates.
 */
export function mapSkillSlashCommands(
	skills: LocalSkillCandidate[],
	query: string,
	options: {
		excludeIds?: ReadonlySet<string>;
		excludeNames?: ReadonlySet<string>;
		limit?: number;
	} = {},
): AcpCommand[] {
	const q = normalizeAcpCommandName(query).toLowerCase().trim();
	const excludeIds = options.excludeIds ?? new Set<string>();
	const excludeNames = options.excludeNames ?? new Set<string>();
	return skills
		.filter((skill) => !excludeIds.has(skill.id))
		.filter(
			(skill) =>
				!excludeNames.has(skill.id.toLowerCase()) &&
				!excludeNames.has(skill.name.toLowerCase()),
		)
		.filter((skill) => {
			if (!q) return true;
			return `${skill.id} ${skill.name} ${skill.description}`
				.toLowerCase()
				.includes(q);
		})
		.slice(0, options.limit ?? 12)
		.map((skill) => ({
			id: `skill:${skill.id}`,
			name: skill.id,
			prefix: "/",
			kind: "skill",
			title: skill.name,
			description: skill.description,
		}));
}

/** Build Agentero's synthetic built-in `/swarm` slash command option. */
export function createSwarmSlashCommand(options: {
	description: string;
	inputHint?: string;
}): AcpCommand {
	return {
		id: BUILTIN_SWARM_COMMAND_ID,
		name: "swarm",
		prefix: "/",
		kind: "command",
		title: "swarm",
		description: options.description.trim(),
		inputHint: options.inputHint?.trim() || undefined,
	};
}

export function createPaperReviewSlashCommand(description: string): AcpCommand {
	return {
		...createSwarmSlashCommand({ description }),
		id: "agentero:paper-review",
		name: "paper-review",
		title: "paper-review",
	};
}

/**
 * Merge built-in Agentero slash commands with agent-advertised ACP commands.
 * If the active ACP agent already advertises a command with the same name,
 * the agent's entry wins so the slash menu never shows duplicates.
 */
export function mergeBuiltInSlashCommands(
	acpCommands: AcpCommand[],
	builtInCommands: AcpCommand[],
): AcpCommand[] {
	if (builtInCommands.length === 0) return acpCommands;
	const existingNames = new Set(
		acpCommands.map((command) =>
			normalizeAcpCommandName(command.name).toLowerCase(),
		),
	);
	const uniqueBuiltIns = builtInCommands.filter(
		(command) =>
			!existingNames.has(normalizeAcpCommandName(command.name).toLowerCase()),
	);
	if (uniqueBuiltIns.length === 0) return acpCommands;
	return [...uniqueBuiltIns, ...acpCommands];
}

/** `/` candidates: built-in + ACP commands first, then matching local skills. */
export function buildSlashOptions(
	commands: AcpCommand[],
	skills: LocalSkillCandidate[],
	query: string,
	options: {
		selectedSkillIds?: ReadonlySet<string>;
		builtInCommands?: AcpCommand[];
		limit?: number;
	} = {},
): AcpCommand[] {
	const limit = options.limit ?? 30;
	const mergedCommands = options.builtInCommands?.length
		? mergeBuiltInSlashCommands(commands, options.builtInCommands)
		: commands;
	const acpCommands = filterSlashCommands(mergedCommands, query, limit);
	const commandNames = new Set(
		acpCommands.map((command) => command.name.toLowerCase()),
	);
	return [
		...acpCommands,
		...mapSkillSlashCommands(skills, query, {
			excludeIds: options.selectedSkillIds,
			excludeNames: commandNames,
		}),
	].slice(0, limit);
}
