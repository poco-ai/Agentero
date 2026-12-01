import Link from "next/link";

export default function NotFound() {
	return (
		<main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start justify-center gap-4 px-6 py-24">
			<p className="font-mono text-sm text-fd-muted-foreground">404</p>
			<h1 className="text-3xl font-semibold">页面不存在</h1>
			<p className="text-fd-muted-foreground">
				你要找的页面可能已被移除、改名，或暂时无法访问。
			</p>
			<Link
				href="/"
				className="rounded-lg bg-fd-primary px-4 py-2 text-sm font-medium text-fd-primary-foreground"
			>
				返回首页
			</Link>
		</main>
	);
}
