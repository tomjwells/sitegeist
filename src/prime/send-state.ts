/**
 * The panel's own record of a send on a user message. A message Tom sends is shown at once; this says whether the
 * R730 has it yet. "sending": the POST is in flight. "failed": it did not get through (no connection, timeout,
 * relay error) and waits for a retry, automatic when the live connection comes back or by hand. A message with no
 * record was accepted by the R730. The record is a plain field on the message (`sgSend`), so a failed message
 * survives a panel reload with its state (2026-10-18, Tom on a train: a copy of his message that never left the
 * browser looked exactly like a sent one, and nothing offered a retry).
 */
import type { AgentMessage } from "@mariozechner/pi-agent-core";

export interface SendState {
	/** The panel's id for this send; a retry repeats it and the relay answers duplicate:true instead of a second prompt. */
	id: string;
	/**
	 * "queued": the R730 has it in its follow-up queue (sent with Queue / Alt+Enter while a turn ran); it runs when
	 * the current turn ends, and the bubble stays at the bottom of the chat until then (Tom, 2026-10-25).
	 */
	/**
	 * "unread": sent into a running turn (a steer) and accepted, but the agent has not read it yet (it reads at its next
	 * step). It can still be taken back without stopping the turn (Tom, 2026-12-20). Gone when the agent's echo arrives.
	 */
	state: "sending" | "failed" | "queued" | "unread";
	/** "followUp": sent with Queue / Alt+Enter - waits for the turn to end instead of steering it. */
	mode?: "followUp";
	/** Failed, and only a click sends it again (e.g. a queued message the relay no longer lists: cancelled elsewhere?). */
	hold?: boolean;
	/** Why the last attempt failed, short, for the bubble. */
	error?: string;
	/** When the last attempt started (ms since epoch). */
	at: number;
	/** Queued but held back (Tom, 2026-12-16): stays on the shelf, the relay does not send it when the turn ends. */
	held?: boolean;
	/** While big files go up (raw uploads): "video.mp4 45% (120 of 260 MB)". */
	progress?: string;
}

const SEND_FIELD = "sgSend";

export function sendStateOf(message: unknown): SendState | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	const raw: unknown = (message as Record<string, unknown>)[SEND_FIELD];
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	if (
		typeof r.id !== "string" ||
		(r.state !== "sending" && r.state !== "failed" && r.state !== "queued" && r.state !== "unread")
	)
		return undefined;
	return {
		id: r.id,
		state: r.state,
		at: typeof r.at === "number" ? r.at : 0,
		...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
		...(r.mode === "followUp" ? { mode: "followUp" as const } : {}),
		...(r.hold === true ? { hold: true } : {}),
		...(typeof r.progress === "string" && r.progress ? { progress: r.progress } : {}),
		...(r.held === true ? { held: true } : {}),
	};
}

/** A copy of the message with the send record set, or (undefined) removed. Always a new object, so Lit re-renders it. */
export function withSendState(message: AgentMessage, state: SendState | undefined): AgentMessage {
	const copy: Record<string, unknown> = Object.fromEntries(Object.entries(message));
	if (state) copy[SEND_FIELD] = state;
	else delete copy[SEND_FIELD];
	return copy as AgentMessage; // the same shape as `message`: only the panel's own field changed
}

/** In flight or failed: the R730 does not have it yet. */
export const isUnsent = (message: AgentMessage): boolean => {
	const s = sendStateOf(message)?.state;
	return s === "sending" || s === "failed";
};

/** In the R730's follow-up queue: runs when the current turn ends. */
export const isQueued = (message: AgentMessage): boolean => sendStateOf(message)?.state === "queued";

/**
 * Queue (Alt+Enter or the Queue button) instead of steer: the editor marks the send it is about to make, and
 * PrimeRemoteAgent.prompt() takes the mark. The mark only counts for a moment, so a send that never happened (empty
 * text) cannot turn a later Enter into a queued message.
 */
let nextSendQueued = 0;
let nextSendHeld = false;
export function markNextSendQueued(): void {
	nextSendQueued = Date.now();
	nextSendHeld = false;
}
/**
 * Hold (Alt+Shift+Enter or the Hold button; Tom, 2026-12-20: "it would be nicer actually to just send it direct in the
 * hold mode"): the message goes straight onto the queue shelf as held, mid-turn or idle, and stays there until Send
 * now or Release.
 */
export function markNextSendHeld(): void {
	nextSendQueued = Date.now();
	nextSendHeld = true;
}
export function takeNextSendMode(): { mode: "followUp"; held: boolean } | undefined {
	const marked = nextSendQueued;
	const held = nextSendHeld;
	nextSendQueued = 0;
	nextSendHeld = false;
	return marked > 0 && Date.now() - marked < 2000 ? { mode: "followUp", held } : undefined;
}

/** DOM event the user bubble dispatches for its Retry / Discard / Edit / Cancel buttons; the side panel routes it to the agent. */
export const SEND_ACTION_EVENT = "sg-send-action";
export interface SendActionDetail {
	id: string;
	action: "retry" | "discard" | "cancel" | "edit" | "send-now" | "hold" | "release" | "take-back" | "take-back-last";
}
export function sendActionOf(event: Event): SendActionDetail | undefined {
	const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
	if (typeof detail !== "object" || detail === null) return undefined;
	const d = detail as Record<string, unknown>;
	return typeof d.id === "string" &&
		(d.action === "retry" ||
			d.action === "discard" ||
			d.action === "cancel" ||
			d.action === "edit" ||
			d.action === "send-now" ||
			d.action === "hold" ||
			d.action === "release" ||
			d.action === "take-back" ||
			d.action === "take-back-last")
		? { id: d.id, action: d.action }
		: undefined;
}

/** A short reason for the bubble, from whatever fetch threw. */
export function describeSendError(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	const name = err instanceof Error ? err.name : "";
	if (name === "TimeoutError" || /timed out/i.test(message)) return "no answer from the R730";
	if (name === "TypeError" && /fetch|network/i.test(message)) return "no connection";
	return message.replace(/^prime relay POST \S+: /, "").slice(0, 120) || "send failed";
}
