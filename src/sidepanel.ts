// First: marks the bundle as running, so the boot loader never runs it twice (src/boot.ts).
import "./boot/app-started.js";
import { icon } from "@mariozechner/mini-lit";
import { Button } from "@mariozechner/mini-lit/dist/Button.js";
import { Input } from "@mariozechner/mini-lit/dist/Input.js";
import { Select } from "@mariozechner/mini-lit/dist/Select.js";
import "@mariozechner/mini-lit/dist/ThemeToggle.js";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
} from "@mariozechner/pi-agent-core";
import { getModel, getModels, type Model } from "@mariozechner/pi-ai";
import {
	ChatPanel,
	createExtractDocumentTool,
	createStreamFn,
	type MessageEditor,
	ModelSelector,
	ProxyTab,
	SettingsDialog,
	// PersistentStorageDialog,
	setAppStorage,
	setShowJsonMode,
} from "@mariozechner/pi-web-ui";
import { html, render, type TemplateResult } from "lit";
import { Columns2, Globe, History, Link2, Link2Off, Minus, Plus, Server, Settings } from "lucide";
import { BrowserActivityReporter } from "./activity-report.js";
import { type AnchorBinding, AnchorsStore, chromeLocalBackend, pageKey } from "./anchors/anchors.js";
import { removeBootScreen, showBootError } from "./boot/boot-error.js";
import { isArtifactsViewer } from "./components/artifacts-fullscreen.js";
import { artifactsMaximizeActive, escapeRestoresChat, setArtifactsMaximized } from "./components/artifacts-maximize.js";
import { addQuietly } from "./components/artifacts-quiet.js";
import { artifactsViewerToken, startArtifactsViewer } from "./components/artifacts-viewer.js";
import { setFooterSession } from "./components/footer-info.js";
import { SESSIONS_SIDEBAR_OPEN_SETTING, type SessionsSidebar } from "./components/SessionsSidebar.js";
import { Toast } from "./components/Toast.js";
import { ApiKeyOrOAuthDialog } from "./dialogs/ApiKeyOrOAuthDialog.js";
import { ApiKeysOAuthTab } from "./dialogs/ApiKeysOAuthTab.js";
import { CostsTab } from "./dialogs/CostsTab.js";
import { InstructionsTab } from "./dialogs/InstructionsTab.js";
import { SessionCostDialog } from "./dialogs/SessionCostDialog.js";
import { catalogProviders, isCatalogProvider } from "./models-registry.js";
import "./components/SessionsSidebar.js";
import { ModelMenu } from "./components/ModelMenu.js";
import { SkillsTab } from "./dialogs/SkillsTab.js";
import { UserScriptsPermissionDialog } from "./dialogs/UserScriptsPermissionDialog.js";
import { registerAutoResumeRenderer } from "./messages/AutoResumeMessage.js";
import { registerDuoModeRenderer } from "./messages/DuoModeMessage.js";
import { registerEarlierMessagesRenderers } from "./messages/EarlierMessages.js";
import { browserMessageTransformer } from "./messages/message-transformer.js";
import { createNavigationMessage, registerNavigationRenderer } from "./messages/NavigationMessage.js";
import { registerUserMessageRenderer } from "./messages/UserMessageRenderer.js";
import { registerWelcomeRenderer } from "./messages/WelcomeMessage.js";
import { registerModels } from "./models-registry.js";
import { isOAuthCredentials, resolveApiKey } from "./oauth/index.js";
import {
	AGENT_LIST_FRESH_MS,
	AGENT_LIST_SETTING,
	agentListRetryMs,
	agentMenuOptions,
	agentNameFor,
	newChatHarnessFor,
	type PrimeAgentInfo,
	parseAgentList,
} from "./prime/agent-list.js";
import { artifactContent } from "./prime/artifact-content.js";
import { onChatListSynced, requestChatListSync, syncChatList } from "./prime/chat-list-sync.js";
import { DUO_PROVIDER, DUO_START_MODEL_ID, harnessFromSessionId, type PrimeHarness } from "./prime/constants.js";
import { cachedModels, MODELS_FRESH_MS, refreshModels, warmModelCache } from "./prime/model-cache.js";
import "./components/SpeakBar.js";
import "./components/SpeakButton.js";
import { SpeakTab } from "./dialogs/SpeakTab.js";
import {
	agentIdFromSessionId,
	isPrimeSessionId,
	MAIN_AGENT_ID,
	PrimeRemoteAgent,
	stripBrowserContext,
} from "./prime/prime-agent.js";
import {
	type PrimeAttachment,
	type PrimeStoredArtifact,
	primeAgents,
	primeDeleteArtifacts,
	primeFetchArtifact,
	primeListArtifacts,
	primeSessionExists,
} from "./prime/prime-client.js";
import { isQueued, isUnsent, SEND_ACTION_EVENT, sendActionOf } from "./prime/send-state.js";
import { isStoredSlim, STORED_FORMAT, slimForStorage } from "./prime/stored-messages.js";
import { SYSTEM_PROMPT } from "./prompts/prompts.js";
import { initSpeak, setSpeakAgent } from "./speak/speak.js";
import { SitegeistAppStorage } from "./storage/app-storage.js";
import {
	claimParkedDraftAttachments,
	clearDraftAttachments,
	configureDraftAttachments,
	parkDraftAttachments,
	promoteDraftAttachments,
	putBackDraftAttachments,
	seedDraftAttachments,
} from "./storage/draft-attachments.js";
import {
	clearPromptDraft,
	configurePromptDraft,
	currentPromptDraftText,
	DRAFT_STORAGE_WARNING_EVENT,
	type DraftScope,
	promotePromptDraft,
	putBackPromptDraft,
	seedPromptDraft,
} from "./storage/prompt-drafts.js";
import { DebuggerTool } from "./tools/debugger.js";
import { ExtractImageTool, registerExtractImageRenderer } from "./tools/extract-image.js";
import { AskUserWhichElementTool, skillTool } from "./tools/index.js";
import { NativeInputEventsRuntimeProvider } from "./tools/NativeInputEventsRuntimeProvider.js";
import { isToolNavigating, NavigateTool } from "./tools/navigate.js";
import { createReplTool } from "./tools/repl/repl.js";
import {
	BrowserJsRuntimeProvider,
	FetchRuntimeProvider,
	NavigateRuntimeProvider,
} from "./tools/repl/runtime-providers.js";
import { hasSidePanelApi, isFirefoxExtension, sidebarActionApi } from "./utils/browser-compat.js";
import { draftHandoffKey } from "./utils/open-beside.js";
import {
	PANEL_PLACE_KEY,
	type PanelPlace,
	parsePanelPlace,
	queryToRestore,
	SIDEBAR_HEARTBEAT_MS,
	samePlace,
	sidebarLastAlive,
	sidebarPlaceKey,
	sidebarQueryToRestore,
	staleSidebarPlaceKeys,
} from "./utils/panel-place.js";
import type { AcquireLockMessage } from "./utils/port.js";
import * as port from "./utils/port.js";
import {
	clearAgentTab,
	initPanelPlace,
	isBesidePanel,
	isPanelTab,
	isWebUrl,
	pagesOnScreen,
	panelHostIsTab,
	panelTab,
	panelWindow,
	rememberedPage,
	targetTab,
} from "./utils/target-tab.js";
import "./utils/i18n-extension.js";
import "./utils/live-reload.js";
import { installSelectionCopyBar } from "./components/SelectionCopyBar.js";
import { proxyToken, syncWithServer } from "./sync.js";
import { selectionToLatex, selectionToMarkdown } from "./utils/selection-markdown.js";

// Register custom message renderers
registerNavigationRenderer();
registerDuoModeRenderer();
registerEarlierMessagesRenderers();
registerAutoResumeRenderer();
registerExtractImageRenderer();

// Listen for abort messages from REPL overlay
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	console.log("[Sidepanel] Received message:", message, "from:", sender);
	if (message.type === "abort-repl") {
		console.log("[Sidepanel] Abort-repl message received, agent streaming:", agent?.state.isStreaming);
		if (agent?.state.isStreaming) {
			console.log("[Sidepanel] Aborting agent...");
			agent.abort();
			sendResponse({ success: true });
		} else {
			console.log("[Sidepanel] Agent not streaming, ignoring");
			sendResponse({ success: false, reason: "not-streaming" });
		}
		return true; // Keep channel open for async response
	}
});

// Context menu "Copy as Markdown" (item created in background.ts): every open side panel hears the click,
// so act only when this window is the one clicked in and actually has a selection.
chrome.contextMenus?.onClicked.addListener((info, tab) => {
	if (info.menuItemId !== "sg-copy-markdown" && info.menuItemId !== "sg-copy-latex") return;
	if (tab && tab.windowId >= 0 && tab.windowId !== currentWindowId) return;
	const ownTab = panelTab();
	if (ownTab !== undefined && tab?.id !== ownTab) return; // a panel tab copies only what was clicked in it
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed) return;
	const convert = info.menuItemId === "sg-copy-latex" ? selectionToLatex : selectionToMarkdown;
	const text = convert(selection) || info.selectionText || "";
	if (!text) return;
	navigator.clipboard.writeText(text).catch((err) => console.error("[Sidepanel] Copy selection failed:", err));
});
installSelectionCopyBar();

// ============================================================================
// STORAGE SETUP
// ============================================================================
const storage = new SitegeistAppStorage();

export const CUSTOM_INSTRUCTIONS_SETTING = "customInstructions";

/** SYSTEM_PROMPT plus the user's custom instructions from Settings → Instructions, if any. */
const buildSystemPrompt = async (): Promise<string> => {
	const custom = (await storage.settings.get<string>(CUSTOM_INSTRUCTIONS_SETTING))?.trim();
	if (!custom) return SYSTEM_PROMPT;
	return `${SYSTEM_PROMPT}\n\n# User Instructions\nThe user set these standing instructions in Settings. Follow them in every session:\n${custom}`;
};

export const MODEL_CATALOG_URL_SETTING = "models.catalogUrl";
export const DEFAULT_MODEL_CATALOG_URL = "https://cors-proxy.tjw-private/models";

/**
 * Fetch { models: { provider: { id: Model } } } from the configured catalog URL and merge it into the
 * model registry (src/models-registry.ts). Best effort: a missing/failed catalog just leaves the
 * bundled list in place. Bounded to a few seconds so startup is never blocked for long.
 */
const refreshModelCatalog = async (): Promise<void> => {
	const stored = await storage.settings.get<string>(MODEL_CATALOG_URL_SETTING);
	const url = (stored ?? DEFAULT_MODEL_CATALOG_URL).trim();
	if (!url) return;
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(5000), cache: "no-store" });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const body = (await response.json()) as { version?: unknown; models?: unknown };
		const count = registerModels(body.models);
		console.info(`[Models] catalog ${String(body.version ?? "?")} from ${url}: ${count} models registered`);
	} catch (error) {
		console.warn(`[Models] catalog fetch failed (${url}), using bundled list:`, error);
	}
};
setAppStorage(storage);
// The list of R730 chats is shared by every browser (src/prime/chat-list.ts): a chat saved, renamed or deleted
// here is sent to the R730's list soon after.
storage.sessions.onListChange = (what) => requestChatListSync(what === "save" ? 20_000 : 2_000);

// ============================================================================
// APP STATE
// ============================================================================
let currentSessionId: string | undefined;
let currentTitle = "";
// Browser-mode turns are reported to the router's activity table (activity-report.ts). A new chat has no id until
// its first reply is saved, so the id is chosen at the first turn's start and used when the chat is saved.
const browserActivity = new BrowserActivityReporter();
let nextBrowserSessionId: string | undefined;
/** Row label for a browser-mode chat: its title, else its short id. */
const browserActivityWhere = (id: string): string =>
	currentTitle ? currentTitle.replace(/\s+/g, " ").trim().slice(0, 80) : `browser-${id.slice(0, 8)}`;
let isEditingTitle = false;
let sessionsSidebarOpen = false;
let draftStorageWarning = false;
/** Plain words for the status light (2026-10-18, Tom: "is it polling?"). It is a live socket, not a poll. */
function liveConnectionTitle(agent: PrimeRemoteAgent): string {
	const detail = agent.statusDetail ? ` — ${agent.statusDetail}` : "";
	const state =
		agent.status === "open"
			? "connected (live events, pinged every 20 s)"
			: agent.status === "connecting"
				? `connecting…${detail}`
				: agent.status === "closed"
					? `lost${detail}`
					: agent.status === "error"
						? `error${detail}`
						: agent.status === "creating"
							? "starting the session…"
							: "not started";
	const unsent =
		agent.unsentCount > 0
			? ` · ${agent.unsentCount} message${agent.unsentCount === 1 ? "" : "s"} not sent yet (sent again when it is back)`
			: "";
	const session = agent.primeSessionId ? ` · ${agent.primeSessionId}` : " · session starts with the first message";
	return `Live connection to the R730: ${state}${unsent}${session}`;
}

// Retry / Discard under a message the R730 never got, Edit / Cancel under a queued one (the bubble dispatches; the
// chat's agent acts). Edit = cancel, then the text and files go back into the composer.
document.addEventListener(SEND_ACTION_EVENT, (event: Event) => {
	const action = sendActionOf(event);
	if (!action || !isPrimeAgent(agent)) return;
	const prime = agent;
	if (action.action === "retry") prime.retrySend(action.id);
	else if (action.action === "discard") prime.discardSend(action.id);
	else if (action.action === "send-now") void prime.sendQueuedNow(action.id);
	else if (action.action === "take-back") void prime.takeBackUnread(action.id);
	else if (action.action === "take-back-last") {
		// the bubble that was clicked names the message (the event's target is the bubble)
		const bubble = event.target instanceof Element ? event.target.closest("sitegeist-user-message") : null;
		const message: unknown = bubble && "message" in bubble ? bubble.message : undefined;
		if (message && typeof message === "object") void prime.takeBackLast(message as AgentMessage); // a bubble's message is the agent's own message object
	} else if (action.action === "hold" || action.action === "release")
		void prime.holdQueued(action.id, action.action === "hold");
	else {
		const editing = action.action === "edit";
		void prime.cancelQueued(action.id).then((was) => {
			if (!was || !editing) return;
			putBackPromptDraft(draftScope(), currentSessionId, was.text);
			void putBackDraftAttachments(draftScope(), currentSessionId, was.attachments);
		});
	}
});

window.addEventListener(DRAFT_STORAGE_WARNING_EVENT, () => {
	draftStorageWarning = true;
	renderApp();
});
/** Header +/-: collapse every tool call to a one-line row, or expand them all (incl. their inner sections). */
let toolCallsCollapsed = false;
export const TOOL_CALLS_COLLAPSED_SETTING = "ui.toolCallsCollapsed";
let agent: Agent;
let chatPanel: ChatPanel;
/**
 * Which agent drives the current session: a relay agent id ("prime" = main-pi, or a coach). "browser" is only the
 * kind of old chats: the in-browser agent was retired for new chats (Tom, 2026-11-08: "Just get rid of the browser
 * agent please", after asking a Browser agent chat to build something it had no access to).
 */
type AgentKind = string;
/** The agents the relay offers: the last list that arrived, from the settings store until this panel has its own. */
let agentList: PrimeAgentInfo[] = [{ id: MAIN_AGENT_ID, label: "main-pi", ok: true, harnesses: ["pi"] }];
/** New chats run on the pi harness, so they can use duo. Old chats keep their harness (the id says it). */
const newChatHarness = (agentId: string): PrimeHarness => newChatHarnessFor(agentList, agentId);
let agentKind: AgentKind = MAIN_AGENT_ID;
/**
 * A new chat has no agent until Tom picks one (Tom, 2026-11-08: "when you create a new chat, you're forced to pick
 * one of the agents"). Until then the panel holds a main-pi placeholder that never sends: the header menu says "Pick
 * an agent" and a send is refused. A `?agent=<id>` in the URL (a pick that started a fresh chat, open-beside) counts
 * as picked.
 */
let agentChosen = false;
const agentLabelFor = (id: string): string => agentNameFor(agentList, id);

/** Short name for the header badge: "Browser agent", "main-pi", "Sed Coach", … */
function headerAgentName(a: Agent | PrimeRemoteAgent): string {
	if (!isPrimeAgent(a)) return "Browser agent (retired)";
	const label = agentLabelFor(a.agentId);
	return a.agentId === MAIN_AGENT_ID && (label === "prime-agent" || label === MAIN_AGENT_ID) ? "main-pi" : label;
}

/**
 * Which agent this chat talks to, always in the top bar (Tom, 2026-11-08: "I should be able to tell quickly which
 * agent this is. In the top bar please"). He asked a Browser agent chat to build something, thinking it was a coach;
 * the header only said "anthropic via proxy". New chats show the agent menu here instead.
 */
function headerAgentBadge(a: Agent | PrimeRemoteAgent): TemplateResult {
	const prime = isPrimeAgent(a);
	const name = headerAgentName(a);
	const tip = prime
		? `${name}: an agent on the R730, with its own tools and memory`
		: "An old Browser agent chat (retired 2026-11-08): read-only. Start a new chat with + to talk to an R730 agent.";
	return html`<span
		class="sg-agent-badge shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-sm font-semibold whitespace-nowrap max-w-[170px] ${prime ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}"
		data-agent=${prime ? a.agentId : "browser"}
		title=${tip}
		>${icon(prime ? Server : Globe, "sm")}<span class="truncate">${name}</span></span
	>`;
}
let agentListFetchedAt = 0;
let agentListFailures = 0;
let agentListRetry: ReturnType<typeof setTimeout> | undefined;
/** The list the last panel stored; false when there is none. */
async function loadStoredAgentList(): Promise<boolean> {
	const stored = parseAgentList(await storage.settings.get<unknown>(AGENT_LIST_SETTING));
	if (stored.length === 0) return false;
	agentList = stored;
	return true;
}
/** Fetch the agent list (names, liveness, harnesses) and keep it; after a failure try again by itself. */
async function refreshAgentList(): Promise<void> {
	clearTimeout(agentListRetry);
	try {
		const list = await primeAgents();
		if (list.length === 0) throw new Error("the relay sent no agents");
		const changed = JSON.stringify(list) !== JSON.stringify(agentList);
		agentList = list;
		agentListFetchedAt = Date.now();
		agentListFailures = 0;
		if (!changed) return;
		await storage.settings.set(AGENT_LIST_SETTING, list);
		if (chatPanel) renderApp();
	} catch (err) {
		agentListFailures++;
		const waitMs = agentListRetryMs(agentListFailures);
		console.warn(`[prime] agent list unavailable, next try in ${waitMs / 1000} s`, err);
		clearTimeout(agentListRetry);
		agentListRetry = setTimeout(() => void refreshAgentList(), waitMs);
	}
}
/** The panel is in front: fetch the list again when it is old (a renamed agent, one that came back). */
function refreshOldAgentList(): void {
	if (agentListFetchedAt > 0 && Date.now() - agentListFetchedAt > AGENT_LIST_FRESH_MS) void refreshAgentList();
}
const isPrimeAgent = (a: Agent | undefined): a is PrimeRemoteAgent => a instanceof PrimeRemoteAgent;

/** The composer's model button (pi-web-ui MessageEditor renders into light DOM): the anchor for the model menu. */
function modelButton(): HTMLElement | null {
	const id = agent?.state.model?.id;
	const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("message-editor button"));
	return (id ? buttons.find((b) => b.textContent?.trim() === id) : undefined) ?? null;
}

function focusComposer(): void {
	document.querySelector<HTMLTextAreaElement>("message-editor textarea")?.focus();
}

/**
 * Fill the model menu's cache for this agent in the background, so the menu opens instantly (Tom, 2026-11-07).
 * Uses the stored list at once and refreshes it when stale. The list is the one Telegram /models shows for the
 * agent (the relay asks the Telegram router), so it needs no session.
 */
function prefetchModels(prime: PrimeRemoteAgent): void {
	void warmModelCache(prime.modelsKey).then(() =>
		refreshModels(prime.modelsKey, () => prime.availableModels()).catch((err) =>
			console.warn("[prime] model prefetch failed", err),
		),
	);
}

// Read aloud (🔊 on answers): settings + the voice list, loaded once when the panel opens.
void initSpeak();

// Background refresh while the panel is open (cheap: skipped while the list is fresh; one request per agent).
setInterval(() => {
	if (isPrimeAgent(agent) && document.visibilityState === "visible") prefetchModels(agent);
}, MODELS_FRESH_MS);
let agentUnsubscribe: (() => void) | undefined;
let currentWindowId: number;
/** This panel: the side panel / sidebar of a window, or a panel tab (split view beside a page); owns session locks. */
let panelOwner: port.PanelOwner;
/** Unsent prompts are kept per panel: the side panel's window, or the panel tab. */
const draftScope = (): DraftScope => {
	const ownTab = panelTab();
	return ownTab !== undefined ? `tab${ownTab}` : currentWindowId;
};
/** The window this panel is in (a panel tab can be dragged to another window). */
const panelWindowId = (): number => panelWindow() ?? currentWindowId;
/** New main-pi sessions from the panel run this unless Tom picks another model (matches the router's interactive default). */
const PRIME_INTERACTIVE_DEFAULT_MODEL = "claude-opus-5-6";
/**
 * Duo-start for a new pi chat: the entry from the pi model list when it has loaded (any agent's: the duo entries are
 * the same everywhere), else a stand-in with the same id. The relay sends set_model anthropic/duo-start; the bridge
 * selects duo and marks the first message for planning mode, so the chat then reads "duo".
 */
function duoStartModel(): Model<any> {
	for (const a of agentList) {
		const found = cachedModels(`${a.id}:pi`)?.find((m) => m.provider === DUO_PROVIDER && m.id === DUO_START_MODEL_ID);
		if (found) return found;
	}
	return {
		id: DUO_START_MODEL_ID,
		name: "Duo-start (next request starts in planning mode, then duo)",
		api: "pi-virtual",
		provider: DUO_PROVIDER,
		baseUrl: "",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	};
}
/** Set once initApp has loaded a session/agent; tab events before that must not navigate the panel. */
let appReady = false;

// ============================================================================
// PAGE ANCHORS — sessions bound to the pages they were used on (Tom, 2026-09-29)
// ============================================================================
const anchors = new AnchorsStore(chromeLocalBackend());
/** The page sitegeist works on: the active tab (side panel) or the page beside the panel tab. key undefined = the page
 * cannot anchor a session. */
let activeTab: { id: number | undefined; key: string | undefined; url: string; title: string } | undefined;
/** Pages bound to the current session (header attach button + auto-resume guard). */
let currentAnchors: AnchorBinding[] = [];
/** Tab that was active when the current turn started; bound to the session once it has an id. */
let pendingAnchor: { url: string; title: string } | undefined;
/** Page keys Tom overrode by hand in this panel (picked another session / New / Undo): no auto-resume there. */
const AUTO_RESUME_SUPPRESSED_KEY = "sg.autoResumeSuppressed";

/** Chrome / Edge side panel (not a panel tab, not the Firefox sidebar): see utils/panel-place.ts. */
const isRealSidePanel = (): boolean => hasSidePanelApi() && !panelHostIsTab();
// Read once, as the document starts: every later await would make a reload look like a panel opened long after.
// performance.timeOrigin = when this document started; the boot loader may run this bundle a few seconds later.
const placeAtStart = { place: readPanelPlace(), at: performance.timeOrigin };
let savedPlace: PanelPlace | undefined;
/**
 * Firefox / Zen sidebar only: the localStorage key of this window's sidebar place (utils/panel-place.ts). Set once the
 * panel knows its window; undefined in a side panel and in a panel tab.
 */
let sidebarPlaceStoreKey: string | undefined;

function readPanelPlace(): PanelPlace | undefined {
	try {
		return parsePanelPlace(sessionStorage.getItem(PANEL_PLACE_KEY));
	} catch {
		return undefined;
	}
}

function writePanelPlace(place: PanelPlace): void {
	if (samePlace(savedPlace, place)) return;
	savedPlace = place;
	try {
		if (sidebarPlaceStoreKey !== undefined) localStorage.setItem(sidebarPlaceStoreKey, JSON.stringify(place));
		else sessionStorage.setItem(PANEL_PLACE_KEY, JSON.stringify(place));
	} catch {
		/* private mode / quota: a browser reload then starts the usual way */
	}
}

/**
 * The sidebar of this window starts: the place its last document was on, if that document was alive up to a minute
 * ago (an add-on update restarts every sidebar at the bare address). Also removes places of windows long gone, and
 * starts the heartbeat that says this sidebar is alive.
 */
function startSidebarPlace(owner: port.PanelOwner): string | undefined {
	sidebarPlaceStoreKey = sidebarPlaceKey(owner);
	let back: string | undefined;
	try {
		const saved = parsePanelPlace(localStorage.getItem(sidebarPlaceStoreKey));
		back = sidebarQueryToRestore(window.location.search, window.location.hash, saved, performance.timeOrigin);
		const last = saved ? sidebarLastAlive(saved) : undefined;
		// For the tests and for a look in the console: what this start found and did.
		globalThis.__sgSidebarPlace = {
			back: back ?? null,
			leftAgoMs: saved?.leftAt !== undefined ? Math.round(performance.timeOrigin - saved.leftAt) : null,
			seenAgoMs: saved?.seenAt !== undefined ? Math.round(performance.timeOrigin - saved.seenAt) : null,
		};
		if (back) console.log("[panel] sidebar restarted", last, "-> back to", back);
		const entries: Array<readonly [string, string | null]> = [];
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (key !== null && key !== sidebarPlaceStoreKey) entries.push([key, localStorage.getItem(key)]);
		}
		for (const key of staleSidebarPlaceKeys(entries, Date.now())) localStorage.removeItem(key);
	} catch {
		/* no localStorage: the sidebar starts the usual way */
	}
	window.setInterval(() => {
		if (!savedPlace) return;
		const { session, agent } = savedPlace;
		writePanelPlace({ ...(session ? { session } : {}), ...(agent ? { agent } : {}), seenAt: Date.now() });
	}, SIDEBAR_HEARTBEAT_MS);
	return back;
}

/**
 * A real side panel keeps its address bare and its place in sessionStorage (Edge 156 reloads a side panel whose
 * address is not the start address on every tab switch). Called on every render once the panel has loaded.
 */
function keepPanelPlaceStored(): void {
	if (!appReady) return;
	const place: PanelPlace = currentSessionId ? { session: currentSessionId } : agentChosen ? { agent: agentKind } : {};
	if (sidebarPlaceStoreKey !== undefined) {
		// The sidebar keeps its address (?session=…); only the place is stored, with the time, when it changes.
		const changed = savedPlace?.session !== place.session || savedPlace?.agent !== place.agent;
		if (changed || savedPlace?.leftAt !== undefined) writePanelPlace({ ...place, seenAt: Date.now() });
		return;
	}
	if (!isRealSidePanel()) return;
	writePanelPlace(place);
	if (window.location.search !== "" || window.location.hash !== "") {
		window.history.replaceState({}, "", window.location.pathname);
	}
}
// The document is going away (closed, or reloaded by the browser): the next start tells the two apart by this time.
window.addEventListener("pagehide", () => {
	if (savedPlace) writePanelPlace({ ...savedPlace, leftAt: Date.now() });
});

// Track which skills we've shown in full (skillName -> lastUpdated timestamp)
// Reset when a new session/agent is created
const shownSkills = new Map<string, string>();

// Track which messages we've already recorded costs for (avoid duplicates)
// Use Set with message object identity (not cleared on session switch - persists in memory)
const recordedCostMessages = new Set<AgentMessage>();

// Cached auth type label for the current provider
let authLabel = "";

const DEFAULT_MODELS: Record<string, string> = {
	"amazon-bedrock": "us.anthropic.claude-opus-4-6-v1",
	anthropic: "claude-opus-5-6",
	"azure-openai-responses": "gpt-5.2",
	cerebras: "zai-glm-4.6",
	"github-copilot": "gpt-4o",
	google: "gemini-2.5-flash",
	"google-antigravity": "gemini-3.1-pro-high",
	"google-gemini-cli": "gemini-2.5-pro",
	"google-vertex": "gemini-3-pro-preview",
	groq: "openai/gpt-oss-20b",
	huggingface: "moonshotai/Kimi-K2.5",
	"kimi-coding": "kimi-k2-thinking",
	minimax: "MiniMax-M2.1",
	"minimax-cn": "MiniMax-M2.1",
	mistral: "devstral-medium-latest",
	openai: "gpt-4o-mini",
	"openai-codex": "gpt-5.1-codex-mini",
	opencode: "claude-opus-4-6",
	"opencode-go": "kimi-k2.5",
	openrouter: "openai/gpt-5.1-codex",
	"vercel-ai-gateway": "anthropic/claude-opus-4-6",
	xai: "grok-4-fast-non-reasoning",
	zai: "glm-4.6",
};

/**
 * Providers the Browser agent can use: those served by the proxy catalog (callable with the shared proxy
 * token - the proxy injects the real credential, see /upstream on cors-proxy) plus any the user holds a
 * key/login for.
 */
async function getProvidersWithKeys(): Promise<string[]> {
	const result = new Set<string>();
	if (await proxyToken()) for (const provider of catalogProviders()) result.add(provider);
	for (const provider of await storage.providerKeys.list()) {
		const key = await storage.providerKeys.get(provider);
		if (key) result.add(provider);
	}
	return Array.from(result);
}

function openApiKeysDialog(): Promise<void> {
	return new Promise((resolve) => {
		SettingsDialog.open(
			[
				new ApiKeysOAuthTab(),
				new InstructionsTab(),
				new CostsTab(),
				new SkillsTab(),
				new ProxyTab(),
				new SpeakTab(),
			],
			resolve,
		);
	});
}

async function updateAuthLabel() {
	if (!agent) {
		authLabel = "";
		return;
	}
	const provider = agent.state.model.provider;
	const stored = await storage.providerKeys.get(provider);
	if (isCatalogProvider(provider) && (await proxyToken())) {
		authLabel = "via proxy";
	} else if (!stored) {
		authLabel = "";
	} else if (isOAuthCredentials(stored)) {
		authLabel = "subscription";
	} else {
		authLabel = "api key";
	}
}

// Export getter for message transformer
export function getShownSkills(): Map<string, string> {
	return shownSkills;
}

// ============================================================================
// HELPERS
// ============================================================================
const generateTitle = (messages: AgentMessage[]): string => {
	const firstUserMsg = messages.find((m) => m.role === "user");
	if (!firstUserMsg || firstUserMsg.role !== "user") return "";

	let text = "";
	const content = firstUserMsg.content;

	if (typeof content === "string") {
		text = content;
	} else {
		const textBlocks = content.filter((c) => c.type === "text");
		text = textBlocks.map((c) => c.text || "").join(" ");
	}

	text = text.trim();
	if (!text) return "";

	const sentenceEnd = text.search(/[.!?]/);
	if (sentenceEnd > 0 && sentenceEnd <= 50) {
		return text.substring(0, sentenceEnd + 1);
	}
	return text.length <= 50 ? text : `${text.substring(0, 47)}...`;
};

/**
 * The browser's copy of an R730 chat starts at the agent's current context: earlier messages loaded with "Show
 * earlier messages" (EarlierMessages.ts) come from the R730 again on demand and are not stored.
 */
const currentContextOnly = (messages: AgentMessage[]): AgentMessage[] => {
	const cut = messages.findIndex((m) => m.role === "compaction-marker" && m.current);
	return cut >= 0 ? messages.slice(cut + 1) : messages;
};

/**
 * A chat goes into the list once it has a reply - or, for an R730 chat, as soon as the R730 has it (a session id and
 * a first message). Tom, 2026-10-25: a new Jennifer chat never reached the list - the panel left it before the first
 * reply arrived, so only the R730 knew it existed.
 */
const shouldSaveSession = (messages: AgentMessage[]): boolean => {
	const hasUserMsg = messages.some((m: AgentMessage) => m.role === "user");
	if (!hasUserMsg) return false;
	if (isPrimeAgent(agent) && agent.primeSessionId) return true;
	return messages.some((m: AgentMessage) => m.role === "assistant");
};

/**
 * A save writes the whole chat and indexes it again for search. While an answer streams, an agent event arrives for
 * every piece of text, and each one saved the chat again: a CPU core stayed busy for the whole answer (2026-11-09:
 * with a 90 MB chat it took Tom's laptop to 100 C). Now a streamed piece of text is saved at most once every
 * SAVE_MIN_GAP_MS, and always once after the last one. Every other event (a message sent or failed, a message or
 * turn finished) is saved at once, as before, so nothing that exists only in the browser waits.
 */
const SAVE_MIN_GAP_MS = 1500;
let lastSaveStarted = 0;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function requestSave(streaming: boolean): void {
	const wait = lastSaveStarted + SAVE_MIN_GAP_MS - Date.now();
	if (!streaming || wait <= 0) {
		if (saveTimer !== undefined) clearTimeout(saveTimer);
		saveTimer = undefined;
		void saveSession();
		return;
	}
	if (saveTimer !== undefined) return; // one is due already; it will save the newest state
	saveTimer = setTimeout(() => {
		saveTimer = undefined;
		void saveSession();
	}, wait);
}

const saveSession = async () => {
	if (!storage.sessions || !currentSessionId || !agent || !currentTitle) return;

	const state = agent.state;
	if (!shouldSaveSession(state.messages)) return;
	lastSaveStarted = Date.now();

	try {
		// Calculate cumulative usage from all assistant messages
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		for (const msg of state.messages) {
			if (msg.role === "assistant") {
				usage.input += msg.usage.input;
				usage.output += msg.usage.output;
				usage.cacheRead += msg.usage.cacheRead;
				usage.cacheWrite += msg.usage.cacheWrite;
				usage.totalTokens += msg.usage.input + msg.usage.output + msg.usage.cacheRead + msg.usage.cacheWrite;
				if (msg.usage.cost) {
					usage.cost.input += msg.usage.cost.input;
					usage.cost.output += msg.usage.cost.output;
					usage.cost.cacheRead += msg.usage.cost.cacheRead;
					usage.cost.cacheWrite += msg.usage.cost.cacheWrite;
					usage.cost.total += msg.usage.cost.total;
				}
			}
		}

		// Generate preview text (first 2KB of user + assistant text)
		let preview = "";
		for (const msg of state.messages) {
			if (preview.length >= 2048) break;
			if (msg.role === "user") {
				const text =
					typeof msg.content === "string"
						? msg.content
						: msg.content
								.filter((c) => c.type === "text")
								.map((c) => c.text)
								.join("\n") || "";
				preview += `${text}\n`;
			} else if (msg.role === "assistant") {
				const text = msg.content
					.filter((c) => c.type === "text" || c.type === "thinking")
					.map((c) => (c.type === "text" ? c.text : c.thinking))
					.join("\n");
				preview += `${text}\n`;
			}
		}
		preview = preview.substring(0, 2048);

		// Preserve createdAt if session already exists
		const existingMetadata = await storage.sessions.getMetadata(currentSessionId);
		const createdAt = existingMetadata?.createdAt || new Date().toISOString();

		// An R730 chat is kept without oversized image data and marked as such (src/prime/stored-messages.ts): the R730
		// has the chat; one stored record had grown to 90 MB. A chat without an R730 copy is kept as it is.
		const onR730 = isPrimeAgent(agent);
		const metadata = {
			id: currentSessionId,
			title: currentTitle,
			createdAt,
			lastModified: new Date().toISOString(),
			messageCount: state.messages.length,
			usage,
			modelId: state.model.id,
			thinkingLevel: state.thinkingLevel,
			preview,
			...(onR730 ? { sgStored: STORED_FORMAT } : {}),
		};
		const kept = onR730
			? { ...state, messages: slimForStorage(currentContextOnly(state.messages), (m) => isUnsent(m) || isQueued(m)) }
			: state;

		await storage.sessions.saveSession(currentSessionId, kept, metadata, currentTitle);
		// Full-text index for the sidebar search (whole transcript; prime sessions also by their R730 UUID/jsonl path)
		const aliases = isPrimeAgent(agent)
			? [agent.nativeSessionId, agent.nativeSessionFile].filter((v): v is string => typeof v === "string")
			: [];
		await storage.sessionSearch
			.index(currentSessionId, currentTitle, state.messages, metadata.lastModified, aliases)
			.catch((err) => console.warn("[search] index failed:", err));
		refreshSessionsSidebar();
	} catch (err) {
		console.error("Failed to save session:", err);
	}
};

function suppressedAutoResumeKeys(): Set<string> {
	try {
		const raw: unknown = JSON.parse(sessionStorage.getItem(AUTO_RESUME_SUPPRESSED_KEY) ?? "[]");
		return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string") : []);
	} catch {
		return new Set();
	}
}

/** Tom chose a session by hand while on this page: stop auto-resume bouncing him back (for this panel's lifetime). */
function suppressAutoResumeForActivePage(): void {
	if (!activeTab?.key) return;
	const keys = suppressedAutoResumeKeys();
	keys.add(activeTab.key);
	try {
		sessionStorage.setItem(AUTO_RESUME_SUPPRESSED_KEY, JSON.stringify(Array.from(keys)));
	} catch {
		/* private mode / quota: auto-resume may repeat, nothing is lost */
	}
}

/** The current session now owns this page (prompt sent from it / attached by hand): auto-resume to it is wanted again. */
function unsuppressAutoResume(key: string): void {
	const keys = suppressedAutoResumeKeys();
	if (!keys.delete(key)) return;
	try {
		sessionStorage.setItem(AUTO_RESUME_SUPPRESSED_KEY, JSON.stringify(Array.from(keys)));
	} catch {
		/* see suppressAutoResumeForActivePage */
	}
}

async function refreshActiveTab(): Promise<void> {
	const tab = await targetTab();
	const url = tab?.url ?? "";
	activeTab =
		tab && url && !url.startsWith("chrome-extension://") && !url.startsWith("moz-extension://")
			? { id: tab.id, key: pageKey(url), url, title: tab.title ?? "" }
			: undefined;
	// A panel tab keeps the page it sits beside in its URL, so a reload or a session switch starts from it.
	const page = rememberedPage();
	if (isPanelTab() && page !== undefined) {
		const here = new URL(window.location.href);
		if (here.searchParams.get("page") !== String(page)) {
			here.searchParams.set("page", String(page));
			window.history.replaceState({}, "", here);
		}
	}
}

/** Panel tab: keep the page it sits beside when the panel loads another session. */
function keepPanelPlace(url: URL): void {
	const page = rememberedPage();
	if (isPanelTab() && page !== undefined) url.searchParams.set("page", String(page));
}

async function refreshCurrentAnchors(): Promise<void> {
	currentAnchors = currentSessionId ? await anchors.forSession(currentSessionId) : [];
}

const isActivePageAttached = (): boolean =>
	activeTab?.key !== undefined && currentAnchors.some((b) => b.key === activeTab?.key);

/** Header button: attach (pin) the page Tom is on to this session, or detach it. */
async function toggleAttachActivePage(): Promise<void> {
	if (!currentSessionId || !activeTab?.key) return;
	if (isActivePageAttached()) {
		await anchors.detach(activeTab.key, currentSessionId);
		Toast.show("Page detached from this session", "info", 2500);
	} else {
		await anchors.record({
			url: activeTab.url,
			pageTitle: activeTab.title,
			sessionId: currentSessionId,
			pinned: true,
		});
		Toast.success(`Page attached to "${currentTitle || "this session"}"`, 2500);
	}
	await refreshCurrentAnchors();
	renderApp();
	refreshSessionsSidebar();
}

/** A turn started: remember the page Tom asked from; it binds once the session has an id. */
async function captureTurnAnchor(): Promise<void> {
	await refreshActiveTab();
	if (activeTab?.key) pendingAnchor = { url: activeTab.url, title: activeTab.title };
	if (currentSessionId) await flushPendingAnchor();
}

async function flushPendingAnchor(): Promise<void> {
	if (!pendingAnchor || !currentSessionId) return;
	const pending = pendingAnchor;
	pendingAnchor = undefined;
	const key = await anchors.record({ url: pending.url, pageTitle: pending.title, sessionId: currentSessionId });
	if (key) unsuppressAutoResume(key);
	await refreshCurrentAnchors();
	renderApp();
	refreshSessionsSidebar();
}

/** Most recent session bound to this page that exists, is not the current one, and is not open in another window. */
async function resumableSessionFor(key: string): Promise<AnchorBinding | undefined> {
	const candidates = await anchors.forKey(key);
	if (candidates.length === 0) return undefined;
	const [live, lockResponse] = await Promise.all([
		storage.sessions.getAllMetadata(),
		port.sendMessage({ type: "getLockedSessions" }),
	]);
	const ids = new Set(live.map((s) => s.id));
	if (candidates.some((b) => !ids.has(b.sessionId))) void anchors.prune(ids); // bindings of deleted sessions
	const locks = lockResponse.locks || {};
	return candidates.find((b) => {
		if (!ids.has(b.sessionId) || b.sessionId === currentSessionId) return false;
		const owner = locks[b.sessionId];
		return owner === undefined || owner === panelOwner;
	});
}

/** Tom switched to a page that has a session: load it (panel idle, nothing unsaved, not overridden by hand). */
async function maybeAutoResume(): Promise<void> {
	if (!appReady || !activeTab?.key || agent?.state.isStreaming) return;
	if (currentAnchors.some((b) => b.key === activeTab?.key)) return; // already on this page's session
	if (suppressedAutoResumeKeys().has(activeTab.key)) return;
	// A first turn that has not produced an id yet (or errored) is unsaved: never navigate away from it.
	if (!currentSessionId && agent?.state.messages.some((m) => m.role === "user")) return;
	const target = await resumableSessionFor(activeTab.key);
	if (!target || !activeTab?.key) return;
	const url = new URL(window.location.href);
	url.search = "";
	url.searchParams.set("session", target.sessionId);
	url.searchParams.set("resumed", activeTab.key);
	if (currentSessionId) url.searchParams.set("from", currentSessionId);
	keepPanelPlace(url);
	window.location.href = url.toString();
}

async function onActiveTabChanged(): Promise<void> {
	await refreshActiveTab();
	if (appReady) renderApp();
	await maybeAutoResume();
}

const updateUrl = (sessionId: string) => {
	if (appReady && isRealSidePanel()) return; // the address stays bare; the place is stored on the next render
	const url = new URL(window.location.href);
	url.searchParams.set("session", sessionId);
	window.history.replaceState({}, "", url);
};

/**
 * Put a new chat into the list and keep saving it: once it has a reply, or (R730 chats) once the R730 has its first
 * message - see shouldSaveSession. Runs on every agent event and when the R730 session for a new chat is created.
 */
function keepSession(messages: AgentMessage[], streaming = false): void {
	if (!currentTitle && shouldSaveSession(messages)) {
		currentTitle = generateTitle(messages);
	}

	if (!currentSessionId && shouldSaveSession(messages)) {
		// prime sessions reuse the bridge session id, so the sidebar entry IS the native harness session
		currentSessionId =
			isPrimeAgent(agent) && agent.primeSessionId
				? agent.primeSessionId
				: (nextBrowserSessionId ?? crypto.randomUUID());
		nextBrowserSessionId = undefined;
		promotePromptDraft(draftScope(), currentSessionId);
		void promoteDraftAttachments(draftScope(), currentSessionId);
		if (isPrimeAgent(agent) && currentTitle) void agent.rename(currentTitle);

		port
			.sendMessage({
				type: "acquireLock",
				sessionId: currentSessionId,
				owner: panelOwner,
			})
			.then((lockResponse) => {
				if (!lockResponse.success) {
					console.warn("Failed to acquire lock for newly created session", currentSessionId);
				}
			});
		updateUrl(currentSessionId);
	}

	if (currentSessionId) {
		requestSave(streaming);
		if (pendingAnchor) void flushPendingAnchor();
	}

	renderApp();
}

const createAgent = async (
	initialState?: Partial<AgentState>,
	shouldSave = true,
	kind: AgentKind = MAIN_AGENT_ID,
	primeSessionId?: string,
) => {
	if (agentUnsubscribe) {
		agentUnsubscribe();
	}
	if (isPrimeAgent(agent)) agent.detach();
	configurePromptDraft(draftScope(), currentSessionId);
	configureDraftAttachments(draftScope(), currentSessionId);
	agentKind = kind;

	// Mark all loaded messages as already recorded (by object identity)
	for (const msg of initialState?.messages || []) {
		if (msg.role === "assistant" && msg.usage?.cost?.total > 0) {
			recordedCostMessages.add(msg);
		}
	}

	// Reset skill tracking for new session
	// When loading an old session, we intentionally don't reconstruct shownSkills
	// This ensures that new navigations in the continued session show the LATEST
	// version of skills, even if they were updated since the session was created
	shownSkills.clear();

	// Load debugger mode setting
	const stored = await chrome.storage.local.get("debuggerMode");
	const debuggerModeEnabled = stored.debuggerMode || false;

	// Always (re)apply the current system prompt + custom instructions, also to restored sessions
	const systemPrompt = await buildSystemPrompt();
	initialState = initialState ? { ...initialState, systemPrompt } : undefined;

	// Load CORS proxy settings for extract_document tool
	const corsProxyEnabled = await storage.settings.get<boolean>("proxy.enabled");
	const corsProxyUrl = await storage.settings.get<string>("proxy.url");

	// Determine default model: saved > default for a provider with key > gemini flash fallback
	let defaultModel: Model<any> | undefined;
	if (!initialState?.model) {
		const savedModel = await storage.settings.get<Model<any>>("lastUsedModel");
		if (savedModel) {
			defaultModel = savedModel;
		} else {
			// Try to find a default model for a provider the user already has a key for
			const providersWithKeys = await getProvidersWithKeys();
			for (const provider of providersWithKeys) {
				const modelId = DEFAULT_MODELS[provider];
				if (modelId) {
					const model = getModel(provider as any, modelId);
					if (model) {
						defaultModel = model;
						break;
					}
				}
			}
		}
	}
	// Final fallback: the same interactive default as a new main-pi / coach chat (Tom, 2026-10-25: "why is it
	// defaulting to sonnet?" - the Browser agent still had upstream's claude-sonnet-4-6). claude-opus-5-6 comes from
	// the R730 catalog (/models); before that has loaded (first run, offline) the bundled list's newest Opus is used.
	if (!defaultModel && !initialState?.model) {
		const anthropic = getModels("anthropic");
		defaultModel =
			anthropic.find((m) => m.id === PRIME_INTERACTIVE_DEFAULT_MODEL) ??
			anthropic
				.filter((m) => /^claude-opus-\d+-\d+$/.test(m.id))
				.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))[0] ??
			getModel("anthropic", "claude-sonnet-4-6");
	}

	if (kind !== "browser") {
		// Brain on the R730 (a prime bridge session: main-pi or a worker sidecar), hands in this browser. The bridge reports the real
		// model/thinking on create/hydrate; the placeholder only has to be a valid Model until then.
		// A new session runs what the picker shows: the interactive default (claude-opus-5-6, the same default the
		// Telegram router gives every new human chat, coach topics included) unless Tom picks another model. Without this
		// the body's automation default (claude-sonnet-5-5, PI_AGENT_DEFAULT_MODEL) silently replaced whatever the label
		// said: main-pi on 2026-10-10, and every coach until 2026-10-18 (Shredded Coach, three tries in four minutes).
		// A new chat on pi starts on Duo-start (Tom, 2026-11-15); one on prime (an agent without pi) on Opus.
		const harness = primeSessionId ? harnessFromSessionId(primeSessionId) : newChatHarness(kind);
		const interactiveDefault =
			harness === "pi"
				? duoStartModel()
				: getModels("anthropic").find((m) => m.id === PRIME_INTERACTIVE_DEFAULT_MODEL);
		const placeholder =
			initialState?.model ??
			interactiveDefault ??
			getModels("anthropic").find((m) => m.id === "claude-opus-4-8") ??
			// before the R730 catalog has loaded: the bundled list's newest Opus (computed above), never a Sonnet
			// (2026-11-08: with the Browser agent retired, a fresh profile's first chat is main-pi and showed sonnet-4-6)
			defaultModel ??
			getModel("anthropic", "claude-sonnet-4-6");
		if (!placeholder) throw new Error("No model available for the prime placeholder");
		const prime: PrimeRemoteAgent = new PrimeRemoteAgent({
			agentId: kind,
			harness,
			agentLabel: agentLabelFor(kind),
			sessionId: primeSessionId,
			model: placeholder,
			applyInitialModel: !primeSessionId && placeholder === interactiveDefault,
			thinkingLevel: initialState?.thinkingLevel ?? "high",
			messages: initialState?.messages ?? [],
			windowId: currentWindowId,
			tabContext: async (): Promise<string> => {
				const [tab, onScreen] = await Promise.all([targetTab(), pagesOnScreen()]);
				const inTab = isPanelTab();
				// Every page Tom can see, with tab ids, so "the bulletin" or "the left calendar" needs no browser_tabs call
				// (Tom, 2026-10-13: a Zen split of 3-4 pages with sitegeist as one pane).
				const page = (t: chrome.tabs.Tab): string => `[tab ${t.id ?? "?"}] "${t.title ?? ""}" ${t.url ?? ""}`;
				const others = onScreen.filter((t) => t.id !== tab?.id);
				const defaultPage = tab?.url && isWebUrl(tab.url) ? page(tab) : "(none)";
				const where = inTab
					? `Default page for browser_* tools (the pane next to the panel Tom clicked last): ${defaultPage}${others.length > 0 ? `. Other pages on screen in the split view with the panel: ${others.map(page).join("; ")}` : ""}`
					: `Active tab: ${defaultPage}${others.length > 0 ? `. Also on screen (split view): ${others.map(page).join("; ")}` : ""}`;
				// Panel in a tab (split view, 2026-10-12): tools never switch tabs there, because that would hide the chat.
				const tabsNote = inTab
					? " The panel is itself a browser tab in a split view next to the pages above: browser_* tools act on any tab where it is and never switch tabs (switching would hide the chat); pass focus:true only if Tom asks to be shown a tab. Screenshots do not take focus, and browser_navigate newTab opens behind the split view."
					: " Tab-acting tools switch their window to their tab so Tom can watch but never take window focus from what he is typing in (focus:true only if he asks to be pulled over); pass background:true to not even switch tabs.";
				const matching = tab?.url ? await storage.skills.getSkillsForUrl(tab.url).catch(() => []) : [];
				const skillsLine =
					matching.length > 0
						? ` Sitegeist skills for this page (auto-injected into browser_eval; browser_skill get <name> for docs): ${matching.map((sk) => `${sk.name} — ${sk.shortDescription}`).join("; ")}.`
						: "";
				// On a YouTube video the in-page `youtube` skill advertises "transcripts" and that cue beat the agent's own
				// transcript tool every time (2026-09-14: Quant Coach scraped the panel, then yt-dlp, ~$0.84). Name the tool.
				const ytId = tab?.url
					? /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{11})/.exec(tab.url)?.[1]
					: undefined;
				const transcriptLine = ytId
					? ` YouTube captions/transcript for this video: run your normal transcript tool \`fetch-youtube-transcript ${ytId}\` (or GET https://yt-transcripts.tjwpier.uk/${ytId}/transcript, /transcript-with-timestamps, /summary) - NOT the youtube skill's getTranscript, browser_eval scraping, or yt-dlp.`
					: "";
				const first: boolean = prime.state.messages.length === 0;
				// Only main-pi owns the extension/relay code; workers get the same tools but not the "fix it yourself" pointer.
				const codeNote =
					kind === MAIN_AGENT_ID
						? " Site runbooks: before driving a site with browser_* tools, agent_wiki_read main-pi-agent → 'Site runbooks — how to drive specific sites from the sitegeist panel' (page 01a06f49-71c8-7c6a-9b17-ddd04df32bc1) and reuse its selectors/flow; after you work out a NEW site or task (selectors, flow, verification), append a dated section to that page in the same turn so next time it is one call. If a browser tool misbehaves, the code is local: extension fork /home/vscode/code/sitegeist (branch homelab-fixes; browser side src/prime/browser-tools.ts), prime side ~/.prime/agent/extensions/sitegeist-browser-tools.ts, relay in the cors-proxy stack (~/.pi/agent/tool-projects/cors-proxy/server.ts)."
						: " If a browser tool errors, say so plainly and carry on without it (main-pi owns the browser bridge).";
				return first
					? `[sitegeist browser context] Tom is driving this session from the sitegeist-dev ${inTab ? "panel in a browser tab" : "side panel"} in his browser (not Telegram). ${where}. Browser tools available while the panel is open: browser_tabs, browser_tab_action (close tabs, or move them to another or a new window), browser_screenshot (also saves a PNG path), browser_page, browser_eval, browser_navigate, browser_cookies, browser_upload_file (file from this host into a page), browser_pick_element (Tom clicks an element), browser_skill + browser_instructions (sitegeist's shared skills and custom instructions — first-class, synced; never edit ~/.pi/agent/sitegeist-sync by hand).${tabsNote} To give Tom a file (any type, incl. HTML apps that render), call telegram_attach with its path: in this browser session it lands in the side panel's artifacts panel, not Telegram. Draw when it helps (Tom, 2026-10-11: figures make your explanations much better): when a concept is geometric or spatial, or is best explained with typeset LaTeX, a picture, a chart, a diagram or another graphic, make one (e.g. matplotlib, TikZ/LaTeX rendered to PNG, or a self-contained HTML/SVG page), send it with telegram_attach so it shows in the artifacts panel, and refer to it in your reply. Files Tom attaches in the panel arrive as saved paths on this host in a [sitegeist attachments] block (never as pasted text): read them yourself when the contents matter, or browser_upload_file them into a page.${codeNote} Reply in the chat; keep answers tight.${skillsLine}${transcriptLine} [/sitegeist browser context]`
					: `[sitegeist browser context] ${where}.${inTab ? " (The panel is a tab in the split view: tools do not switch tabs.)" : ""}${skillsLine}${transcriptLine} [/sitegeist browser context]`;
			},
		});
		prime.onStatusChange = () => renderApp();
		prime.onNotice = (message: string) => {
			Toast.error(message, 8000);
			renderApp();
		};
		// Messages taken back from the agent (Take back, or Stop with unread messages): text and files return to the
		// prompt box, oldest first (Tom, 2026-12-20).
		prime.onInfo = (message: string) => Toast.success(message, 6000);
		prime.onTakenBack = (items) => {
			for (const item of [...items].reverse()) {
				if (item.text.trim()) putBackPromptDraft(draftScope(), currentSessionId, item.text);
				if (item.attachments.length > 0)
					void putBackDraftAttachments(draftScope(), currentSessionId, item.attachments);
			}
			renderApp();
		};
		// telegram_attach in a browser session: the artifacts panel is the destination. Text files are
		// decoded, binaries stay base64 (what ImageArtifact/PdfArtifact/GenericArtifact expect). The artifact is
		// also recorded as an "artifact" message so the panel is rebuilt from history on reload.
		const addArtifact = async (
			id: string,
			filename: string,
			mime: string,
			dataBase64: string,
			caption: string,
			quiet = false,
		) => {
			const panel = chatPanel.artifactsPanel;
			if (!panel) throw new Error("artifacts panel not ready");
			// Text by its bytes, not by a list of extensions (a .py file stayed base64; src/prime/artifact-content.ts).
			const content = artifactContent(filename, dataBase64, mime);
			const command = panel.artifacts.has(filename) ? "rewrite" : "create";
			const add = () => panel.tool.execute(`prime-attach-${id}`, { command, filename, content });
			const result = await (quiet ? addQuietly(add) : add());
			const summary = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			if (/^Error/.test(summary)) throw new Error(summary);
			prime.appendMessage({
				role: "artifact",
				action: command === "create" ? "create" : "update",
				filename,
				content,
				title: caption || undefined,
				timestamp: new Date().toISOString(),
			});
		};
		prime.onAttachments = async (items: PrimeAttachment[]) => {
			for (const item of items) await addArtifact(item.id, item.filename, item.mime, item.dataBase64, item.caption);
			// Save NOW. A figure usually lands after the turn's agent_end (which already saved), and nothing else
			// saved until the next turn, so closing the panel lost it (Tom, 2026-10-11: "there was definitely an a.png").
			await saveSession();
			renderApp();
		};
		// The R730 keeps a copy of every file it sent this session (relay /artifacts). On resume, recreate any the
		// panel does not have (lost before it was saved, or sent while the panel was closed).
		// The R730 has the chat now: list it at once, not only when the first reply arrives (that may never reach a panel
		// that went away or lost its connection).
		prime.onSessionCreated = () => {
			if (shouldSave && agent === prime) keepSession(prime.state.messages);
		};
		prime.onArtifactsReconcile = async () => {
			const sessionId = prime.primeSessionId;
			if (!sessionId) return;
			const panel = chatPanel.artifactsPanel;
			if (!panel) return;
			let stored: PrimeStoredArtifact[] = [];
			try {
				stored = await primeListArtifacts(prime.agentId, sessionId);
			} catch (err) {
				console.warn("[prime] artifact list unavailable", err);
				return;
			}
			const missing = stored.filter((a) => !panel.artifacts.has(a.filename));
			if (missing.length === 0) return;
			let restored = 0;
			for (const a of missing) {
				try {
					await addArtifact(
						a.id,
						a.filename,
						a.mime,
						await primeFetchArtifact(prime.agentId, sessionId, a.id),
						a.caption,
						true, // a file fetched back must not open the panel over the chat, or undo the close X
					);
					restored++;
				} catch (err) {
					console.warn("[prime] artifact restore failed", a.filename, err);
				}
			}
			if (restored > 0) {
				await saveSession();
				renderApp();
				Toast.show(`Restored ${restored} artifact${restored === 1 ? "" : "s"} from the R730`, "info", 4000);
			}
		};
		agent = prime;
		setSpeakAgent(prime.agentId);
		prefetchModels(prime);
	} else {
		setSpeakAgent(null);
		agent = new Agent({
			initialState: initialState || {
				systemPrompt,
				model: defaultModel,
				thinkingLevel: "medium",
				messages: [],
				tools: [],
			},
			convertToLlm: browserMessageTransformer,
			toolExecution: "sequential",
			streamFn: createStreamFn(async () => {
				const enabled = await storage.settings.get<boolean>("proxy.enabled");
				if (!enabled) return undefined;
				return (await storage.settings.get<string>("proxy.url")) || undefined;
			}),
			getApiKey: async (provider: string) => {
				// Catalog providers are called through the proxy (their baseUrl points at /upstream/<provider>);
				// the shared proxy token is the credential, the proxy swaps in the real one.
				if (isCatalogProvider(provider)) {
					const token = await proxyToken();
					if (token) return token;
				}
				const stored = await storage.providerKeys.get(provider);
				if (!stored) return undefined;
				const proxyEnabled = await storage.settings.get<boolean>("proxy.enabled");
				const proxyUrl = proxyEnabled ? (await storage.settings.get<string>("proxy.url")) || undefined : undefined;
				return resolveApiKey(stored, provider, storage.providerKeys, proxyUrl);
			},
		});
	}

	await updateAuthLabel();

	if (shouldSave) {
		agentUnsubscribe = agent.subscribe((event: AgentEvent) => {
			const messages = agent.state.messages;

			if (event.type === "agent_start") void captureTurnAnchor();

			if (!isPrimeAgent(agent)) {
				if (event.type === "agent_start") {
					if (!currentSessionId && !nextBrowserSessionId) nextBrowserSessionId = crypto.randomUUID();
					const id = currentSessionId ?? nextBrowserSessionId ?? "";
					const lastUser = [...messages].reverse().find((m) => m.role === "user");
					const content = lastUser && "content" in lastUser ? lastUser.content : "";
					const text =
						typeof content === "string"
							? content
							: Array.isArray(content)
								? content.map((c) => (c.type === "text" ? c.text : "")).join(" ")
								: "";
					browserActivity.started(id, text, browserActivityWhere(id));
				} else if (event.type === "agent_end") {
					const last = [...event.messages].reverse().find((m) => m.role === "assistant");
					const stop = last && "stopReason" in last ? last.stopReason : undefined;
					const err =
						last && "errorMessage" in last && typeof last.errorMessage === "string"
							? last.errorMessage
							: undefined;
					const id = currentSessionId ?? nextBrowserSessionId ?? "";
					browserActivity.ended(
						stop === "aborted" ? "stopped" : stop === "error" ? "failed" : "done",
						browserActivityWhere(id),
						err,
					);
				}
			}

			if (!isPrimeAgent(agent)) {
				storage.settings
					.set("lastUsedModel", agent.state.model)
					.catch((err) => console.error("Failed to save lastUsedModel:", err));
			}

			// Update auth label when model changes
			updateAuthLabel().catch(() => {});

			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.usage?.cost?.total > 0
			) {
				if (!recordedCostMessages.has(event.message)) {
					recordedCostMessages.add(event.message);
					storage.costs
						.recordCost(agent.state.model.provider, agent.state.model.id, event.message.usage.cost.total)
						.catch((err) => console.error("Failed to record cost:", err));
				}
			}

			keepSession(messages, event.type === "message_update");
		});
	}

	await chatPanel.setAgent(agent, {
		sandboxUrlProvider: () => {
			return chrome.runtime.getURL("sandbox.html");
		},
		onApiKeyRequired: async (provider: string) => {
			return await ApiKeyOrOAuthDialog.prompt(provider);
		},
		onModelSelect: async () => {
			// A dropdown at the model button, filled from the cached list at once (Tom, 2026-11-07: "two clicks and
			// bam, it's done", like the thinking menu). The list refreshes in the background; see src/prime/model-cache.ts.
			const anchor = modelButton();
			const afterPick = () => {
				chatPanel.agentInterface?.requestUpdate();
				updateAuthLabel().catch(() => {});
				renderApp();
				focusComposer();
			};
			if (isPrimeAgent(agent)) {
				const prime = agent;
				await warmModelCache(prime.modelsKey);
				const cached = cachedModels(prime.modelsKey);
				const menu = ModelMenu.open({
					anchor,
					models: cached ?? [],
					loading: !cached,
					current: prime.remoteModel,
					recentKey: `prime:${prime.modelsKey}`,
					onPick: (model) => {
						prime.setModel(model);
						afterPick();
					},
				});
				if (!menu) return; // the click closed an open menu
				// Refresh behind the open menu (skipped while the stored list is fresh). The list needs no session.
				refreshModels(prime.modelsKey, () => prime.availableModels())
					.then((models) => {
						if (models && models.length > 0) menu.setModels(models);
						else if (!cached) menu.setError("The R730 returned no models for this agent.");
					})
					.catch((err) => {
						console.warn("[prime] model list failed", err);
						menu.setError(`Model list unavailable: ${err instanceof Error ? err.message : String(err)}`);
					});
				return;
			}
			const providers = await getProvidersWithKeys();
			if (providers.length === 0) {
				openApiKeysDialog();
				return;
			}
			const openFullDialog = () =>
				ModelSelector.open(
					agent.state.model,
					(model) => {
						agent.setModel(model);
						afterPick();
					},
					providers,
				);
			ModelMenu.open({
				anchor,
				// providers come from getProvidersWithKeys(): registry provider names, so the cast only narrows string -> KnownProvider
				models: providers.flatMap((p) => getModels(p as Parameters<typeof getModels>[0])),
				current: agent.state.model,
				recentKey: "browser",
				onPick: (model) => {
					agent.setModel(model);
					afterPick();
				},
				extra: { label: "More providers and settings…", onClick: openFullDialog },
			});
		},
		onBeforeSend: async () => {
			if (isPrimeAgent(agent) && !currentSessionId && !agentChosen) {
				// A new chat needs an agent first (Tom, 2026-11-08). Throwing keeps the text in the box.
				Toast.show("Pick an agent for this chat first.", "info", 6000);
				document.querySelector<HTMLButtonElement>(".sg-agent-pick button")?.click();
				throw new Error("no agent picked");
			}
			if (agent && !isPrimeAgent(agent)) {
				// Old Browser agent chats are read-only (retired 2026-11-08). Throwing here keeps the text in the box.
				Toast.show(
					"The Browser agent is retired, so this old chat is read-only. Start a new chat to talk to an R730 agent.",
					"info",
					10_000,
					{
						label: "New chat",
						onClick: () => newSession(),
					},
				);
				throw new Error("browser agent retired");
			}
			clearAgentTab(); // Tom's new prompt: the page beside a panel tab is the target again // prime gets its page context inside the prompt itself
		},
		onCostClick: () => {
			if (!agent) return;
			SessionCostDialog.open(agent.state.messages);
		},
		toolsFactory: (agent, _agentInterface, artifactsPanel, runtimeProvidersFactory) => {
			if (isPrimeAgent(agent)) return []; // prime's tools run on the R730; browser hands are served over the relay socket
			const navigateTool = new NavigateTool();
			const selectElementTool = new AskUserWhichElementTool();

			// Create extract_document tool with CORS proxy from settings (loaded above)
			const extractDocumentTool = createExtractDocumentTool();
			if (corsProxyEnabled && corsProxyUrl) {
				extractDocumentTool.corsProxyUrl = `${corsProxyUrl}/?url=`;
			}

			const replTool = createReplTool();
			replTool.sandboxUrlProvider = () => chrome.runtime.getURL("sandbox.html");

			// Extend base providers with browser orchestration capabilities
			replTool.runtimeProvidersFactory = () => {
				// Providers that should be available in page context via browserjs()
				const pageProviders = [
					...runtimeProvidersFactory(), // attachments + artifacts from ChatPanel
					new NativeInputEventsRuntimeProvider(), // trusted browser events
				];

				return [
					...pageProviders, // Make them available in REPL context too
					new BrowserJsRuntimeProvider(pageProviders), // Pass to page context
					new NavigateRuntimeProvider(navigateTool),
					new FetchRuntimeProvider(), // fetch() relay for URLs the sandbox CSP blocks
				];
			};

			const extractImageTool = new ExtractImageTool();
			extractImageTool.windowId = currentWindowId;
			extractImageTool.artifactsPanel = artifactsPanel;
			extractImageTool.agent = agent;

			const tools: AgentTool<any, any>[] = [
				navigateTool,
				selectElementTool,
				replTool,
				skillTool,
				extractDocumentTool,
				extractImageTool,
			];

			// Conditionally add debugger tool if enabled
			if (debuggerModeEnabled) {
				const debuggerTool = new DebuggerTool();
				tools.push(debuggerTool);
			}

			return tools;
		},
	});

	if (isPrimeAgent(agent) && agent.primeSessionId) {
		try {
			await agent.attach();
		} catch (err) {
			console.error("[prime] attach failed", err);
		}
	}

	// Register custom message renderers after agentInterface is available
	if (chatPanel.agentInterface) {
		registerWelcomeRenderer(agent, chatPanel.agentInterface);

		// Only disable auto-scroll for new sessions with welcome message
		// Check if this is a fresh session (only has welcome message, no user messages)
		const hasUserMessage = agent.state.messages.some((m) => m.role === "user");
		if (!hasUserMessage) {
			chatPanel.agentInterface.setAutoScroll(false);

			// Re-enable auto-scroll on first user message
			let unsubscribe: (() => void) | undefined;
			unsubscribe = agent.subscribe(() => {
				const hasUserMsg = agent.state.messages.some((m) => m.role === "user");
				if (hasUserMsg && unsubscribe) {
					chatPanel.agentInterface?.setAutoScroll(true);
					unsubscribe();
				}
			});
		}
	}
};

const loadSession = (sessionId: string) => {
	suppressAutoResumeForActivePage();
	// Navigation will disconnect port and auto-release locks
	const url = new URL(window.location.href);
	url.searchParams.set("session", sessionId);
	keepPanelPlace(url);
	window.location.href = url.toString();
};

/**
 * A chat another panel holds (another window's sidebar, or a panel tab): say where, and offer to take it over. Taking
 * it over tells that panel, which moves to a new chat, and opens the chat here. Used when a held chat is opened by URL
 * and when Tom clicks a held chat in the sessions list (the list used to ignore that click; Tom, 2026-11-07, Zen).
 */
function offerTakeOver(sessionId: string, title: string, heldByTab: boolean): void {
	const where = heldByTab ? "a sitegeist tab" : "another window's panel";
	Toast.show(`"${title}" is open in ${where}.`, "info", 12_000, {
		label: "Open here anyway",
		onClick: () => {
			const take: AcquireLockMessage = { type: "acquireLock", sessionId, owner: panelOwner, force: true };
			void port.sendMessage(take).then((taken) => {
				if (taken.success) loadSession(sessionId);
				else Toast.error("Could not take the chat over.", 5000);
			});
		},
	});
}

/** A fresh chat; with `kind` the agent is already picked, without it Tom picks one first. */
const newSession = (kind?: AgentKind) => {
	suppressAutoResumeForActivePage();
	clearPromptDraft(draftScope()); // Explicit New starts empty; saved-chat drafts remain separate.
	void clearDraftAttachments(draftScope());
	// Navigation will disconnect port and auto-release locks. New sessions default to the browser agent (Tom, 2026-09-05).
	const url = new URL(window.location.href);
	url.search = kind ? `?new=true&agent=${encodeURIComponent(kind)}` : "?new=true";
	keepPanelPlace(url);
	window.location.href = url.toString();
};

/** Panel tab: unsent text and files that came along with a moved chat (see moveBesidePage and utils/open-beside). */
async function adoptDraftHandoff(sessionId: string | undefined, pageTabId: number | undefined): Promise<void> {
	if (!isPanelTab()) return;
	const key = draftHandoffKey(sessionId, pageTabId);
	const data = await chrome.storage.session.get(key);
	const text: unknown = data[key];
	if (typeof text === "string" && text) {
		await chrome.storage.session.remove(key);
		seedPromptDraft(draftScope(), sessionId, text);
	}
	const parked = await claimParkedDraftAttachments(key);
	if (parked.length > 0) await seedDraftAttachments(draftScope(), sessionId, parked);
}

const SPLIT_HINT_SHOWN_KEY = "sg.splitHintShown";

/** Panel tab not side by side with its page yet: one hint per tab on joining them (extensions cannot split Zen). */
async function hintSplitView(): Promise<void> {
	if (!isPanelTab()) return;
	try {
		if (sessionStorage.getItem(SPLIT_HINT_SHOWN_KEY)) return;
	} catch {
		return;
	}
	await new Promise((r) => setTimeout(r, 1500)); // a split view the browser is still setting up
	const page = await targetTab();
	if (!page || (await isBesidePanel(page))) return;
	try {
		sessionStorage.setItem(SPLIT_HINT_SHOWN_KEY, "1");
	} catch {
		/* the hint shows again next time */
	}
	const title = page.title ? `"${page.title}"` : "the page";
	Toast.show(
		isFirefoxExtension()
			? `To see sitegeist beside ${title}: select both tabs, right-click one → "Join 2 Tabs".`
			: `To see sitegeist beside ${title}, put this tab in a split view with it.`,
		"info",
		12000,
	);
}

/** The background's answer to "sg-open-beside" (validated: a message boundary). */
function openBesideError(response: unknown): string | undefined {
	if (typeof response !== "object" || response === null) return "no answer from the extension";
	if ("ok" in response && response.ok === true) return undefined;
	return "error" in response && typeof response.error === "string" ? response.error : "unknown error";
}

/**
 * Side panel / sidebar → a tab beside the page in a split view (Tom, 2026-10-12), taking this chat and its unsent
 * text along. Runs synchronously up to the close: Firefox / Zen close the sidebar only from inside the click.
 */
function moveBesidePage(): void {
	const pageTabId = activeTab?.id;
	if (pageTabId === undefined) return;
	if (agent && !isPrimeAgent(agent) && agent.state.isStreaming) {
		Toast.show("Wait for the answer to finish, then move the chat.", "info", 4000);
		return;
	}
	if (!currentSessionId && agent?.state.messages.some((m) => m.role === "user")) {
		Toast.show("This chat is not saved yet. Try again in a moment.", "info", 4000);
		return;
	}
	// The files are parked in IndexedDB under the handoff key (they can be MBs; chrome.storage.session caps at 10 MB
	// and the message channel would copy them); the new tab claims them once it has loaded. Only the text rides the
	// message, which goes out NOW: Firefox / Zen close the sidebar from inside this click, so nothing may be awaited
	// before it. The park runs alongside; the new tab's claim retries briefly in case the write lands after its load.
	void parkDraftAttachments(
		draftHandoffKey(currentSessionId, pageTabId),
		document.querySelector<MessageEditor>("message-editor")?.attachments ?? [],
	);
	const sent: Promise<unknown> = chrome.runtime.sendMessage({
		type: "sg-open-beside",
		pageTabId,
		sessionId: currentSessionId,
		agentKind: currentSessionId ? undefined : agentKind,
		draft: currentPromptDraftText(),
		from: panelOwner,
	});
	// The unsent text and files move with the chat: they must not come back here later.
	const clearMovedDraft = () => {
		clearPromptDraft(draftScope(), currentSessionId);
		void clearDraftAttachments(draftScope(), currentSessionId);
	};
	const sidebar = sidebarActionApi();
	if (!hasSidePanelApi() && sidebar) {
		clearMovedDraft();
		void sidebar.close().catch(() => newSession(agentKind)); // the chat lives on in the new tab
		return;
	}
	void sent.then(
		async (response) => {
			const error = openBesideError(response);
			if (error !== undefined) {
				Toast.error(`Could not open sitegeist next to the page: ${error}`, 8000);
				return;
			}
			clearMovedDraft();
			try {
				await chrome.sidePanel.close({ windowId: currentWindowId });
			} catch {
				window.close(); // older Chrome: a side panel closes itself this way
			}
		},
		(err: unknown) => Toast.error(`Could not open sitegeist next to the page: ${String(err)}`, 8000),
	);
}

/** Per-session agent choice: swap in place while the session is still empty, otherwise start a fresh one. */
const switchAgentKind = async (kind: AgentKind) => {
	if (kind === agentKind) {
		agentChosen = true; // picking the placeholder agent itself (main-pi)
		renderApp();
		return;
	}
	const hasUserMessage = agent?.state.messages.some((m) => m.role === "user");
	if (hasUserMessage || currentSessionId) {
		newSession(kind);
		return;
	}
	agentChosen = true;
	await createAgent(undefined, true, kind);
	renderApp();
};

// ============================================================================
// RENDER
// ============================================================================
const renderApp = () => {
	keepPanelPlaceStored();
	// bottom-left footer: the id Tom can paste into session search / quote in a bug report
	setFooterSession(currentSessionId ?? (isPrimeAgent(agent) ? agent.primeSessionId : undefined));
	chatPanel?.agentInterface?.requestUpdate();
	const appHtml = html`
		<div class="w-full h-full flex flex-col bg-background text-foreground overflow-hidden">
			<!-- Header -->
			<div class="flex items-center justify-between border-b border-border shrink-0">
				<div class="flex items-center gap-2 px-3 py-2">
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(History, "sm"),
						onClick: () => toggleSessionsSidebar(!sessionsSidebarOpen),
						title: "Sessions",
					})}
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(Plus, "sm"),
						onClick: () => newSession(),
						title: "New Session",
					})}
					${
						// Agent is a choice for a brand-new session only (Tom, 2026-09-05): once anything has been sent the
						// session is bound to its agent, so the menu becomes the agent badge (headerAgentBadge).
						!currentSessionId && isPrimeAgent(agent) && !agent.state.messages.some((m) => m.role === "user")
							? html`<span class="sg-agent-pick shrink-0 rounded-md ${agentChosen ? "" : "ring-2 ring-primary"}" data-picked=${agentChosen ? "true" : "false"}>${Select(
									{
										value: agentChosen ? agentKind : "",
										placeholder: "Pick an agent",
										options: agentMenuOptions(agentList),
										onChange: (value: string) => void switchAgentKind(value),
										size: "sm",
										variant: "outline",
										fitContent: true,
										className: "text-sm font-semibold",
									},
								)}</span>`
							: agent
								? headerAgentBadge(agent)
								: ""
					}
					${
						isPrimeAgent(agent)
							? html`<span
									class="sg-live-dot inline-block w-2 h-2 rounded-full ${agent.status === "open" ? "bg-green-500" : agent.status === "error" || agent.status === "closed" ? "bg-red-500" : agent.status === "idle" ? "bg-muted-foreground/40" : "bg-yellow-500"}"
									title="${liveConnectionTitle(agent)}"
								></span>${
									agent.unsentCount > 0
										? html`<span
												class="sg-unsent-count text-[10px] leading-none px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-500 whitespace-nowrap"
												title="${agent.unsentCount === 1 ? "One message" : `${agent.unsentCount} messages`} the R730 has not got yet. Sent again when the connection is back, or press Retry under the message."
											>${agent.unsentCount} unsent</span>`
										: ""
								}`
							: ""
					}

					${
						currentTitle
							? isEditingTitle
								? html`<div class="flex items-center gap-2">
									${Input({
										type: "text",
										value: currentTitle,
										className: "text-sm w-48",
										/*
										TODO need to add this in Input in mini-lit
										onBlur: async (e: Event) => {
											const newTitle = (e.target as HTMLInputElement).value.trim();
											if (newTitle && newTitle !== currentTitle && storage.sessions && currentSessionId) {
												await storage.sessions.updateTitle(currentSessionId, newTitle);
												currentTitle = newTitle;
											}
											isEditingTitle = false;
											renderApp();
										},*/
										onKeyDown: async (e: KeyboardEvent) => {
											if (e.key === "Enter") {
												const newTitle = (e.target as HTMLInputElement).value.trim();
												if (newTitle && newTitle !== currentTitle && storage.sessions && currentSessionId) {
													await storage.sessions.updateTitle(currentSessionId, newTitle);
													currentTitle = newTitle;
												}
												isEditingTitle = false;
												renderApp();
											} else if (e.key === "Escape") {
												isEditingTitle = false;
												renderApp();
											}
										},
									})}
								</div>`
								: html`<button
									class="px-2 py-1 text-xs text-foreground hover:bg-secondary rounded transition-colors truncate max-w-[150px]"
									@click=${() => {
										isEditingTitle = true;
										renderApp();
										requestAnimationFrame(() => {
											const input = document.body.querySelector('input[type="text"]') as HTMLInputElement;
											if (input) {
												input.focus();
												input.select();
											}
										});
									}}
									title="Click to edit title"
								>
									${currentTitle}
								</button>`
							: html``
					}
					${
						currentSessionId && activeTab?.key
							? Button({
									variant: "ghost",
									size: "sm",
									className: isActivePageAttached() ? "text-primary" : "text-muted-foreground",
									children: icon(isActivePageAttached() ? Link2 : Link2Off, "sm"),
									onClick: () => void toggleAttachActivePage(),
									title: isActivePageAttached()
										? `This page is attached to this session (opens it automatically). Click to detach.${currentAnchors.length > 1 ? ` Attached pages: ${currentAnchors.length}.` : ""}`
										: `Attach this page to this session, so the session opens whenever you are on it.${currentAnchors.length > 0 ? ` Attached pages: ${currentAnchors.length}.` : ""}`,
								})
							: ""
					}
					${
						!isPanelTab() && activeTab?.id !== undefined
							? Button({
									variant: "ghost",
									size: "sm",
									className: "text-muted-foreground",
									children: icon(Columns2, "sm"),
									onClick: () => moveBesidePage(),
									title: "Open next to this page: moves this chat into a tab beside the page (split view)",
								})
							: ""
					}
					${
						isPanelTab() && activeTab
							? html`<span
									data-sg-beside=${activeTab.id ?? ""}
									class="text-[10px] text-muted-foreground truncate max-w-[160px]"
									title="sitegeist works on the page beside it: ${activeTab.title} - ${activeTab.url}"
									>⇆ ${activeTab.title || activeTab.url}</span
								>`
							: ""
					}
				</div>
				<div class="flex items-center gap-1 px-2">
					${
						// An R730 chat shows its model on the composer's model button only (Tom 2026-12-20: "Redundant to have
						// the model in the top too"). Old Browser agent chats keep their provider label.
						isPrimeAgent(agent)
							? ""
							: agent
								? html`<span class="text-[10px] text-muted-foreground truncate max-w-[120px]" title="${agent.state.model.provider}/${agent.state.model.id}${authLabel ? ` (${authLabel})` : ""}">${agent.state.model.provider}${authLabel ? html` <span class="text-[9px] opacity-70">${authLabel}</span>` : ""}</span>`
								: ""
					}
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(toolCallsCollapsed ? Plus : Minus, "sm"),
						onClick: () => applyToolCallsCollapsed(!toolCallsCollapsed),
						title: toolCallsCollapsed ? "Expand all tool calls" : "Collapse all tool calls",
					})}
					<theme-toggle></theme-toggle>
					${Button({
						variant: "ghost",
						size: "sm",
						children: icon(Settings, "sm"),
						onClick: () =>
							SettingsDialog.open([
								new ApiKeysOAuthTab(),
								new InstructionsTab(),
								new CostsTab(),
								new SkillsTab(),
								new ProxyTab(),
								new SpeakTab(),
							]),
						title: "Settings",
					})}
				</div>
			</div>

			${draftStorageWarning ? html`<div role="alert" class="px-3 py-2 text-xs text-destructive">Draft saving is unavailable on this device. Copy your unfinished prompt before closing the panel.</div>` : ""}
			<!-- Read-aloud player: shown only while an answer is being read -->
			<sg-speak-bar></sg-speak-bar>
			<!-- Chat Panel + sessions sidebar overlay -->
			<div class="relative flex-1 min-h-0 flex flex-col">
				${chatPanel}
				<sessions-sidebar
					.open=${sessionsSidebarOpen}
					.currentSessionId=${currentSessionId}
					.agents=${agentList}
					.activeKey=${activeTab?.key}
					.activeTitle=${activeTab?.title ?? ""}
					.onSelect=${(sessionId: string) => loadSession(sessionId)}
					.onSelectLocked=${(sessionId: string, heldByTab: boolean) => {
						void storage.sessions
							.getMetadata(sessionId)
							.then((m) => offerTakeOver(sessionId, m?.title || "This chat", heldByTab));
					}}
					.onNew=${() => newSession()}
					.onDeleted=${(deletedSessionId: string) => {
						clearPromptDraft(draftScope(), deletedSessionId);
						void clearDraftAttachments(draftScope(), deletedSessionId);
						void anchors.removeSession(deletedSessionId);
						if (isPrimeSessionId(deletedSessionId))
							void primeDeleteArtifacts(agentIdFromSessionId(deletedSessionId), deletedSessionId).catch(
								() => undefined,
							);
						// Only reload if the current session was deleted
						if (deletedSessionId === currentSessionId) newSession();
					}}
					.onDetached=${() => {
						void refreshCurrentAnchors().then(() => renderApp());
					}}
					.onToggle=${(open: boolean) => toggleSessionsSidebar(open)}
				></sessions-sidebar>
			</div>
		</div>
	`;

	render(appHtml, document.body);
};

const applyToolCallsCollapsed = (collapsed: boolean) => {
	toolCallsCollapsed = collapsed;
	globalThis.__sgToolCallsCollapsed = collapsed;
	void storage.settings.set(TOOL_CALLS_COLLAPSED_SETTING, collapsed);
	for (const el of document.querySelectorAll("tool-message")) {
		const card = el as HTMLElement & { sgForceExpanded?: boolean; requestUpdate?: () => void };
		card.sgForceExpanded = false;
		card.requestUpdate?.();
	}
	if (!collapsed) {
		// Expand all = also open every card's own collapsible section (renderCollapsibleHeader pattern + expandable-section)
		requestAnimationFrame(() => {
			for (const content of document.querySelectorAll("tool-message div.overflow-hidden.transition-all")) {
				if (!content.classList.contains("max-h-0")) continue;
				content.classList.remove("max-h-0");
				content.classList.add("max-h-[2000px]", "mt-3");
				const header = content.previousElementSibling;
				header?.querySelector(".chevron-up")?.classList.remove("hidden");
				header?.querySelector(".chevrons-up-down")?.classList.add("hidden");
			}
			for (const section of document.querySelectorAll("expandable-section"))
				(section as HTMLElement & { expanded?: boolean }).expanded = true;
		});
	}
	renderApp();
};

const toggleSessionsSidebar = (open: boolean) => {
	sessionsSidebarOpen = open;
	void storage.settings.set(SESSIONS_SIDEBAR_OPEN_SETTING, open);
	renderApp();
};

const isSessionsSidebar = (el: Element | null): el is SessionsSidebar =>
	el !== null && el.tagName.toLowerCase() === "sessions-sidebar";

const refreshSessionsSidebar = () => {
	const el = document.querySelector("sessions-sidebar");
	if (isSessionsSidebar(el) && sessionsSidebarOpen) void el.refresh();
};

// The shared chat list brought changes from another browser: show them, and drop what this browser kept for a
// chat that was deleted there (its unsent draft and page bindings). The chat open in this panel keeps its draft:
// if Tom goes on in it, its next save puts the chat back in every browser's list.
onChatListSynced((result) => {
	for (const id of result.removed) {
		if (id === currentSessionId) continue;
		clearPromptDraft(draftScope(), id);
		void clearDraftAttachments(draftScope(), id);
		void anchors.removeSession(id);
	}
	if (result.added + result.updated + result.removed.length + result.textFetched > 0) refreshSessionsSidebar();
});
// Back in front of this panel after time elsewhere (perhaps in another browser): fetch what changed. And once a
// minute while the panel is in front, so a chat Tom is working in on another machine is up to date here.
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState !== "visible") return;
	requestChatListSync(60_000);
	refreshOldAgentList();
});
setInterval(() => {
	if (document.visibilityState !== "visible") return;
	requestChatListSync(60_000);
	refreshOldAgentList();
}, 60_000);

// ============================================================================
// TAB NAVIGATION TRACKING
// ============================================================================

// Listen for tab updates and insert navigation messages only when agent is running
/**
 * Panel tab: the page beside it may have changed (it navigated, or another page joined the split view). Same follow-ups
 * as for the side panel's active tab: header, anchors, a navigation note to a running agent, auto-resume.
 */
async function onPageBesideChanged(): Promise<void> {
	await new Promise((r) => setTimeout(r, 300)); // let target-tab's own activation bookkeeping settle first
	const before = activeTab?.url;
	await refreshActiveTab();
	if (appReady) renderApp();
	const now = activeTab;
	if (now && now.url !== before && agent?.state.isStreaming && !isToolNavigating()) {
		agent.steer(await createNavigationMessage(now.url, now.title || "Untitled", undefined, now.id));
	}
	await maybeAutoResume();
}

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
	if (isPanelTab()) {
		if (
			(changeInfo.url || changeInfo.title) &&
			tab.windowId === panelWindowId() &&
			(tab.active || _tabId === activeTab?.id)
		)
			void onPageBesideChanged();
		return;
	}
	// Page anchors: the page Tom is on changed (URL) or got its title → header button, sidebar, auto-resume.
	if ((changeInfo.url || changeInfo.title) && tab.active && tab.windowId === currentWindowId)
		void onActiveTabChanged();
	// Only care about URL changes on the active tab while agent is working
	// Ignore chrome-extension:// URLs (extension internal pages)
	// Ignore tool-initiated navigations (handled by the navigate tool itself)
	// Ignore tabs from other windows
	if (
		changeInfo.url &&
		tab.active &&
		tab.url &&
		tab.windowId === currentWindowId &&
		agent?.state.isStreaming &&
		!tab.url.startsWith("chrome-extension://") &&
		!tab.url.startsWith("moz-extension://") &&
		!isToolNavigating()
	) {
		const navMessage = await createNavigationMessage(tab.url, tab.title || "Untitled", tab.favIconUrl, tab.id);
		agent.steer(navMessage);
		console.log("Queued navigation message for tab switch to", tab.url);
	}
});

// Listen for tab activation (user switches tabs) only when agent is running
chrome.tabs.onActivated.addListener(async (activeInfo) => {
	if (isPanelTab()) {
		if (activeInfo.windowId === panelWindowId()) void onPageBesideChanged();
		return;
	}
	// Ignore tab activations from other windows
	if (activeInfo.windowId !== currentWindowId) return;
	void onActiveTabChanged();

	const tab = await chrome.tabs.get(activeInfo.tabId);
	// Ignore chrome-extension:// URLs (extension internal pages)
	// Ignore tool-initiated navigations (handled by the navigate tool itself)
	if (
		tab.url &&
		agent?.state.isStreaming &&
		!tab.url.startsWith("chrome-extension://") &&
		!tab.url.startsWith("moz-extension://") &&
		!isToolNavigating()
	) {
		const navMessage = await createNavigationMessage(tab.url, tab.title || "Untitled", tab.favIconUrl, tab.id);
		agent.steer(navMessage);
		console.log("Queued navigation message for tab switch to", tab.url);
	}
});

// ============================================================================
// KEYBOARD SHORTCUTS
// ============================================================================
window.addEventListener(
	"keydown",
	(e) => {
		// Fullscreen artifacts: Escape belongs to the browser (leave fullscreen) or to the viewer window (close it).
		if (e.key === "Escape" && (document.fullscreenElement || isArtifactsViewer())) return;
		if (e.key === "Escape") {
			const panel = chatPanel?.artifactsPanel;
			if (panel && artifactsMaximizeActive(panel) && escapeRestoresChat(e, panel)) {
				// Maximized artifacts: Escape only brings the chat back. It never aborts a running agent; the next
				// Escape does.
				e.preventDefault();
				e.stopPropagation();
				setArtifactsMaximized(false);
			} else if (agent?.state.isStreaming) {
				// Escape key to abort streaming - works globally in sidepanel
				// Use capturing phase to intercept before MessageEditor handles it
				e.preventDefault();
				e.stopPropagation();
				// A held-down key (auto-repeat) does not abort: its first press may just have restored the chat.
				if (!e.repeat) agent.abort();
			}
		}

		// Cmd+U (Mac) or Ctrl+U (Windows/Linux) to open debug page
		if ((e.metaKey || e.ctrlKey) && e.key === "u") {
			e.preventDefault();
			window.location.href = "./debug.html";
		}

		// Cmd+Shift+K (Mac) or Ctrl+Shift+K (Windows/Linux) to show session costs
		if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "k") {
			e.preventDefault();
			if (agent?.state.messages && agent.state.messages.length > 0) {
				SessionCostDialog.open(agent.state.messages);
			}
		}
	},
	true,
); // Use capture phase to intercept Escape before it reaches MessageEditor

// ============================================================================
// TEST STEPS FROM DEBUGGER.TS
// ============================================================================
async function testSteps(): Promise<boolean> {
	const urlParams = new URLSearchParams(window.location.search);
	const testStepsParam = urlParams.get("teststeps");
	const testProvider = urlParams.get("provider");
	const testModel = urlParams.get("model");

	if (!testStepsParam) return false;

	// Handle test prompts - create temporary session without saving
	try {
		const testSteps = JSON.parse(decodeURIComponent(testStepsParam)) as string[];

		// Set model if specified
		let initialState: Partial<AgentState> | undefined;
		if (testProvider && testModel) {
			const model = getModel(testProvider as any, testModel);
			if (model) {
				initialState = {
					systemPrompt: SYSTEM_PROMPT,
					model,
				};
			}
		}

		await createAgent(initialState, false);
		renderApp();

		// Wait for UI to render
		await new Promise((resolve) => requestAnimationFrame(resolve));

		// Submit prompts sequentially
		for (let i = 0; i < testSteps.length; i++) {
			const step = testSteps[i];
			if (!chatPanel?.agentInterface) break;

			// Send the prompt
			await chatPanel.agentInterface.sendMessage(step);

			// Wait for agent to finish (not streaming anymore)
			if (i < testSteps.length - 1) {
				// Wait for response to complete before sending next step
				await new Promise<void>((resolve) => {
					const checkComplete = () => {
						if (!chatPanel.agent?.state.isStreaming) {
							resolve();
						} else {
							setTimeout(checkComplete, 100);
						}
					};
					checkComplete();
				});
			}
		}
		return true;
	} catch (err) {
		console.error("Failed to run test steps:", err);
		return false;
	}
}

// ============================================================================
// INIT
// ============================================================================
/**
 * Is this R730 chat (sg-…) on its agent's host? Its title there ("sitegeist / <first message>") becomes the list title;
 * other names leave it empty so the first message names it once the history is in.
 */
async function findOnR730(
	sessionId: string,
): Promise<{ found: true; title: string } | { found: false; reason: string } | undefined> {
	if (!isPrimeSessionId(sessionId)) return undefined;
	try {
		const r = await primeSessionExists(agentIdFromSessionId(sessionId), sessionId);
		if (!r.exists) return { found: false, reason: "the R730 has no chat with that id." };
		return { found: true, title: r.name.startsWith("sitegeist / ") ? r.name.slice("sitegeist / ".length) : "" };
	} catch (err) {
		return {
			found: false,
			reason: `the R730 could not be asked (${err instanceof Error ? err.message : String(err)}).`,
		};
	}
}

async function initApp() {
	// Show loading
	render(
		html`
			<div class="w-full h-full flex items-center justify-center bg-background text-foreground">
				<div class="text-muted-foreground">Loading...</div>
			</div>
		`,
		document.body,
	);

	// Load showJsonMode setting
	const stored = await chrome.storage.local.get("showJsonMode");
	const showJsonModeEnabled = (stored.showJsonMode as boolean) || false;
	setShowJsonMode(showJsonModeEnabled);

	// Get current window ID for filtering tab events
	const currentWindow = await chrome.windows.getCurrent();
	if (!currentWindow.id) {
		throw new Error("Failed to get current window ID");
	}
	currentWindowId = currentWindow.id;

	// Side panel / sidebar, or a normal tab (split view beside a page, ?page=<tab id> = the page it was opened for)
	const seedPage = Number(new URLSearchParams(window.location.search).get("page"));
	await initPanelPlace(Number.isInteger(seedPage) && seedPage > 0 ? seedPage : undefined);
	const ownTab = panelTab();
	panelOwner = ownTab !== undefined ? port.tabPanelOwner(ownTab) : port.sidePanelOwner(currentWindowId);
	// Firefox / Zen sidebar (not a panel tab): its place outlives an add-on update, see utils/panel-place.ts.
	const sidebarBack =
		isFirefoxExtension() && !hasSidePanelApi() && !panelHostIsTab() ? startSidebarPlace(panelOwner) : undefined;

	// Initialize port communication system (session locks are per panel)
	port.initialize(panelOwner);
	port.onLockTaken((msg) => {
		if (msg.sessionId !== currentSessionId) return;
		// Another panel took this chat over ("Open here anyway"): let go here. Unsent text/files stay in this panel's draft.
		Toast.show("This chat was opened in another panel; this one starts fresh.", "info", 6000);
		if (agent && !isPrimeAgent(agent) && agent.state.isStreaming) agent.abort();
		newSession();
	});

	// TODO reenable Request persistent storage
	// if (storage.sessions) {
	// 	await PersistentStorageDialog.request();
	// }

	// Request userScripts permission if not available
	if (!chrome.userScripts) {
		await UserScriptsPermissionDialog.request();
	}

	// Initialize default skills
	const { initializeDefaultSkills } = await import("./tools/skill.js");
	await initializeDefaultSkills();

	// Proxy disabled — CORS is handled locally via declarativeNetRequest rules
	await storage.settings.set("proxy.enabled", false);

	// Merge a fresh model catalog into the registry (bundled pi-ai list goes stale quickly)
	await refreshModelCatalog();

	// Reconcile skills + custom instructions with the sync server (re-hydrates after a reinstall)
	await syncWithServer();
	// The chat list every browser shares. Not awaited: the panel opens with this browser's own list, and chats
	// from other browsers appear in the list when the answer is in.
	void syncChatList();

	sessionsSidebarOpen = (await storage.settings.get<boolean>(SESSIONS_SIDEBAR_OPEN_SETTING)) === true;
	toolCallsCollapsed = (await storage.settings.get<boolean>(TOOL_CALLS_COLLAPSED_SETTING)) === true;
	globalThis.__sgToolCallsCollapsed = toolCallsCollapsed;

	// The agents' names and harnesses, needed before a chat is made: the stored list at once and the relay's answer when
	// it is in; only a panel that has never had a list waits for the relay.
	if (await loadStoredAgentList()) void refreshAgentList();
	else await refreshAgentList();

	// Create ChatPanel
	chatPanel = new ChatPanel();

	// Handle test steps
	if (await testSteps()) {
		return;
	}

	// The browser reloaded a living side panel at its start address (Edge 156, on a tab switch): back to the chat, or
	// the new chat and its agent, the panel was on. A panel opened some time after the last one closed starts below.
	if (isRealSidePanel()) {
		const back = queryToRestore(window.location.search, window.location.hash, placeAtStart.place, placeAtStart.at);
		if (back) {
			console.log("[panel] reloaded by the browser at its start address; back to", back);
			window.history.replaceState({}, "", `${window.location.pathname}${back}`);
			// Stored again without the time the last document left: this document is the living panel now.
			const { session, agent } = placeAtStart.place ?? {};
			writePanelPlace({ ...(session ? { session } : {}), ...(agent ? { agent } : {}) });
		}
	} else if (sidebarBack) {
		window.history.replaceState({}, "", `${window.location.pathname}${sidebarBack}`);
	}

	// Check for session in URL
	const urlParams = new URLSearchParams(window.location.search);
	let sessionIdFromUrl = urlParams.get("session");
	const isNewSession = urlParams.get("new") === "true";
	const requestedAgent = urlParams.get("agent");
	const explicitAgent = !!requestedAgent && /^[a-z0-9]+$/.test(requestedAgent) && requestedAgent !== "browser";
	const requestedKind: AgentKind = explicitAgent && requestedAgent ? requestedAgent : MAIN_AGENT_ID;
	agentChosen = explicitAgent;
	let resumedKey = urlParams.get("resumed") ?? undefined;
	let resumedFrom = urlParams.get("from") ?? undefined;
	if (resumedKey !== undefined) {
		// one-shot: a reload of the panel must not show the toast again
		const clean = new URL(window.location.href);
		clean.searchParams.delete("resumed");
		clean.searchParams.delete("from");
		window.history.replaceState({}, "", clean);
	}

	await refreshActiveTab();
	// A chat moved here from the side panel brings its unsent text along (open-beside handoff).
	await adoptDraftHandoff(sessionIdFromUrl ?? undefined, seedPage > 0 ? seedPage : undefined);
	void hintSplitView();

	// Panel opened (icon, shortcut, browser restart): the page Tom is on decides the session first.
	if (
		!sessionIdFromUrl &&
		!isNewSession &&
		storage.sessions &&
		activeTab?.key &&
		!suppressedAutoResumeKeys().has(activeTab.key)
	) {
		const bound = await resumableSessionFor(activeTab.key);
		if (bound) {
			const lockResponse = await port.sendMessage({
				type: "acquireLock",
				sessionId: bound.sessionId,
				owner: panelOwner,
			});
			if (lockResponse.success) {
				sessionIdFromUrl = bound.sessionId;
				resumedKey = bound.key;
				// Undo = what would have opened without the page match: the most recent session
				const latest = await storage.sessions.getLatestSessionId();
				resumedFrom = latest && latest !== bound.sessionId ? latest : undefined;
				updateUrl(bound.sessionId);
			}
		}
	}

	// If no session in URL and not explicitly creating new, try to load the most recent session
	if (!sessionIdFromUrl && !isNewSession && storage.sessions) {
		const latestSessionId = await storage.sessions.getLatestSessionId();
		if (latestSessionId) {
			// Try to acquire lock for latest session
			const lockResponse = await port.sendMessage({
				type: "acquireLock",
				sessionId: latestSessionId,
				owner: panelOwner,
			});

			if (lockResponse.success) {
				sessionIdFromUrl = latestSessionId;
				// Update URL to include the latest session
				updateUrl(latestSessionId);
			}
			// If lock fails, fall through to create new session
		}
	}

	if (sessionIdFromUrl && storage.sessions) {
		// An R730 chat saved by a panel before 1.0.284 has no "slim" mark, and its record may hold full-size pasted
		// images several times over (one chat: 90 MB; opening it crashed Zen's extension process on Tom's laptop,
		// 2026-11-09). Such a record is never read while the R730 has the chat: the chat opens from the R730 and the
		// next save replaces the record. If the R730 cannot be asked, the record is read as before.
		const listed = isPrimeSessionId(sessionIdFromUrl) ? await storage.sessions.getMetadata(sessionIdFromUrl) : null;
		const oldRecord = listed ? !isStoredSlim(listed) : false;
		const asked = oldRecord ? await findOnR730(sessionIdFromUrl) : undefined;
		const stored = asked?.found ? null : await storage.sessions.loadSession(sessionIdFromUrl);
		// An R730 chat this browser has no record of (started in another browser, or left before its first reply reached
		// the panel - Tom, 2026-10-25): open it from the R730 if the R730 has it. Asking never creates a session.
		const remote = stored ? undefined : (asked ?? (await findOnR730(sessionIdFromUrl)));
		if (remote && !remote.found) {
			const wanted = sessionIdFromUrl;
			await createAgent(undefined, true, requestedKind);
			currentAnchors = [];
			appReady = true;
			renderApp();
			const clean = new URL(window.location.href);
			clean.searchParams.delete("session");
			window.history.replaceState({}, "", clean);
			Toast.error(`Could not open ${wanted}: ${remote.reason}`, 10_000);
			return;
		}
		const sessionData:
			| (Pick<NonNullable<typeof stored>, "messages"> &
					Partial<Pick<NonNullable<typeof stored>, "model" | "thinkingLevel">>)
			| undefined = stored ?? (remote?.found ? { messages: [] } : undefined);
		if (sessionData) {
			// Try to acquire lock if we don't already have it (in case user navigated directly via URL)
			const lockResponse = await port.sendMessage({
				type: "acquireLock",
				sessionId: sessionIdFromUrl,
				owner: panelOwner,
			});

			if (!lockResponse.success) {
				// The chat is open in another panel (another window's sidebar, or a panel tab). Say so - it used to fall back
				// to the landing page without a word (Tom, 2026-10-25: "why can't I select this conversation in Zen?") -
				// and offer to take it over: that panel is told and moves to a new chat.
				const wanted = sessionIdFromUrl;
				const title = (await storage.sessions.getMetadata(wanted))?.title || "This chat";
				await createAgent();
				appReady = true;
				renderApp();
				offerTakeOver(wanted, title, lockResponse.owner?.startsWith("t:") === true);
				return;
			}

			currentSessionId = sessionIdFromUrl;
			const metadata = await storage.sessions.getMetadata(sessionIdFromUrl);
			currentTitle = metadata?.title || (remote?.found ? remote.title : "");
			if (currentTitle.startsWith("[sitegeist browser context]")) {
				// titles saved before the context prefix was stripped from prime user messages
				currentTitle = generateTitle(stripBrowserContext(sessionData.messages));
				if (currentTitle) void storage.sessions.updateTitle(sessionIdFromUrl, currentTitle);
			}

			await createAgent(
				{
					systemPrompt: SYSTEM_PROMPT,
					model: sessionData.model,
					thinkingLevel: sessionData.thinkingLevel,
					messages: sessionData.messages,
					tools: [],
				},
				true,
				isPrimeSessionId(sessionIdFromUrl) ? agentIdFromSessionId(sessionIdFromUrl) : "browser",
				isPrimeSessionId(sessionIdFromUrl) ? sessionIdFromUrl : undefined,
			);

			await refreshCurrentAnchors();
			appReady = true;
			renderApp();
			if (remote?.found && !listed) Toast.success("Opened from the R730 and added to this browser's list", 5000);
			if (resumedKey !== undefined) {
				const previous = resumedFrom;
				Toast.show(`Resumed "${currentTitle || "session"}" for this page`, "success", 6000, {
					label: "Undo",
					onClick: () => (previous ? loadSession(previous) : newSession()),
				});
			}
			return;
		} else {
			// Session doesn't exist, redirect to new session
			newSession();
			return;
		}
	}

	// No session: a new chat with an R730 agent (no Browser agent welcome card or provider-key setup any more)
	await createAgent(undefined, true, requestedKind);
	currentAnchors = [];
	appReady = true;
	renderApp();
}

// Register custom user message renderer early, before any session loads
registerUserMessageRenderer();

// sidepanel.html?view=artifacts&token=… is the fullscreen artifacts window (src/components/artifacts-viewer.ts), not a panel.
const viewerToken = artifactsViewerToken();
removeBootScreen();
if (viewerToken !== undefined) void startArtifactsViewer(viewerToken);
else
	initApp().catch((err: unknown) => {
		console.error("[sidepanel] start failed", err);
		showBootError("sitegeist failed to start", err);
	});
