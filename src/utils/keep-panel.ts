/**
 * A link must never replace the sitegeist panel (Tom, 2026-12-20, a link clicked in a PDF artifact in Zen: "How do I
 * exit this without closing the extension! ... it opened inside the extension").
 *
 * Firefox's PDF viewer gives every link in a PDF target="_top". The viewer sits in an iframe of the panel, so a click
 * loads the linked page in place of the whole panel. A sidebar has no Back (its browser keeps no history; measured in
 * Zen 1.23.2b), so the only way out was to close and reopen it. The Firefox / Zen background therefore cancels a
 * top-level page load that starts from a sitegeist page and would replace a sitegeist panel, and opens the address in
 * a normal tab instead. Chrome's MV3 cannot cancel a request from code; not handled there.
 */

export interface TopLevelLoad {
	/** -1: not a browser tab (the sidebar). */
	tabId: number;
	/** The address being loaded. */
	url: string;
	/** Firefox: the address of the document that started the load. Absent when Tom typed the address or used a bookmark. */
	originUrl?: string;
}

/** Firefox's built-in PDF viewer: the document that starts the load when a link in a PDF is clicked (measured). */
export const FIREFOX_PDF_VIEWER = "resource://pdf.js/";

/** True for addresses of this extension's own documents, blob: documents they made included. */
export function isOwnDocument(url: string | undefined, extensionRoot: string): boolean {
	return url !== undefined && (url.startsWith(extensionRoot) || url.startsWith(`blob:${extensionRoot}`));
}

/**
 * Would this load put a web page where a sitegeist panel is? Only loads started by one of our own documents, or by
 * the PDF viewer (a PDF artifact), count:
 *  - outside any tab (tabId -1): that is the sidebar;
 *  - in a tab that holds a sitegeist panel (a panel tab beside a page). A link opened in a NEW tab is also started by
 *    our document, but its tab holds no panel, so it is left alone; so is a link in a PDF that Tom reads in a tab.
 * A load with no starting document (Tom typed the address, a bookmark, tabs.create) is never touched.
 */
export function wouldReplacePanel(
	load: TopLevelLoad,
	extensionRoot: string,
	tabHoldsPanel: (tabId: number) => boolean,
): boolean {
	if (!/^https?:\/\//i.test(load.url)) return false;
	const from = load.originUrl;
	if (!isOwnDocument(from, extensionRoot) && !(from?.startsWith(FIREFOX_PDF_VIEWER) ?? false)) return false;
	return load.tabId === -1 || tabHoldsPanel(load.tabId);
}
