import { LayoutGrid, LibraryBig, Search, Share2, Table2 } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { LibraryCardDrag } from "@/components/library/hooks/use-library-card-drag";
import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/core/utils";

export type LibraryViewMode = "table" | "cards" | "graph";

const crumbClass =
	"inline-flex h-7 items-center gap-1.5 border border-transparent px-1.5 text-sm font-medium text-foreground";

const viewModes = [
	{ mode: "table", icon: Table2, label: "papersLibrary.tableView" },
	{ mode: "cards", icon: LayoutGrid, label: "papersLibrary.cardView" },
	{ mode: "graph", icon: Share2, label: "papersLibrary.graphView" },
] as const;

export function LibraryViewToolbar({
	mode,
	onModeChange,
	crumbs,
	onNavigateFolder,
	drag,
	query,
	onSearch,
	children,
}: {
	mode: LibraryViewMode;
	onModeChange: (mode: LibraryViewMode) => void;
	crumbs: { name: string; path: string | null }[];
	onNavigateFolder?: (path: string | null) => void;
	drag?: LibraryCardDrag;
	query: string;
	onSearch?: (query: string) => void;
	children?: ReactNode;
}) {
	const { t } = useTranslation("sidebar");
	const targets = crumbs.map((crumb, index) => ({
		...crumb,
		dropProps:
			index < crumbs.length - 1
				? drag?.dropTargetProps(crumb.path ?? "papers")
				: undefined,
	}));
	const rootCrumb = targets[0];
	const subfolderCrumbs = targets.slice(1);
	return (
		<div
			data-library-toolbar
			className="flex min-h-9 min-w-0 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-border/50 border-b px-3 py-0"
		>
			<div className="flex min-w-0 items-center gap-2">
				<div className="flex shrink-0 items-center rounded-lg border border-border/60 bg-muted/50 p-0.5">
					{viewModes.map(({ mode: value, icon: Icon, label }) => (
						<Button
							key={value}
							type="button"
							variant="ghost"
							size="xs"
							aria-pressed={value === mode}
							className={cn(
								value === mode
									? "bg-background shadow-xs hover:bg-background"
									: "text-muted-foreground",
							)}
							onClick={() => onModeChange(value)}
						>
							<Icon className="size-3.5" aria-hidden />
							{t(label)}
						</Button>
					))}
				</div>
				{subfolderCrumbs.length > 0 && rootCrumb ? (
					<Breadcrumb
						aria-label={t("papersLibrary.folderPath")}
						className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
					>
						<BreadcrumbList className="w-max flex-nowrap gap-1">
							<BreadcrumbItem>
								<Button
									type="button"
									variant="ghost"
									size="icon-xs"
									className={cn(
										"size-7 text-muted-foreground hover:text-foreground",
										"data-[drop-ready]:bg-primary/12 data-[drop-active]:bg-primary data-[drop-active]:text-primary-foreground data-[drop-active]:shadow-xs motion-safe:duration-(--motion-duration-fast) motion-safe:ease-(--motion-ease-out) motion-reduce:transition-none",
									)}
									aria-label={rootCrumb.name}
									title={rootCrumb.name}
									onClick={() => onNavigateFolder?.(rootCrumb.path)}
									data-drop-ready={
										(drag?.isDraggingPaper &&
											!rootCrumb.dropProps?.["data-drop-active"]) ||
										undefined
									}
									{...rootCrumb.dropProps}
								>
									<LibraryBig className="size-3.5" aria-hidden />
								</Button>
							</BreadcrumbItem>
							{subfolderCrumbs.map(({ name, path, dropProps }, index) => (
								<Fragment key={path ?? name}>
									<BreadcrumbSeparator className="shrink-0" />
									<BreadcrumbItem>
										{index === subfolderCrumbs.length - 1 ? (
											<BreadcrumbPage className={crumbClass}>
												<span className="max-w-44 truncate" title={name}>
													{name}
												</span>
											</BreadcrumbPage>
										) : (
											<Button
												type="button"
												variant="ghost"
												size="sm"
												className={cn(
													crumbClass,
													"data-[drop-ready]:bg-primary/12 data-[drop-active]:bg-primary data-[drop-active]:text-primary-foreground data-[drop-active]:shadow-xs motion-safe:duration-(--motion-duration-fast) motion-safe:ease-(--motion-ease-out) motion-reduce:transition-none",
												)}
												title={name}
												onClick={() => onNavigateFolder?.(path)}
												data-drop-ready={
													(drag?.isDraggingPaper &&
														!dropProps?.["data-drop-active"]) ||
													undefined
												}
												{...dropProps}
											>
												<span className="max-w-44 truncate">{name}</span>
											</Button>
										)}
									</BreadcrumbItem>
								</Fragment>
							))}
						</BreadcrumbList>
					</Breadcrumb>
				) : null}
			</div>
			<div className="ml-auto flex min-w-0 items-center gap-1.5">
				{mode !== "table" && onSearch ? (
					<div className="relative min-w-0 w-48">
						<Search
							className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
							aria-hidden
						/>
						<Input
							type="search"
							className="h-7 bg-muted/60 pl-7 text-xs"
							aria-label={t("papersLibrary.search")}
							value={query}
							onChange={(event) => onSearch(event.target.value)}
						/>
					</div>
				) : null}
				{children}
			</div>
		</div>
	);
}
