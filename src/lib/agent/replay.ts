/** Clean model-bound history only. Never rewrite stored messages or the current request. */
export function replayText(raw: string, user: boolean): string {
	let text = raw.trim();
	if (user) {
		text = text.replace(
			/(?:^|\n+)<agentero_turn>(?:AGENTERO_(?:CONTEXT_GRANT|GRANT|TURN)=|receipt=)[^\n]*<\/agentero_turn>$/i,
			"",
		);
		text = text.replace(
			/(?:^|\n+)<agentero_context>\n?([\s\S]*?)\n?<\/agentero_context>/gi,
			(_match, inner: string) => {
				const kept = inner
					.split("\n")
					.filter((line) =>
						/^(?:Sources:$|- (?:\[Source \d+\] )?(?:paper|file|directory) `|Annotation \d+$|(?:Paper ref|Paper path|File|Directory|Title|Page|Section|Lines?|Citation|Quoted text|User comment on this quote only|Before quote \(excerpt\)|After quote \(excerpt\)|Translation of the quoted sentences):|> )/.test(
							line,
						),
					);
				return kept.length > 0 ? `\n${kept.join("\n")}` : "";
			},
		);
		const marker = "User request:\n";
		const split = text.indexOf(marker);
		const header = text.slice(0, split);
		if (
			split >= 0 &&
			/^(?:Research context for this turn\.|You are an assistant working inside a Agentero research Vault|You are answering questions about a local research vault|Use `agentero-cli[^\n]+in isolated shells set AGENTERO_|Current Agentero instructions supersede|Earlier turns in this conversation:)|^Agentero receipt ID: [\da-f-]{36}$/m.test(
				header,
			)
		) {
			const evidence = header
				.split("\n")
				.filter((line) =>
					/^(?:Annotation \d+$|(?:Paper ref|Paper path|File|Directory|Title|Page|Section|Lines?|Citation|Quoted text|User comment on this quote only|Before quote \(excerpt\)|After quote \(excerpt\)|Translation of the quoted sentences):|> )/.test(
						line,
					),
				);
			text = [text.slice(split + marker.length), ...evidence].join("\n");
		}
	}
	// Shell examples in replies can contain a complete copied POSIX or PowerShell prefix.
	return text
		.replace(
			/^\(Env and CLI are pre-loaded; only if your shell isolates env\/PATH, prefix: .*\)$/gm,
			"",
		)
		.replace(
			/(?:\$env:)?AGENTERO_(?:CONTEXT_GRANT|TURN|GRANT)=['"]?[\da-f-]{36}['"]?(?:;? (?:\$env:)?AGENTERO_VAULT=(?:'[^'\n]*'|"[^"\n]*"|[^ ;\n]+);? (?:& )?)?/gi,
			"",
		)
		.trim();
}
