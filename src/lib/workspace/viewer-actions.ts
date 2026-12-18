/**
 * Thin re-export barrel for viewer actions: TeX compile/PDF split, translation
 * comparison split, citation/evidence/HTML jumps, and wiki navigation.
 */

export {
	citationNavigationTarget,
	citationResolveFailedMessage,
	evidenceLinkFragment,
	isLocalHtmlLink,
	openCitation,
	openEvidenceLocation,
	openGraphPath,
	openHtmlPreviewLink,
	openVaultRel,
	scheduleCitationJump,
	tryOpenCitationHref,
} from "./actions/citation-actions";
export {
	closeTexLive,
	compileTexOnManualSave,
	compileTexOnSave,
	compileTexProject,
	openTexLive,
	openTexPdf,
	splitActivePane,
	splitActivePaneDown,
} from "./actions/tex-actions";
export {
	closeTranslationTab,
	openTranslationTab,
} from "./actions/translate-actions";
export { navigateWiki } from "./actions/wiki-actions";
