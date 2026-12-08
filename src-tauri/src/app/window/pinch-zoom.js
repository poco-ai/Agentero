// WebView2 must enable pinch recognition to dispatch its synthetic Ctrl+wheel.
// Cancel its default page-scale zoom in capture, before PDF target listeners.
// Keep the listener passive during plain wheel scrolling so Chromium/WebView2
// can keep all scrollports (PDF, Agent chat, Library) on the GPU compositor
// thread instead of stalling every wheel tick behind the JS main thread.
(() => {
	const PLAIN_SCROLL_IDLE_MS = 400;
	let controlPressed = false;
	let passive = false;
	let idleTimer = null;

	const clearIdleTimer = () => {
		if (idleTimer !== null && typeof clearTimeout === "function") {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
	};

	const setPassive = (next) => {
		if (passive === next) return;
		if (typeof window.removeEventListener !== "function") return;
		window.removeEventListener(
			"wheel",
			passive ? passiveListener : activeListener,
			true,
		);
		passive = next;
		window.addEventListener("wheel", next ? passiveListener : activeListener, {
			capture: true,
			passive: next,
		});
	};

	const handleWheel = (event, canPreventDefault) => {
		if (event.ctrlKey) {
			clearIdleTimer();
			setPassive(false);
			// A precision touchpad synthesizes Control without a key press. The
			// delta bound also keeps a mouse notch safe if Ctrl predates this page.
			if (
				!controlPressed &&
				event.deltaMode === 0 &&
				Math.abs(event.deltaY) < 40
			) {
				Object.defineProperty(event, "agenteroPinch", { value: true });
			}
			if (canPreventDefault && event.cancelable) event.preventDefault();
			return;
		}
		setPassive(true);
		clearIdleTimer();
		if (typeof setTimeout === "function") {
			idleTimer = setTimeout(() => {
				idleTimer = null;
				setPassive(false);
			}, PLAIN_SCROLL_IDLE_MS);
		}
	};

	function activeListener(event) {
		handleWheel(event, true);
	}
	function passiveListener(event) {
		handleWheel(event, false);
	}

	const updateControl = (event) => {
		controlPressed = event.ctrlKey;
		if (controlPressed) {
			clearIdleTimer();
			setPassive(false);
		}
	};
	window.addEventListener("keydown", updateControl, true);
	window.addEventListener("keyup", updateControl, true);
	window.addEventListener("blur", () => {
		controlPressed = false;
	});
	window.addEventListener("wheel", activeListener, {
		capture: true,
		passive: false,
	});
})();
