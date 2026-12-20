/**
 * A pi-agent-core `Agent` whose brain lives on the R730: prompts go to a prime-agent (main-pi body)
 * bridge session through the relay, the bridge's event log is streamed back and replayed into the
 * same state machine the local agent uses, so pi-web-ui renders it unchanged. Browser tool calls
 * from prime arrive over the same socket and are executed here with the extension's powers.
 */

import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type ThinkingLevel,
} from "@mariozechner/pi-agent-core";
import type { ImageContent, Model, TextContent } from "@mariozechner/pi-ai";
import type { Attachment, UserMessageWithAttachments } from "@mariozechner/pi-web-ui";
import { formatBytes, isLostRawFile, isRawFile, withoutBlob } from "../attachments/raw-files.js";
import type { AutoResumeMessage } from "../messages/AutoResumeMessage.js";
import type { DuoModeMessage } from "../messages/DuoModeMessage.js";
import {
	type CompactionMarkerMessage,
	type EarlierMessagesRow,
	LOAD_EARLIER_EVENT,
	type LoadEarlierDetail,
} from "../messages/EarlierMessages.js";
import { fitImageForModel, type ImageFit } from "../utils/model-image.js";
import { buildAttachmentsSection, compactAttachmentsText, hasAttachmentsBlock } from "./attachments-text.js";
import { bridgeNoticeToast, isBridgeNotice } from "./bridge-notice.js";
import { cancelBrowserCall, handleBrowserCallBounded } from "./browser-tools.js";
import {
	DUO_MODEL_ID,
	DUO_START_MODEL_ID,
	harnessFromSessionId,
	MAIN_AGENT_ID,
	PRIME_PROVIDER,
	type PrimeHarness,
} from "./constants.js";
import { shouldAutoLoadEarlier } from "./earlier-auto.js";
import { contentKey } from "./image-refs.js";
import {
	isJson,
	type Json,
	type PrimeAttachment,
	type PrimeQueuedItem,
	PrimeSocket,
	primeCreateSession,
	primeDequeue,
	primeEarlier,
	primeHoldQueued,
	primeHydrate,
	primeModels,
	primePrompt,
	primeQueue,
	primeRetract,
	primeRewind,
	primeRpc,
	primeSendQueuedNow,
	primeTurn,
	primeUploadFile,
	primeUploadRaw,
} from "./prime-client.js";
import { runningTools } from "./running-tools.js";
import {
	describeSendError,
	isQueued,
	isUnsent,
	type SendState,
	sendStateOf,
	takeNextSendMode,
	withSendState,
} from "./send-state.js";
import { setTakeBackState } from "./take-back.js";
import { ensurePrimeToolRenderers } from "./tool-renderer.js";
import { AUTO_RESUME_MARK, autoResumeTime, turnStatus } from "./turn-status.js";

export {
	agentIdFromSessionId,
	harnessFromSessionId,
	isPrimeSessionId,
	MAIN_AGENT_ID,
	PRIME_PROVIDER,
	PRIME_SESSION_PREFIX,
} from "./constants.js";

export type PrimeStatus = "idle" | "creating" | "connecting" | "open" | "closed" | "error";

const LLM_ROLES = new Set(["user", "assistant", "toolResult"]);
/** Kept alongside the bridge history: artifact messages let pi-web-ui rebuild the artifacts panel on reload. */
const isArtifactMessage = (m: AgentMessage): boolean => m.role === "artifact";
const AGENT_EVENT_TYPES = new Set([
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

function isModel(v: unknown): v is Model<any> {
	return isJson(v) && typeof v.id === "string" && typeof v.provider === "string" && isJson(v.cost);
}

/** Header/selector view of the remote model: real id, provider replaced so no browser key is required. */
export function primeModelView(model: Model<any>): Model<any> {
	return { ...model, provider: PRIME_PROVIDER, name: model.name || model.id } as Model<any>;
}

const isAgentMessage = (v: unknown): v is AgentMessage => isJson(v) && typeof v.role === "string";
/**
 * The duo extension's run note (custom message `duo-role`, details.role fable|opus) as a duo-mode line; undefined
 * for anything else. pi chats only: prime has no duo.
 */
export function duoModeOf(m: unknown): DuoModeMessage | undefined {
	if (!isJson(m) || m.role !== "custom" || m.customType !== "duo-role") return undefined;
	const d = isJson(m.details) ? m.details : {};
	const mode = d.role === "fable" ? "planning" : d.role === "opus" ? "implementation" : undefined;
	if (!mode) return undefined;
	return { role: "duo-mode", mode, timestamp: typeof m.timestamp === "number" ? m.timestamp : Date.now() };
}
/** The last duo mode shown in this list, to show a line only when the mode changes. */
const lastDuoMode = (list: readonly AgentMessage[]): DuoModeMessage["mode"] | undefined => {
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i];
		if (m?.role === "duo-mode") return m.mode;
	}
	return undefined;
};
/** The relay's resume prompt (a user message that is not from Tom) as one muted line; undefined for anything else. */
export function autoResumeOf(m: unknown): AutoResumeMessage | undefined {
	if (!isJson(m) || m.role !== "user") return undefined;
	const c = m.content;
	const text =
		typeof c === "string"
			? c
			: Array.isArray(c)
				? c
						.filter((p): p is Json => isJson(p) && p.type === "text" && typeof p.text === "string")
						.map((p) => String(p.text))
						.join("\n")
				: "";
	if (!text.trimStart().startsWith(AUTO_RESUME_MARK)) return undefined;
	const at = autoResumeTime(text);
	return {
		role: "auto-resume",
		text,
		...(at ? { cutAt: at } : {}),
		timestamp: typeof m.timestamp === "number" ? m.timestamp : Date.now(),
	};
}
const toAgentMessages = (list: unknown[]): AgentMessage[] => {
	const out: AgentMessage[] = [];
	for (const m of list) {
		const resumed = autoResumeOf(m);
		if (resumed) {
			out.push(resumed);
			continue;
		}
		const duo = duoModeOf(m);
		if (duo) {
			if (lastDuoMode(out) !== duo.mode) out.push(duo);
		} else if (isAgentMessage(m) && LLM_ROLES.has(m.role)) out.push(m);
	}
	return stripBrowserContext(out);
};

/** A page of earlier messages for the list: the bridge's compaction markers become dividers, the rest as the history. */
function earlierToAgentMessages(list: Json[]): AgentMessage[] {
	const out: AgentMessage[] = [];
	let run: Json[] = [];
	for (const m of list) {
		if (m.role !== "compactionMarker") {
			run.push(m);
			continue;
		}
		out.push(...toAgentMessages(run));
		run = [];
		const marker: CompactionMarkerMessage = {
			role: "compaction-marker",
			current: false,
			timestamp: typeof m.timestamp === "number" ? m.timestamp : 0,
		};
		out.push(marker);
	}
	out.push(...toAgentMessages(run));
	return out;
}

/** Messages before the agent's current context loaded so far (EarlierMessages.ts). Positions are the R730's. */
interface EarlierState {
	/** Where the agent's current context starts; a new compaction moves it and the loaded pages are dropped. */
	contextStart: number;
	/** Position of the oldest loaded message: the next page ends here. 0: everything is loaded. */
	cursor: number;
	total: number;
	/** How many of the R730's messages are loaded (dividers not counted). */
	loadedCount: number;
	loaded: AgentMessage[];
	loading: boolean;
	error?: string;
}
const EARLIER_PAGE = 100;
const nextIdle = (): Promise<void> =>
	new Promise((resolve) => {
		if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 500 });
		else setTimeout(resolve, 150);
	});
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The side panel prepends "[sitegeist browser context] … [/sitegeist browser context]" to what Tom typed so
// prime knows the tab/tools; that is for the model, not for the transcript or the session title.
const CONTEXT_RE = /^\[sitegeist browser context\][\s\S]*?(?:\[\/sitegeist browser context\]|\n\n)\s*/;
// Files attached in the panel are shipped to the agent's host and listed for the model as
// "[sitegeist attachments] … [/sitegeist attachments]" (paths + handling notes, attachments-text.ts). The
// transcript shows the attachment tiles instead (or a one-line "Attached: …" once the tiles are gone, e.g.
// after a reload).
const attachmentsOf = (m: AgentMessage): Attachment[] | undefined => {
	const list = (m as { attachments?: unknown }).attachments;
	return Array.isArray(list) && list.length > 0 ? (list as Attachment[]) : undefined;
};
function displayText(text: string, hasTiles: boolean): string {
	return compactAttachmentsText(text.replace(CONTEXT_RE, ""), hasTiles).trim();
}
const needsDisplayFix = (text: string): boolean => CONTEXT_RE.test(text) || hasAttachmentsBlock(text);
/** Returns the messages with the browser-context preamble and attachments block removed from user text (no-op for other roles). */
export function stripBrowserContext(messages: AgentMessage[]): AgentMessage[] {
	return messages.map((m) => {
		if (m.role !== "user") return m;
		const hasTiles = attachmentsOf(m) !== undefined;
		const content = m.content;
		if (typeof content === "string")
			return needsDisplayFix(content) ? { ...m, content: displayText(content, hasTiles) } : m;
		let changed = false;
		const next = content.map((c) => {
			if (c.type !== "text" || !needsDisplayFix(c.text)) return c;
			changed = true;
			return { ...c, text: displayText(c.text, hasTiles) };
		});
		return changed ? { ...m, content: next } : m;
	});
}

function sameMessage(a: AgentMessage, b: AgentMessage): boolean {
	if (a.role !== b.role) return false;
	const ta = (a as { timestamp?: unknown }).timestamp;
	const tb = (b as { timestamp?: unknown }).timestamp;
	if (ta !== undefined && tb !== undefined && ta !== tb) return false;
	const ca = (a as { content?: unknown }).content;
	const cb = (b as { content?: unknown }).content;
	return contentKey(ca) === contentKey(cb);
}

/** The typed text of a user message (string content, or its text blocks joined). */
function userText(m: AgentMessage): string {
	const content: unknown = (m as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c: unknown) => (isJson(c) && c.type === "text" && typeof c.text === "string" ? c.text : ""))
		.filter((t) => t.length > 0)
		.join("\n\n");
}

/**
 * What a send needs to go out (again): the parts Tom typed, and, once built, the exact prompt. Kept in memory per
 * send id; after a panel reload it is rebuilt from the message itself (attachments are then shipped again, which
 * only costs a second copy of the file on the host - never a second prompt, the relay dedupes by id).
 */
interface SendPayload {
	text: string;
	imageBlocks: ImageContent[];
	attachments: Attachment[];
	context?: string;
	outbound?: string;
	modelImages?: Json[];
}

/**
 * `messages` with `message` added at the end, but above the queued bubbles: a queued message has not run yet, so it
 * stays the last thing in the chat until the R730 delivers it (when the current turn ends).
 */
function beforeQueued(messages: AgentMessage[], message: AgentMessage): AgentMessage[] {
	let cut = messages.length;
	while (cut > 0) {
		const prev = messages[cut - 1];
		if (!prev || !isQueued(prev)) break;
		cut--;
	}
	return [...messages.slice(0, cut), message, ...messages.slice(cut)];
}

function payloadFromMessage(m: AgentMessage): SendPayload {
	const content: unknown = (m as { content?: unknown }).content;
	const imageBlocks: ImageContent[] = Array.isArray(content)
		? content.filter(
				(c: unknown): c is ImageContent =>
					isJson(c) && c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string",
			)
		: [];
	return { text: userText(m), imageBlocks, attachments: attachmentsOf(m) ?? [] };
}

export class PrimeRemoteAgent extends Agent {
	readonly agentId: string;
	/** Where this chat runs: from its id, or for a new chat what the panel chose (pi when the agent offers it). */
	readonly harness: PrimeHarness;
	readonly agentLabel: string;
	primeSessionId: string | undefined;
	status: PrimeStatus = "idle";
	statusDetail = "";
	/** The real remote model (provider intact) — `state.model` is the display view. */
	remoteModel: Model<any> | undefined;
	/** Shown to Tom when a model/thinking choice could not be applied (sidepanel wires this to a toast). */
	onNotice: ((message: string) => void) | undefined;
	/**
	 * Model / thinking level chosen before the bridge session existed. The session is created on the first
	 * send with the bridge's default (claude-sonnet-5-5 / high since 2026-10-03), so these are applied right
	 * after it is created and before the first prompt (Tom, 2026-10-10: picked opus-5-5 + XHigh, ran on
	 * sonnet-5-5 / high, the label silently flipped).
	 */
	private chosenModel: Model<any> | undefined;
	private chosenThinking: ThinkingLevel | undefined;
	/** The harness's own session id (UUID) and jsonl path on the R730, as session-finder / Telegram show them. */
	nativeSessionId: string | undefined;
	nativeSessionFile: string | undefined;
	onStatusChange: ((status: PrimeStatus) => void) | undefined;
	/** Files the agent queued with telegram_attach; the side panel turns them into artifacts. */
	onAttachments: ((items: PrimeAttachment[]) => Promise<void>) | undefined;
	/** After attach(): the side panel compares the R730's stored artifacts with the panel and restores what is missing. */
	onArtifactsReconcile: (() => Promise<void>) | undefined;
	/** The R730 session for a new chat exists now (its first message is already in `messages`). */
	onSessionCreated: ((sessionId: string) => void) | undefined;

	private readonly remote: AgentState;
	private readonly remoteListeners = new Set<(e: AgentEvent) => void>();
	private socket: PrimeSocket | undefined;
	/** Sent messages whose bridge echo has not arrived yet, in send order; the echo replaces the panel's bubble. */
	private pendingEchoes: AgentMessage[] = [];
	/** Per send id: what goes out, kept until the R730 has accepted it (2026-10-18: retries, no duplicates). */
	private readonly sendPayloads = new Map<string, SendPayload>();
	private readonly delivering = new Set<string>();
	/** When the chat's history was last loaded from the bridge; a send accepted before that is already in it. */
	private hydratedAt = 0;
	private earlier: EarlierState | undefined;
	/** The EarlierState the background fill is working on (one fill at a time). */
	private fillFor: EarlierState | undefined;
	private readonly onLoadEarlier = (e: Event): void => {
		if (!(e instanceof CustomEvent)) return;
		const detail: unknown = e.detail;
		if (!isJson(detail) || detail.sessionId !== this.primeSessionId || !(detail.row instanceof HTMLElement)) return;
		void this.loadEarlier(detail.row);
	};
	private attachRetryTimer: ReturnType<typeof setTimeout> | undefined;
	private attachAttempt = 0;
	/** A brand-new chat has no socket to announce "back online": its failed first send retries on a timer. */
	private newChatRetryTimer: ReturnType<typeof setTimeout> | undefined;
	private newChatAttempt = 0;
	private readonly onBrowserOnline = (): void => {
		if (!this.socket) void this.retryUnsent();
	};
	private readonly windowId: number;
	private readonly tabContext: () => Promise<string>;
	private createInFlight: Promise<string> | undefined;

	constructor(opts: {
		/** Relay agent id: "prime" (main-pi) or a worker id such as "quantcoach". */
		agentId?: string;
		/** For a new chat (no sessionId): the harness to create it on. Ignored when sessionId is given (the id says it). */
		harness?: PrimeHarness;
		agentLabel?: string;
		sessionId?: string;
		model: Model<any>;
		thinkingLevel: ThinkingLevel;
		messages?: AgentMessage[];
		windowId: number;
		/** Short description of the active tab, prefixed to each prompt so prime knows where Tom is. */
		tabContext: () => Promise<string>;
		/** Apply `model` to the new bridge session even if Tom does not pick one (the interactive default, for any agent). */
		applyInitialModel?: boolean;
	}) {
		super({
			initialState: {
				systemPrompt: "",
				model: opts.model,
				thinkingLevel: opts.thinkingLevel,
				messages: [],
				tools: [],
			},
			streamFn: () => {
				throw new Error("PrimeRemoteAgent never streams locally");
			},
		});
		this.agentId = opts.agentId ?? MAIN_AGENT_ID;
		this.agentLabel = opts.agentLabel ?? (this.agentId === MAIN_AGENT_ID ? "prime-agent" : this.agentId);
		this.primeSessionId = opts.sessionId;
		this.harness = opts.sessionId ? harnessFromSessionId(opts.sessionId) : (opts.harness ?? "prime");
		this.windowId = opts.windowId;
		this.tabContext = opts.tabContext;
		this.remoteModel = opts.model;
		if (opts.applyInitialModel && !opts.sessionId) this.chosenModel = opts.model;
		this.remote = {
			systemPrompt: "",
			model: primeModelView(opts.model),
			thinkingLevel: opts.thinkingLevel,
			tools: [],
			messages: (opts.messages ?? []).filter(
				(m) => LLM_ROLES.has(m.role) || isArtifactMessage(m) || m.role === "duo-mode" || m.role === "auto-resume",
			),
			isStreaming: false,
			streamMessage: null,
			pendingToolCalls: new Set(),
		};
		// R730 tool calls render compactly (tool-renderer.ts); the renderer is registered per tool name as names appear.
		ensurePrimeToolRenderers(this.remote.messages);
		// AgentInterface only wires its own streamFn/getApiKey when these are missing.
		this.getApiKey = async () => "remote";
		window.addEventListener("online", this.onBrowserOnline);
		window.addEventListener(LOAD_EARLIER_EVENT, this.onLoadEarlier);
	}

	override get state(): AgentState {
		return this.remote;
	}

	override subscribe(fn: (e: AgentEvent) => void): () => void {
		this.remoteListeners.add(fn);
		return () => this.remoteListeners.delete(fn);
	}

	private emitRemote(e: AgentEvent): void {
		this.publishTakeBack();
		for (const listener of this.remoteListeners) {
			try {
				listener(e);
			} catch (err) {
				console.error("[prime] listener failed", err);
			}
		}
	}

	/** Which message "Take back" applies to after it was read: the last user message the agent has. */
	private publishTakeBack(): void {
		let last: AgentMessage | undefined;
		for (let i = this.remote.messages.length - 1; i >= 0 && !last; i--) {
			const m = this.remote.messages[i];
			if (m && (m.role === "user" || m.role === "user-with-attachments") && !sendStateOf(m)) last = m;
		}
		setTakeBackState({
			enabled: this.primeSessionId !== undefined, // pi and prime both fork (probed on both, 2026-12-20)
			streaming: this.remote.isStreaming,
			last,
		});
	}

	private setStatus(status: PrimeStatus, detail = ""): void {
		this.status = status;
		this.statusDetail = detail;
		this.onStatusChange?.(status);
	}

	// ---- lifecycle ------------------------------------------------------------------------------

	/**
	 * Resume an existing bridge session: fresh history from the bridge, then live events. Offline, it keeps trying
	 * (5 s, 10 s, 20 s, 40 s...) instead of leaving a dead chat behind (2026-10-18).
	 */
	async attach(): Promise<void> {
		if (!this.primeSessionId) return;
		this.setStatus("connecting", this.attachAttempt > 0 ? `attempt ${this.attachAttempt + 1}` : "");
		try {
			const h = await primeHydrate(this.agentId, this.primeSessionId);
			this.hydratedAt = Date.now();
			this.attachAttempt = 0;
			this.applyRemoteState(h.state);
			const artifacts = this.remote.messages.filter(isArtifactMessage);
			// Messages the R730 never confirmed (saved as failed, or in flight when the panel closed) stay at the end
			// as failed; retrying is safe because the relay ignores a repeat of a send that did land.
			const unsent = this.remote.messages.filter(isUnsent).map((m) => {
				const s = sendStateOf(m);
				return s ? withSendState(m, { ...s, state: "failed" }) : m;
			});
			this.pendingEchoes = [];
			const history = toAgentMessages(h.messages);
			this.remote.messages = [...history, ...artifacts, ...unsent, ...this.reconcileQueued(h.queue, history)];
			this.takeEarlier(h.earlier);
			ensurePrimeToolRenderers(history);
			runningTools.seed(this.runKey(), h.runs);
			turnStatus.seed(this.runKey(), h.turn, this.remote.isStreaming);
			// A command still running after a reload counts as pending, so it is drawn as running, not as finished.
			this.remote.pendingToolCalls = new Set(runningTools.list().map((r) => r.toolCallId));
			this.openSocket(h.offset);
			this.emitRemote({ type: "agent_end", messages: [] });
			void this.onArtifactsReconcile?.().catch((err) => console.warn("[prime] artifact reconcile failed", err));
		} catch (err) {
			const delay = Math.min(40_000, 5_000 * 2 ** Math.min(this.attachAttempt++, 3));
			this.setStatus("error", `${describeSendError(err)}; retrying in ${Math.round(delay / 1000)} s`);
			if (!this.attachRetryTimer)
				this.attachRetryTimer = setTimeout(() => {
					this.attachRetryTimer = undefined;
					void this.attach().catch(() => undefined);
				}, delay);
			throw err;
		}
	}

	// ---- earlier messages (before the agent's last compaction; EarlierMessages.ts) ------------------------------

	/** After a hydrate: keep the loaded pages while the context starts at the same place, else start again. */
	private takeEarlier(e: { before: number; total: number } | undefined): void {
		if (!e || e.total <= 0 || e.before <= 0) this.earlier = undefined;
		else if (!this.earlier || this.earlier.contextStart !== e.before)
			this.earlier = {
				contextStart: e.before,
				cursor: e.before,
				total: e.total,
				loadedCount: 0,
				loaded: [],
				loading: false,
			};
		this.applyEarlierHead();
		this.fillEarlier();
	}

	/**
	 * Put the earlier pages in by themselves, one after another, while the chat is open (EARLIER_AUTO_MAX). A failed
	 * page is tried again after 5, 10, 20 and 40 s; then the row waits for a click (or the next hydrate).
	 */
	private fillEarlier(): void {
		const e = this.earlier;
		if (!e || this.fillFor === e || !shouldAutoLoadEarlier(e)) return;
		this.fillFor = e;
		void (async () => {
			let failures = 0;
			while (this.earlier === e && shouldAutoLoadEarlier(e)) {
				await nextIdle();
				if (this.earlier !== e) break;
				if (e.loading) {
					await wait(200);
					continue;
				}
				await this.loadEarlier();
				if (this.earlier !== e) break;
				if (!e.error) {
					failures = 0;
					continue;
				}
				if (failures >= 4) break;
				await wait(5000 * 2 ** failures++);
			}
		})().finally(() => {
			if (this.fillFor === e) this.fillFor = undefined;
		});
	}

	/** The rows above the agent's current context: the "Show earlier" row, the loaded pages, the divider. */
	private earlierHead(): AgentMessage[] {
		const e = this.earlier;
		const sessionId = this.primeSessionId;
		if (!e || !sessionId) return [];
		const head: AgentMessage[] = [];
		if (e.cursor > 0) {
			const row: EarlierMessagesRow = {
				role: "earlier-messages",
				sessionId,
				remaining: Math.max(e.total - e.loadedCount, 1),
				loading: e.loading,
				auto: shouldAutoLoadEarlier(e) && !e.error,
				...(e.error ? { error: e.error } : {}),
				timestamp: 0,
			};
			head.push(row);
		}
		head.push(...e.loaded);
		const divider: CompactionMarkerMessage = { role: "compaction-marker", current: true, timestamp: 0 };
		head.push(divider);
		return head;
	}

	/** Replace the rows above the current context (everything up to the current divider) with earlierHead(). */
	private applyEarlierHead(): void {
		const list = this.remote.messages;
		const cut = list.findIndex((m) => m.role === "compaction-marker" && m.current);
		const rest = cut >= 0 ? list.slice(cut + 1) : list.filter((m) => m.role !== "earlier-messages");
		this.remote.messages = [...this.earlierHead(), ...rest];
	}

	/**
	 * Load the next page of earlier messages above the ones shown, keeping what is on screen where it is: a page only
	 * adds content above, so the distance from the view to the end of the list is the same before and after (this
	 * also keeps a view that sits at the end there).
	 */
	async loadEarlier(row?: HTMLElement): Promise<void> {
		const e = this.earlier;
		const sessionId = this.primeSessionId;
		if (!e || !sessionId || e.loading || e.cursor <= 0) return;
		e.loading = true;
		delete e.error;
		this.applyEarlierHead();
		this.emitRemote({ type: "turn_start" }); // repaint the row
		try {
			const page = await primeEarlier(this.agentId, sessionId, e.cursor, EARLIER_PAGE);
			if (this.earlier !== e) return; // a new compaction or another chat meanwhile
			const scroller =
				row?.closest(".overflow-y-auto") ?? document.querySelector("agent-interface .overflow-y-auto");
			const fromEnd = scroller ? scroller.scrollHeight - scroller.scrollTop : 0;
			const messages = earlierToAgentMessages(page.messages);
			ensurePrimeToolRenderers(messages);
			e.loaded = [...messages, ...e.loaded];
			e.loadedCount += page.messages.filter((m) => m.role !== "compactionMarker").length;
			e.cursor = page.start < e.cursor ? page.start : 0; // a page that does not move the cursor ends the list
			e.total = page.total;
			e.loading = false;
			this.applyEarlierHead();
			this.emitRemote({ type: "turn_start" });
			if (scroller) {
				for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r));
				scroller.scrollTop = scroller.scrollHeight - fromEnd;
			}
			this.fillEarlier(); // after a click on the row (the fill had stopped): carry on by itself
		} catch (err) {
			if (this.earlier !== e) return;
			e.loading = false;
			e.error = describeSendError(err);
			this.applyEarlierHead();
			this.emitRemote({ type: "turn_start" });
		}
	}

	/**
	 * Queued messages (Queue / Alt+Enter) after a hydrate. The relay's queue is the truth: a bubble it still lists
	 * stays queued, in the relay's order; a bubble it no longer lists is gone if the history shows it ran, otherwise
	 * (cancelled from another panel, or the relay lost it) it is shown as not sent, with a NEW id so a retry really
	 * queues it again (a repeated id counts as already sent). Items queued from another browser get a bubble too.
	 */
	private reconcileQueued(queue: PrimeQueuedItem[], history: AgentMessage[]): AgentMessage[] {
		const local = new Map(this.remote.messages.filter(isQueued).map((m) => [sendStateOf(m)?.id ?? "", m] as const));
		const ran = history
			.filter((m) => m.role === "user")
			.map((m) => userText(stripBrowserContext([m])[0] ?? m).trim());
		const out: AgentMessage[] = queue.map((item) => {
			const mine = local.get(item.id);
			local.delete(item.id);
			const state: SendState = {
				id: item.id,
				state: "queued",
				at: Date.parse(item.at) || Date.now(),
				mode: "followUp",
				...(item.held ? { held: true } : {}),
			};
			return withSendState(
				mine ??
					({ role: "user", content: [{ type: "text", text: item.text }], timestamp: state.at } as AgentMessage),
				state,
			);
		});
		for (const m of local.values()) {
			const t = userText(m).trim();
			if (t === "" || ran.some((r) => r.startsWith(t))) continue;
			out.push(
				withSendState(m, {
					id: crypto.randomUUID(),
					state: "failed",
					at: Date.now(),
					error: "it is no longer queued",
					mode: "followUp",
					hold: true, // cancelled from another panel, most likely: never re-queue it by itself
				}),
			);
		}
		return out;
	}

	private async ensureSession(name: string): Promise<string> {
		if (this.primeSessionId) return this.primeSessionId;
		if (!this.createInFlight) {
			this.setStatus("creating");
			this.createInFlight = primeCreateSession(this.agentId, name, this.harness).then(
				async ({ sessionId, state }) => {
					this.primeSessionId = sessionId;
					this.onSessionCreated?.(sessionId);
					this.applyRemoteState(state);
					await this.applyChosenSettings(sessionId);
					this.openSocket(0);
					return sessionId;
				},
			);
		}
		try {
			return await this.createInFlight;
		} catch (err) {
			this.createInFlight = undefined;
			this.setStatus("error", err instanceof Error ? err.message : String(err));
			throw err;
		}
	}

	/**
	 * Push the model / thinking level chosen before the session existed, then read back what the session really
	 * runs (a model switch can clamp the thinking level), so the labels never claim something that is not running.
	 */
	private async applyChosenSettings(sessionId: string): Promise<void> {
		const model = this.chosenModel;
		const level = this.chosenThinking;
		this.chosenModel = undefined;
		this.chosenThinking = undefined;
		if (!model && !level) return;
		const failures: string[] = [];
		if (model) {
			try {
				await primeRpc(this.agentId, sessionId, { type: "set_model", provider: model.provider, modelId: model.id });
			} catch (err) {
				failures.push(`model ${model.id}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		if (level) {
			try {
				await primeRpc(this.agentId, sessionId, { type: "set_thinking_level", level });
			} catch (err) {
				failures.push(`thinking ${level}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		try {
			this.applyRemoteState(await primeRpc(this.agentId, sessionId, { type: "get_state" }));
		} catch (err) {
			console.warn("[prime] get_state after applying choices failed", err);
		}
		const runningModel = this.remoteModel?.id ?? "?";
		const runningLevel = this.remote.thinkingLevel;
		// duo-start is a one-off start marker: the session then runs duo (the bridge selects duo + /duo-start)
		const expected = model?.id === DUO_START_MODEL_ID ? DUO_MODEL_ID : model?.id;
		if (model && runningModel !== expected) failures.push(`running ${runningModel} instead of ${model.id}`);
		else if (level && runningLevel !== level)
			failures.push(`thinking is ${runningLevel}, not ${level} (not supported by ${runningModel}?)`);
		if (failures.length > 0) {
			console.warn("[prime] chosen settings not fully applied", failures);
			this.onNotice?.(`Could not apply your choice: ${failures.join("; ")}`);
		}
	}

	private applyRemoteState(state: Json): void {
		if (isModel(state.model)) {
			this.remoteModel = state.model;
			this.remote.model = primeModelView(state.model);
		}
		if (typeof state.thinkingLevel === "string") this.remote.thinkingLevel = state.thinkingLevel as ThinkingLevel;
		if (typeof state.isStreaming === "boolean") this.remote.isStreaming = state.isStreaming;
		if (typeof state.sessionId === "string" && state.sessionId) this.nativeSessionId = state.sessionId;
		if (typeof state.sessionFile === "string" && state.sessionFile) this.nativeSessionFile = state.sessionFile;
	}

	/** One tool call is over: no longer pending, no longer running. */
	private endTool(id: string): void {
		if (this.remote.pendingToolCalls.has(id)) {
			const pending = new Set(this.remote.pendingToolCalls);
			pending.delete(id);
			this.remote.pendingToolCalls = pending;
		}
		runningTools.ended(this.runKey(), id);
	}

	/**
	 * Every tool call of the turn is over (turn_end, or a new run starts). The prime harness does not always log a
	 * call's tool_execution_end: on 2026-11-15 one of four calls in a message never got one, and the panel said
	 * "Python running 3m 03s" for a call that had finished.
	 */
	private endAllTools(): void {
		for (const id of Array.from(this.remote.pendingToolCalls)) runningTools.ended(this.runKey(), id);
		for (const run of runningTools.list()) runningTools.ended(this.runKey(), run.toolCallId);
		if (this.remote.pendingToolCalls.size > 0) this.remote.pendingToolCalls = new Set();
	}

	/** The running-tools store's key for this chat: agent + session. */
	runKey(): string {
		return `${this.agentId}/${this.primeSessionId ?? ""}`;
	}

	private openSocket(offset: number): void {
		if (!this.primeSessionId) return;
		this.socket?.close();
		if (runningTools.sessionKey !== this.runKey()) runningTools.seed(this.runKey(), undefined);
		this.socket = new PrimeSocket(this.agentId, this.primeSessionId, offset, {
			onEvents: (events) => this.applyEvents(events),
			onRunning: (payload) => runningTools.push(this.runKey(), payload),
			onTurn: (payload) => void turnStatus.push(this.runKey(), payload),
			onBrowserCall: (id, tool, args) => void this.runBrowserCall(id, tool, args),
			onBrowserCancel: (id) => void cancelBrowserCall(id),
			onAttachments: (items) => void this.receiveAttachments(items),
			onStatus: (status, detail) => {
				this.setStatus(status, detail ?? "");
				// The live connection is back: send what could not go out while it was down, oldest first.
				if (status === "open") void this.retryUnsent();
			},
		});
		void this.socket.connect();
		this.startSelfCheck();
	}

	private selfCheckTimer: ReturnType<typeof setInterval> | undefined;
	private lastSelfCheck = 0;
	/**
	 * A running look with nothing behind it must repair itself (Tom, 2026-11-15: "I cant tell what it's waiting on"):
	 * when this chat looks busy, no command runs and no event has come for 45 s, ask the relay (at most once a minute);
	 * if it says the turn is not running, read the chat again.
	 */
	private startSelfCheck(): void {
		if (this.selfCheckTimer) return;
		this.selfCheckTimer = setInterval(() => void this.selfCheck(), 15_000);
	}
	private async selfCheck(): Promise<void> {
		const sid = this.primeSessionId;
		if (!sid || !this.remote.isStreaming || runningTools.list().length > 0) return;
		const now = Date.now();
		if (
			turnStatus.sessionKey !== this.runKey() ||
			now - turnStatus.lastEventAt < 45_000 ||
			now - this.lastSelfCheck < 60_000
		)
			return;
		this.lastSelfCheck = now;
		try {
			const { turn, watching } = await primeTurn(this.agentId, sid);
			const view = turnStatus.push(this.runKey(), turn);
			const running =
				watching || view?.state === "running" || view?.state === "cut_resumed" || view?.state === "unreachable";
			if (!running) {
				console.warn("[prime] looked busy with nothing running; reading the chat again", view);
				await this.attach();
			}
		} catch (err) {
			console.warn("[prime] turn self-check failed", err);
		}
	}

	private async runBrowserCall(id: string, tool: string, args: Json): Promise<void> {
		try {
			const result = await handleBrowserCallBounded(tool, args, this.windowId, id);
			this.socket?.replyBrowserCall(id, true, result);
		} catch (err) {
			this.socket?.replyBrowserCall(id, false, undefined, err instanceof Error ? err.message : String(err));
		}
	}

	private readonly deliveredAttachmentIds = new Set<string>();

	private async receiveAttachments(all: PrimeAttachment[]): Promise<void> {
		if (!this.onAttachments) return;
		// The relay pushes on connect and after each turn; the same queue entry can arrive twice before the ack lands.
		const items = all.filter((i) => !this.deliveredAttachmentIds.has(i.id));
		if (items.length === 0) return;
		for (const i of items) this.deliveredAttachmentIds.add(i.id);
		try {
			await this.onAttachments(items);
			this.socket?.ackAttachments(items.map((i) => i.id));
		} catch (err) {
			for (const i of items) this.deliveredAttachmentIds.delete(i.id);
			console.error("[prime] attachment delivery failed", err);
		}
	}

	detach(): void {
		if (this.attachRetryTimer) clearTimeout(this.attachRetryTimer);
		this.attachRetryTimer = undefined;
		if (this.newChatRetryTimer) clearTimeout(this.newChatRetryTimer);
		this.newChatRetryTimer = undefined;
		window.removeEventListener("online", this.onBrowserOnline);
		window.removeEventListener(LOAD_EARLIER_EVENT, this.onLoadEarlier);
		if (this.selfCheckTimer) clearInterval(this.selfCheckTimer);
		this.selfCheckTimer = undefined;
		this.socket?.close();
		this.socket = undefined;
	}

	// ---- event replay -----------------------------------------------------------------------------

	/** Bridge notices already toasted (a reconnect can deliver the same journal events again). */
	private readonly shownNotices = new Set<string>();

	private applyEvents(events: Json[]): void {
		for (const raw of events) {
			if (isBridgeNotice(raw)) {
				// Not an agent event: the bridge's own notices (e.g. its dead-call watchdog) become a toast.
				const toast = bridgeNoticeToast(raw, Date.now());
				const key = `${String(raw.timestamp)}|${toast}`;
				if (toast !== undefined && !this.shownNotices.has(key)) {
					this.shownNotices.add(key);
					this.onNotice?.(toast);
				}
				continue;
			}
			if (typeof raw.type !== "string" || !AGENT_EVENT_TYPES.has(raw.type)) continue;
			turnStatus.event(
				this.runKey(),
				raw.type,
				isJson(raw.assistantMessageEvent) && typeof raw.assistantMessageEvent.type === "string"
					? raw.assistantMessageEvent.type
					: undefined,
				isJson(raw.message) && typeof raw.message.role === "string" ? raw.message.role : undefined,
			);
			// The bridge log carries pi-agent-core AgentEvents verbatim; shape checked per case below.
			const event = raw as unknown as AgentEvent;
			switch (event.type) {
				case "agent_start":
					this.remote.isStreaming = true;
					this.remote.error = undefined;
					this.endAllTools();
					break;
				case "message_start":
				case "message_update":
					if (!isAgentMessage(event.message)) continue;
					this.remote.streamMessage = event.message.role === "user" ? null : event.message;
					if (event.message.role === "assistant") ensurePrimeToolRenderers([event.message]);
					break;
				case "message_end": {
					if (!isAgentMessage(event.message)) continue;
					this.remote.streamMessage = null;
					if (event.message.role === "assistant") ensurePrimeToolRenderers([event.message]);
					// a tool's result ends it, even when the harness logged no tool_execution_end (see endAllTools)
					if (event.message.role === "toolResult") this.endTool(event.message.toolCallId);
					this.appendRemoteMessage(event.message);
					break;
				}
				case "tool_execution_start": {
					const pending = new Set(this.remote.pendingToolCalls);
					pending.add(event.toolCallId);
					this.remote.pendingToolCalls = pending;
					runningTools.started(this.runKey(), event.toolCallId, event.toolName, event.args);
					break;
				}
				case "tool_execution_end":
					this.endTool(event.toolCallId);
					break;
				case "turn_end":
					this.endAllTools();
					if (
						isAgentMessage(event.message) &&
						event.message.role === "assistant" &&
						(event.message as { errorMessage?: string }).errorMessage
					) {
						this.remote.error = (event.message as { errorMessage?: string }).errorMessage;
					}
					break;
				case "agent_end":
					this.remote.isStreaming = false;
					this.remote.streamMessage = null;
					this.remote.pendingToolCalls = new Set();
					runningTools.clear(this.runKey());
					break;
				default:
					break;
			}
			this.emitRemote(event);
		}
	}

	private appendRemoteMessage(incoming: AgentMessage): void {
		const resumed = autoResumeOf(incoming);
		if (resumed) {
			this.remote.messages = [...this.remote.messages, resumed];
			return;
		}
		const duo = duoModeOf(incoming);
		if (duo) {
			if (lastDuoMode(this.remote.messages) !== duo.mode) this.remote.messages = [...this.remote.messages, duo];
			return;
		}
		if (!LLM_ROLES.has(incoming.role)) return;
		const messages = this.remote.messages;
		if (incoming.role === "user") {
			// The bridge's echo of a message this panel sent replaces the panel's own bubble: the sent one waiting for
			// its echo with the same text (a steer sent after a queued message is echoed first), else the oldest sent one
			// that is not queued; or, when a send's answer was lost but the prompt landed (the echo then arrives before
			// the retry says duplicate) or the panel reloaded meanwhile, the oldest unsent or queued bubble with that text.
			const echoed = stripBrowserContext([incoming])[0] ?? incoming;
			const echoText = userText(echoed).trim();
			const sameText = (m: AgentMessage): boolean => {
				const t = userText(m).trim();
				return t !== "" && echoText.startsWith(t);
			};
			let at = this.pendingEchoes.findIndex(sameText);
			if (at < 0) at = this.pendingEchoes.findIndex((m) => !isQueued(m));
			let optimistic = at >= 0 ? this.pendingEchoes.splice(at, 1)[0] : undefined;
			if (!optimistic) {
				optimistic = messages.find((m) => (isUnsent(m) || isQueued(m)) && sameText(m));
				const id = optimistic ? sendStateOf(optimistic)?.id : undefined;
				if (id) this.sendPayloads.delete(id);
			}
			const idx = optimistic ? messages.lastIndexOf(optimistic) : -1;
			if (optimistic && idx >= 0) {
				// The bridge echoes text only; keep the attachment tiles from the optimistic bubble so the
				// transcript still shows what Tom attached.
				const tiles = attachmentsOf(optimistic);
				const withTiles = tiles ? ({ ...incoming, attachments: tiles } as AgentMessage) : incoming;
				const message = stripBrowserContext([withTiles])[0] ?? withTiles;
				// Take the bridge's position: a steer sent mid-tool belongs after that tool's result, not before it.
				this.remote.messages = beforeQueued([...messages.slice(0, idx), ...messages.slice(idx + 1)], message);
				this.onStatusChange?.(this.status);
				return;
			}
		}
		const message = incoming.role === "user" ? (stripBrowserContext([incoming])[0] ?? incoming) : incoming;
		const last = messages.filter((m) => !isQueued(m)).at(-1);
		if (last && sameMessage(last, message)) return; // hydrate/stream overlap
		this.remote.messages = beforeQueued(messages, message);
	}

	// ---- Agent API used by the UI ---------------------------------------------------------------

	override appendMessage(m: AgentMessage): void {
		this.remote.messages = [...this.remote.messages, m];
	}

	override replaceMessages(ms: AgentMessage[]): void {
		this.remote.messages = ms.slice();
	}

	override clearMessages(): void {
		this.remote.messages = [];
	}

	override async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		// Queue / Alt+Enter: wait for the turn to end instead of steering it. Hold / Alt+Shift+Enter: onto the shelf, held.
		const marked = takeNextSendMode();
		const mode = marked?.mode;
		const held = marked?.held === true;
		const { text, imageBlocks, attachments, optimistic } = this.composePrompt(input, images);
		if (!text.trim() && imageBlocks.length === 0 && attachments.length === 0) return;
		// The bubble shows at once, marked "sending" until the R730 has it. The id travels with the prompt; a retry
		// repeats it and the relay answers duplicate:true instead of prompting twice (2026-10-18, Tom on a train:
		// a copy that never left the browser looked sent, and a blind resend could have run the task again).
		const id = crypto.randomUUID();
		// The tab context is read BEFORE the bubble goes in: the first message of a chat gets the long form (tools,
		// draw guidance), chosen by "no messages yet".
		const context = await this.tabContext().catch(() => "");
		this.sendPayloads.set(id, { text, imageBlocks, attachments, context });
		const bubble = withSendState(optimistic, {
			id,
			state: "sending",
			at: Date.now(),
			...(mode ? { mode } : {}),
			...(held ? { held: true } : {}),
		});
		// A queued message joins the queue at the very bottom; anything else goes above the queued ones.
		this.remote.messages = mode ? [...this.remote.messages, bubble] : beforeQueued(this.remote.messages, bubble);
		await this.deliver(id);
	}

	/** Messages shown in the chat that the R730 has not confirmed (in flight or failed). */
	get unsentCount(): number {
		return this.remote.messages.filter(isUnsent).length;
	}

	/** Send a failed message again, by hand (the bubble's Retry) - same id, so never a second prompt. */
	retrySend(id: string): void {
		void this.deliver(id);
	}

	/**
	 * Take a queued message out of the relay's queue (the bubble's Cancel, and the first half of Edit). Resolves with
	 * what it was made of when it was still waiting; undefined when it had already gone in (the bubble then stays and
	 * turns into the sent message when its echo arrives).
	 */
	async cancelQueued(id: string): Promise<{ text: string; attachments: Attachment[] } | undefined> {
		const bubble = this.findSend(id);
		if (!bubble || !this.primeSessionId || sendStateOf(bubble)?.state !== "queued") return undefined;
		let r: { found: boolean; started: boolean };
		try {
			r = await primeDequeue(this.agentId, this.primeSessionId, id);
		} catch (err) {
			this.onNotice?.(`Could not reach the R730 to cancel it: ${describeSendError(err)}`);
			return undefined;
		}
		if (!r.found) {
			this.onNotice?.(r.started ? "Too late: it has already gone in." : "It is no longer queued.");
			if (!r.started) this.discardSend(id);
			return undefined;
		}
		const text = userText(bubble);
		const attachments = attachmentsOf(bubble) ?? [];
		this.discardSend(id);
		return { text, attachments };
	}

	/**
	 * Send now (Tom, 2026-12-16): the relay sends the queued item at once (a steer mid-turn). The bubble leaves the
	 * shelf and waits in the chat for its echo like any sent message.
	 */
	async sendQueuedNow(id: string): Promise<void> {
		const bubble = this.findSend(id);
		const state = sendStateOf(bubble);
		if (!bubble || !this.primeSessionId || state?.state !== "queued") return;
		let r: { found: boolean; started: boolean; sent: boolean; steered: boolean };
		try {
			r = await primeSendQueuedNow(this.agentId, this.primeSessionId, id);
		} catch (err) {
			this.onNotice?.(`Not sent now: ${describeSendError(err)}. It is still queued.`);
			return;
		}
		if (!r.sent) {
			this.onNotice?.(r.started ? "It is already going in." : "It is no longer queued.");
			if (!r.found && !r.started) this.discardSend(id);
			return;
		}
		// The echo can arrive over the socket before this answer: then it has already replaced the bubble.
		const current = this.findSend(id);
		if (!current) return;
		const sent = withSendState(
			current,
			r.steered && this.harness === "pi" ? { id, state: "unread", at: Date.now() } : undefined,
		);
		this.remote.messages = beforeQueued(
			this.remote.messages.filter((m) => m !== current),
			sent,
		);
		this.pendingEchoes.push(sent);
		if (!r.steered) {
			this.remote.isStreaming = true;
			this.emitRemote({ type: "agent_start" });
		} else this.emitRemote({ type: "turn_start" });
		this.onStatusChange?.(this.status);
	}

	/** Hold back / release a queued message: held ones stay on the shelf and never go by themselves. */
	async holdQueued(id: string, held: boolean): Promise<void> {
		const bubble = this.findSend(id);
		const state = sendStateOf(bubble);
		if (!bubble || !this.primeSessionId || state?.state !== "queued") return;
		const next: SendState = { ...state, held };
		if (!held) delete next.held;
		this.markSend(id, next); // at once; put back if the relay says no
		this.emitRemote({ type: "turn_start" });
		let r: { found: boolean; started: boolean };
		try {
			r = await primeHoldQueued(this.agentId, this.primeSessionId, id, held);
		} catch (err) {
			this.markSend(id, state);
			this.emitRemote({ type: "turn_start" });
			this.onNotice?.(`Could not reach the R730: ${describeSendError(err)}`);
			return;
		}
		if (!r.found) {
			this.markSend(id, state);
			this.emitRemote({ type: "turn_start" });
			this.onNotice?.(r.started ? "Too late: it has already gone in." : "It is no longer queued.");
		}
	}

	/** Drop a failed message without sending it (the bubble's Discard). */
	discardSend(id: string): void {
		this.sendPayloads.delete(id);
		this.remote.messages = this.remote.messages.filter((m) => sendStateOf(m)?.id !== id);
		this.emitRemote({ type: "turn_start" }); // repaint the list
		this.onStatusChange?.(this.status);
	}

	/** After a reconnect: failed sends go out again, oldest first; one failure stops the run until the next reconnect. */
	private async retryUnsent(): Promise<void> {
		for (const m of this.remote.messages.filter((x) => sendStateOf(x)?.state === "failed" && !sendStateOf(x)?.hold)) {
			const id = sendStateOf(m)?.id;
			if (id && !(await this.deliver(id))) break;
		}
	}

	private findSend(id: string): AgentMessage | undefined {
		return this.remote.messages.find((m) => sendStateOf(m)?.id === id);
	}

	/** Replace the bubble of send `id` with a copy carrying `state` (undefined = sent); returns the new bubble. */
	private markSend(id: string, state: SendState | undefined): AgentMessage | undefined {
		const current = this.findSend(id);
		if (!current) return undefined;
		const next = withSendState(current, state);
		this.remote.messages = this.remote.messages.map((m) => (m === current ? next : m));
		return next;
	}

	/**
	 * One attempt to get send `id` to the R730. Builds the prompt once (tab context, files shipped, images fitted)
	 * and keeps it for retries. Resolves true when the R730 has the message (also when it already had it).
	 */
	private async deliver(id: string): Promise<boolean> {
		const current = this.findSend(id);
		if (!current || this.delivering.has(id)) return false;
		let payload = this.sendPayloads.get(id);
		if (!payload) {
			payload = payloadFromMessage(current); // after a panel reload
			this.sendPayloads.set(id, payload);
		}
		this.delivering.add(id);
		const mode = sendStateOf(current)?.mode;
		const held = mode === "followUp" && sendStateOf(current)?.held === true; // sent as held: kept through retries
		const modeField = { ...(mode ? { mode } : {}), ...(held ? { held: true } : {}) };
		this.markSend(id, { id, state: "sending", at: Date.now(), ...modeField });
		// Sent while a turn is running = steering, like a Telegram message mid-turn: delivered at the next
		// tool boundary (bridge streamingBehavior "steer"); the turn keeps going. Queue / Alt+Enter = "followUp":
		// the relay keeps it (in front of prime, like the Telegram router's own queue) and sends it as a plain prompt
		// as soon as the session is idle, so it can be edited or cancelled while it waits and runs even if this panel
		// is closed by then. Several run one after another.
		const queueing = mode === "followUp";
		const steering = !queueing && this.remote.isStreaming;
		this.remote.error = undefined;
		if (!steering && !queueing) {
			this.remote.isStreaming = true;
			this.emitRemote({ type: "agent_start" });
		} else {
			this.emitRemote({ type: "turn_start" }); // nudges the UI to re-render the list
		}
		try {
			// After a panel reload the context is rebuilt here; the chat then has messages, so it is the short form.
			if (payload.context === undefined) payload.context = await this.tabContext().catch(() => "");
			const sessionId = await this.ensureSession(
				payload.text.slice(0, 60) || payload.attachments[0]?.fileName || "browser session",
			);
			if (payload.outbound === undefined) {
				// The model gets images scaled to fit 2000 px: a full-size Retina screenshot (3432 px) broke every later
				// turn of a chat once it held more than 20 images (2026-10-17, src/utils/image-size.ts). Files stay full size.
				const fits = await Promise.all(payload.imageBlocks.map((block) => fitImageForModel(block)));
				const fitByData = new Map(payload.imageBlocks.map((block, i) => [block.data, fits[i]]));
				payload.modelImages = fits.map((fit) => fit.image as unknown as Json); // ImageContent is a plain JSON object
				// Attachments become files on the agent's host BEFORE the prompt goes out, so the prompt can name
				// their paths (the model reads/uploads the file; no extracted-text dump).
				const filesSection =
					payload.attachments.length > 0
						? await this.shipAttachments(sessionId, payload.attachments, fitByData, id)
						: "";
				payload.outbound = [payload.context, payload.text, filesSection]
					.filter((part) => part.trim().length > 0)
					.join("\n\n");
			}
			const images = payload.modelImages && payload.modelImages.length > 0 ? payload.modelImages : undefined;
			const reply = queueing
				? await primeQueue(this.agentId, sessionId, id, payload.text, payload.outbound, images, held)
				: await primePrompt(this.agentId, sessionId, payload.outbound, images, steering ? "steer" : undefined, id);
			// Accepted. A queued one waits in the relay's queue (bottom of the chat, "Queued") until its echo arrives;
			// queued:false means the relay had already sent it (a repeat after a reload).
			// A steer the agent took into its queue is "unread" until its echo arrives: it can still be taken back (pi).
			const accepted: SendState | undefined =
				queueing && reply.queued !== false
					? { id, state: "queued", at: Date.now(), mode: "followUp", ...(held ? { held: true } : {}) }
					: steering && reply.queued !== true && this.harness === "pi"
						? { id, state: "unread", at: Date.now() }
						: undefined;
			this.sendPayloads.delete(id);
			this.newChatAttempt = 0;
			const acceptedAt = typeof reply.acceptedAt === "string" ? Date.parse(reply.acceptedAt) : Number.NaN;
			if (reply.duplicate === true) {
				// The R730 already had it (an earlier attempt landed, its answer did not). If that was before this
				// panel loaded the chat, the history above already shows it; and no new turn starts for a repeat.
				if (Number.isFinite(acceptedAt) && acceptedAt < this.hydratedAt)
					this.remote.messages = this.remote.messages.filter((m) => sendStateOf(m)?.id !== id);
				else {
					const sent = this.markSend(id, accepted);
					if (sent) this.pendingEchoes.push(sent);
				}
				try {
					this.applyRemoteState(await primeRpc(this.agentId, sessionId, { type: "get_state" }));
				} catch (err) {
					console.warn("[prime] get_state after a duplicate send failed", err);
					this.remote.isStreaming = false;
				}
				if (!this.remote.isStreaming) this.emitRemote({ type: "agent_end", messages: [] });
				else this.emitRemote({ type: "turn_start" });
			} else {
				const sent = this.markSend(id, accepted);
				if (sent) this.pendingEchoes.push(sent);
				this.emitRemote({ type: "turn_start" }); // the bubble loses its "sending" line
			}
			return true;
		} catch (err) {
			const error = describeSendError(err);
			this.markSend(id, { id, state: "failed", at: Date.now(), error, ...modeField });
			if (!steering && !queueing) {
				this.remote.isStreaming = false;
				this.emitRemote({ type: "agent_end", messages: [] });
			} else {
				this.emitRemote({ type: "turn_start" });
			}
			this.onNotice?.(`Not sent: ${error}. It goes out when the connection is back, or press Retry.`);
			if (this.socket)
				this.socket.reconnectNow(); // a failed send is a cheap sign the live connection is down too
			else if (!this.newChatRetryTimer) {
				// No session yet (the first message of a new chat failed): try again on a timer, 5 s, 10 s, 20 s, 40 s...
				const delay = Math.min(60_000, 5_000 * 2 ** Math.min(this.newChatAttempt++, 3));
				this.newChatRetryTimer = setTimeout(() => {
					this.newChatRetryTimer = undefined;
					void this.retryUnsent();
				}, delay);
			}
			return false;
		} finally {
			this.delivering.delete(id);
			this.onStatusChange?.(this.status); // header: the unsent count
		}
	}

	private composePrompt(
		input: string | AgentMessage | AgentMessage[],
		images?: ImageContent[],
	): { text: string; imageBlocks: ImageContent[]; attachments: Attachment[]; optimistic: AgentMessage } {
		const timestamp = Date.now();
		if (typeof input === "string") {
			const imageBlocks = images ?? [];
			const content: (TextContent | ImageContent)[] = [{ type: "text", text: input }, ...imageBlocks];
			return {
				text: input,
				imageBlocks,
				attachments: [],
				optimistic: { role: "user", content, timestamp } as AgentMessage,
			};
		}
		const message = Array.isArray(input) ? input[0] : input;
		if (!message)
			return {
				text: "",
				imageBlocks: [],
				attachments: [],
				optimistic: { role: "user", content: "", timestamp } as AgentMessage,
			};
		const parts: string[] = [];
		const imageBlocks: ImageContent[] = [];
		const blocks: (TextContent | ImageContent)[] = [];
		const collect = (c: TextContent | ImageContent) => {
			blocks.push(c);
			if (c.type === "text") parts.push(c.text);
			else imageBlocks.push(c);
		};
		let attachments: Attachment[] = [];
		if (message.role === "user-with-attachments") {
			const um = message as UserMessageWithAttachments;
			if (typeof um.content === "string") collect({ type: "text", text: um.content });
			else for (const c of um.content) collect(c);
			// Not pi-web-ui's convertAttachments: that pastes a PDF's extracted text into the prompt. The
			// files go to the agent's host in prompt() and the prompt names their paths; images are also
			// passed inline so the model can see them.
			attachments = um.attachments ?? [];
			for (const a of attachments) {
				if (a.type === "image") collect({ type: "image", data: a.content, mimeType: a.mimeType });
			}
		} else if (message.role === "user") {
			if (typeof message.content === "string") collect({ type: "text", text: message.content });
			else for (const c of message.content) collect(c);
		}
		const optimistic: AgentMessage = {
			role: "user",
			content: blocks,
			timestamp,
			// The bubble's tiles never hold a raw file's File: the chat's copy is stored (IndexedDB), the File stays in
			// sendPayloads for this panel's life.
			...(attachments.length > 0 ? { attachments: attachments.map(withoutBlob) } : {}),
		} as AgentMessage;
		return { text: parts.join("\n\n"), imageBlocks, attachments, optimistic };
	}

	/**
	 * Side-panel attachments -> files on the agent's host (relay /files -> bridge /files). The bytes never
	 * enter the prompt: the model gets paths (read it yourself, or browser_upload_file it into a page). When
	 * an upload fails, a document's browser-extracted text is inlined after the block as the fallback so the
	 * prompt still carries the content; an image is inline anyway.
	 */
	private async shipAttachments(
		sessionId: string,
		attachments: Attachment[],
		fitByData: Map<string, ImageFit | undefined>,
		sendId?: string,
	): Promise<string> {
		const turnId = `sg-${Date.now().toString(36)}`;
		// All files go up at once and share the link, so each gets time for the whole batch (raw files count as base64).
		const batchChars = attachments.reduce(
			(n, a) => n + (isRawFile(a) ? Math.ceil(a.blob.size / 3) * 4 : a.content.length),
			0,
		);
		// Raw files (any type, up to 2 GiB) stream as they are; the bubble shows how far they are.
		const sent = new Map<string, number>();
		const rawTotal = attachments.reduce((n, a) => n + (isRawFile(a) ? a.blob.size : 0), 0);
		let lastShown = 0;
		const showProgress = (force = false) => {
			if (!sendId || rawTotal === 0) return;
			const now = Date.now();
			if (!force && now - lastShown < 1000) return;
			lastShown = now;
			const done = [...sent.values()].reduce((n, v) => n + v, 0);
			const raws = attachments.filter(isRawFile);
			const label = raws.length === 1 ? (raws[0]?.fileName ?? "file") : `${raws.length} files`;
			const state = sendStateOf(this.findSend(sendId));
			if (!state || state.state !== "sending") return;
			this.markSend(sendId, {
				...state,
				progress: `${label} ${Math.floor((done / rawTotal) * 100)}% (${formatBytes(done)} of ${formatBytes(rawTotal)})`,
			});
			this.emitRemote({ type: "turn_start" }); // nudges the UI to re-render the bubble
		};
		showProgress(true);
		const shipped = await Promise.all(
			attachments.map(async (a) => {
				if (isRawFile(a) || isLostRawFile(a)) {
					const base = { fileName: a.fileName, mimeType: a.mimeType, size: a.size, kind: a.type };
					if (!isRawFile(a)) {
						const error = "the panel was reloaded before it went; attach it again";
						this.onNotice?.(`${a.fileName} was not sent: ${error}.`);
						return { ...base, error };
					}
					try {
						const stored = await primeUploadRaw(
							this.agentId,
							sessionId,
							{ filename: a.fileName, mime: a.mimeType, blob: a.blob, turnId },
							(done) => {
								sent.set(a.id, done);
								showProgress();
							},
						);
						sent.set(a.id, a.blob.size);
						return { ...base, path: stored.path };
					} catch (err) {
						const error = err instanceof Error ? err.message : String(err);
						console.warn("[prime] raw upload failed", a.fileName, err);
						this.onNotice?.(`${a.fileName} was not saved on the R730: ${error}`);
						return { ...base, error };
					}
				}
				const fit = a.type === "image" ? fitByData.get(a.content) : undefined;
				const shownAs =
					fit?.scaled === true
						? {
								width: fit.width,
								height: fit.height,
								originalWidth: fit.originalWidth,
								originalHeight: fit.originalHeight,
							}
						: undefined;
				const base = { fileName: a.fileName, mimeType: a.mimeType, size: a.size, kind: a.type, shownAs };
				try {
					const stored = await primeUploadFile(
						this.agentId,
						sessionId,
						{
							filename: a.fileName,
							mime: a.mimeType,
							dataBase64: a.content,
							turnId,
						},
						batchChars,
					);
					return { ...base, path: stored.path };
				} catch (err) {
					console.warn("[prime] attachment upload failed", a.fileName, err);
					return {
						...base,
						error: err instanceof Error ? err.message : String(err),
						extractedText: a.extractedText,
					};
				}
			}),
		);
		return buildAttachmentsSection(shipped);
	}

	override abort(): void {
		if (!this.primeSessionId) return;
		// clearQueue: messages the agent has not read yet come back to the prompt box. A plain abort delivers them
		// into the context on the way out (Tom, 2026-12-20: he stopped a turn to keep an unfinished message out, and it
		// was the chat's last message).
		void this.stopTakingUnreadBack();
	}

	/** Good news for a toast (not an error): "Taken back", "Stopped, your message is back in the prompt box". */
	onInfo: ((message: string) => void) | undefined;
	/** Shown to Tom's prompt box: messages taken back from the agent (sidepanel wires this to the composer). */
	onTakenBack: ((items: { text: string; attachments: Attachment[] }[]) => void) | undefined;

	/** The bubble a queued-in-the-agent text belongs to (same match as the echo: the text Tom typed starts it). */
	private bubbleOfQueuedText(text: string): AgentMessage | undefined {
		const fake = { role: "user", content: [{ type: "text", text }], timestamp: 0 } as AgentMessage;
		const typed = userText(stripBrowserContext([fake])[0] ?? fake).trim();
		const same = (m: AgentMessage): boolean => {
			const t = userText(m).trim();
			return t !== "" && typed.startsWith(t);
		};
		return (
			this.remote.messages.find((m) => sendStateOf(m)?.state === "unread" && same(m)) ??
			this.pendingEchoes.find(same)
		);
	}

	private removeBubble(bubble: AgentMessage): { text: string; attachments: Attachment[] } {
		const id = sendStateOf(bubble)?.id;
		if (id) this.sendPayloads.delete(id);
		this.pendingEchoes = this.pendingEchoes.filter((m) => m !== bubble);
		this.remote.messages = this.remote.messages.filter((m) => m !== bubble);
		return { text: userText(bubble), attachments: attachmentsOf(bubble) ?? [] };
	}

	/** Stop the turn; what the agent had not read yet goes back to the prompt box. Resolves when the stop was answered. */
	private async stopTakingUnreadBack(): Promise<boolean> {
		if (!this.primeSessionId) return false;
		let data: Json;
		try {
			data = await primeRpc(this.agentId, this.primeSessionId, { type: "abort", clearQueue: true });
		} catch (err) {
			console.warn("[prime] abort failed", err);
			return false;
		}
		const texts = [data.steering, data.followUp].flatMap((v) =>
			Array.isArray(v) ? v.filter((t): t is string => typeof t === "string" && t.trim() !== "") : [],
		);
		const items = texts.map((text) => {
			const bubble = this.bubbleOfQueuedText(text);
			if (bubble) return this.removeBubble(bubble);
			const fake = { role: "user", content: [{ type: "text", text }], timestamp: 0 } as AgentMessage;
			return { text: userText(stripBrowserContext([fake])[0] ?? fake).trim(), attachments: [] };
		});
		if (items.length > 0) {
			this.onTakenBack?.(items);
			this.onInfo?.(
				items.length === 1
					? "Stopped. Your message the agent had not read yet is back in the prompt box."
					: `Stopped. ${items.length} messages the agent had not read yet are back in the prompt box.`,
			);
			this.emitRemote({ type: "turn_start" });
		}
		return true;
	}

	/**
	 * Take back a message sent into the running turn before the agent reads it; the turn keeps running (Tom,
	 * 2026-12-20: "It's annoying that I have to stop the whole thread to avoid it going into the context").
	 */
	async takeBackUnread(id: string): Promise<void> {
		const bubble = this.findSend(id);
		if (!bubble || !this.primeSessionId || sendStateOf(bubble)?.state !== "unread") return;
		let r: { retracted: boolean; lost: number };
		try {
			r = await primeRetract(this.agentId, this.primeSessionId, id, userText(bubble).trim());
		} catch (err) {
			this.onNotice?.(`Not taken back: ${describeSendError(err)}`);
			return;
		}
		const current = this.findSend(id); // its echo may have replaced it meanwhile
		if (!r.retracted) {
			if (current) {
				const read = withSendState(current, undefined);
				this.remote.messages = this.remote.messages.map((m) => (m === current ? read : m));
				this.pendingEchoes = this.pendingEchoes.map((m) => (m === current ? read : m));
			}
			this.onNotice?.(
				"Too late: the agent has already read it. Take back under the message removes it (that stops the turn).",
			);
			this.emitRemote({ type: "turn_start" });
			return;
		}
		if (current) this.onTakenBack?.([this.removeBubble(current)]);
		if (r.lost > 0) this.onNotice?.(`${r.lost} other waiting message(s) could not be put back; send them again.`);
		this.emitRemote({ type: "turn_start" });
		this.onStatusChange?.(this.status);
	}

	/**
	 * Take back the chat's last message after the agent has read it: the agent's session is rewound to just before it
	 * (pi fork; Tom, 2026-12-20: "pi offers rewind and branching kind of things"). The message and everything after it
	 * leave the agent's context. A running turn is stopped first.
	 */
	async takeBackLast(message: AgentMessage): Promise<void> {
		if (!this.primeSessionId || this.takingBack) return;
		this.takingBack = true;
		try {
			const typed = userText(message)
				.replace(/\n\nAttached: [^\n]*$/, "")
				.trim();
			if (!typed) {
				this.onNotice?.("A message with no text cannot be taken back yet.");
				return;
			}
			if (this.remote.isStreaming) {
				if (!(await this.stopTakingUnreadBack())) {
					this.onNotice?.("Could not stop the turn; nothing was taken back.");
					return;
				}
				for (let i = 0; i < 80 && this.remote.isStreaming; i++) await new Promise((r) => setTimeout(r, 250));
			}
			try {
				await primeRewind(this.agentId, this.primeSessionId, typed);
			} catch (err) {
				const why = (err instanceof Error ? err.message : String(err)).replace(/^prime relay \S+ \S+: /, "");
				this.onNotice?.(`Not taken back: ${why}`);
				return;
			}
			const item = { text: typed, attachments: attachmentsOf(message) ?? [] };
			await this.attach().catch((err) => console.warn("[prime] reload after take back failed", err));
			this.onTakenBack?.([item]);
			this.onInfo?.("Taken back: the agent no longer has that message, or anything after it.");
		} finally {
			this.takingBack = false;
		}
	}
	private takingBack = false;

	override async waitForIdle(): Promise<void> {
		while (this.remote.isStreaming) await new Promise((r) => setTimeout(r, 250));
	}

	override setModel(m: Model<any>): void {
		// Called with a real bridge model (provider intact) from the prime model picker.
		this.remoteModel = m;
		this.remote.model = primeModelView(m);
		if (!this.primeSessionId) {
			this.chosenModel = m; // applied when the first send creates the session
			return;
		}
		void primeRpc(this.agentId, this.primeSessionId, {
			type: "set_model",
			provider: m.provider,
			modelId: m.id,
		}).catch((err) => {
			console.warn("[prime] set_model failed", err);
			this.onNotice?.(`Model ${m.id} was not applied: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	override setThinkingLevel(l: ThinkingLevel): void {
		this.remote.thinkingLevel = l;
		if (!this.primeSessionId) {
			this.chosenThinking = l; // applied when the first send creates the session
			return;
		}
		void primeRpc(this.agentId, this.primeSessionId, { type: "set_thinking_level", level: l }).catch((err) => {
			console.warn("[prime] set_thinking_level failed", err);
			this.onNotice?.(`Thinking level ${l} was not applied: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	override setSystemPrompt(): void {
		/* prime owns its system prompt */
	}

	override setTools(): void {
		/* tools run on the R730 */
	}

	override steer(): void {
		/* tab-switch steering is not forwarded to prime (v1) */
	}

	override followUp(): void {
		/* not used by the side panel */
	}

	override reset(): void {
		this.detach();
		this.earlier = undefined;
		this.remote.messages = [];
		this.remote.isStreaming = false;
		this.remote.streamMessage = null;
		this.remote.pendingToolCalls = new Set();
	}

	/**
	 * The models this agent offers: the same list Telegram /models shows for it (Tom, 2026-11-09: "make them use the
	 * same source"). The relay gets it from the Telegram router (primeModels), so it is the same for main-pi and the
	 * coaches, and needs no session: a brand-new chat can list them too.
	 */
	async availableModels(): Promise<Model<any>[]> {
		return (await primeModels(this.agentId, this.harness)).filter(isModel);
	}

	/** The model menu's cache key: one list per agent and harness (only pi lists Duo and Duo-start). */
	get modelsKey(): string {
		return this.harness === "pi" ? `${this.agentId}:pi` : this.agentId;
	}

	async rename(name: string): Promise<void> {
		if (!this.primeSessionId) return;
		await primeRpc(this.agentId, this.primeSessionId, {
			type: "set_session_name",
			name: `sitegeist / ${name}`,
		}).catch(() => undefined);
	}
}
