/** Parent directory of the root file, keeping the path's own separators. */
export function manuscriptDir(rootFile: string): string {
	const trimmed = rootFile.replace(/[\\/]+$/, "");
	const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	return index <= 0 ? "" : trimmed.slice(0, index);
}
