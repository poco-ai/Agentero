/**
 * Id generators for PDF visual marks / traces (neutral seam shared by
 * `agent/visual-context-store` and `pdf/agent-trace/io`).
 */

import { nanoid } from "nanoid";

/** New visual mark / trace id (becomes `marks/<id>.json` on submit). */
export function newTraceId(): string {
	return nanoid(10);
}

/** New id for one transcript message inside a visual trace. */
export function newTraceMessageId(): string {
	return nanoid(10);
}
