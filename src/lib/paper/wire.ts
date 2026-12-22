import type { PaperRecord_Serialize } from "@/generated/bindings";
import { coercePaperTags } from "@/lib/paper/tags";
import type { PaperMetadata } from "@/lib/paper/types";

/**
 * The catalog stores status and body fields as strings. Narrow them at the
 * boundary, retaining the mixed string/object tags for conditional edits.
 */
export function rawPaperFromWire(record: PaperRecord_Serialize): PaperMetadata {
	return record as PaperMetadata;
}

/** Desktop consumers expect deduplicated tags with validated colors. */
export function paperFromWire(record: PaperRecord_Serialize): PaperMetadata {
	return { ...rawPaperFromWire(record), tags: coercePaperTags(record.tags) };
}
