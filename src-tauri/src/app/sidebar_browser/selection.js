(() => {
	if (window.top !== window) return;
	let cleanup = () => {};
	let selectedRect = null;
	const editable = (element) => element?.closest("input,textarea,select,[contenteditable]:not([contenteditable='false'])");
	const clippedRect = (r) => ({
		x: Math.max(0, r.x), y: Math.max(0, r.y),
		width: Math.min(innerWidth, r.x + r.width) - Math.max(0, r.x),
		height: Math.min(innerHeight, r.y + r.height) - Math.max(0, r.y),
	});
	const elementType = (element) => {
		const tag = element.tagName.toLowerCase();
		const role = element.getAttribute("role");
		const classes = element.getAttribute("class") ?? "";
		if (/ltx_(?:equation|eqn|Math)|(?:^|[\s_-])(?:math|formula|equation|katex|mathjax)(?:$|[\s_-])/i.test(classes) || tag === "math") return "formula";
		if (/^h[1-6]$/.test(tag) || role === "heading" || /ltx_title|(?:^|[\s_-])heading(?:$|[\s_-])/i.test(classes)) return "heading";
		if (tag === "table" || role === "table" || /ltx_(?:table|tabular)/.test(classes)) return "table";
		if (tag === "figure" || /ltx_figure/.test(classes)) return "figure";
		if (tag === "img" || tag === "svg" || tag === "canvas" || role === "img") return "image";
		if (tag === "pre" || tag === "code" || /ltx_listing/.test(classes)) return "code";
		if (tag === "ul" || tag === "ol" || tag === "li" || role === "list") return "list";
		if (tag === "a") return "link";
		if (tag === "button" || role === "button") return "button";
		if (tag === "video" || tag === "audio") return "media";
		if (tag === "iframe") return "frame";
		if (tag === "p" || /ltx_para|(?:^|[\s_-])(?:paragraph|abstract|caption)(?:$|[\s_-])/i.test(classes)) return "paragraph";
		return element.textContent?.trim() ? "text" : "element";
	};
	const contentRect = (element) => {
		if (["image", "figure", "table", "formula", "button", "media", "frame"].includes(elementType(element))) return clippedRect(element.getBoundingClientRect());
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		const rects = [];
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			if (!node.textContent.trim() || node.parentElement.closest("script,style,input,textarea,select,[contenteditable]:not([contenteditable='false'])")) continue;
			const style = getComputedStyle(node.parentElement);
			if (style.visibility === "hidden" || style.display === "none") continue;
			const range = document.createRange();
			range.setStart(node, node.textContent.length - node.textContent.trimStart().length);
			range.setEnd(node, node.textContent.trimEnd().length);
			for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) rects.push(rect);
		}
		if (!rects.length) return clippedRect(element.getBoundingClientRect());
		const x = Math.min(...rects.map((r) => r.x));
		const y = Math.min(...rects.map((r) => r.y));
		return clippedRect({ x, y, width: Math.max(...rects.map((r) => r.right)) - x, height: Math.max(...rects.map((r) => r.bottom)) - y });
	};
	const selectorOf = (element) => {
		if (element.id) return `#${CSS.escape(element.id)}`;
		const parts = [];
		for (let node = element; node && node !== document.body && parts.length < 5; node = node.parentElement) {
			const siblings = Array.from(node.parentElement?.children ?? []).filter((child) => child.tagName === node.tagName);
			parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})`);
		}
		return parts.join(" > ").slice(0, 1000);
	};
	const start = (id, ui) => {
		cleanup();
		selectedRect = null;
		getSelection()?.removeAllRanges();
		const overlay = document.createElement("div");
		overlay.dataset.agenteroPicker = "";
		overlay.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
		const shadow = overlay.attachShadow({ mode: "closed" });
		const highlight = document.createElement("div");
		highlight.style.cssText = "position:fixed;border:1.5px solid;border-radius:2px;pointer-events:none;box-sizing:border-box;display:none;";
		highlight.style.borderColor = ui.primary;
		highlight.style.background = `color-mix(in srgb, ${ui.primary} 6%, transparent)`;
		const badge = document.createElement("span");
		badge.style.cssText = "position:absolute;left:-1.5px;bottom:100%;padding:2px 6px;white-space:nowrap;border-radius:3px 3px 0 0;font:11px/16px system-ui;";
		badge.style.background = ui.primary;
		badge.style.color = ui.primaryForeground;
		highlight.append(badge);
		shadow.append(highlight);
		document.documentElement.append(overlay);
		let target = null;
		let gesture = null;
		let done = false;
		let cancelled = false;
		const release = () => {
			if (gesture && document.documentElement.hasPointerCapture(gesture.id)) document.documentElement.releasePointerCapture(gesture.id);
			gesture = null;
		};
		const remove = () => {
			release();
			overlay.remove();
			window.removeEventListener("pointerdown", down, true);
			window.removeEventListener("pointermove", move, true);
			window.removeEventListener("pointerup", up, true);
			window.removeEventListener("pointercancel", pointerCancel, true);
			window.removeEventListener("click", click, true);
			window.removeEventListener("dragstart", preventDrag, true);
			window.removeEventListener("keydown", key, true);
			window.removeEventListener("scroll", reposition, true);
			window.removeEventListener("resize", reposition);
		};
		const send = (payload) => {
			if (done) return;
			done = true;
			overlay.remove();
			release();
			getSelection()?.removeAllRanges();
			requestAnimationFrame(() => {
				remove();
				requestAnimationFrame(() => {
					if (!cancelled) window.ipc.postMessage(JSON.stringify({ id, ...payload, viewport: { width: innerWidth, height: innerHeight }, scrollX, scrollY }));
				});
			});
		};
		const cancelPick = () => {
			if (done) return;
			done = true;
			selectedRect = null;
			remove();
			window.ipc.postMessage(JSON.stringify({ id, type: "cancel" }));
		};
		const choose = (element) => {
			if (!(element instanceof Element) || element === document.body || element === document.documentElement || overlay.contains(element) || editable(element)) return null;
			return element.closest("p,h1,h2,h3,h4,h5,h6,figure,table,li,pre,code,button,a,img,svg,canvas,video,iframe,math,[role='button'],[role='heading'],.ltx_para,.ltx_title,.ltx_equation,.ltx_figure,.ltx_table") ?? element;
		};
		const paint = (rect, type) => {
			if (!rect || rect.width <= 0 || rect.height <= 0) { highlight.style.display = "none"; return; }
			badge.textContent = ui.types[type] ?? ui.types.element;
			const padding = type === "region" ? 0 : 6;
			const padded = clippedRect({ x: rect.x - padding, y: rect.y - padding, width: rect.width + padding * 2, height: rect.height + padding * 2 });
			Object.assign(highlight.style, { display: "block", left: `${padded.x}px`, top: `${padded.y}px`, width: `${padded.width}px`, height: `${padded.height}px` });
		};
		const reposition = () => {
			if (target && !gesture?.crop) paint(contentRect(target), elementType(target));
		};
		const pick = (selection, geometry) => {
			selectedRect = geometry;
			send({ type: "selection", ...selection, rect: geometry() });
		};
		const region = (event) => {
			const x1 = Math.max(0, Math.min(innerWidth, gesture.x));
			const y1 = Math.max(0, Math.min(innerHeight, gesture.y));
			const x2 = Math.max(0, Math.min(innerWidth, event.clientX));
			const y2 = Math.max(0, Math.min(innerHeight, event.clientY));
			return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
		};
		const down = (event) => {
			if (done || event.button !== 0 || overlay.contains(event.target)) return;
			gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, crop: event.altKey || event.metaKey };
			event.stopImmediatePropagation();
			if (gesture.crop) {
				event.preventDefault();
				getSelection()?.removeAllRanges();
				document.documentElement.setPointerCapture(event.pointerId);
			}
		};
		const moved = (event) => gesture && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 6;
		const move = (event) => {
			if (done || overlay.contains(event.target)) return;
			if (gesture?.crop) {
				event.preventDefault();
				event.stopImmediatePropagation();
				paint(moved(event) ? region(event) : null, "region");
				return;
			}
			target = choose(event.target);
			paint(gesture && moved(event) ? null : target && contentRect(target), target ? elementType(target) : "element");
		};
		const selectText = () => {
			const selection = getSelection();
			if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
			if (editable(selection.anchorNode?.parentElement) || editable(selection.focusNode?.parentElement)) return false;
			const text = selection.toString().trim().slice(0, 4000);
			const range = selection.getRangeAt(0).cloneRange();
			const geometry = () => clippedRect(range.getBoundingClientRect());
			const rect = geometry();
			if (!text || rect.width < 1 || rect.height < 1) return false;
			pick({ mode: "text", elementType: "text", text }, geometry);
			return true;
		};
		const up = (event) => {
			if (done || !gesture || gesture.id !== event.pointerId) return;
			if (gesture.crop) {
				event.preventDefault();
				event.stopImmediatePropagation();
				const rect = region(event);
				if (moved(event) && rect.width >= 2 && rect.height >= 2) {
					const x = rect.x + scrollX, y = rect.y + scrollY;
					pick({ mode: "region", elementType: "region", text: "" }, () => clippedRect({ ...rect, x: x - scrollX, y: y - scrollY }));
				}
				release();
				return;
			}
			requestAnimationFrame(() => { if (!done && !cancelled) selectText(); });
		};
		const click = (event) => {
			if (overlay.contains(event.target)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if (done || moved(event)) { release(); return; }
			release();
			if (selectText()) return;
			const element = choose(event.target);
			if (!element) return;
			const rect = contentRect(element);
			if (rect.width < 1 || rect.height < 1) return;
			let text = "";
			if (!element.querySelector("input,textarea,select,[contenteditable]:not([contenteditable='false'])")) text = (element.innerText ?? element.getAttribute("alt") ?? element.textContent ?? "").trim().slice(0, 4000);
			pick({ mode: "element", elementType: elementType(element), text, selector: selectorOf(element) }, () => contentRect(element));
		};
		const pointerCancel = () => { release(); reposition(); };
		const preventDrag = (event) => { if (!overlay.contains(event.target)) { event.preventDefault(); event.stopImmediatePropagation(); } };
		const key = (event) => { if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); cancelPick(); } };
		window.addEventListener("pointerdown", down, true);
		window.addEventListener("pointermove", move, true);
		window.addEventListener("pointerup", up, true);
		window.addEventListener("pointercancel", pointerCancel, true);
		window.addEventListener("click", click, true);
		window.addEventListener("dragstart", preventDrag, true);
		window.addEventListener("keydown", key, true);
		window.addEventListener("scroll", reposition, true);
		window.addEventListener("resize", reposition);
		cleanup = () => { cancelled = true; done = true; remove(); };
	};
	Object.defineProperty(window, "__agenteroBrowserPicker", { value: Object.freeze({ start, cancel: () => { cleanup(); selectedRect = null; }, geometry: () => ({ width: innerWidth, height: innerHeight, scrollX, scrollY, rect: selectedRect?.() ?? null }) }), configurable: false, writable: false });
})();
