/**
 * Listing every tab when the browser's one-call listing fails (2026-12-15, Quant Coach request b1dd0331).
 *
 * In Tom's Zen, `tabs.query({})` threw Firefox's generic "An unexpected error occurred" (an internal exception in
 * the browser's own tab code, for something in one of its windows), so browser_tabs failed outright although the
 * window Tom was working in listed fine. The listing now degrades step by step and says what it could not read:
 *   1. every window in one call;
 *   2. window by window;
 *   3. inside a window that fails: tab by tab, by index.
 * No DOM and no chrome.* here: the calls come in through `TabsApi`, so the rules are unit-tested (tab-listing.test.ts).
 */

export interface TabsApi<T> {
	/** Every tab of every window in one call. */
	queryAll(): Promise<T[]>;
	/** Ids of the browser's windows. */
	windowIds(): Promise<number[]>;
	/** Every tab of one window. */
	queryWindow(windowId: number): Promise<T[]>;
	/** The tab at one position of one window; empty when there is none there (or the browser hides it). */
	queryIndex(windowId: number, index: number): Promise<T[]>;
}

export interface TabListing<T> {
	tabs: T[];
	/** Plain sentences about what could not be read; empty when the one-call listing worked. */
	problems: string[];
}

/** Firefox / Zen replace any internal exception of an extension API with this text; the real one is in the Browser Console. */
export const GENERIC_BROWSER_ERROR = "An unexpected error occurred";

export function errorText(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return raw === GENERIC_BROWSER_ERROR
		? `"${GENERIC_BROWSER_ERROR}" (the browser's generic text for an internal error in its own code; the real exception is only in its Browser Console, Ctrl+Shift+J)`
		: raw;
}

/** A window may hold positions that list nothing (Zen's placeholder tabs): the scan ends after this many in a row. */
const EMPTY_RUN_ENDS_WINDOW = 25;
const MAX_INDEX = 2000;

async function listWindowByIndex<T>(api: TabsApi<T>, windowId: number): Promise<{ tabs: T[]; unreadable: number[] }> {
	const tabs: T[] = [];
	const unreadable: number[] = [];
	let emptyRun = 0;
	for (let index = 0; index < MAX_INDEX && emptyRun < EMPTY_RUN_ENDS_WINDOW; index++) {
		try {
			const found = await api.queryIndex(windowId, index);
			if (found.length === 0) emptyRun++;
			else {
				emptyRun = 0;
				tabs.push(...found);
			}
		} catch {
			emptyRun = 0;
			unreadable.push(index);
			// A window where no position can be read is not scanned to the end.
			if (tabs.length === 0 && unreadable.length >= EMPTY_RUN_ENDS_WINDOW) break;
		}
	}
	return { tabs, unreadable };
}

export async function listEveryTab<T>(api: TabsApi<T>, ownWindowId?: number): Promise<TabListing<T>> {
	try {
		return { tabs: await api.queryAll(), problems: [] };
	} catch (error) {
		const problems = [`Listing every window in one call failed in the browser: ${errorText(error)}.`];
		let windowIds: number[];
		try {
			windowIds = await api.windowIds();
		} catch (windowsError) {
			windowIds = ownWindowId === undefined ? [] : [ownWindowId];
			problems.push(
				`The list of windows failed too (${errorText(windowsError)}), so only the window sitegeist is in was read.`,
			);
		}
		const tabs: T[] = [];
		for (const windowId of windowIds) {
			try {
				tabs.push(...(await api.queryWindow(windowId)));
			} catch (windowError) {
				const scan = await listWindowByIndex(api, windowId);
				tabs.push(...scan.tabs);
				const lost =
					scan.unreadable.length === 0
						? "every tab was read one by one"
						: scan.tabs.length === 0
							? "none of its tabs could be read"
							: `${scan.tabs.length} tab(s) were read one by one; the tab(s) at position ${scan.unreadable.slice(0, 12).join(", ")}${scan.unreadable.length > 12 ? ", …" : ""} could not be read and are missing below`;
				problems.push(`Window ${windowId} could not be listed in one call (${errorText(windowError)}): ${lost}.`);
			}
		}
		if (problems.length === 1) problems.push("Every window was then read on its own; the list below is complete.");
		return { tabs, problems };
	}
}
