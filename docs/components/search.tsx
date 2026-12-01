"use client";

import { useStaticSearch } from "fumadocs-core/search/client";
import {
	SearchDialog,
	SearchDialogClose,
	SearchDialogContent,
	SearchDialogHeader,
	SearchDialogIcon,
	SearchDialogInput,
	SearchDialogList,
	SearchDialogListItem,
	SearchDialogOverlay,
	type SharedProps,
} from "fumadocs-ui/components/dialog/search";

/** Static search stores Markdown, so strip syntax before showing a snippet. */
function cleanSnippet(value: string) {
	return value
		.replace(/!\[[^\]]*]\([^)]*\)/g, "")
		.replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/(\*\*|__)(.*?)\1/g, "$2")
		.replace(/`([^`]+)`/g, "$1");
}

export function StaticSearchDialog(props: SharedProps) {
	const search = useStaticSearch();

	return (
		<SearchDialog {...search} {...props}>
			<SearchDialogOverlay />
			<SearchDialogContent>
				<SearchDialogHeader>
					<SearchDialogIcon />
					<SearchDialogInput />
					<SearchDialogClose />
				</SearchDialogHeader>
				<SearchDialogList
					Item={({ item, table, onClick }) => (
						<SearchDialogListItem
							item={item}
							table={table}
							onClick={onClick}
							renderMarkdown={cleanSnippet}
						/>
					)}
				/>
			</SearchDialogContent>
		</SearchDialog>
	);
}
