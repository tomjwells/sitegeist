/** Which top-level page loads would replace a sitegeist panel (src/utils/keep-panel.ts). */
import assert from "node:assert/strict";
import test from "node:test";
import { isOwnDocument, wouldReplacePanel } from "../src/utils/keep-panel.ts";

const ROOT = "moz-extension://6f1e2d3c-4b5a-4c6d-8e9f-0a1b2c3d4e5f/";
const PANEL = `${ROOT}sidepanel.html?session=sg-1`;
const PDF_VIEWER = "resource://pdf.js/web/viewer.html";
const panelTabs = (id: number) => id === 7;

test("own documents: extension pages and their blobs", () => {
	assert.equal(isOwnDocument(PANEL, ROOT), true);
	assert.equal(isOwnDocument(`blob:${ROOT}0c1d`, ROOT), true);
	assert.equal(isOwnDocument("moz-extension://another/sidepanel.html", ROOT), false);
	assert.equal(isOwnDocument("https://example.com/", ROOT), false);
	assert.equal(isOwnDocument(undefined, ROOT), false);
});

test("the sidebar (no tab): a link from the panel or from a PDF in it never replaces it", () => {
	const url = "https://www.amazon.co.uk/dp/B0";
	assert.equal(wouldReplacePanel({ tabId: -1, url, originUrl: PDF_VIEWER }, ROOT, panelTabs), true, "PDF link");
	assert.equal(wouldReplacePanel({ tabId: -1, url, originUrl: PANEL }, ROOT, panelTabs), true, "target=_top link");
	assert.equal(wouldReplacePanel({ tabId: -1, url }, ROOT, panelTabs), false, "no starting document");
	assert.equal(
		wouldReplacePanel({ tabId: -1, url, originUrl: "https://example.com/" }, ROOT, panelTabs),
		false,
		"started by a web page",
	);
	assert.equal(
		wouldReplacePanel({ tabId: -1, url: `${ROOT}sidepanel.html`, originUrl: PANEL }, ROOT, panelTabs),
		false,
		"the panel going to its own address",
	);
});

test("tabs: only a tab that holds a panel is kept", () => {
	const url = "https://example.com/paper";
	assert.equal(
		wouldReplacePanel({ tabId: 7, url, originUrl: PDF_VIEWER }, ROOT, panelTabs),
		true,
		"panel tab, PDF link",
	);
	assert.equal(wouldReplacePanel({ tabId: 7, url, originUrl: PANEL }, ROOT, panelTabs), true, "panel tab, own link");
	assert.equal(
		wouldReplacePanel({ tabId: 8, url, originUrl: PANEL }, ROOT, panelTabs),
		false,
		"a link the panel opened in a new tab",
	);
	assert.equal(
		wouldReplacePanel({ tabId: 8, url, originUrl: PDF_VIEWER }, ROOT, panelTabs),
		false,
		"a link in a PDF Tom reads in a normal tab",
	);
	assert.equal(wouldReplacePanel({ tabId: 7, url }, ROOT, panelTabs), false, "Tom typed an address in the panel tab");
});
