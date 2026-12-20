/**
 * Which message of the open chat can be taken back after the agent has read it: the chat's last user message (Tom, 2026-12-20: "I want to retract this. I hadn't finished writing it."; "pi offers rewind and branching kind
 * of things. Maybe those can be leveraged"). The chat's agent keeps this up to date; each user bubble listens and the
 * one that is the last draws the link (messages/UserMessageRenderer.ts). No imports, so the renderer can use it freely.
 */
export interface TakeBackState {
	/** The chat exists on the R730 (pi and prime can both rewind). */
	enabled: boolean;
	/** A turn is running: taking a read message back stops it first. */
	streaming: boolean;
	/** The last user message the agent has (object identity, with timestamp + text as the fallback). */
	last: unknown;
}

let state: TakeBackState = { enabled: false, streaming: false, last: undefined };
const listeners = new Set<() => void>();

export const takeBackState = (): TakeBackState => state;

export function setTakeBackState(next: TakeBackState): void {
	if (next.enabled === state.enabled && next.streaming === state.streaming && next.last === state.last) return;
	state = next;
	for (const l of listeners) l();
}

export function onTakeBackState(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

const fields = (m: unknown): { timestamp?: unknown; content?: unknown } =>
	typeof m === "object" && m !== null ? (m as { timestamp?: unknown; content?: unknown }) : {}; // read-only peek at two optional fields

/** Is `message` the one the store names? The same object, or the same time and content (a re-made copy). */
export function isTakeBackTarget(message: unknown): boolean {
	if (!state.enabled || state.last === undefined) return false;
	if (state.last === message) return true;
	const a = fields(state.last);
	const b = fields(message);
	return (
		a.timestamp !== undefined &&
		a.timestamp === b.timestamp &&
		JSON.stringify(a.content) === JSON.stringify(b.content)
	);
}
