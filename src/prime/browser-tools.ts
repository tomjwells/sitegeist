/**
 * Browser-side handlers for prime's browser_* tools. The relay forwards a tool call over the
 * session's WebSocket; these run it with the extension's own powers (tabs, capture, user scripts,
 * cookies) and answer with an AgentToolResult-shaped { content, details }.
 */
import { CUSTOM_INSTRUCTIONS_SETTING } from "../sidepanel.js";
import { speakPlayer } from "../speak/speak.js";
import { speakSettings } from "../speak/speak-settings.js";
import { getSitegeistStorage } from "../storage/app-storage.js";
import { CUSTOM_INSTRUCTIONS_UPDATED_SETTING, pushInstructions } from "../sync.js";
import { AskUserWhichElementTool } from "../tools/ask-user-which-element.js";
import { skillTool } from "../tools/skill.js";
import { fitSize, MODEL_IMAGE_MAX_SIDE } from "../utils/image-size.js";
import { fetchPdfText } from "../utils/pdf-text.js";
import {
	captureTabPng,
	isBesidePanel,
	isPanelTab,
	pagesOnScreen,
	panelTab,
	panelWindow,
	setAgentTab,
	targetTab,
} from "../utils/target-tab.js";
import type { Json } from "./prime-client.js";
import { isJson } from "./prime-client.js";
import { errorText, GENERIC_BROWSER_ERROR, listEveryTab, type TabsApi } from "./tab-listing.js";

type TextBlock = { type: "text"; text: string };
type ImageBlock = { type: "image"; data: string; mimeType: string };
export interface BrowserToolResult {
	content: Array<TextBlock | ImageBlock>;
	details?: unknown;
}

const text = (t: string): BrowserToolResult => ({ content: [{ type: "text", text: t }] });
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const USER_SCRIPT_WORLD = "sitegeist-prime";

/** No tabId: the page sitegeist works on (side panel: the active tab; panel in a tab: the page beside it). */
async function resolveTab(tabId: number | undefined, _windowId: number): Promise<chrome.tabs.Tab> {
	const tab = tabId !== undefined ? await chrome.tabs.get(tabId) : await targetTab();
	if (!tab) throw new Error("no active tab");
	return wakeIfDiscarded(tab);
}

/**
 * An unloaded tab (Zen's tab unloader, Chrome's Memory Saver: `discarded`) runs no scripts, so a page call into it
 * would never answer (2026-11-02: three calls into a LinkedIn tab waited 35 s each and came back as bare timeouts).
 * Reload it first, the way the browser does when Tom clicks it, and wait for the load (bounded).
 */
async function wakeIfDiscarded(tab: chrome.tabs.Tab): Promise<chrome.tabs.Tab> {
	const id = tab.id;
	if (id === undefined || tab.discarded !== true) return tab;
	await chrome.tabs.reload(id).catch(() => undefined);
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		const now = await chrome.tabs.get(id).catch(() => undefined);
		if (now && now.discarded !== true && now.status === "complete") return now;
	}
	return (await chrome.tabs.get(id).catch(() => undefined)) ?? tab;
}

/** One line about a tab's state for error messages: what the agent needs to decide what to do next. */
async function describeTab(tabId: number | undefined): Promise<string> {
	const tab =
		tabId !== undefined
			? await chrome.tabs.get(tabId).catch(() => undefined)
			: await targetTab().catch(() => undefined);
	if (!tab) return tabId !== undefined ? `tab ${tabId} no longer exists` : "no active tab";
	const bits = [
		`tab ${tab.id ?? "?"} "${(tab.title ?? "").slice(0, 60)}" ${tab.url ?? ""}`,
		`status ${tab.status ?? "?"}`,
	];
	if (tab.discarded) bits.push("unloaded (discarded)");
	if (!tab.active) bits.push("not the active tab of its window");
	return bits.join("; ");
}

/**
 * Tom wants to see prime working (2026-09-05): every tab-acting tool switches its window to its tab unless
 * the caller passes background:true. It never takes window focus (2026-09-16: focusing the window yanked Tom
 * out of Telegram / another browser window mid-typing on every tool call); focus:true is an explicit opt-in.
 * From sitegeist as a tab (split view) nothing switches tabs, see staysInPlace.
 */
async function bringToFront(tab: chrome.tabs.Tab, args: Json): Promise<void> {
	if (args.background === true) return;
	const id = tab.id;
	if (id === undefined) return;
	if (!tab.active && !(await staysInPlace(tab, args)))
		await chrome.tabs.update(id, { active: true }).catch(() => undefined);
	if (args.focus === true && tab.windowId !== undefined)
		await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
}

/**
 * sitegeist as a tab in a split view (2026-10-13): tools never switch tabs, because switching hides the chat (in Zen
 * the whole split) while Tom is typing in it. They work on the tab where it is; focus:true (Tom asked to be shown the
 * tab) still switches. From the side panel a tab comes forward as before, so Tom can watch.
 */
async function staysInPlace(tab: chrome.tabs.Tab, args: Json): Promise<boolean> {
	if (isPanelTab()) return args.focus !== true;
	return isBesidePanel(tab);
}

function requireTabId(tab: chrome.tabs.Tab): number {
	if (tab.id === undefined) throw new Error("tab has no id");
	return tab.id;
}

const TAB_MARKS =
	"marks: * in front of its window, + also on screen (another pane of the split view), > the page the browser_* tools use when no tabId is given";

/** One mark column: `*` in front of its window, `+` another pane on screen, `>` the default page (combined, e.g. `+>`). */
const isExtensionPage = (url: string | undefined): boolean => /^(chrome|moz)-extension:\/\//.test(url ?? "");

/**
 * browser_tabs: every tab, in details.tabs; the R730 tool filters (query/limit/windows) and formats. A `query` is also
 * applied here (2026-11-07): a raw relay call that passed one got every tab back, and main-pi closed all of them in
 * Tom's Zen while cleaning up its own probe tabs. Words must all appear in the title or URL; no match -> no rows.
 */
const browserTabsApi: TabsApi<chrome.tabs.Tab> = {
	queryAll: () => chrome.tabs.query({}),
	windowIds: async () => (await chrome.windows.getAll()).flatMap((w) => (w.id === undefined ? [] : [w.id])),
	queryWindow: (windowId) => chrome.tabs.query({ windowId }),
	queryIndex: (windowId, index) => chrome.tabs.query({ windowId, index }),
};

async function listTabs(args: Json = {}): Promise<BrowserToolResult> {
	// Each part fails on its own (2026-12-15): in Tom's Zen the one-call listing threw the browser's generic internal
	// error and the whole tool failed with it. listEveryTab falls back window by window, then tab by tab.
	const [listing, target, onScreen] = await Promise.all([
		listEveryTab(browserTabsApi, panelWindow()),
		targetTab().catch(() => undefined),
		pagesOnScreen().catch((): chrome.tabs.Tab[] => []),
	]);
	const { tabs, problems } = listing;
	const screenIds = new Set(onScreen.map((t) => t.id));
	const words = typeof args.query === "string" ? args.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
	const rows = tabs
		.filter((t) => !isExtensionPage(t.url))
		.filter((t) => words.every((w) => `${t.title ?? ""} ${t.url ?? ""}`.toLowerCase().includes(w)))
		.map((t) => ({
			id: t.id,
			windowId: t.windowId,
			active: t.active,
			onScreen: t.active || screenIds.has(t.id),
			target: t.id !== undefined && t.id === target?.id,
			title: t.title ?? "",
			url: t.url ?? "",
			discarded: t.discarded === true,
			status: t.status ?? "",
		}));
	const mark = (r: { active: boolean; onScreen: boolean; target: boolean }): string =>
		`${r.active ? "*" : r.onScreen ? "+" : ""}${r.target ? ">" : ""}` || " ";
	const lines = rows.map((r) => `${r.id}\t${mark(r)}\t${r.title.slice(0, 80)}\t${r.url}`);
	const notes = problems.length > 0 ? `\nNote: ${problems.join(" ")}` : "";
	return {
		content: [{ type: "text", text: `id\tmark\ttitle\turl\n${lines.join("\n")}\n${TAB_MARKS}${notes}` }],
		details: { tabs: rows, ...(problems.length > 0 ? { problems } : {}) },
	};
}

/**
 * sitegeist_speak (2026-11-07): lets main-pi check read-aloud in Tom's real panel through the relay (not an agent
 * tool). status = the player's state, never the message text; click = press the 🔊 of the Nth assistant message in
 * the open chat (negative counts from the end), the same code path as Tom's click; stop = stop playback.
 * pause = pause/resume; seek {seconds} = jump to a position on the answer's timeline; skip {seconds} = jump by that
 * much (2026-11-09, the player bar's controls). mute / unmute = play without sound, so main-pi can check playback
 * in Tom's browser without making a noise (always unmute afterwards).
 */
function speakDiagnostic(args: Json): BrowserToolResult {
	const action = typeof args.action === "string" ? args.action : "status";
	const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("sg-speak-button button.sg-speak"));
	let clicked: number | null = null;
	if (action === "click") {
		const index = typeof args.index === "number" ? args.index : -1;
		const button = buttons.at(index);
		if (!button) return text(`no 🔊 button at index ${index} (${buttons.length} in the open chat)`);
		button.click();
		clicked = index < 0 ? buttons.length + index : index;
	} else if (action === "stop") speakPlayer.stop();
	else if (action === "pause") speakPlayer.togglePause();
	else if (action === "seek" && typeof args.seconds === "number") speakPlayer.seekTo(args.seconds);
	else if (action === "skip" && typeof args.seconds === "number") speakPlayer.skip(args.seconds);
	else if (action === "mute" || action === "unmute") speakPlayer.setMuted(action === "mute");
	const status = { ...speakPlayer.status(), action, clicked, buttons: buttons.length, settings: speakSettings() };
	return { content: [{ type: "text", text: JSON.stringify(status) }], details: status };
}

/**
 * browser_tab_action (Tom, 2026-10-24: "I want to organize my tabs ... into targeted windows"): close tabs, or move
 * them into another window or a new one. Tab ids come from browser_tabs. The panel itself and other extension pages
 * are never touched. A new window opens in the background (focused:false), so Tom's focus stays where it is. The
 * result lists what was closed (title, url, window) in details, so the R730 side can keep a reopen log.
 */
async function tabAction(args: Json): Promise<BrowserToolResult> {
	const action = str(args.action);
	if (action !== "close" && action !== "move") return text("browser_tab_action: action must be close or move");
	const ids = Array.isArray(args.tabIds)
		? [...new Set(args.tabIds.filter((v): v is number => typeof v === "number" && Number.isInteger(v)))]
		: [];
	if (ids.length === 0) return text("browser_tab_action: tabIds must list at least one tab id");
	const windowArg = num(args.windowId);
	const newWindow = args.newWindow === true;
	if (action === "move" && newWindow === (windowArg !== undefined))
		return text("browser_tab_action: move needs exactly one of windowId or newWindow:true");
	const found: chrome.tabs.Tab[] = [];
	const missing: number[] = [];
	for (const id of ids) {
		const tab = await chrome.tabs.get(id).catch(() => undefined);
		if (tab?.id === undefined) missing.push(id);
		else found.push(tab);
	}
	// The panel's own tab: panelTab() when it runs as a tab next to a page, getCurrent() for any tab it lives in
	// (also a plain sidepanel.html tab, whose url the tabs API may not show). The side panel itself is not a tab.
	const current = await chrome.tabs.getCurrent().catch(() => undefined);
	const own = new Set([panelTab(), current?.id].filter((v): v is number => v !== undefined));
	const skipped = found
		.filter((t) => own.has(requireTabId(t)) || isExtensionPage(t.url) || isExtensionPage(t.pendingUrl))
		.map(requireTabId);
	const targets = found.filter((t) => !skipped.includes(requireTabId(t)));
	const row = (t: chrome.tabs.Tab) => ({ id: t.id, windowId: t.windowId, title: t.title ?? "", url: t.url ?? "" });
	const notes: string[] = [];
	if (missing.length > 0) notes.push(`Not found (already closed?): ${missing.join(", ")}.`);
	if (skipped.length > 0) notes.push(`Skipped the sitegeist panel / extension pages: ${skipped.join(", ")}.`);
	if (targets.length === 0)
		return {
			content: [{ type: "text", text: `Nothing to ${action}. ${notes.join(" ")}`.trim() }],
			details: { missing, skipped },
		};
	if (action === "close") {
		await chrome.tabs.remove(targets.map(requireTabId));
		const closed = targets.map(row);
		return {
			content: [
				{
					type: "text",
					text: `Closed ${closed.length} tab${closed.length === 1 ? "" : "s"}. ${notes.join(" ")}`.trim(),
				},
			],
			details: { closed, missing, skipped },
		};
	}
	let windowId = windowArg;
	let rest = targets;
	if (newWindow) {
		const [first, ...others] = targets;
		if (first === undefined) throw new Error("no tab to move");
		const tabId = requireTabId(first);
		// focused:false keeps Tom where he is; a browser that rejects the option still gets its window.
		const win = await chrome.windows.create({ tabId, focused: false }).catch(() => chrome.windows.create({ tabId }));
		if (win?.id === undefined) throw new Error("the new window has no id");
		windowId = win.id;
		rest = others;
	} else if (windowId !== undefined) {
		await chrome.windows.get(windowId).catch(() => {
			throw new Error(`window ${windowId} not found (browser_tabs lists window ids)`);
		});
	}
	if (windowId === undefined) throw new Error("no target window");
	if (rest.length > 0) await chrome.tabs.move(rest.map(requireTabId), { windowId, index: -1 });
	return {
		content: [
			{
				type: "text",
				text: `Moved ${targets.length} tab${targets.length === 1 ? "" : "s"} to ${newWindow ? "new " : ""}window ${windowId}. ${notes.join(" ")}`.trim(),
			},
		],
		details: { windowId, moved: targets.map(requireTabId), missing, skipped },
	};
}

/** Scaled to `maxWidth` wide and to fit MODEL_IMAGE_MAX_SIDE high: a tall window must not exceed the model API limit. */
async function dataUrlToResized(dataUrl: string, maxWidth: number): Promise<ImageBlock> {
	const blob = await (await fetch(dataUrl)).blob();
	const bitmap = await createImageBitmap(blob);
	const { width, height } = fitSize(bitmap.width, bitmap.height, MODEL_IMAGE_MAX_SIDE, maxWidth);
	const canvas = new OffscreenCanvas(width, height);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.drawImage(bitmap, 0, 0, width, height);
	const out = await canvas.convertToBlob({ type: "image/png" });
	const buf = new Uint8Array(await out.arrayBuffer());
	let binary = "";
	for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
	return { type: "image", data: btoa(binary), mimeType: "image/png" };
}

async function screenshot(args: Json, windowId: number): Promise<BrowserToolResult> {
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	await bringToFront(tab, args);
	const now = await chrome.tabs.get(id);
	// A tab that just came to the front needs a frame painted first.
	if (now.active) await new Promise((r) => setTimeout(r, tab.active ? 50 : 350));
	let dataUrl: string;
	try {
		// Captures a tab that is not in front too (beside the panel, or background:true) without leaving it there.
		dataUrl = await captureTabPng(now);
	} catch (error) {
		// captureVisibleTab needs the window on screen; we no longer pull it forward ourselves.
		return text(
			`browser_screenshot: capture failed (${error instanceof Error ? error.message : String(error)}). The window is probably minimized or fully covered - retry with focus:true (brings the window forward, interrupts Tom) or use browser_page for the text.`,
		);
	}
	const image = await dataUrlToResized(
		dataUrl,
		Math.min(Math.max(num(args.maxWidth) ?? 1280, 200), MODEL_IMAGE_MAX_SIDE),
	);
	return {
		content: [{ type: "text", text: `Screenshot of tab ${id}: ${tab.title ?? ""} — ${tab.url ?? ""}` }, image],
		details: { tabId: id, url: tab.url, title: tab.title },
	};
}

type EvalWorld = "USER_SCRIPT" | "MAIN";

/**
 * Page scripts that depend on their own tab only (2026-12-15, Quant Coach 130c1fa3/049545e2; Tom: "none of my requests
 * have anything to do with this tab that isn't answering"). In Firefox / Zen all userScripts calls of the add-on
 * share one queue across every tab, so a write stuck on an unrelated content process blocks every page script. Before
 * each script the queue is asked a read (1 s). If it does not answer, the script goes to the target tab alone through
 * scripting.executeScript: page world when asked for and the page's CSP allows it, otherwise sval in the isolated world
 * (src/page-interpreter.ts; no eval, so no CSP can refuse it). userScripts is never called in that case, so a script
 * can never run twice. The queue is asked again on every call, so the normal path returns as soon as it clears.
 */
/** How the last page script ran, for the tool's result line. */
export let lastPageScriptPath: "userScripts" | "page world (scripting)" | "interpreter (scripting)" = "userScripts";

async function runUserScript(tabId: number, code: string, world: EvalWorld = "USER_SCRIPT"): Promise<unknown> {
	const noApi = !chrome.userScripts || typeof chrome.userScripts.execute !== "function";
	if (noApi || !(await userScriptQueueAnswers(1_000))) {
		return runWithoutUserScripts(tabId, code, world);
	}
	lastPageScriptPath = "userScripts";
	return runViaUserScripts(tabId, code, world);
}

/** The first result of an executeScript call, or its error as a thrown Error. */
function firstResult(results: unknown): unknown {
	const first: unknown = Array.isArray(results) ? results[0] : undefined;
	if (isJson(first) && first.error !== undefined && first.error !== null) throw new Error(pageErrorText(first.error));
	return isJson(first) ? first.result : undefined;
}

async function runWithoutUserScripts(tabId: number, code: string, world: EvalWorld): Promise<unknown> {
	const target = { tabId, allFrames: false };
	if (world === "MAIN") {
		try {
			const r = firstResult(
				await chrome.scripting.executeScript({
					target,
					world: "MAIN",
					injectImmediately: true,
					func: (c: string) => new Function(`return ${c}`)(),
					args: [code],
				}),
			);
			lastPageScriptPath = "page world (scripting)";
			return r;
		} catch (err) {
			// The page's CSP forbids eval there: run it in the interpreter (isolated world, page globals not visible).
			if (
				!/blocked by CSP|unsafe-eval|Content Security Policy/i.test(
					String(err instanceof Error ? err.message : err),
				)
			)
				throw err;
		}
	}
	const loaded = firstResult(
		await chrome.scripting.executeScript({
			target,
			injectImmediately: true,
			func: () => typeof (globalThis as { __sgInterpret?: unknown }).__sgInterpret === "function",
		}),
	);
	if (loaded !== true)
		await chrome.scripting.executeScript({ target, injectImmediately: true, files: ["page-interpreter.js"] });
	lastPageScriptPath = "interpreter (scripting)";
	return firstResult(
		await chrome.scripting.executeScript({
			target,
			injectImmediately: true,
			func: (c: string) => {
				const run = (globalThis as { __sgInterpret?: (code: string) => Promise<unknown> }).__sgInterpret;
				if (!run) throw new Error("sitegeist page interpreter did not load in this tab");
				return run(c);
			},
			args: [code],
		}),
	);
}

async function runViaUserScripts(tabId: number, code: string, world: EvalWorld): Promise<unknown> {
	// No userScripts.configureWorld here (2026-12-15, Quant Coach request b1dd0331). It was awaited before every script
	// with the default settings, so it changed nothing; and in Firefox / Zen it is a WRITE task in the add-on's one
	// userScripts queue that first broadcasts to every content process of the browser and waits for all of them. One
	// process that does not answer left that write pending forever, and every later userScripts.execute (all of
	// browser_eval / browser_page / browser_download) waited behind it until the browser was restarted. execute is a
	// read task and talks to its own tab only. Proven in real Zen: tests/firefox-extension.test.ts, "a content process
	// that does not answer".
	// chrome.userScripts.execute awaits a returned promise (same contract as scripting.executeScript).
	// MAIN world = the page's own JS context (page globals/APIs visible, e.g. YouTube's movie_player),
	// at the price of running under the page's CSP; the default USER_SCRIPT world is CSP-exempt but DOM-only.
	const injection: chrome.userScripts.UserScriptInjection = {
		js: [{ code }],
		target: { tabId, allFrames: false },
		world,
		...(world === "USER_SCRIPT" ? { worldId: USER_SCRIPT_WORLD } : {}),
		injectImmediately: true,
	};
	const results = await chrome.userScripts.execute(injection);
	const first: unknown = Array.isArray(results) ? results[0] : undefined;
	// Chrome reports a page error as a string; Firefox / Zen passes a thrown Error object through as `{}`, which
	// the old `typeof === "string"` check missed, so the error became `result: undefined` and browser_eval printed
	// a silent "null" (2026-11-07, Jennifer request 502b1bb0). Any error value is an error.
	if (isJson(first) && first.error !== undefined && first.error !== null) throw new Error(pageErrorText(first.error));
	return isJson(first) ? first.result : undefined;
}

/** Best message for a page-script error, whatever shape the browser handed back. */
function pageErrorText(error: unknown): string {
	if (typeof error === "string" && error) return error;
	if (isJson(error) && typeof error.message === "string" && error.message) return error.message;
	const json = JSON.stringify(error);
	return json && json !== "{}" ? json : "the page script threw an error and the browser passed on no message";
}

async function readPage(args: Json, windowId: number): Promise<BrowserToolResult> {
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	await bringToFront(tab, args);
	const mode = str(args.mode) ?? "text";
	const maxChars = Math.min(Math.max(num(args.maxChars) ?? 40_000, 1_000), 400_000);
	const code =
		mode === "html"
			? "document.documentElement.outerHTML"
			: mode === "links"
				? "Array.from(document.querySelectorAll('a[href]')).map(a => (a.textContent || '').trim().replace(/\\s+/g,' ').slice(0,120) + ' -> ' + a.href).join('\\n')"
				: "(document.body && document.body.innerText) || document.documentElement.innerText || ''";
	let full: string;
	let pdfNote = "";
	try {
		const raw = await runUserScript(id, code);
		full = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
	} catch (error) {
		// A PDF in the browser's own viewer cannot be scripted by any extension: read the file itself instead.
		const pdf = tab.url ? await fetchPdfText(tab.url).catch(() => undefined) : undefined;
		if (!pdf) throw error;
		full = pdf.text;
		pdfNote = `PDF read from its URL (the browser's PDF viewer cannot be scripted): ${pdf.pages} pages, ${pdf.bytes} bytes${mode === "text" ? "" : `; mode ${mode} is not available for a PDF, text shown`}\n\n`;
	}
	const truncated = full.length > maxChars;
	const body = truncated
		? `${full.slice(0, maxChars)}\n\n[truncated: ${full.length} chars total, showing ${maxChars}]`
		: full;
	return {
		content: [{ type: "text", text: `${tab.title ?? ""} — ${tab.url ?? ""}\n\n${pdfNote}${body}` }],
		details: {
			tabId: id,
			url: tab.url,
			title: tab.title,
			mode,
			chars: full.length,
			truncated,
			...(pdfNote ? { pdf: true } : {}),
		},
	};
}

/** Browser calls that can be stopped mid-flight (agent abort / relay timeout), keyed by relay call id. */
const activeCalls = new Map<string, () => Promise<void>>();

export async function cancelBrowserCall(id: string): Promise<void> {
	const cancel = activeCalls.get(id);
	activeCalls.delete(id);
	if (cancel) await cancel().catch(() => undefined);
}

/** Prefix of a wrapped script's error result. JSON output never starts with a NUL, so it cannot collide with a value. */
const PAGE_ERROR_TAG = "\u0000sitegeist-page-error:";

const withoutHash = (url: string | undefined): string => (url ?? "").replace(/#.*$/, "");

function wrapEval(code: string, skillLibrary: string, key: string): string {
	// Body of an async function; the result is JSON-serialised in-page so odd objects cannot break the bridge.
	// Cancellation: `setTimeout` is shadowed inside the wrapper so every pending wait can be cleared when the
	// agent aborts or the relay times out (a poll loop that outlives its tool call kept re-searching Gmail,
	// 2026-09-05); `sleep(ms)` rejects and `signal.aborted` flips for code that wants to notice.
	return `(async () => {
		const __c = { cancelled: false, timers: new Set() };
		(window.__sgEvalCancel = window.__sgEvalCancel || {})[${key}] = () => { __c.cancelled = true; for (const t of __c.timers) window.clearTimeout(t); __c.timers.clear(); };
		const setTimeout = (fn, ms, ...a) => { const t = window.setTimeout(fn, ms, ...a); __c.timers.add(t); return t; };
		const sleep = (ms) => new Promise((res, rej) => { if (__c.cancelled) return rej(new Error("cancelled")); const t = window.setTimeout(() => { __c.timers.delete(t); res(); }, ms); __c.timers.add(t); });
		const signal = { get aborted() { return __c.cancelled; } };
		// toBase64(x): base64 of a Blob, Response, ArrayBuffer, typed array or string, safe in both worlds. Hand-rolled
		// String.fromCharCode.apply(null, bytes.subarray(...)) fails in Firefox / Zen's isolated world (quantcoach
		// d7e22f99, 2026-11-30): subarray() reads .constructor of a page-compartment array and Firefox refuses.
		const toBase64 = async (x) => { const b = x instanceof Blob ? x : x instanceof Response ? await x.blob() : new Blob([x]); const u = String(await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error || new Error("FileReader failed")); fr.readAsDataURL(b); })); return u.slice(u.indexOf(",") + 1); };
		try {
			${skillLibrary}
			const __r = await (async () => { ${code}\n })();
			try { return JSON.stringify(__r === undefined ? null : __r); } catch (e) { return JSON.stringify(String(__r)); }
		} catch (__e) {
			// Return the error as a tagged string, not a throw: Firefox / Zen hands a thrown Error back as {} (message
			// lost) and Chrome drops a thrown string, so neither browser's error channel carries it reliably.
			let __m; try { __m = __e && typeof __e.message === "string" ? (__e.name || "Error") + ": " + __e.message : String(__e); } catch { __m = "page script error"; }
			// Firefox / Zen isolated world: say what usually causes it and how to avoid it (the bare error names no fix).
			if (/Permission denied to access property/.test(__m)) __m += " [Firefox blocked a page object inside the isolated world. Usual cause: typed-array methods (subarray, slice, map, String.fromCharCode.apply) on bytes from fetch. Use the built-in toBase64(blobOrBufferOrResponse), or new TextDecoder().decode(buf), or return the Response/Blob/ArrayBuffer itself; or pass world: 'main'.]";
			return ${JSON.stringify(PAGE_ERROR_TAG)} + __m;
		} finally { delete window.__sgEvalCancel[${key}]; }
	})()`;
}

async function skillLibraryFor(
	url: string | undefined,
	enabled: boolean,
): Promise<{ names: string[]; library: string }> {
	const skills = !enabled || !url ? [] : await getSitegeistStorage().skills.getSkillsForUrl(url);
	return { names: skills.map((sk) => sk.name), library: skills.map((sk) => sk.library).join("\n\n") };
}

/** Runs wrapped code in a tab with a hard timeout; on timeout the in-page cancel hook is fired. */
/**
 * What a stuck userScripts queue means and what clears it (see runUserScript). Reached when another caller's write
 * (a configureWorld from an older build or another part of the add-on) is still pending in the browser.
 */
const STUCK_QUEUE =
	"the browser's userScripts queue for this add-on does not answer (the page itself may be fine). Cause: a userScripts settings write is waiting for a content process of the browser that does not reply, and every page script waits behind it. Just call the tool again: the next call sees the queue does not answer and runs the script on its tab alone, around the queue (interpreter). Optional cleanup, without a restart: ask Tom to run the sitegeist unstick snippet in the Browser Console (main-pi has it: scripts/zen-unstick-userscripts.js in the sitegeist repo, Agent Wiki cors-proxy / sitegeist build log); it releases the silent process and names its tabs. It also clears when that process replies or its tab is closed. Do not suggest restarting the browser. Still working meanwhile: browser_screenshot, browser_tabs, browser_navigate, browser_cookies.";

/** True when the add-on's userScripts queue in the browser answers a read (getWorldConfigurations), within 1.5 s. */
async function userScriptQueueAnswers(waitMs = 1_500): Promise<boolean> {
	const api: object = chrome.userScripts;
	if (!("getWorldConfigurations" in api) || typeof api.getWorldConfigurations !== "function") return true;
	let read: unknown;
	try {
		read = api.getWorldConfigurations.call(chrome.userScripts);
	} catch {
		return true; // the call itself is refused: not the stuck-queue case
	}
	return Promise.race([
		Promise.resolve(read).then(
			() => true,
			() => true,
		),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), waitMs)),
	]);
}

async function runWithTimeout(
	tabId: number,
	wrapped: string,
	key: string,
	timeoutMs: number,
	world: EvalWorld,
): Promise<unknown> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	let queueStuck = false;
	try {
		const raw = await Promise.race([
			runUserScript(tabId, wrapped, world),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					// A script that went around the queue (scripting) did start: a plain timeout.
					const check = lastPageScriptPath === "userScripts" ? userScriptQueueAnswers() : Promise.resolve(true);
					void check.then((answers) => {
						queueStuck = !answers;
						reject(
							new Error(
								answers
									? `browser_eval timed out after ${timeoutMs} ms (the page script was stopped)`
									: `browser_eval got no answer in ${timeoutMs} ms, and the script never started: ${STUCK_QUEUE}`,
							),
						);
					});
				}, timeoutMs);
			}),
		]);
		if (typeof raw === "string" && raw.startsWith(PAGE_ERROR_TAG))
			throw new Error(raw.slice(PAGE_ERROR_TAG.length) || "page script error");
		return raw;
	} finally {
		clearTimeout(timer);
		// Bounded: when the page runs no scripts at all, the cancel would hang too and the reply would never go out
		// (the relay then reported a bare browser_call_timeout, 2026-11-02). With a stuck queue there is nothing to
		// cancel: the script never started, and the cancel would only queue behind the same write.
		if (timedOut && !queueStuck)
			await Promise.race([
				runUserScript(tabId, `window.__sgEvalCancel?.[${key}]?.(); 'cancelled'`, world).catch(() => undefined),
				new Promise<void>((r) => setTimeout(r, 2_000)),
			]);
	}
}

function evalWorld(args: Json): EvalWorld {
	return str(args.world)?.toLowerCase() === "main" ? "MAIN" : "USER_SCRIPT";
}

async function evalJs(args: Json, windowId: number, callId: string): Promise<BrowserToolResult> {
	const code = str(args.code);
	if (!code) return text("browser_eval: `code` is required");
	if (Array.isArray(args.urls) && args.urls.length > 0) return evalAcrossUrls(args, code, windowId, callId);
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	await bringToFront(tab, args);
	const timeoutMs = Math.min(Math.max(num(args.timeoutMs) ?? 30_000, 1_000), 170_000);
	const world = evalWorld(args);
	// Same as the Browser agent's browserjs(): matching site skills are injected ahead of the code.
	const skills = await skillLibraryFor(tab.url, args.skills !== false);
	const key = JSON.stringify(callId);
	const wrapped = wrapEval(code, skills.library, key);
	activeCalls.set(callId, () =>
		runUserScript(id, `window.__sgEvalCancel?.[${key}]?.(); 'cancelled'`, world).then(() => undefined),
	);
	try {
		const raw = await runWithTimeout(id, wrapped, key, timeoutMs, world);
		const out = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
		const limited = out.length > 60_000 ? `${out.slice(0, 60_000)}\n[truncated: ${out.length} chars]` : out;
		const after = await chrome.tabs.get(id).catch(() => undefined);
		const navigated = after?.url !== undefined && after.url !== tab.url;
		// Only the #fragment changed (an in-app route such as IBKR's #!#<id>): same document, nothing was lost
		// (2026-12-16, Cassian 2052ef5c). Reported as such, not as a navigation.
		const sameDocument = navigated && withoutHash(after?.url) === withoutHash(tab.url);
		const note = sameDocument
			? `\n[in-page route changed during the eval (same document) → ${after?.url ?? ""}]`
			: navigated && (raw === undefined || raw === null)
				? `\n[page navigated during the eval: ${tab.url ?? ""} → ${after.url}; the script's context was torn down so its result was lost — re-run against the new page, or pass \`urls\` to let the extension drive the navigation]`
				: navigated
					? `\n[page navigated during the eval → ${after.url}]`
					: "";
		const path = lastPageScriptPath;
		const via =
			path === "userScripts"
				? ""
				: `\n[ran via ${path} on this tab only: the add-on's userScripts queue in the browser does not answer${path === "interpreter (scripting)" ? "; interpreted JS is slower for heavy loops" + (world === "MAIN" ? ", and this page's CSP forbids eval in its own world, so page globals were not visible" : "") : ""}]`;
		return {
			content: [{ type: "text", text: limited + note + via }],
			details: {
				tabId: id,
				url: after?.url ?? tab.url,
				navigated: navigated && !sameDocument,
				world: world === "MAIN" ? "main" : "isolated",
				skillsInjected: skills.names,
				scriptPath: path,
			},
		};
	} finally {
		activeCalls.delete(callId);
	}
}

/** Raw-byte cap for browser_download: base64 must fit the relay's 32 MB websocket frame with room to spare. */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** In-page normaliser: whatever the agent's code returned → { mime, bytes, base64, name }. */
const DOWNLOAD_HELPER = `const __sgToTransfer = async (v, max) => {
	let blob, name;
	if (v instanceof Response) {
		if (!v.ok) throw new Error("browser_download: response " + v.status + " " + v.statusText);
		const cd = v.headers.get("content-disposition") || "";
		name = (/filename\\*=(?:UTF-8'')?([^;]+)/i.exec(cd)?.[1] || /filename="?([^";]+)"?/i.exec(cd)?.[1] || "").trim();
		if (name) { try { name = decodeURIComponent(name); } catch {} }
		blob = await v.blob();
	} else if (v instanceof Blob) blob = v;
	else if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) blob = new Blob([v]);
	else if (typeof v === "string") blob = v.startsWith("data:") ? await (await fetch(v)).blob() : new Blob([v], { type: "text/plain" });
	else if (v && typeof v === "object" && typeof v.base64 === "string") blob = await (await fetch("data:" + (v.mime || "application/octet-stream") + ";base64," + v.base64)).blob();
	else throw new Error("browser_download: code must return a Response, Blob, ArrayBuffer/typed array, data URL, {mime, base64} or text - got " + (v === null ? "null" : typeof v));
	if (blob.size > max) throw new Error("browser_download: " + blob.size + " bytes exceeds the " + max + " byte limit");
	// FileReader, not String.fromCharCode.apply(null, typedArray.subarray(...)): in Firefox / Zen's isolated world
	// that throws "Permission denied to access property constructor", so every isolated-world download failed
	// (2026-11-07, Jennifer request 502b1bb0). readAsDataURL is native base64 and works in both worlds.
	const dataUrl = String(await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error || new Error("FileReader failed")); fr.readAsDataURL(blob); }));
	return { mime: blob.type || "application/octet-stream", bytes: blob.size, base64: dataUrl.slice(dataUrl.indexOf(",") + 1), name: name || undefined };
};`;

/**
 * Browser → host file transfer (the mirror of browser_upload_file). Runs `code` in the page (or fetches
 * `url` with the page's cookies), converts the result to bytes in-page and ships them base64 to the
 * prime side, which writes the file. The base64 never enters the model's context.
 */
async function downloadFile(args: Json, windowId: number, callId: string): Promise<BrowserToolResult> {
	const url = str(args.url);
	const code = str(args.code);
	if (!url && !code) return text("browser_download: `url` or `code` is required");
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	await bringToFront(tab, args);
	const timeoutMs = Math.min(Math.max(num(args.timeoutMs) ?? 60_000, 1_000), 170_000);
	const world = evalWorld(args);
	const skills = await skillLibraryFor(tab.url, args.skills !== false);
	const key = JSON.stringify(callId);
	const producer =
		code ?? `const __resp = await fetch(${JSON.stringify(url)}, { credentials: "include" }); return __resp;`;
	const body = `${DOWNLOAD_HELPER}\nreturn await __sgToTransfer(await (async () => { ${producer}\n })(), ${MAX_DOWNLOAD_BYTES});`;
	const wrapped = wrapEval(body, skills.library, key);
	activeCalls.set(callId, () =>
		runUserScript(id, `window.__sgEvalCancel?.[${key}]?.(); 'cancelled'`, world).then(() => undefined),
	);
	try {
		const raw = await runWithTimeout(id, wrapped, key, timeoutMs, world);
		const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
		if (!isJson(parsed) || typeof parsed.base64 !== "string" || typeof parsed.bytes !== "number")
			return text(
				`browser_download: unexpected in-page result ${String(JSON.stringify(parsed) ?? parsed).slice(0, 200)} — the code must return a Response, Blob, ArrayBuffer/typed array, data URL, {mime, base64} or text`,
			);
		const filename = str(args.filename) ?? str(parsed.name);
		return {
			content: [
				{
					type: "text",
					text: `Downloaded ${parsed.bytes} bytes (${String(parsed.mime)}) from tab ${id}${filename ? ` as ${filename}` : ""}`,
				},
			],
			details: {
				tabId: id,
				url: tab.url,
				filename,
				mime: parsed.mime,
				bytes: parsed.bytes,
				dataBase64: parsed.base64,
				skillsInjected: skills.names,
			},
		};
	} finally {
		activeCalls.delete(callId);
	}
}

/**
 * One tool call, many pages: the extension navigates the tab to each URL in turn, waits for load + settle,
 * runs the code, and collects `{url, finalUrl, result|error}` per page. This is the loop the agent otherwise
 * has to fake with deferred navigations and one tool call per page (the YouTube mark-watched run, 2026-09-05).
 */
async function evalAcrossUrls(args: Json, code: string, windowId: number, callId: string): Promise<BrowserToolResult> {
	const urls = (args.urls as unknown[]).filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u));
	if (urls.length === 0) return text("browser_eval: `urls` must contain http(s) URLs");
	if (urls.length > 200) return text(`browser_eval: at most 200 urls per call (got ${urls.length}); split the batch`);
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	await bringToFront(tab, args);
	const perPageMs = Math.min(Math.max(num(args.timeoutMs) ?? 30_000, 1_000), 170_000);
	const settleMs = Math.min(Math.max(num(args.settleMs) ?? 1_500, 0), 30_000);
	const world = evalWorld(args);
	const state = { cancelled: false, key: "" };
	activeCalls.set(callId, async () => {
		state.cancelled = true;
		if (state.key)
			await runUserScript(id, `window.__sgEvalCancel?.[${state.key}]?.(); 'cancelled'`, world).catch(
				() => undefined,
			);
	});
	const results: Json[] = [];
	const injected = new Set<string>();
	try {
		for (const [i, url] of urls.entries()) {
			if (state.cancelled) {
				results.push({ url, error: "cancelled before this page" });
				continue;
			}
			const row: Json = { url };
			try {
				await chrome.tabs.update(id, { url });
				await waitForLoad(id, 30_000);
				if (settleMs) await new Promise((r) => setTimeout(r, settleMs));
				const loaded = await chrome.tabs.get(id);
				row.finalUrl = loaded.url ?? url;
				row.title = loaded.title ?? "";
				const skills = await skillLibraryFor(loaded.url, args.skills !== false);
				for (const n of skills.names) injected.add(n);
				state.key = JSON.stringify(`${callId}:${i}`);
				const raw = await runWithTimeout(
					id,
					wrapEval(code, skills.library, state.key),
					state.key,
					perPageMs,
					world,
				);
				row.result = typeof raw === "string" ? (JSON.parse(raw) as Json) : ((raw ?? null) as Json);
			} catch (err) {
				row.error = err instanceof Error ? err.message : String(err);
			}
			results.push(row);
		}
	} finally {
		activeCalls.delete(callId);
	}
	const errors = results.filter((r) => r.error !== undefined).length;
	const out = JSON.stringify(results);
	const limited =
		out.length > 120_000 ? `${out.slice(0, 120_000)}\n[truncated: ${out.length} chars — return less per page]` : out;
	return {
		content: [
			{
				type: "text",
				text: `${results.length} pages, ${errors} errors${state.cancelled ? " (cancelled)" : ""}\n${limited}`,
			},
		],
		details: {
			tabId: id,
			pages: results.length,
			errors,
			cancelled: state.cancelled,
			world: world === "MAIN" ? "main" : "isolated",
			skillsInjected: [...injected],
		},
	};
}

function waitForLoad(tabId: number, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		const done = (loaded: boolean) => {
			chrome.tabs.onUpdated.removeListener(listener);
			clearTimeout(timer);
			resolve(loaded);
		};
		const listener = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
			if (id === tabId && info.status === "complete") done(true);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		chrome.tabs.onUpdated.addListener(listener);
	});
}

async function navigate(args: Json, windowId: number): Promise<BrowserToolResult> {
	const url = str(args.url);
	if (!url || !/^https?:\/\//i.test(url)) return text("browser_navigate: `url` must be an http(s) URL");
	let tabId: number;
	if (args.newTab === true) {
		// From a panel tab, a new tab opens behind the split view (focus:true brings it forward) and becomes the page
		// the browser tools work on until Tom's next prompt.
		const active = isPanelTab() ? args.focus === true : args.background !== true;
		tabId = requireTabId(await chrome.tabs.create({ url, windowId: panelWindow() ?? windowId, active }));
		setAgentTab(tabId);
	} else {
		const tab = await resolveTab(num(args.tabId), windowId);
		tabId = requireTabId(tab);
		const keepInPlace = args.background === true || (await staysInPlace(tab, args));
		await chrome.tabs.update(tabId, { url, active: keepInPlace ? tab.active : true });
		if (args.background !== true && args.focus === true && tab.windowId !== undefined)
			await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
	}
	// New tabs: answer within 15 s with the tab id even if Chrome never reports "complete" (Amazon prerendered
	// pages), so the R730 call (60 s) never times out on a tab that opened fine (Jennifer aeb4dfe6, 2026-10-28).
	const loaded = await waitForLoad(tabId, args.newTab === true ? 15_000 : 30_000);
	if (loaded) await new Promise((r) => setTimeout(r, 300));
	const after = await chrome.tabs.get(tabId);
	return {
		content: [
			{
				type: "text",
				text: `${loaded ? "Loaded" : "Opened (still loading)"} tab ${tabId}: ${after.title ?? ""} — ${after.url ?? ""}`,
			},
		],
		details: { tabId, url: after.url, title: after.title, loaded },
	};
}

function netscapeLine(c: chrome.cookies.Cookie): string {
	const domain = c.domain.startsWith(".") ? c.domain : c.hostOnly ? c.domain : `.${c.domain}`;
	const includeSubdomains = domain.startsWith(".") ? "TRUE" : "FALSE";
	const expires = c.expirationDate ? String(Math.floor(c.expirationDate)) : "0";
	return [domain, includeSubdomains, c.path, c.secure ? "TRUE" : "FALSE", expires, c.name, c.value].join("\t");
}

async function exportCookies(args: Json): Promise<BrowserToolResult> {
	const domain = (str(args.domain) ?? "").trim().replace(/^\./, "").toLowerCase();
	if (!/^[a-z0-9.-]+$/.test(domain)) return text("browser_cookies: `domain` is required (e.g. youtube.com)");
	if (!chrome.cookies)
		return text(
			"browser_cookies: the extension has no `cookies` permission — reload the unpacked extension so the new manifest applies",
		);
	const cookies = await chrome.cookies.getAll({ domain });
	const lines = [
		"# Netscape HTTP Cookie File",
		`# exported by sitegeist-dev for ${domain} at ${new Date().toISOString()}`,
		...cookies.map(netscapeLine),
	];
	// The cookie text travels only in `details` (relay -> prime extension -> 0600 file); the visible
	// result is the count, so values never land in the conversation.
	return {
		content: [{ type: "text", text: `${cookies.length} cookies for ${domain}` }],
		details: { netscape: `${lines.join("\n")}\n`, count: cookies.length, domain },
	};
}

const UPLOAD_CHUNK = 3_000_000; // base64 chars per userScripts.execute call

/** Put a file (bytes shipped from the R730) into a page: <input type=file> via DataTransfer, or a synthetic drop. */
async function uploadFile(args: Json, windowId: number): Promise<BrowserToolResult> {
	const dataBase64 = str(args.dataBase64);
	if (!dataBase64) return text("browser_upload_file: no file data received");
	const fileName = (str(args.fileName) ?? "upload.bin").replace(/[^\w.() -]/g, "_");
	const mimeType = str(args.mimeType) ?? "application/octet-stream";
	const selector = str(args.selector);
	const dropSelector = str(args.dropSelector);
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	await bringToFront(tab, args);
	// Stage the base64 in the page in chunks (one giant code string is slow to inject), then assemble.
	await runUserScript(id, "window.__sgUploadChunks = []; 'ok'");
	for (let i = 0; i < dataBase64.length; i += UPLOAD_CHUNK) {
		await runUserScript(
			id,
			`window.__sgUploadChunks.push(${JSON.stringify(dataBase64.slice(i, i + UPLOAD_CHUNK))}); window.__sgUploadChunks.length`,
		);
	}
	const code = `(async () => {
		const b64 = (window.__sgUploadChunks || []).join(""); delete window.__sgUploadChunks;
		const bin = atob(b64); const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		const file = new File([bytes], ${JSON.stringify(fileName)}, { type: ${JSON.stringify(mimeType)} });
		const dt = new DataTransfer(); dt.items.add(file);
		const describe = (el) => el ? (el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (el.name ? "[name=" + el.name + "]" : "") + (el.getAttribute("aria-label") ? "[aria-label=" + el.getAttribute("aria-label") + "]" : "")) : null;
		let input = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : "null"};
		if (input && !(input instanceof HTMLInputElement && input.type === "file")) return JSON.stringify({ ok: false, error: "selector did not match an <input type=file>: " + describe(input) });
		if (!input) {
			const dialog = document.querySelector('[role="dialog"]');
			const scope = dialog || document;
			input = scope.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');
		}
		if (input) {
			input.files = dt.files;
			input.dispatchEvent(new Event("input", { bubbles: true }));
			input.dispatchEvent(new Event("change", { bubbles: true }));
			return JSON.stringify({ ok: true, method: "input", target: describe(input), bytes: file.size });
		}
		const target = ${dropSelector ? `document.querySelector(${JSON.stringify(dropSelector)})` : "(document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body)"};
		if (!target) return JSON.stringify({ ok: false, error: "no file input found and drop target selector matched nothing" });
		for (const type of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
		return JSON.stringify({ ok: true, method: "drop", target: describe(target), bytes: file.size });
	})()`;
	const raw = await runUserScript(id, code);
	let parsed: unknown;
	try {
		parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
	} catch {
		parsed = { ok: false, error: `unexpected page result: ${String(raw).slice(0, 200)}` };
	}
	if (!isJson(parsed)) return text("browser_upload_file: unexpected page result");
	if (parsed.ok !== true) return text(`browser_upload_file failed: ${str(parsed.error) ?? "unknown error"}`);
	return {
		content: [
			{
				type: "text",
				text: `Attached ${fileName} (${String(parsed.bytes)} bytes, ${mimeType}) in tab ${id} via ${String(parsed.method)} → ${String(parsed.target)}. Verify the page picked it up (e.g. attachment chip visible) before relying on it.`,
			},
		],
		details: { tabId: id, url: tab.url, method: parsed.method, target: parsed.target, bytes: parsed.bytes },
	};
}

/** Sitegeist's own element picker (overlay in the tab; Tom clicks; abort after timeoutMs). */
async function pickElement(args: Json, windowId: number, callId: string): Promise<BrowserToolResult> {
	const tab = await resolveTab(num(args.tabId), windowId);
	const id = requireTabId(tab);
	// Tom has to see the page to click in it: bring it to the front of its window (unless it is already on screen
	// beside the panel tab) and the window in front, otherwise the overlay waits on a page Tom is not looking at.
	// From a panel tab that hides the chat, so the panel tab comes back once Tom has picked.
	const shown = tab.active || (await isBesidePanel(tab));
	const backToPanel = isPanelTab() && !shown ? panelTab() : undefined;
	if (!shown) await chrome.tabs.update(id, { active: true });
	if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
	const controller = new AbortController();
	const timeoutMs = Math.min(Math.max(num(args.timeoutMs) ?? 120_000, 5_000), 175_000);
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const where = `tab ${id} "${tab.title ?? ""}" ${tab.url ?? ""}`;
	try {
		const picker = new AskUserWhichElementTool();
		picker.tabId = id;
		const result = await picker.execute("prime", { message: str(args.message) }, controller.signal);
		return {
			content: [{ type: "text", text: `Tom picked an element on ${where}:\n` }, ...result.content],
			details: { tabId: id, url: tab.url, element: result.details },
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (controller.signal.aborted) {
			return text(
				`browser_pick_element: no element was picked within ${Math.round(timeoutMs / 1000)} s (picker overlay was shown on ${where}; ask Tom whether he saw the banner, or retry with the right tabId).`,
			);
		}
		return text(`browser_pick_element failed on ${where}: ${message}`);
	} finally {
		clearTimeout(timer);
		activeCalls.delete(callId);
		if (backToPanel !== undefined) await chrome.tabs.update(backToPanel, { active: true }).catch(() => undefined);
	}
}

/** The Browser agent's own skill tool (create/update/list/get/delete site skills; the store syncs to the R730). */
async function manageSkill(args: Json): Promise<BrowserToolResult> {
	// skillTool validates/uses the fields it knows; the schema is mirrored on the prime side.
	const result = await skillTool.execute("prime", args as Parameters<typeof skillTool.execute>[1]);
	return { content: result.content, details: result.details };
}

/** Custom instructions = the user-editable part of sitegeist's system prompt (Settings → Instructions); synced. */
async function manageInstructions(args: Json): Promise<BrowserToolResult> {
	const settings = getSitegeistStorage().settings;
	const current = ((await settings.get<string>(CUSTOM_INSTRUCTIONS_SETTING)) ?? "").trim();
	if (args.command === "get")
		return {
			content: [{ type: "text", text: current || "(no custom instructions set)" }],
			details: { text: current },
		};
	if (args.command === "set") {
		const next = (str(args.text) ?? "").trim();
		if (next === current) return text("Custom instructions unchanged.");
		await settings.set(CUSTOM_INSTRUCTIONS_SETTING, next);
		const updatedAt = new Date().toISOString();
		await settings.set(CUSTOM_INSTRUCTIONS_UPDATED_SETTING, updatedAt);
		await pushInstructions(next, updatedAt);
		return {
			content: [
				{
					type: "text",
					text: `Custom instructions saved (${next.length} chars) and synced; the Browser agent sees them on its next new or reopened session.`,
				},
			],
			details: { chars: next.length, updatedAt },
		};
	}
	return text("browser_instructions: command must be get or set");
}

/**
 * Every call answers before the relay gives up on it. Without this the agent got the relay's bare
 * "browser_call_timeout" (49 times since September) and no idea whether the panel, the tab or the page was at fault.
 * Caps: page-script tools get their own timeoutMs plus 3 s; navigation waits for the load (55 s); the rest are quick.
 * No cap for browser_eval across `urls` (it reports per page and the R730 side sizes the relay timeout for the batch).
 */
function callCapMs(tool: string, args: Json): number | undefined {
	const own = num(args.timeoutMs);
	switch (tool) {
		case "browser_eval":
			return Array.isArray(args.urls) && args.urls.length > 0 ? undefined : (own ?? 30_000) + 3_000;
		case "browser_page":
		case "browser_pick_element":
			return (own ?? 30_000) + 3_000;
		case "browser_download":
		case "browser_upload_file":
			return (own ?? 60_000) + 3_000;
		case "browser_navigate":
			return 55_000;
		case "browser_screenshot":
			return 15_000;
		default:
			return 10_000;
	}
}

const PAGE_SCRIPT_TOOLS = new Set([
	"browser_page",
	"browser_eval",
	"browser_download",
	"browser_upload_file",
	"browser_pick_element",
]);

export async function handleBrowserCallBounded(
	tool: string,
	args: Json,
	windowId: number,
	callId: string,
): Promise<BrowserToolResult> {
	const cap = callCapMs(tool, args);
	if (cap === undefined) return handleBrowserCall(tool, args, windowId, callId);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			handleBrowserCall(tool, args, windowId, callId).catch((error: unknown) => {
				// "An unexpected error occurred" alone told the agent nothing (Quant Coach b1dd0331): say where it
				// came from and where the real exception is.
				if (error instanceof Error && error.message === GENERIC_BROWSER_ERROR)
					throw new Error(`${tool} failed inside the browser (sitegeist panel): ${errorText(error)}`);
				throw error;
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(async () => {
					void cancelBrowserCall(callId);
					const where = await describeTab(num(args.tabId));
					const pageScript = PAGE_SCRIPT_TOOLS.has(tool);
					const hint = !pageScript
						? " The browser did not finish the request in that time."
						: (await userScriptQueueAnswers())
							? " The page ran no script in that time: the tab may be asleep or unloaded, still loading, or extensions may be blocked on this site. browser_screenshot needs no page script; browser_navigate to the tab's URL reloads it; or ask Tom to click the tab once."
							: ` No script started: ${STUCK_QUEUE}`;
					reject(
						new Error(
							`${tool} did not finish in ${Math.round(cap / 1000)} s inside the browser (${where}).${hint}`,
						),
					);
				}, cap);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function handleBrowserCall(
	tool: string,
	args: Json,
	windowId: number,
	callId: string,
): Promise<BrowserToolResult> {
	switch (tool) {
		case "browser_tabs":
			return listTabs(args);
		case "sitegeist_speak":
			return speakDiagnostic(args);
		case "browser_tab_action":
			return tabAction(args);
		case "browser_screenshot":
			return screenshot(args, windowId);
		case "browser_page":
			return readPage(args, windowId);
		case "browser_eval":
			return evalJs(args, windowId, callId);
		case "browser_navigate":
			return navigate(args, windowId);
		case "browser_cookies":
			return exportCookies(args);
		case "browser_upload_file":
			return uploadFile(args, windowId);
		case "browser_download":
			return downloadFile(args, windowId, callId);
		case "browser_pick_element":
			return pickElement(args, windowId, callId);
		case "browser_skill":
			return manageSkill(args);
		case "browser_instructions":
			return manageInstructions(args);
		default:
			return text(`unknown browser tool: ${tool}`);
	}
}
