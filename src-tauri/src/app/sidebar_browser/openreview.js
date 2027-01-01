// Evaluated only for an explicit reader action, in the existing forum WebView.
function focusOpenReview([forum, note]) {
	if (window.top !== window || location.origin !== "https://openreview.net") return;
	const url = new URL(location.href);
	const query = url.searchParams;
	if (
		url.pathname !== "/forum" ||
		query.get("id") !== forum ||
		query.getAll("id").length !== 1 ||
		query.getAll("noteId").length > 1 ||
		Array.from(query.keys()).some((key) => !["id", "noteId", "referrer"].includes(key))
	)
		return;

	// Replies render asynchronously. Only the latest selection may scroll,
	// even if an earlier reply appears later in the document.
	const cancel = "agentero:openreview-jump";
	document.dispatchEvent(new Event(cancel));
	const selector = note ? `.note[data-id="${CSS.escape(note)}"]` : ".forum-note";
	const findTarget = () => {
		// Legacy forums use note_<id> instead of data-id.
		const target =
			document.querySelector(selector) ?? document.getElementById(`note_${note || forum}`);
		return target?.getClientRects().length ? target : null;
	};
	const show = (target) => {
		// The site can choose a default tab while replies are still loading.
		url.hash = location.hash;
		if (!target || location.href !== url.href) return;

		// Match the forum's fixed navigation bar and keep its selected tab,
		// referrer and history state. No link click, router event or page load.
		const top = Math.max(0, window.scrollY + target.getBoundingClientRect().top - 63);
		const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
		window.scrollTo({ top, behavior: reduced ? "instant" : "smooth" });
		if (note) query.set("noteId", note);
		else query.delete("noteId");
		if (url.href !== location.href) history.replaceState(history.state, "", url.href);
	};
	const visible = findTarget();
	if (visible) return show(visible);

	// Filters, access checks or a rate-limit page can leave the note absent.
	// Stop waiting instead of trying to reload the page.
	const controller = new AbortController();
	let timeout = setTimeout(stop, 6000);
	function stop() {
		observer.disconnect();
		clearTimeout(timeout);
		controller.abort();
	}
	function finish() {
		stop();
		show(findTarget());
	}
	const observer = new MutationObserver(() => {
		if (!findTarget()) return;
		observer.disconnect();
		// On first render OpenReview scrolls to the original deep link after
		// 500 ms. Let that settle only when we had to wait for replies.
		if (!query.has("noteId")) return finish();
		clearTimeout(timeout);
		timeout = setTimeout(finish, 550);
	});
	document.addEventListener(cancel, stop, { signal: controller.signal });
	for (const type of ["pagehide", "wheel", "touchstart", "pointerdown", "keydown"]) {
		window.addEventListener(type, stop, {
			capture: true,
			passive: true,
			signal: controller.signal,
		});
	}
	observer.observe(document, {
		childList: true,
		subtree: true,
		attributeFilter: ["style", "hidden", "class"],
	});
}
