/**
 * Dependency layering rules (run: pnpm deps:check).
 * Guards the frontend architecture tiers:
 *   Tier 0: src/lib/core (pure leaf utilities — zero domain/platform/React/i18n deps)
 *   Tier 1: src/lib/platform, src/lib/jobs, src/lib/lifecycle (infrastructure & leaf bus)
 *   Tier 2: src/lib/* domain packages (pure TypeScript — zero React, zustand hooks, sonner, components, hooks, app)
 *   Tier 3: src/app, src/hooks, src/components (composition root & React UI)
 */
module.exports = {
	forbidden: [
		{
			name: "domains-do-not-orchestrate-workspace",
			severity: "error",
			from: {
				path: "^src/lib/",
				pathNot: "^src/lib/workspace/",
			},
			to: { path: "^src/lib/workspace/" },
		},
		{
			name: "domains-do-not-orchestrate-shell",
			severity: "error",
			from: {
				path: "^src/lib/",
				pathNot: "^src/lib/(shell|workspace)/",
			},
			to: { path: "^src/lib/shell/" },
		},
		{
			name: "ai-primitives-stay-generic",
			comment: "Upstream AI primitives must remain independently upgradeable.",
			severity: "error",
			from: {
				path: "^src/components/ui/(message|bubble|code-block|attachment|trace|marker|message-scroller|questionnaire)\\.tsx$",
			},
			to: {
				path: "^src/",
				pathNot:
					"^(src/components/ui/|src/lib/(core|platform)/|src/i18n/|src/assets/|src/themes/)",
			},
		},
		{
			name: "no-circular",
			comment: "Module cycles make init order fragile (see lib barrel cycles).",
			severity: "error",
			from: {},
			to: { circular: true },
		},
		{
			name: "core-stays-leaf",
			comment:
				"src/lib/core must stay pure leaf utilities (no other src/lib/*, generated, i18n, UI, Tauri, or React).",
			severity: "error",
			from: { path: "^src/lib/core" },
			to: {
				pathNot:
					"^(src/lib/core/|node_modules/(clsx|tailwind-merge)/|node_modules/\\.pnpm/(clsx|tailwind-merge)@)",
			},
		},
		{
			name: "platform-stays-tier1",
			comment:
				"src/lib/platform must stay Tier-1 infrastructure with zero Tier-2 domain imports.",
			severity: "error",
			from: { path: "^src/lib/platform" },
			to: {
				path: "^src/",
				pathNot: "^(src/lib/(core|platform)/|src/generated/bindings)",
			},
		},
		{
			name: "jobs-stays-tier1",
			comment:
				"src/lib/jobs must stay Tier-1 scheduling infrastructure with zero Tier-2 domain imports.",
			severity: "error",
			from: { path: "^src/lib/jobs" },
			to: {
				path: "^src/",
				pathNot:
					"^(src/lib/(core|platform|jobs)/|src/generated/bindings|src/i18n/)",
			},
		},
		{
			name: "lifecycle-stays-tier1",
			comment:
				"src/lib/lifecycle must stay Tier-1 leaf bus primitives with zero Tier-2 domain imports.",
			severity: "error",
			from: { path: "^src/lib/lifecycle" },
			to: {
				path: "^src/",
				pathNot: "^(src/lib/(core|platform|lifecycle)/|src/generated/bindings)",
			},
		},
		{
			name: "lib-no-components",
			comment:
				"Business logic in src/lib must not reach into React components.",
			severity: "error",
			from: { path: "^src/lib" },
			to: { path: "^src/components" },
		},
		{
			name: "lib-no-hooks",
			comment: "Business logic in src/lib must not depend on React hooks.",
			severity: "error",
			from: { path: "^src/lib" },
			to: { path: "^src/hooks" },
		},
		{
			name: "lib-no-app",
			comment:
				"Business logic in src/lib must not depend on Tier-3 src/app composition root.",
			severity: "error",
			from: { path: "^src/lib" },
			to: { path: "^src/app" },
		},
		{
			name: "lib-no-react",
			comment: "Business logic in src/lib must not import react or react-dom.",
			severity: "error",
			from: { path: "^src/lib" },
			to: {
				path: "^(react|react-dom)($|/)|^node_modules/(react|react-dom)($|/)|^node_modules/\\.pnpm/(react|react-dom)@",
			},
		},
		{
			name: "lib-no-react-wrappers",
			comment:
				"src/lib must use zustand/vanilla (not React zustand entrypoint) and Tier-1 NotifyPort (not sonner).",
			severity: "error",
			from: { path: "^src/lib" },
			to: {
				path: "^(zustand|sonner|react-i18next)$|^node_modules/(sonner|react-i18next)($|/)|^node_modules/zustand/(index|esm/index|react)|^node_modules/\\.pnpm/(sonner|react-i18next)@|^node_modules/\\.pnpm/zustand@[^/]+/node_modules/zustand/(index|esm/index|react)",
			},
		},
	],
	options: {
		doNotFollow: { path: "node_modules" },
		tsPreCompilationDeps: true,
		tsConfig: { fileName: "tsconfig.json" },
		exclude: { path: "\\.(test|spec)\\.tsx?$" },
	},
};
