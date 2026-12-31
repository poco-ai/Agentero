// Included inside each Plaza navigation bridge. A site's synchronous window.open
// can inspect the current event, but later calls must never reuse an old click.
function forwardWebLink(url, event) {
	if (url.origin === location.origin || !/^https?:$/.test(url.protocol))
		return false;
	const download = event?.target?.closest?.("a[download]");
	parent.postMessage(
		{
			source: "agentero-web",
			type: download ? "download" : "external",
			url: url.href,
			metaKey: !!event?.metaKey,
			ctrlKey: !!event?.ctrlKey,
		},
		"*",
	);
	return true;
}
