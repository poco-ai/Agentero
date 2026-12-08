import { describe, expect, it, vi } from "vitest";

const outlineSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tex/outline", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/tex/outline")>();
	outlineSpy.mockImplementation(actual.texOutlineFromTree);
	return { ...actual, texOutlineFromTree: outlineSpy };
});

import {
	buildTexProjectIndex,
	invalidateTexProjectIndex,
	subscribeTexBuffers,
} from "@/lib/tex/project-index";

const rootPath = "/vault/cache/main.tex";
const chapter = "/vault/cache/chapter.tex";

function project() {
	return {
		rootPath,
		candidates: [rootPath],
		texFiles: [rootPath, chapter],
		bibFiles: [] as string[],
		dependencies: [] as string[],
	};
}

describe("project index parse cache", () => {
	it("re-parses only the file whose bytes changed", () => {
		const documents = new Map([
			[rootPath, "\\section{Intro}\n\\input{chapter}"],
			[chapter, "\\section{Chapter}"],
		]);
		outlineSpy.mockClear();
		buildTexProjectIndex(project() as never, documents);
		expect(outlineSpy).toHaveBeenCalledTimes(2);

		buildTexProjectIndex(project() as never, documents);
		expect(outlineSpy).toHaveBeenCalledTimes(2);

		documents.set(chapter, "\\section{Chapter one}");
		const index = buildTexProjectIndex(project() as never, documents);
		expect(outlineSpy).toHaveBeenCalledTimes(3);
		expect(index.outline.map((item) => item.title)).toContain("Chapter one");
	});
});

describe("buffer notifications", () => {
	it("coalesces keystroke invalidations into one publish", () => {
		vi.useFakeTimers();
		try {
			const listener = vi.fn();
			const unsubscribe = subscribeTexBuffers(listener);
			invalidateTexProjectIndex();
			invalidateTexProjectIndex();
			invalidateTexProjectIndex();
			expect(listener).not.toHaveBeenCalled();
			vi.advanceTimersByTime(200);
			expect(listener).toHaveBeenCalledTimes(1);
			unsubscribe();
		} finally {
			vi.useRealTimers();
		}
	});
});
