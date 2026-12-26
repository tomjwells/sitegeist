/**
 * A stand-in for the R730 relay plus a few pages to read, for the "sitegeist next to the page" tests (Chrome and Zen):
 * serves one prime session (hydrate, rpc, prompt, artifacts), accepts the panel's socket and sends browser_* tool calls
 * over it the way the relay does, and serves /article (red), /other (blue) and /next (green).
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { acceptWebSocket, type MiniSocket } from "./ws-mini.fixture.ts";

const PAGES: Record<string, string> = { "/article": "#cc0000", "/other": "#0000cc", "/next": "#00aa00" };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The model the stand-in session runs. The real bridge's session state names the running model, and since 1.0.284
 * the panel takes it from there: a stored record without the slim mark is not read while the R730 has the chat.
 * (The stand-in sent no model, so the model-menu test saw the placeholder model and failed from 1.0.284 on.)
 */
export const STAND_IN_MODEL = {
	id: "claude-haiku-4-5",
	name: "Claude Haiku 4.5",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 8192,
};

export interface StandInRelay {
	/** http://127.0.0.1:<port>; the relay lives at <base>/sitegeist (the panel's sync.url). */
	base: string;
	/** Prompts the session accepted (first time per clientMessageId), in order. */
	prompts: Array<Record<string, unknown>>;
	/** Prompt POSTs that repeated an accepted clientMessageId (answered duplicate:true, like the real relay). */
	repeats: number;
	/** The train tunnel: every request and socket is cut at the TCP level. */
	offline: boolean;
	/** The prompt lands but its answer is lost (a 504 after the relay recorded it); no echo until flushEchoes(). */
	swallowPrompt: boolean;
	/** Sessions the panel created (POST /sessions). */
	created(): number;
	/** A turn starts on the R730 and keeps running (like prime working on a task) until endTurn(). */
	startTurn(): void;
	/**
	 * The running turn ends; then the relay's feeder sends each queued message as its own turn, in order: agent_start,
	 * the user message, an answer "Answer: <text>", agent_end.
	 */
	endTurn(): void;
	/**
	 * Steers sent mid-turn wait unread in the agent (like pi between two steps) until readSteers(); while they wait
	 * they can be taken back (POST …/retract) and a Stop with clearQueue hands them back (relay 2026-12-20.1).
	 */
	holdSteers: boolean;
	/** The agent reaches its next step: every waiting steer is read (echoed into the chat). */
	readSteers(): void;
	/** Texts of the steers the agent has not read yet. */
	unreadSteers(): string[];
	/** Calls to POST …/rewind (the text asked for). */
	rewinds: string[];
	/** Texts waiting in the relay's queue (Queue / Alt+Enter), in order. */
	queued(): string[];
	/** The relay lost its queue (a wiped disk): the waiting items are gone without having run. */
	dropQueue(): void;
	/** Open panel sockets for the session; tool calls go to the newest. */
	openSockets(): number;
	/** RPC types the panel sent (get_state, set_model, …), in order. */
	rpcCalls: Array<Record<string, unknown>>;
	/** How many times the panel asked for the agent's model list (GET …/models). */
	readonly modelListRequests: number;
	/** The query string of each hydrate (GET …/sessions/<id>), in order: "images=refs" from a panel that draws pictures by link. */
	hydrateQueries: string[];
	/** The query string of each GET …/earlier (a page of earlier messages), in order. */
	earlierRequests: string[];
	/** GET …/earlier: how long a page takes (ms), and how many of the next pages fail (502). */
	earlierControl: { delayMs: number; failNext: number };
	/** Picture fetches (GET …/images/<hash>), in order. */
	imageRequests: Array<{ hash: string; query: string; authorization: string }>;
	/** The query string of each panel socket (…/ws?offset=N&images=refs&token=…), in order. */
	socketQueries: string[];
	/** Send these bridge events to the panel (and count them in the offset), as a running turn would. */
	pushEvents(events: unknown[]): void;
	/** What the relay's hydrate says about running commands (now / running / toolDurations); undefined = an old relay. */
	runs: Record<string, unknown> | undefined;
	/** A live running_tools push to every panel socket (the real relay sends one at most every 250 ms). */
	pushRunning(payload: Record<string, unknown>): void;
	/** The relay's turn supervisor: `turn` in the hydrate and GET …/turn (undefined = an old relay). */
	turn: Record<string, unknown> | undefined;
	/** GET …/turn calls (the panel's self-check). */
	readonly turnRequests: number;
	/** Any frame to every panel socket (turn_status, …). */
	pushFrame(payload: Record<string, unknown>): void;
	/** The agent is busy or not, as the hydrate's state says (without sending any event). */
	setBusy(v: boolean): void;
	/** GET …/running?toolCallId=: the whole kept output per call. */
	runningOutput: Map<string, string>;
	/** The chat list every browser shares (POST /sitegeist/chats/sync), as the relay keeps it: deleted ones included. */
	chatList(): Array<{ id: string; title: string; lastModified: string; deletedAt?: string; textAt?: string }>;
	/** The search text a browser sent for a chat (POST /sitegeist/chats/text), as the relay keeps it. */
	chatText(id: string): string | undefined;
	/** Chat ids of every text a browser sent (POST /sitegeist/chats/text), refused ones included. */
	textPushes: string[];
	/** The R730 built this chat's text from the whole session (relay refreshChatText, textBy "r730"). */
	setR730Text(id: string, text: string): void;
	/** Close every panel socket (the connection died). */
	dropSockets(): void;
	/** Send the bridge's echo of accepted prompts that were held back (swallowPrompt) over the open sockets. */
	flushEchoes(): void;
	/** Panel attachments the relay got: base64 POST …/files and streamed POST …/files/raw (any file, 2026-12-13). */
	uploads: Array<{
		route: "files" | "raw";
		filename: string;
		mime: string;
		bytes: number;
		declared?: number;
		path: string;
	}>;
	/** A browser_* tool call from the R730; resolves with the panel's result, throws on a failed call. */
	call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
	close(): void;
}

export async function startStandInRelay(
	sessionId: string,
	messages: unknown[],
	opts: {
		models?: unknown[];
		/** The chat's picture store, by hash: what GET …/images/<hash> serves (the real relay fills it from the history). */
		images?: Record<string, { bytes: Buffer; mimeType: string }>;
		/**
		 * Messages before the agent's current context (before its last compaction), as the bridge's
		 * /transcript/earlier lists them ({ role: "compactionMarker" } for an older compaction). The hydrate then
		 * carries `earlier`, and GET …/earlier?before=&limit= hands out pages like the real relay.
		 */
		earlier?: unknown[];
		/** Files the R730 kept for this chat; each one is handed out after delayMs (a slow line). */
		artifacts?: Array<{ filename: string; mime: string; body: Buffer; delayMs: number }>;
		/** The answer to GET /agents, asked per request; undefined = the relay fails (502). Default: main-pi only. */
		agents?: () => unknown[] | undefined;
	} = {},
): Promise<StandInRelay> {
	const rpcCalls: Array<Record<string, unknown>> = [];
	const hydrateQueries: string[] = [];
	const earlierRequests: string[] = [];
	const earlierControl = { delayMs: 200, failNext: 0 };
	const imageRequests: Array<{ hash: string; query: string; authorization: string }> = [];
	const socketQueries: string[] = [];
	// The shared chat list, with the real relay's rules (cors-proxy server.ts chatsSync): the later change wins, a
	// delete is kept as deletedAt, a chat used after its delete is back, and a caller gets what changed after `since`.
	type ChatEntry = Record<string, unknown> & { id: string; lastModified: string; rev: number; deletedAt?: string };
	const chatEntries = new Map<string, ChatEntry>();
	const chatStoreId = "stand-in-chat-list";
	let chatRev = 0;
	const chatsSync = (body: Record<string, unknown>): Record<string, unknown> => {
		const wrote = new Set<string>();
		const beaten = new Set<string>();
		for (const c of Array.isArray(body.chats) ? body.chats : []) {
			if (!isRecord(c) || typeof c.id !== "string" || typeof c.lastModified !== "string") continue;
			const have = chatEntries.get(c.id);
			const beats = !have || (have.deletedAt ? c.lastModified > have.deletedAt : c.lastModified > have.lastModified);
			if (!beats) {
				if (have && (have.deletedAt || have.lastModified > c.lastModified)) beaten.add(c.id);
				continue;
			}
			// Like the real relay (2026-12-20.5): a text built on the R730 stays with the entry.
			const r730 =
				have && !have.deletedAt && have.textBy === "r730" ? { textAt: have.textAt, textBy: have.textBy } : {};
			chatEntries.set(c.id, { ...c, ...r730, id: c.id, lastModified: c.lastModified, rev: ++chatRev });
			wrote.add(c.id);
		}
		for (const d of Array.isArray(body.deleted) ? body.deleted : []) {
			if (!isRecord(d) || typeof d.id !== "string" || typeof d.deletedAt !== "string") continue;
			const have = chatEntries.get(d.id);
			if (have?.deletedAt) continue;
			if (have && have.lastModified > d.deletedAt) {
				beaten.add(d.id);
				continue;
			}
			const base: ChatEntry = have ?? {
				id: d.id,
				agentId: d.agentId,
				title: "",
				createdAt: d.deletedAt,
				lastModified: d.deletedAt,
				messageCount: 0,
				rev: 0,
			};
			chatEntries.set(d.id, { ...base, preview: "", deletedAt: d.deletedAt, rev: ++chatRev });
			wrote.add(d.id);
		}
		const since = body.storeId === chatStoreId && typeof body.since === "number" ? body.since : 0;
		const chats = [...chatEntries.values()].filter((e) => (e.rev > since && !wrote.has(e.id)) || beaten.has(e.id));
		return { ok: true, storeId: chatStoreId, rev: chatRev, chats };
	};
	// The chats' search text (real relay: chatTextPut / chatTextGet): a later build replaces an earlier one.
	const chatTexts = new Map<string, string>();
	const textPushes: string[] = [];
	const chatTextPut = (body: Record<string, unknown>): Record<string, unknown> => {
		const kept: string[] = [];
		const stale: Array<{ id: string; textAt: string; textBy?: string }> = [];
		for (const t of Array.isArray(body.texts) ? body.texts : []) {
			if (!isRecord(t) || typeof t.id !== "string" || typeof t.textAt !== "string" || typeof t.text !== "string")
				continue;
			const have = chatEntries.get(t.id);
			if (have?.deletedAt) continue;
			textPushes.push(t.id);
			const at = typeof have?.textAt === "string" ? have.textAt : "";
			if (have?.textBy === "r730") {
				stale.push({ id: t.id, textAt: at, textBy: "r730" });
				continue;
			}
			if (at >= t.textAt) {
				stale.push({ id: t.id, textAt: at });
				continue;
			}
			chatTexts.set(t.id, t.text);
			const base: ChatEntry = have ?? {
				id: t.id,
				agentId: t.agentId,
				title: "",
				createdAt: t.textAt,
				lastModified: t.textAt,
				messageCount: 0,
				preview: "",
				rev: 0,
			};
			chatEntries.set(t.id, { ...base, textAt: t.textAt, rev: ++chatRev });
			kept.push(t.id);
		}
		return { ok: true, kept, stale, rev: chatRev };
	};
	const chatTextGet = (ids: string[]): Record<string, unknown> => ({
		ok: true,
		texts: ids.flatMap((id) => {
			const e = chatEntries.get(id);
			const text = chatTexts.get(id);
			return e && !e.deletedAt && typeof e.textAt === "string" && text !== undefined
				? [{ id, agentId: e.agentId, textAt: e.textAt, text, ...(e.textBy === "r730" ? { textBy: "r730" } : {}) }]
				: [];
		}),
		more: false,
	});
	let modelListRequests = 0;
	const sockets: MiniSocket[] = [];
	const pending = new Map<string, (reply: { ok: boolean; result: unknown; error: string }) => void>();
	const prompts: Array<Record<string, unknown>> = [];
	const accepted = new Map<string, string>(); // clientMessageId -> acceptedAt
	const heldEchoes: Array<Record<string, unknown>> = [];
	const uploads: StandInRelay["uploads"] = [];
	const history: unknown[] = [...messages]; // what hydrate returns; accepted prompts are appended like the bridge log
	let offset = 0;
	let created = 0;
	let busy = false; // a turn is running (startTurn .. endTurn)
	const queue: Array<{ id: string; text: string; message: string; at: string; held?: boolean }> = []; // the relay's queue, in order
	/** The relay's feeder: each waiting item goes in as its own turn, in order, while the session is idle. */
	const runQueued = (): void => {
		// held items stay (relay 2026-12-16.1); the rest run in order
		const ready = queue.filter((i) => i.held !== true);
		for (const item of ready) queue.splice(queue.indexOf(item), 1);
		for (const item of ready) {
			accepted.set(item.id, new Date().toISOString());
			prompts.push({ message: item.message, clientMessageId: item.id });
			const answer = assistant(`Answer: ${item.message.slice(item.message.lastIndexOf("\n") + 1)}`);
			history.push(user(item.message), answer);
			emit([
				{ type: "agent_start" },
				{ type: "message_end", message: user(item.message) },
				{ type: "message_end", message: answer },
				{ type: "agent_end", messages: [] },
			]);
		}
	};
	const assistant = (text: string) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-haiku-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
	const emit = (events: unknown[]): void => {
		offset += events.length;
		for (const ws of sockets) ws.send(JSON.stringify({ type: "events", events, offset }));
	};
	const prime = "/sitegeist/agents/prime";
	const session = `${prime}/sessions/${sessionId}`;
	const relayState = { offline: false, swallowPrompt: false, repeats: 0, holdSteers: false };
	const waitingSteers: Array<{ id: string; message: string }> = [];
	const rewinds: string[] = [];
	const runState: { runs: Record<string, unknown> | undefined } = { runs: undefined };
	const turnState: { turn: Record<string, unknown> | undefined; requests: number } = { turn: undefined, requests: 0 };
	const runningOutput = new Map<string, string>();
	/** What the bridge logs for an accepted prompt: the user message echoed, then an idle turn. */
	const echo = (text: string): void => {
		const events = [
			{ type: "agent_start" },
			{ type: "message_end", message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } },
			{ type: "agent_end", messages: [] },
		];
		offset += events.length;
		for (const ws of sockets) ws.send(JSON.stringify({ type: "events", events, offset }));
	};
	const server = createServer(async (req, res) => {
		const url = req.url ?? "";
		if (relayState.offline && url.startsWith("/sitegeist/")) {
			req.socket.destroy();
			return;
		}
		const color = PAGES[url];
		if (color !== undefined) {
			const name = url.slice(1);
			res.setHeader("content-type", "text/html");
			res.end(
				`<!doctype html><title>${name.charAt(0).toUpperCase()}${name.slice(1)}</title><body style="margin:0;height:100vh;background:${color}"><h1>${name.toUpperCase()}</h1></body>`,
			);
			return;
		}
		res.setHeader("content-type", "application/json");
		res.setHeader("access-control-allow-origin", "*");
		if (url.split("?")[0] === "/sitegeist/chats/text" && req.method === "GET") {
			const ids = (new URL(url, "http://x").searchParams.get("ids") ?? "").split(",").filter(Boolean);
			res.end(JSON.stringify(chatTextGet(ids)));
		} else if (url === "/sitegeist/chats/text" && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			res.end(JSON.stringify(chatTextPut(isRecord(parsed) ? parsed : {})));
		} else if (url === "/sitegeist/chats/sync" && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			res.end(JSON.stringify(chatsSync(isRecord(parsed) ? parsed : {})));
		} else if (url === "/sitegeist/agents") {
			const agents = opts.agents ? opts.agents() : [{ id: "prime", label: "main-pi (prime-agent)", ok: true }];
			if (!agents) res.statusCode = 502;
			res.end(JSON.stringify(agents ? { agents } : { error: "stand-in: agent list down" }));
		} else if (url.split("?")[0] === `${prime}/models` && req.method === "GET") {
			// The agent's model menu (the relay serves the Telegram router's /models list); needs no session.
			modelListRequests++;
			res.end(JSON.stringify({ ok: true, agent: "prime", models: opts.models ?? [], notice: null }));
		} else if (url.startsWith(`${prime}/native-ids`)) {
			res.end(JSON.stringify({ ok: true, agent: "prime", ids: {} }));
		} else if (url.startsWith(`${session}/images/`) && req.method === "GET") {
			const [path = "", query = ""] = url.split("?");
			const hash = path.slice(`${session}/images/`.length);
			imageRequests.push({ hash, query, authorization: req.headers.authorization ?? "" });
			const image = opts.images?.[hash];
			if (!image) {
				res.statusCode = 404;
				res.end(JSON.stringify({ error: "not found" }));
				return;
			}
			res.setHeader("content-type", image.mimeType);
			res.setHeader("cache-control", "private, max-age=31536000, immutable");
			res.end(image.bytes);
		} else if (url.split("?")[0] === `${session}/turn` && req.method === "GET") {
			turnState.requests++;
			res.end(
				JSON.stringify({
					ok: true,
					sessionId,
					turn: turnState.turn ?? { state: "idle", at: Date.now(), note: "" },
					watching: false,
				}),
			);
		} else if (url.split("?")[0] === `${session}/earlier` && req.method === "GET" && opts.earlier) {
			const items = opts.earlier;
			const params = new URL(url, "http://x").searchParams;
			earlierRequests.push(url.split("?")[1] ?? "");
			const end = Math.min(Number(params.get("before") ?? items.length), items.length);
			let start = Math.max(0, end - Number(params.get("limit") ?? 100));
			const isResult = (m: unknown): boolean => isRecord(m) && m.role === "toolResult";
			while (start > 0 && isResult(items[start])) start--;
			const total = items.filter((m) => !(isRecord(m) && m.role === "compactionMarker")).length;
			await new Promise((r) => setTimeout(r, earlierControl.delayMs)); // a real page takes a moment
			if (earlierControl.failNext > 0) {
				earlierControl.failNext--;
				res.statusCode = 502;
				res.end(JSON.stringify({ ok: false, error: "bridge timeout (stand-in)" }));
				return;
			}
			res.end(
				JSON.stringify({
					ok: true,
					sessionId,
					before: items.length,
					total,
					start,
					messages: items.slice(start, end),
				}),
			);
		} else if (url.split("?")[0] === session && req.method === "GET") {
			hydrateQueries.push(url.split("?")[1] ?? "");
			res.end(
				JSON.stringify({
					ok: true,
					sessionId,
					offset,
					state: {
						model: STAND_IN_MODEL,
						thinkingLevel: "high",
						isStreaming: busy,
						sessionActions: { queuedCount: 0, steering: [], followUps: [] },
					},
					messages: history,
					queue: queue.map((i) => ({ id: i.id, text: i.text, at: i.at, ...(i.held ? { held: true } : {}) })),
					...(runState.runs ?? {}),
					...(turnState.turn ? { turn: turnState.turn } : {}),
					...(opts.earlier
						? {
								earlier: {
									before: opts.earlier.length,
									total: opts.earlier.filter((m) => !(isRecord(m) && m.role === "compactionMarker")).length,
								},
							}
						: {}),
				}),
			);
		} else if (url.split("?")[0] === `${session}/running` && req.method === "GET") {
			const id = new URL(url, "http://x").searchParams.get("toolCallId") ?? "";
			const out = runningOutput.get(id);
			res.end(JSON.stringify(out === undefined ? { ok: true, found: false } : { ok: true, found: true, tail: out }));
		} else if (url === `${session}/exists` && req.method === "GET") {
			// The real relay asks the bridge for the log size only; a chat with history exists, named after its first message.
			const first = history.find((m) => isRecord(m) && m.role === "user");
			const firstText = isRecord(first) && typeof first.content === "string" ? first.content : "";
			const exists = history.length > 0 || prompts.length > 0;
			res.end(JSON.stringify({ ok: true, sessionId, exists, name: exists ? `sitegeist / ${firstText}` : "" }));
		} else if (/^\/sitegeist\/agents\/prime\/sessions\/[^/]+\/exists$/.test(url) && req.method === "GET") {
			res.end(JSON.stringify({ ok: true, exists: false, name: "" })); // any other id: not on the R730
		} else if (url === `${prime}/sessions` && req.method === "POST") {
			// A new chat: the stand-in has one session, so a new chat is that one (start the relay with no history).
			created++;
			res.end(
				JSON.stringify({ ok: true, sessionId, name: `sitegeist / ${sessionId}`, state: { thinkingLevel: "high" } }),
			);
		} else if (url.split("?")[0] === `${session}/files/raw` && req.method === "POST") {
			// The real relay streams the body to the bridge's /files/raw; the stand-in counts the bytes.
			const q = new URL(url, "http://x").searchParams;
			let bytes = 0;
			for await (const chunk of req)
				bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
			const filename = q.get("filename") ?? "";
			const path = `/home/vscode/inbox/telegram/${sessionId}/${q.get("turnId") ?? "t"}/${filename.replace(/ /g, "-")}`;
			uploads.push({
				route: "raw",
				filename,
				mime: q.get("mime") ?? "",
				bytes,
				declared: Number(q.get("bytes")),
				path,
			});
			res.end(JSON.stringify({ ok: true, path, bytes, filename, mime: q.get("mime") }));
		} else if (url === `${session}/files` && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const body: Record<string, unknown> = isRecord(parsed) ? parsed : {};
			const filename = typeof body.filename === "string" ? body.filename : "";
			const data = typeof body.dataBase64 === "string" ? body.dataBase64 : "";
			const path = `/home/vscode/inbox/telegram/${sessionId}/t/${filename.replace(/ /g, "-")}`;
			uploads.push({
				route: "files",
				filename,
				mime: String(body.mime ?? ""),
				bytes: Buffer.from(data, "base64").length,
				path,
			});
			res.end(
				JSON.stringify({ ok: true, path, bytes: Buffer.from(data, "base64").length, filename, mime: body.mime }),
			);
		} else if (url === `${session}/artifacts`) {
			const artifacts = (opts.artifacts ?? []).map((f, i) => ({
				id: `stored-${i}`,
				filename: f.filename,
				mime: f.mime,
				bytes: f.body.length,
				caption: "",
				deliveredAt: "2026-12-25T22:19:02.867Z",
			}));
			res.end(JSON.stringify({ ok: true, artifacts }));
		} else if (url.startsWith(`${session}/artifacts/stored-`)) {
			const file = opts.artifacts?.[Number(url.slice(url.lastIndexOf("-") + 1))];
			await new Promise((r) => setTimeout(r, file?.delayMs ?? 0));
			if (!file) res.statusCode = 404;
			res.end(file?.body);
		} else if (url === `${session}/prompt`) {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const body: Record<string, unknown> = isRecord(parsed) ? parsed : {};
			const id = typeof body.clientMessageId === "string" ? body.clientMessageId : undefined;
			const seen = id ? accepted.get(id) : undefined;
			if (seen) {
				// The real relay: the first accepted prompt per clientMessageId wins, a repeat never reaches the bridge.
				relayState.repeats++;
				res.end(JSON.stringify({ ok: true, duplicate: true, acceptedAt: seen }));
				return;
			}
			const text = typeof body.message === "string" ? body.message : "";
			if (busy) {
				// Like prime mid-turn: "steer" goes in at the next tool boundary (echoed now, the turn keeps running);
				// anything else is rejected. Follow-ups never reach prime: the relay keeps them (see /queue below).
				if (body.streamingBehavior !== "steer") {
					res.statusCode = 502;
					res.end(JSON.stringify({ ok: false, error: "agent is streaming; streamingBehavior required" }));
					return;
				}
				if (id) accepted.set(id, new Date().toISOString());
				prompts.push(body);
				res.end(JSON.stringify({ ok: true, id: `bridge-${prompts.length}` }));
				if (relayState.holdSteers) {
					waitingSteers.push({ id: id ?? "", message: text });
					return;
				}
				history.push(user(text));
				emit([{ type: "message_end", message: user(text) }]);
				return;
			}
			if (id) accepted.set(id, new Date().toISOString());
			prompts.push(body);
			history.push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
			if (relayState.swallowPrompt) {
				// Accepted, but the answer never gets back to the panel. (Cutting the socket here is not enough: Chrome
				// retries a POST whose reused connection died before any response byte, and the retry is then a repeat.)
				heldEchoes.push({ text });
				res.statusCode = 504;
				res.end(JSON.stringify({ error: "the bridge's answer was lost" }));
				return;
			}
			res.end(JSON.stringify({ ok: true, id: `bridge-${prompts.length}` }));
			echo(text);
		} else if (url === `${session}/queue` && req.method === "GET") {
			res.end(
				JSON.stringify({
					ok: true,
					queue: queue.map((i) => ({ id: i.id, text: i.text, at: i.at, ...(i.held ? { held: true } : {}) })),
				}),
			);
		} else if (url === `${session}/queue` && req.method === "POST") {
			// The relay's queue, in front of prime: waits while a turn runs, goes in as a plain prompt when idle.
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const body: Record<string, unknown> = isRecord(parsed) ? parsed : {};
			const id = typeof body.clientMessageId === "string" ? body.clientMessageId : "";
			const seen = accepted.get(id);
			if (seen) {
				res.end(JSON.stringify({ ok: true, duplicate: true, acceptedAt: seen, queued: false }));
				return;
			}
			const item = {
				id,
				text: typeof body.text === "string" ? body.text : "",
				message: typeof body.message === "string" ? body.message : "",
				at: new Date().toISOString(),
				...(body.held === true ? { held: true } : {}), // relay 2026-12-20.3: queued as held in one step
			};
			if (!queue.some((i) => i.id === id)) queue.push(item);
			res.end(JSON.stringify({ ok: true, queued: true, position: queue.findIndex((i) => i.id === id) + 1 }));
			if (!busy) runQueued();
		} else if (url.startsWith(`${session}/queue/`) && req.method === "PATCH") {
			const id = decodeURIComponent(url.slice(`${session}/queue/`.length));
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const item = queue.find((i) => i.id === id);
			if (!item || !isRecord(parsed) || typeof parsed.held !== "boolean") {
				res.end(JSON.stringify({ ok: true, found: false, started: accepted.has(id) }));
				return;
			}
			item.held = parsed.held;
			res.end(JSON.stringify({ ok: true, found: true, held: parsed.held }));
			if (!busy && !parsed.held) runQueued();
		} else if (url.startsWith(`${session}/queue/`) && req.method === "POST") {
			// Send now: steer mid-turn (echoed at once here), else a prompt that runs.
			const id = decodeURIComponent(url.slice(`${session}/queue/`.length));
			const item = queue.find((i) => i.id === id);
			if (!item) {
				res.end(JSON.stringify({ ok: true, found: false, started: accepted.has(id) }));
				return;
			}
			queue.splice(queue.indexOf(item), 1);
			accepted.set(id, new Date().toISOString());
			if (busy) {
				prompts.push({ message: item.message, clientMessageId: id, streamingBehavior: "steer" });
				history.push(user(item.message));
				res.end(JSON.stringify({ ok: true, found: true, sent: true, steered: true, queue: [] }));
				emit([{ type: "message_end", message: user(item.message) }]);
				return;
			}
			res.end(JSON.stringify({ ok: true, found: true, sent: true, steered: false, queue: [] }));
			item.held = false;
			queue.unshift(item);
			accepted.delete(id);
			runQueued();
		} else if (url.startsWith(`${session}/queue/`) && req.method === "DELETE") {
			const id = decodeURIComponent(url.slice(`${session}/queue/`.length));
			const at = queue.findIndex((i) => i.id === id);
			if (at < 0) res.end(JSON.stringify({ ok: true, found: false, started: accepted.has(id) }));
			else {
				queue.splice(at, 1);
				res.end(JSON.stringify({ ok: true, found: true, removed: true }));
			}
		} else if (url === `${session}/retract` && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const wantId = isRecord(parsed) && typeof parsed.clientMessageId === "string" ? parsed.clientMessageId : "";
			const at = waitingSteers.findIndex((w) => w.id === wantId);
			if (at >= 0) waitingSteers.splice(at, 1);
			res.end(JSON.stringify({ ok: true, retracted: at >= 0, restored: waitingSteers.length }));
		} else if (url === `${session}/rewind` && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			const want = isRecord(parsed) && typeof parsed.text === "string" ? parsed.text : "";
			rewinds.push(want);
			let last = -1;
			history.forEach((m, i) => {
				if (isRecord(m) && m.role === "user") last = i;
			});
			const lastText = last >= 0 ? JSON.stringify(history[last]) : "";
			if (busy || last < 0 || !want || !lastText.includes(JSON.stringify(want).slice(1, -1))) {
				res.statusCode = 409;
				res.end(
					JSON.stringify({
						ok: false,
						rewound: false,
						error: busy
							? "the agent is working; stop the turn first"
							: "only the chat's last message can be taken back, and this is not it (any more)",
					}),
				);
				return;
			}
			history.splice(last);
			offset += 1;
			res.end(JSON.stringify({ ok: true, rewound: true }));
		} else if (url.startsWith(`${session}/rpc`)) {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
			if (isRecord(parsed)) rpcCalls.push(parsed);
			if (isRecord(parsed) && parsed.type === "abort") {
				// Stop. With clearQueue the unread steers are handed back; without, pi delivers them on the way out.
				const cleared = parsed.clearQueue === true ? waitingSteers.splice(0).map((w) => w.message) : [];
				const events: unknown[] = [];
				for (const w of waitingSteers.splice(0)) {
					history.push(user(w.message));
					events.push({ type: "message_end", message: user(w.message) });
				}
				const wasBusy = busy;
				busy = false;
				res.end(
					JSON.stringify({
						ok: true,
						response: { success: true, command: "abort", data: { steering: cleared, followUp: [] } },
					}),
				);
				if (wasBusy) emit([...events, { type: "agent_end", messages: [] }]);
				return;
			}
			const data =
				isRecord(parsed) && parsed.type === "get_state"
					? { model: STAND_IN_MODEL, thinkingLevel: "high", isStreaming: false }
					: isRecord(parsed) && parsed.type === "get_available_models"
						? { models: opts.models ?? [] }
						: {};
			res.end(JSON.stringify({ ok: true, response: { success: true, data } }));
		} else {
			res.statusCode = 404;
			res.end(JSON.stringify({ error: "not found" }));
		}
	});
	server.on("upgrade", (req, raw) => {
		if (relayState.offline || !(req.url ?? "").startsWith(`${session}/ws`)) {
			raw.destroy();
			return;
		}
		socketQueries.push((req.url ?? "").split("?")[1] ?? "");
		const ws = acceptWebSocket(req, raw);
		sockets.push(ws);
		ws.onClose(() => {
			const i = sockets.indexOf(ws);
			if (i >= 0) sockets.splice(i, 1);
		});
		ws.onMessage((text) => {
			const msg: unknown = JSON.parse(text);
			if (isRecord(msg) && msg.type === "ping") {
				ws.send(JSON.stringify({ type: "pong", t: Date.now() }));
				return;
			}
			if (!isRecord(msg) || msg.type !== "browser_result" || typeof msg.id !== "string") return;
			pending.get(msg.id)?.({
				ok: msg.ok === true,
				result: msg.result,
				error: typeof msg.error === "string" ? msg.error : "",
			});
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; // listen(0) on TCP: an AddressInfo
	let calls = 0;
	return {
		base,
		prompts,
		get repeats() {
			return relayState.repeats;
		},
		get offline() {
			return relayState.offline;
		},
		set offline(v: boolean) {
			relayState.offline = v;
		},
		get swallowPrompt() {
			return relayState.swallowPrompt;
		},
		set swallowPrompt(v: boolean) {
			relayState.swallowPrompt = v;
		},
		created: () => created,
		startTurn: () => {
			busy = true;
			emit([{ type: "agent_start" }, { type: "turn_start" }]);
		},
		endTurn: () => {
			const done = assistant("Done working.");
			history.push(done);
			emit([{ type: "message_end", message: done }, { type: "turn_end" }, { type: "agent_end", messages: [] }]);
			busy = false;
			runQueued();
		},
		get holdSteers() {
			return relayState.holdSteers;
		},
		set holdSteers(v: boolean) {
			relayState.holdSteers = v;
		},
		readSteers: () => {
			for (const w of waitingSteers.splice(0)) {
				history.push(user(w.message));
				emit([{ type: "message_end", message: user(w.message) }]);
			}
		},
		unreadSteers: () => waitingSteers.map((w) => w.message),
		rewinds,
		queued: () => queue.map((i) => i.text),
		dropQueue: () => {
			queue.length = 0;
		},
		openSockets: () => sockets.length,
		rpcCalls,
		hydrateQueries,
		earlierRequests,
		earlierControl,
		imageRequests,
		socketQueries,
		chatList: () =>
			[...chatEntries.values()].map((e) => ({
				id: e.id,
				title: typeof e.title === "string" ? e.title : "",
				lastModified: e.lastModified,
				...(e.deletedAt ? { deletedAt: e.deletedAt } : {}),
				...(typeof e.textAt === "string" ? { textAt: e.textAt } : {}),
			})),
		chatText: (id) => chatTexts.get(id),
		textPushes,
		setR730Text: (id, text) => {
			const have = chatEntries.get(id);
			if (!have) throw new Error(`no list entry for ${id}`);
			chatTexts.set(id, text);
			chatEntries.set(id, { ...have, textAt: new Date().toISOString(), textBy: "r730", rev: ++chatRev });
		},
		get runs() {
			return runState.runs;
		},
		set runs(v: Record<string, unknown> | undefined) {
			runState.runs = v;
		},
		runningOutput,
		pushRunning: (payload) => {
			for (const ws of sockets) ws.send(JSON.stringify({ type: "running_tools", ...payload }));
		},
		get turn() {
			return turnState.turn;
		},
		set turn(v: Record<string, unknown> | undefined) {
			turnState.turn = v;
		},
		get turnRequests() {
			return turnState.requests;
		},
		pushFrame: (payload) => {
			for (const ws of sockets) ws.send(JSON.stringify(payload));
		},
		setBusy: (v) => {
			busy = v;
		},
		pushEvents: (events) => {
			for (const e of events)
				if (isRecord(e) && e.type === "message_end" && isRecord(e.message)) history.push(e.message);
			emit(events);
		},
		get modelListRequests() {
			return modelListRequests;
		},
		dropSockets: () => {
			for (const ws of [...sockets]) ws.close();
		},
		uploads,
		flushEchoes: () => {
			for (const held of heldEchoes.splice(0)) echo(String(held.text));
		},
		async call(tool, args = {}) {
			const ws = sockets[sockets.length - 1];
			if (!ws) throw new Error("the panel has no relay socket");
			const id = `call-${++calls}`;
			const reply = await new Promise<{ ok: boolean; result: unknown; error: string }>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`${tool} timed out`)), 45_000);
				pending.set(id, (r) => {
					clearTimeout(timer);
					resolve(r);
				});
				ws.send(JSON.stringify({ type: "browser_call", id, tool, args }));
			});
			pending.delete(id);
			if (!reply.ok) throw new Error(`${tool} failed: ${reply.error}`);
			return reply.result;
		},
		close: () => {
			for (const ws of [...sockets]) ws.close();
			server.close();
		},
	};
}

/** The text blocks of a browser tool result. */
export function textOf(result: unknown): string {
	if (!isRecord(result) || !Array.isArray(result.content)) return "";
	return result.content
		.map((c: unknown) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? c.text : ""))
		.join("");
}

/** The base64 PNG of a browser_screenshot result. */
export function imageOf(result: unknown): string | undefined {
	if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
	const image = result.content.find((c: unknown) => isRecord(c) && c.type === "image");
	return isRecord(image) && typeof image.data === "string" ? image.data : undefined;
}

/** A prime session as the panel stores it (IndexedDB sessions + sessions-metadata). */
export function seededPrimeSession(id: string, title: string) {
	const model = STAND_IN_MODEL;
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const lastModified = "2026-10-12T20:00:00.000Z";
	const messages = [
		{ role: "user", content: "Help me read this article.", timestamp: Date.parse(lastModified) - 1000 },
		{
			role: "assistant",
			content: [{ type: "text", text: "Sure: ask away." }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "stop",
			timestamp: Date.parse(lastModified),
		},
	];
	return {
		messages,
		data: { id, title, model, thinkingLevel: "high", messages, createdAt: lastModified, lastModified },
		metadata: {
			id,
			title,
			createdAt: lastModified,
			lastModified,
			messageCount: messages.length,
			usage,
			modelId: model.id,
			thinkingLevel: "high",
			preview: title,
		},
	};
}

/**
 * browser_download `code` in the DEFAULT (isolated) world and page-script errors, checked through the real relay path
 * (2026-11-07, Jennifer request 502b1bb0). In Zen every isolated-world download failed with "JSON.stringify(...) is
 * undefined": the base64 step threw ("Permission denied to access property constructor") and Firefox hands a thrown
 * Error back as `{}`, so the error was lost. Run against the page the tools work on (the stand-in /article).
 */
export async function assertDownloadsAndPageErrors(relay: Pick<StandInRelay, "call">): Promise<void> {
	const rejects0 = async (tool: string, args: Record<string, unknown>): Promise<void> => {
		try {
			await relay.call(tool, args); // Chrome: no Xray wrappers, the loop just works
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!/toBase64/.test(msg) || !/world: 'main'/.test(msg))
				throw new Error(`isolated-world Permission denied lost its hint: ${msg}`);
			console.log("isolated-world error with hint: " + msg.slice(0, 160));
		}
	};
	const dl = async (args: Record<string, unknown>) => {
		const r = await relay.call("browser_download", args);
		const d = isRecord(r) && isRecord(r.details) ? r.details : {};
		return { bytes: d.bytes, mime: d.mime, text: Buffer.from(String(d.dataBase64 ?? ""), "base64").toString("utf8") };
	};
	const obj = await dl({ code: "return { mime: 'text/plain', base64: btoa('hello') }" });
	if (obj.bytes !== 5 || obj.mime !== "text/plain" || obj.text !== "hello")
		throw new Error(`isolated {mime, base64}: ${JSON.stringify(obj)}`);
	const blob = await dl({ code: "return new Blob([document.documentElement.outerHTML], { type: 'text/html' })" });
	if (blob.mime !== "text/html" || !blob.text.includes("ARTICLE"))
		throw new Error(`isolated Blob: ${JSON.stringify(blob).slice(0, 300)}`);
	const str = await dl({ code: "return '<p>é ✓</p>'" });
	if (str.bytes !== 13 || str.text !== "<p>é ✓</p>")
		throw new Error(`isolated string (UTF-8): ${JSON.stringify(str)}`);
	// quantcoach d7e22f99 (2026-11-30): the agent's own base64 loop, word for word, in the isolated world. It must fail
	// with a message that names the fix, and the built-in toBase64() must do the same job without failing.
	await rejects0("browser_download", {
		code: "const buf = new Uint8Array(await (await fetch('/article')).arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000)); return JSON.stringify({ b64: btoa(s) });",
	});
	const multi = await dl({
		code: "const out = {}; for (const p of ['/article', '/other']) { const r = await fetch(p); out[p] = { status: r.status, b64: await toBase64(await r.arrayBuffer()) }; } return JSON.stringify(out);",
	});
	const parsedMulti = JSON.parse(multi.text) as Record<string, { status: number; b64: string }>; // the line above returns exactly this shape
	if (
		!Buffer.from(parsedMulti["/other"]?.b64 ?? "", "base64")
			.toString("utf8")
			.includes("OTHER")
	)
		throw new Error(`toBase64 in the isolated world: ${multi.text.slice(0, 300)}`);
	const viaUrl = await dl({ url: "/article" });
	if (!viaUrl.text.includes("ARTICLE")) throw new Error(`url fetch: ${JSON.stringify(viaUrl).slice(0, 300)}`);
	const main = await dl({ code: "return { mime: 'text/plain', base64: btoa('main') }", world: "main" });
	if (main.text !== "main") throw new Error(`main world: ${JSON.stringify(main)}`);
	const rejects = async (tool: string, args: Record<string, unknown>, want: RegExp): Promise<void> => {
		try {
			const r = await relay.call(tool, args);
			throw new Error(`${tool} should have failed, got ${JSON.stringify(r).slice(0, 300)}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!want.test(msg)) throw new Error(`${tool} error lost its message: ${msg}`);
		}
	};
	await rejects("browser_download", { code: "return undefined" }, /got undefined/);
	await rejects("browser_eval", { code: "throw new Error('boom 502b1bb0')" }, /boom 502b1bb0/);
	await rejects("browser_eval", { code: "throw new Error('boom main')", world: "main" }, /boom main/);
}
