import { ANCHORS_STORAGE_KEY, AnchorsStore, chromeLocalBackend, pageKey } from "./anchors/anchors.js";
import { hasSidePanelApi, isFirefoxExtension, sidebarActionApi } from "./utils/browser-compat.js";
import { wouldReplacePanel } from "./utils/keep-panel.js";
import { openBeside } from "./utils/open-beside.js";
import {
	type LockedSessionsMessage,
	type LockResultMessage,
	type LockTakenMessage,
	type PanelOwner,
	parsePanelOwner,
	type SidepanelToBackgroundMessage,
	sidePanelOwner,
	sidePanelWindow,
	tabPanelOwner,
} from "./utils/port.js";

// Called when Sitegeist icon is clicked - opens the (window-global) side panel.
// Open by windowId, not tabId: the panel has no tab-specific options, and Edge treats a tabId-opened
// panel as bound to that tab - switching tabs closes/re-creates it, losing all in-panel state (open
// artifact, scroll position). Chrome behaves the same either way. Same call the keyboard toggle uses.
// Firefox / Zen have no side panel API: the panel is the extension sidebar (manifest sidebar_action), and
// sidebarAction.open/toggle only work synchronously inside this click handler (user gesture), so no await first.
chrome.action.onClicked.addListener((tab: chrome.tabs.Tab) => {
	const windowId = tab?.windowId;
	if (hasSidePanelApi()) {
		if (windowId !== undefined) chrome.sidePanel.open({ windowId });
		return;
	}
	const sidebar = sidebarActionApi();
	if (sidebar) void (sidebar.toggle ? sidebar.toggle() : sidebar.open());
});

// ============================================================================
// PAGE ANCHORS BADGE (Tom, 2026-09-29): a tab whose page has a session bound to it shows a badge on
// the toolbar icon (count of sessions) and a "Resume …" tooltip, so after a browser restart / crash
// the session is one click away even though a closed side panel cannot open itself (sidePanel.open
// needs a user gesture). Clicking the icon opens the panel, whose initApp loads the page's session.
// ============================================================================
const anchors = new AnchorsStore(chromeLocalBackend());
const DEFAULT_ACTION_TITLE = "Click to open side panel";
void chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
void chrome.action.setBadgeTextColor?.({ color: "#ffffff" });

async function updateAnchorBadge(tabId: number, url: string | undefined): Promise<void> {
	const key = url ? pageKey(url) : undefined;
	const bound = key ? await anchors.forKey(key) : [];
	const first = bound[0];
	try {
		await chrome.action.setBadgeText({ tabId, text: first ? String(bound.length) : "" });
		await chrome.action.setTitle({
			tabId,
			title: first
				? `Resume in sitegeist: ${first.pageTitle || first.key}${bound.length > 1 ? ` (+${bound.length - 1} more)` : ""}`
				: DEFAULT_ACTION_TITLE,
		});
	} catch {
		/* tab closed mid-update */
	}
}

async function refreshAllAnchorBadges(): Promise<void> {
	const tabs = await chrome.tabs.query({ active: true });
	await Promise.all(tabs.map((t) => (t.id !== undefined ? updateAnchorBadge(t.id, t.url) : Promise.resolve())));
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
	if (changeInfo.url || changeInfo.status === "loading") void updateAnchorBadge(tabId, changeInfo.url ?? tab.url);
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
	chrome.tabs.get(tabId, (tab) => {
		if (!chrome.runtime.lastError) void updateAnchorBadge(tabId, tab.url);
	});
});
chrome.storage.onChanged.addListener((changes, area) => {
	if (area === "local" && changes[ANCHORS_STORAGE_KEY]) void refreshAllAnchorBadges();
});
void refreshAllAnchorBadges();

// Context menus, (re)created on install/update and on browser start (Firefox does not keep them across restarts):
//  - right-click on selected text inside the panel → "Copy as Markdown" (handled in sidepanel.ts, which owns the
//    selection);
//  - right-click on the toolbar icon → "Open sitegeist next to this page" (split view beside the page, 2026-10-12).
const OPEN_BESIDE_MENU_ID = "sg-open-beside";
function createMenus(): void {
	chrome.contextMenus.removeAll(() => {
		chrome.contextMenus.create({
			id: "sg-copy-markdown",
			title: "Copy as Markdown",
			contexts: ["selection"],
			documentUrlPatterns: [chrome.runtime.getURL("sidepanel.html*")],
		});
		chrome.contextMenus.create({
			id: "sg-copy-latex",
			title: "Copy as LaTeX",
			contexts: ["selection"],
			documentUrlPatterns: [chrome.runtime.getURL("sidepanel.html*")],
		});
		chrome.contextMenus.create({
			id: OPEN_BESIDE_MENU_ID,
			title: "Open sitegeist next to this page",
			contexts: ["action"],
		});
	});
}
chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(createMenus);

// ============================================================================
// SITEGEIST NEXT TO THE PAGE (Tom, 2026-10-12): the panel as a normal tab in a split view beside the page.
// Entry points: the toolbar icon's menu, the "open-beside" shortcut, and the panel's own "move" button.
// ============================================================================
async function openBesideTab(tab: chrome.tabs.Tab | undefined): Promise<void> {
	const page = tab?.id !== undefined ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
	if (!page || (page.url ?? "").startsWith(chrome.runtime.getURL(""))) return; // not beside sitegeist itself
	try {
		await openBeside(page);
	} catch (err) {
		console.error("[Background] open beside failed:", err);
	}
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
	if (info.menuItemId === OPEN_BESIDE_MENU_ID) void openBesideTab(tab);
});

/** A panel asks to move its chat into a tab beside the page (validated: messages are an interface boundary). */
interface OpenBesideRequest {
	pageTabId: number;
	sessionId?: string;
	agentKind?: string;
	draft?: string;
	from?: PanelOwner;
}

function parseOpenBesideRequest(msg: unknown): OpenBesideRequest | undefined {
	if (typeof msg !== "object" || msg === null) return undefined;
	if (!("type" in msg) || msg.type !== "sg-open-beside") return undefined;
	if (!("pageTabId" in msg) || typeof msg.pageTabId !== "number") return undefined;
	const request: OpenBesideRequest = { pageTabId: msg.pageTabId };
	if ("sessionId" in msg && typeof msg.sessionId === "string" && /^[\w.:-]{1,200}$/.test(msg.sessionId))
		request.sessionId = msg.sessionId;
	if ("agentKind" in msg && typeof msg.agentKind === "string" && /^[a-z0-9]{1,40}$/.test(msg.agentKind))
		request.agentKind = msg.agentKind;
	if ("draft" in msg && typeof msg.draft === "string") request.draft = msg.draft.slice(0, 200_000);
	if ("from" in msg) request.from = parsePanelOwner(msg.from);
	return request;
}

chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
	const request = parseOpenBesideRequest(msg);
	if (!request) return false;
	void (async () => {
		try {
			const page = await chrome.tabs.get(request.pageTabId);
			// The moving panel lets go of the chat first, so the new tab can open it.
			if (request.sessionId !== undefined && request.from !== undefined)
				await releaseLock(request.sessionId, request.from);
			// No session and no agent kind: like the toolbar menu (an existing panel tab beside the page comes forward).
			const tab = await openBeside(page, {
				sessionId: request.sessionId,
				agentKind: request.sessionId === undefined ? request.agentKind : undefined,
				draft: request.draft,
			});
			sendResponse({ ok: true, tabId: tab.id });
		} catch (err) {
			sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	})();
	return true; // async response
});

// Listen for messages from userScripts (overlay in page). Firefox / Zen: userScripts is an optional permission the
// user grants from the panel after this script started, and the namespace only appears then: register on grant too.
let userScriptRelayRegistered = false;
chrome.permissions.onAdded.addListener(() => registerUserScriptRelay());
registerUserScriptRelay();
function registerUserScriptRelay(): void {
	if (userScriptRelayRegistered) return;
	console.log("[Background] onUserScriptMessage available:", !!chrome.runtime.onUserScriptMessage);
	if (!chrome.runtime.onUserScriptMessage) return;
	userScriptRelayRegistered = true;
	chrome.runtime.onUserScriptMessage.addListener((message, sender, sendResponse) => {
		console.log("[Background] Received userScript message:", message, "from:", sender);
		if (message.type === "abort-repl") {
			// Forward to all open sidepanels (they'll check if they're streaming)
			console.log("[Background] Relaying abort-repl to sidepanels");
			chrome.runtime.sendMessage(message);
			sendResponse({ success: true });
			return true;
		}
	});
	console.log("[Background] onUserScriptMessage listener registered");
}

// Storage keys for tracking state (persists across service worker sleep)
const SIDEPANEL_OPEN_KEY = "sidepanel_open_windows"; // open panels (PanelOwner[]): side panels and panel tabs
const SESSION_LOCKS_KEY = "session_locks"; // sessionId -> PanelOwner that has it open

// chrome.storage.session values are validated on read (they outlive this code across updates of the extension).
function readOwners(value: unknown): PanelOwner[] {
	if (!Array.isArray(value)) return [];
	return value.map(parsePanelOwner).filter((o): o is PanelOwner => o !== undefined);
}

function readLocks(value: unknown): Record<string, PanelOwner> {
	const locks: Record<string, PanelOwner> = {};
	if (typeof value !== "object" || value === null) return locks;
	for (const [sessionId, owner] of Object.entries(value)) {
		const parsed = parsePanelOwner(owner);
		if (parsed) locks[sessionId] = parsed;
	}
	return locks;
}

async function releaseLock(sessionId: string, owner: PanelOwner): Promise<void> {
	const data = await chrome.storage.session.get(SESSION_LOCKS_KEY);
	const locks = readLocks(data[SESSION_LOCKS_KEY]);
	if (locks[sessionId] !== owner) return;
	delete locks[sessionId];
	await chrome.storage.session.set({ [SESSION_LOCKS_KEY]: locks });
}

// Synchronously readable cache of which panels are open
// Gets populated on startup and updated by port events
let openSidepanels = new Set<PanelOwner>();
// Live ports per panel, to tell a panel its chat was taken over ("Open here anyway" in another panel).
const portsByOwner = new Map<PanelOwner, Set<chrome.runtime.Port>>();

// Initialize cache from storage on startup
chrome.storage.session.get(SIDEPANEL_OPEN_KEY, (data) => {
	openSidepanels = new Set(readOwners(data[SIDEPANEL_OPEN_KEY]));
	console.log("[Background] Initialized openSidepanels cache:", Array.from(openSidepanels));
});

// Handle port connections from panels (side panel / sidebar, or a panel tab)
chrome.runtime.onConnect.addListener((port: chrome.runtime.Port) => {
	// Port name format: "sidepanel:<owner>", owner "w:<windowId>" or "t:<tabId>"
	const owner = port.name.startsWith("sidepanel:") ? parsePanelOwner(port.name.slice("sidepanel:".length)) : undefined;
	if (!owner) return;

	// Update cache synchronously
	openSidepanels.add(owner);
	const ports = portsByOwner.get(owner) ?? new Set<chrome.runtime.Port>();
	ports.add(port);
	portsByOwner.set(owner, ports);

	// Mark the panel as open in persistent storage (survives service worker sleep)
	chrome.storage.session.get(SIDEPANEL_OPEN_KEY, (data) => {
		const open = new Set(readOwners(data[SIDEPANEL_OPEN_KEY]));
		open.add(owner);
		chrome.storage.session.set({ [SIDEPANEL_OPEN_KEY]: Array.from(open) });
	});

	port.onMessage.addListener((msg: SidepanelToBackgroundMessage) => {
		if (msg.type === "acquireLock") {
			const { sessionId, owner: requester } = msg;

			// Read current locks from persistent storage
			chrome.storage.session.get(SESSION_LOCKS_KEY, async (data) => {
				const sessionLocks = readLocks(data[SESSION_LOCKS_KEY]);
				const current = sessionLocks[sessionId];
				const currentOpen = current !== undefined && openSidepanels.has(current) && (await panelExists(current));

				// Grant lock if: no owner, owner panel closed (or gone without telling us), the requesting panel is the owner,
				// or Tom asked to take the chat over (force): the other panel is told and moves to a new chat.
				const success = !current || !currentOpen || current === requester || msg.force === true;
				if (success && current !== undefined && current !== requester && currentOpen) {
					const taken: LockTakenMessage = { type: "lockTaken", sessionId, by: requester };
					for (const p of portsByOwner.get(current) ?? []) {
						try {
							p.postMessage(taken);
						} catch {
							/* that port is gone; its lock is being replaced anyway */
						}
					}
				}

				const response: LockResultMessage = success
					? {
							type: "lockResult",
							sessionId,
							success: true,
						}
					: {
							type: "lockResult",
							sessionId,
							success: false,
							owner: current,
						};

				if (success) {
					// Update locks in storage
					sessionLocks[sessionId] = requester;
					chrome.storage.session.set({ [SESSION_LOCKS_KEY]: sessionLocks });
				}

				port.postMessage(response);
			});
		} else if (msg.type === "getLockedSessions") {
			// Read current locks from persistent storage; locks of panels that no longer exist are dropped here, so the
			// sidebar never greys out a chat for a sidebar that is gone (Zen, 2026-10-25).
			chrome.storage.session.get(SESSION_LOCKS_KEY, async (data) => {
				const locks = readLocks(data[SESSION_LOCKS_KEY]);
				const alive: Record<string, PanelOwner> = {};
				let dropped = false;
				for (const [sessionId, owner] of Object.entries(locks)) {
					if (openSidepanels.has(owner) && (await panelExists(owner))) alive[sessionId] = owner;
					else dropped = true;
				}
				if (dropped) chrome.storage.session.set({ [SESSION_LOCKS_KEY]: alive });
				const response: LockedSessionsMessage = { type: "lockedSessions", locks: alive };
				port.postMessage(response);
			});
		}
	});

	port.onDisconnect.addListener(() => {
		portsByOwner.get(owner)?.delete(port);
		closeSidepanel(owner, false);
	});
});

// Clean up locks when a window or a panel tab closes (belt-and-suspenders; the port disconnect does it too)
chrome.windows.onRemoved.addListener((windowId: number) => {
	closeSidepanel(sidePanelOwner(windowId), false);
});
chrome.tabs.onRemoved.addListener((tabId: number) => {
	const owner = tabPanelOwner(tabId);
	if (openSidepanels.has(owner)) closeSidepanel(owner, false);
});

// Keyboard shortcuts: toggle the side panel, or open sitegeist next to the page
chrome.commands.onCommand.addListener((command: string, sender?: chrome.tabs.Tab) => {
	if (command === "open-beside") {
		void openBesideTab(sender);
		return;
	}
	// Firefox / Zen toggle the sidebar natively (manifest command _execute_sidebar_action), so this is Chrome only.
	if (command === "toggle-sidepanel" && hasSidePanelApi()) {
		if (!sender?.windowId) {
			console.log("[Background] Cannot toggle sidepanel: sender windowId not available");
			return;
		}

		const windowId = sender.windowId;

		// Check synchronous cache (populated from storage on startup and updated by port events)
		if (openSidepanels.has(sidePanelOwner(windowId))) {
			// Sidepanel is open - close it using Chrome 141+ API
			closeSidepanel(sidePanelOwner(windowId));
		} else {
			// Sidepanel is closed - open it
			chrome.sidePanel.open({ windowId });
		}
	}
});

/**
 * Does the panel still exist in the browser? A panel tab: its tab. A side panel / sidebar: its window - and in
 * Firefox / Zen, which have no side panel API, the sidebar document itself must still be there: Zen can close the
 * sidebar without the extension's port disconnect ever firing (2026-10-25: a chat stayed "Locked" after its sidebar
 * was long gone). `extension.getViews({ type: "sidebar" })` lists the live sidebar documents (Firefox only; the
 * background there is a persistent page, so the call is available).
 */
async function panelExists(owner: PanelOwner): Promise<boolean> {
	const windowId = sidePanelWindow(owner);
	try {
		if (windowId === undefined) {
			await chrome.tabs.get(Number(owner.slice(2)));
			return true;
		}
		await chrome.windows.get(windowId);
		if (hasSidePanelApi()) return true;
		return sidebarDocumentExists(windowId);
	} catch {
		return false;
	}
}

function sidebarDocumentExists(windowId: number): boolean {
	// @types/chrome only knows Chrome's view types ("tab" | "popup"); Firefox adds "sidebar". Read the function off the
	// namespace as unknown and call it with Firefox's shape.
	const api: unknown = chrome.extension;
	const getViews =
		typeof api === "object" && api !== null && "getViews" in api && typeof api.getViews === "function"
			? (api.getViews as (fetch: { type: string; windowId?: number }) => Window[]) // Firefox's getViews signature
			: undefined;
	if (!getViews) return true; // cannot tell: assume it is there (the port disconnect still clears it)
	try {
		return getViews.call(api, { type: "sidebar", windowId }).length > 0;
	} catch {
		return true;
	}
}

function closeSidepanel(owner: PanelOwner, callCloseOnSidePanelAPI: boolean = true) {
	const windowId = sidePanelWindow(owner);
	if (callCloseOnSidePanelAPI && windowId !== undefined && hasSidePanelApi()) {
		void chrome.sidePanel.close({ windowId });
	}

	// Update cache synchronously
	openSidepanels.delete(owner);

	// Clean up storage state (same logic as onDisconnect)
	chrome.storage.session.get([SESSION_LOCKS_KEY, SIDEPANEL_OPEN_KEY], (data) => {
		// Release the session locks of this panel
		const sessionLocks = readLocks(data[SESSION_LOCKS_KEY]);
		for (const sessionId in sessionLocks) {
			if (sessionLocks[sessionId] === owner) {
				delete sessionLocks[sessionId];
			}
		}

		// Mark the panel as closed
		const open = new Set(readOwners(data[SIDEPANEL_OPEN_KEY]));
		open.delete(owner);

		// Save both updates atomically
		chrome.storage.session.set({
			[SESSION_LOCKS_KEY]: sessionLocks,
			[SIDEPANEL_OPEN_KEY]: Array.from(open),
		});
	});
}

// ============================================================================
// A LINK NEVER REPLACES THE PANEL (Firefox / Zen; Tom, 2026-12-20) - see utils/keep-panel.ts.
// A top-level page load started by a sitegeist document that would land in the sidebar, or in a panel tab, is
// cancelled and opened in a normal tab. Registered at the top level so the event page is woken for it.
// ============================================================================
async function openInNormalTab(url: string, fromTabId: number): Promise<void> {
	try {
		if (fromTabId >= 0) {
			const from = await chrome.tabs.get(fromTabId);
			await chrome.tabs.create({ url, windowId: from.windowId, index: from.index + 1, openerTabId: fromTabId });
			return;
		}
		// The sidebar: the request does not say which window. Tom has just clicked in it, so it is the focused one.
		const win = await chrome.windows.getLastFocused();
		await chrome.tabs.create({ url, ...(win.id !== undefined ? { windowId: win.id } : {}) });
	} catch (err) {
		console.warn("[keep-panel] could not open", url, err);
	}
}

if (isFirefoxExtension() && chrome.webRequest?.onBeforeRequest) {
	const extensionRoot = chrome.runtime.getURL("");
	chrome.webRequest.onBeforeRequest.addListener(
		(details) => {
			// originUrl is Firefox-only and not in @types/chrome.
			const originUrl =
				"originUrl" in details && typeof details.originUrl === "string" ? details.originUrl : undefined;
			const load = { tabId: details.tabId, url: details.url, ...(originUrl !== undefined ? { originUrl } : {}) };
			if (!wouldReplacePanel(load, extensionRoot, (tabId) => openSidepanels.has(tabPanelOwner(tabId)))) {
				return undefined;
			}
			console.log("[keep-panel] kept the panel; opened in a tab:", details.url, "from", originUrl);
			void openInNormalTab(details.url, details.tabId);
			return { cancel: true };
		},
		{ urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
		["blocking"],
	);
}
