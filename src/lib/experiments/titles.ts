/**
 * Campaign titles by id for surfaces that only know the virtual campaign path
 * (tab titles, restored layouts). Kept outside the Lab store so pure helpers
 * can read it without pulling Zustand or IPC into the workspace layer.
 */

const titles = new Map<string, string>();

export function setCampaignTitles(
	campaigns: ReadonlyArray<{ id: string; title: string }>,
): void {
	for (const campaign of campaigns) {
		const title = campaign.title.trim();
		if (title) titles.set(campaign.id, title);
	}
}

export function setCampaignTitle(id: string, title: string): void {
	const trimmed = title.trim();
	if (trimmed) titles.set(id, trimmed);
}

export function removeCampaignTitle(id: string): void {
	titles.delete(id);
}

export function campaignTitleFor(id: string | null | undefined): string | null {
	if (!id) return null;
	return titles.get(id) ?? null;
}
