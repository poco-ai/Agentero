/**
 * Single exhaustive UI metadata table for every `JobKind`.
 *
 * Adding a new Rust `JobKind` without updating this table fails `tsc` at
 * compile time, eliminating silent fallback titles or missing surface entries.
 */

import type { JobKind } from "@/generated/bindings";

export type JobSurface = "panel" | "editor";

export type JobUiMeta = {
	surface: JobSurface;
	/** Default localized title key shown in the background-tasks panel. */
	titleKey: string;
	/**
	 * Localized title key for OS terminal notifications. Omit for kinds that
	 * never emit OS notifications (e.g. inline toolbar `latexCompile`).
	 */
	notifyTitleKey?: string;
};

export const JOB_UI_META = {
	zoteroMigrate: {
		surface: "panel",
		titleKey: "sidebar:zoteroMigrate.task",
		notifyTitleKey: "sidebar:zoteroMigrate.task",
	},
	nodeInstall: {
		surface: "panel",
		titleKey: "settings:doctor.host.install.button",
		notifyTitleKey: "settings:doctor.host.install.button",
	},
	latexInstall: {
		surface: "panel",
		titleKey: "sidebar:fileTree.installTinyTex",
		notifyTitleKey: "sidebar:fileTree.installTinyTex",
	},
	layoutAnalyze: {
		surface: "panel",
		titleKey: "app:tasks.layoutAnalysis",
		notifyTitleKey: "app:tasks.layoutAnalysis",
	},
	layoutTranslate: {
		surface: "panel",
		titleKey: "app:tasks.layoutTranslate",
		notifyTitleKey: "app:tasks.layoutTranslate",
	},
	paperReview: {
		surface: "panel",
		titleKey: "agent:paperReview.title",
		notifyTitleKey: "agent:paperReview.title",
	},
	paperRead: {
		surface: "panel",
		titleKey: "app:tasks.paperRead",
		notifyTitleKey: "app:tasks.paperRead",
	},
	parseRefs: {
		surface: "panel",
		titleKey: "app:tasks.parseRefs",
		notifyTitleKey: "app:tasks.parseRefs",
	},
	parseBody: {
		surface: "panel",
		titleKey: "app:tasks.pdfParse",
		notifyTitleKey: "app:tasks.pdfParse",
	},
	downloadAssets: {
		surface: "panel",
		titleKey: "app:tasks.downloadPaper",
		notifyTitleKey: "app:tasks.downloadPaper",
	},
	recognizeMetadata: {
		surface: "panel",
		titleKey: "app:tasks.recognizeMeta",
		notifyTitleKey: "app:tasks.recognizeMeta",
	},
	import: {
		surface: "panel",
		titleKey: "app:tasks.lookupImport",
		notifyTitleKey: "app:tasks.lookupImport",
	},
	modelDownload: {
		surface: "panel",
		titleKey: "app:tasks.layoutModelDownload",
		notifyTitleKey: "app:tasks.layoutModelDownload",
	},
	citingScan: {
		surface: "panel",
		titleKey: "app:tasks.citingScan",
		notifyTitleKey: "app:tasks.citingScan",
	},
	libraryIo: {
		surface: "panel",
		titleKey: "app:tasks.libraryImport",
		notifyTitleKey: "app:notifications.libraryIoTitle",
	},
	metadataRefresh: {
		surface: "panel",
		titleKey: "sidebar:papersLibrary.refreshMetadataTaskTitle",
		notifyTitleKey: "sidebar:papersLibrary.refreshMetadataTaskTitle",
	},
	jevSmartHighlights: {
		surface: "panel",
		titleKey: "app:tasks.jevSmartHighlights",
		notifyTitleKey: "app:tasks.jevSmartHighlights",
	},
	citationCheck: {
		surface: "panel",
		titleKey: "app:tasks.citationCheck",
		notifyTitleKey: "app:tasks.citationCheck",
	},
	latexCompile: {
		surface: "editor",
		titleKey: "app:tasks.latexCompile",
	},
} as const satisfies Record<JobKind, JobUiMeta>;
