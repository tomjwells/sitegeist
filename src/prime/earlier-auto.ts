/**
 * The whole conversation goes into the chat by itself (Tom, 2026-12-20: "is it really too much to keep the whole
 * conversation in the sitegeist chat UI"): after the chat opens, the earlier pages are put in above one after
 * another, up to this many messages. Measured in headless Chrome on the R730 (1 user message + 4 tool calls + 1
 * answer per round): 1,000 messages open in 3.3 s, a list re-render 9 ms, typing 5 ms per key; 3,000 messages
 * 11.6 s, 26 ms, 16 ms per key. Past the cap the row stays as a "Show earlier messages" button.
 */
export const EARLIER_AUTO_MAX = 2000;
/** Whether the background fill takes another page (pure: tests/earlier-auto.test.ts). */
export function shouldAutoLoadEarlier(e: { cursor: number; loadedCount: number }, max = EARLIER_AUTO_MAX): boolean {
	return e.cursor > 0 && e.loadedCount < max;
}
