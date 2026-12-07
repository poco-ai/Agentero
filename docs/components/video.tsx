type VideoProps = {
	bvid?: string;
	youtube?: string;
	src?: string;
	title?: string;
	start?: number;
};

export function Video({ bvid, youtube, src, title = "视频教程", start }: VideoProps) {
	let embed = src;
	if (bvid) {
		embed = `https://player.bilibili.com/player.html?bvid=${bvid}&autoplay=0${start ? `&t=${start}` : ""}`;
	} else if (youtube) {
		embed = `https://www.youtube-nocookie.com/embed/${youtube}${start ? `?start=${start}` : ""}`;
	}
	if (!embed) return null;

	return (
		<iframe
			src={embed}
			title={title}
			loading="lazy"
			allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
			allowFullScreen
			className="aspect-video w-full rounded-lg border not-prose"
		/>
	);
}