import type { MessageRenderer } from "@mariozechner/pi-web-ui";
import { registerMessageRenderer } from "@mariozechner/pi-web-ui";
import { html } from "lit";
import { ref } from "lit/directives/ref.js";

/**
 * Earlier messages of an R730 chat (Tom, 2026-12-20: "Sitegeist not showing whole conversation history"). After a
 * compaction the R730 hands out the agent's current context only; the messages before it come in pages
 * (prime-agent.ts loadEarlier), and since 1.0.327 they are put in by themselves after the chat opens (fillEarlier;
 * Tom: "is it really too much to keep the whole conversation in the sitegeist chat UI"). Two display-only rows,
 * never stored or sent:
 *  - `earlier-messages`: the top row. While the pages come in by themselves, a status line "Loading earlier
 *    messages… (N left)". After a failed page, or past EARLIER_AUTO_MAX, a button "Show earlier messages (N)": a
 *    click loads a page, and so does scrolling it into view (after a pause, so the first paint, which starts at the
 *    top before the list scrolls to the end, does not load anything).
 *  - `compaction-marker`: a thin divider where the agent compacted ("the agent now works from a summary").
 */
export interface EarlierMessagesRow {
	role: "earlier-messages";
	sessionId: string;
	remaining: number;
	loading: boolean;
	/** The pages are being put in by themselves (prime-agent.ts fillEarlier): a status line, not a button. */
	auto?: boolean;
	error?: string;
	timestamp: number;
}

export interface CompactionMarkerMessage {
	role: "compaction-marker";
	/** The divider at the start of the agent's current context (the others mark older compactions). */
	current: boolean;
	timestamp: number;
}

declare module "@mariozechner/pi-agent-core" {
	interface CustomAgentMessages {
		"earlier-messages": EarlierMessagesRow;
		"compaction-marker": CompactionMarkerMessage;
	}
}

export const LOAD_EARLIER_EVENT = "sg-load-earlier";
export interface LoadEarlierDetail {
	sessionId: string;
	/** The row, to keep the reading position while the page goes in above it. */
	row: HTMLElement;
}

/** How long the row must stay in view before it loads by itself (the list scrolls to its end on open). */
const AUTO_LOAD_AFTER_MS = 600;
const observed = new WeakMap<Element, IntersectionObserver>();

function requestLoad(row: HTMLElement, sessionId: string): void {
	row.dispatchEvent(
		new CustomEvent<LoadEarlierDetail>(LOAD_EARLIER_EVENT, {
			detail: { sessionId, row },
			bubbles: true,
			composed: true,
		}),
	);
}

function inView(el: Element): boolean {
	const box = el.getBoundingClientRect();
	const scroller = el.closest(".overflow-y-auto");
	const view = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
	return box.bottom > view.top && box.top < view.bottom && box.height > 0;
}

function watch(el: Element | undefined, m: EarlierMessagesRow): void {
	if (!(el instanceof HTMLElement) || observed.has(el)) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const observer = new IntersectionObserver((entries) => {
		const visible = entries.some((e) => e.isIntersecting);
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		if (!visible) return;
		timer = setTimeout(() => {
			timer = undefined;
			if (!el.isConnected || !inView(el)) return;
			if (el.dataset.loading === "true" || el.dataset.error === "true") return; // after an error: click to retry
			requestLoad(el, el.dataset.session ?? m.sessionId);
		}, AUTO_LOAD_AFTER_MS);
	});
	observer.observe(el);
	observed.set(el, observer);
}

const earlierRenderer: MessageRenderer<EarlierMessagesRow> = {
	render: (m) => {
		if (m.auto)
			return html`<div class="sg-earlier-messages sg-earlier-auto mx-4 my-2 flex justify-center text-xs text-muted-foreground" data-auto="true">
				Loading earlier messages… (${m.remaining} left)
			</div>`;
		const label = m.loading
			? "Loading earlier messages…"
			: m.error
				? `Earlier messages did not load (${m.error}). Click to try again.`
				: `Show earlier messages (${m.remaining})`;
		return html`<div
			class="sg-earlier-messages mx-4 my-2 flex justify-center"
			data-session=${m.sessionId}
			data-loading=${m.loading ? "true" : "false"}
			data-error=${m.error ? "true" : "false"}
			${ref((el) => watch(el, m))}
			data-auto="false"
		>
			<button
				class="rounded-md border border-border px-3 py-1 text-xs text-muted-foreground hover:bg-secondary disabled:opacity-60"
				?disabled=${m.loading}
				@click=${(e: Event) => {
					const button = e.currentTarget;
					if (button instanceof HTMLElement && button.parentElement)
						requestLoad(button.parentElement, m.sessionId);
				}}
			>
				${label}
			</button>
		</div>`;
	},
};

const markerRenderer: MessageRenderer<CompactionMarkerMessage> = {
	render: (m) =>
		html`<div class="sg-compaction-marker mx-4 my-3 flex items-center gap-2 text-xs text-muted-foreground">
			<span class="h-px flex-1 bg-border"></span>
			<span>${m.current ? "Earlier messages above: the agent now works from a summary of them" : "Compacted here"}</span>
			<span class="h-px flex-1 bg-border"></span>
		</div>`,
};

export function registerEarlierMessagesRenderers(): void {
	registerMessageRenderer("earlier-messages", earlierRenderer);
	registerMessageRenderer("compaction-marker", markerRenderer);
}
