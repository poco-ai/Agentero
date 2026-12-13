import { Search, X } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { useTranslation } from "react-i18next";
import { MobileBrand } from "./mobile-nav";

export function MobileHeader({
	title,
	onMenu,
	leading,
	trailing,
	inert,
}: {
	title: string;
	onMenu?: () => void;
	leading?: ReactNode;
	trailing?: ReactNode;
	inert?: boolean;
}) {
	return (
		<>
			<header
				inert={inert}
				className="mobile-header fixed inset-x-0 top-0 z-30 flex h-(--mobile-header-height) shrink-0 select-none items-center gap-1 bg-background pt-(--mobile-safe-top) pr-[max(0.75rem,var(--mobile-safe-right))] pl-[max(0.5rem,var(--mobile-safe-left))] md:static md:h-auto md:min-h-16 md:px-5 md:pt-0"
			>
				{onMenu && (
					<div className="md:hidden">
						<MobileBrand onClick={onMenu} />
					</div>
				)}
				{leading}
				<h1 className="min-w-0 flex-1 truncate px-1 font-semibold text-xl tracking-tight">
					{title}
				</h1>
				{trailing}
			</header>
			<div
				className="h-(--mobile-header-height) shrink-0 md:hidden"
				aria-hidden="true"
			/>
		</>
	);
}

export function MobileSearch({
	value,
	onChange,
}: {
	value: string;
	onChange: (query: string) => void;
}) {
	const { t } = useTranslation("mobile");
	const field = useRef<HTMLInputElement>(null);
	return (
		<div className="mobile-search flex h-11 w-[min(45vw,22rem)] items-center gap-2 rounded-2xl bg-muted/70 pl-3 focus-within:ring-2 focus-within:ring-ring">
			<Search className="size-4 shrink-0 text-muted-foreground" />
			<input
				type="text"
				enterKeyHint="search"
				autoCapitalize="off"
				autoCorrect="off"
				ref={field}
				value={value}
				className="h-full min-w-0 flex-1 bg-transparent pr-1 outline-none placeholder:text-muted-foreground"
				onKeyDown={(event) => {
					if (
						(event.key === "Enter" || event.key === "Escape") &&
						!event.nativeEvent.isComposing
					)
						event.currentTarget.blur();
				}}
				onChange={(event) => onChange(event.target.value)}
				placeholder={t("library.searchHint")}
				aria-label={t("library.search")}
			/>
			{value && (
				<button
					type="button"
					className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground"
					aria-label={t("library.clearSearch")}
					onPointerDown={(e) => e.preventDefault()}
					onClick={() => {
						onChange("");
						field.current?.focus();
					}}
				>
					<X className="size-4" />
				</button>
			)}
		</div>
	);
}
