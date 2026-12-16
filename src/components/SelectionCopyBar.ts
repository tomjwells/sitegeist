/**
 * Copy bar over a selection in the chat (Tom, 2026-12-16: "if I highlight ... are we able to have copy as markdown or
 * copy as latex buttons please"). Select text in a message → a small bar above it: Markdown · LaTeX. Click copies the
 * selection in that form (src/utils/selection-markdown.ts) and says "Copied". The bar's mousedown is cancelled, so the
 * click does not clear the selection. Hidden for the prompt box, on Escape, typing, scroll and an empty selection.
 * Plain DOM (no Lit) so it can sit on document.body above everything.
 */
import { selectionToLatex, selectionToMarkdown } from "../utils/selection-markdown.js";

const MESSAGE_AREA = "assistant-message, user-message, sitegeist-user-message, tool-message, markdown-block";

let bar: HTMLDivElement | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function chatSelection(): { selection: Selection; rect: DOMRect } | undefined {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
	const range = selection.getRangeAt(0);
	const anchor = range.commonAncestorContainer;
	const el = anchor instanceof Element ? anchor : anchor.parentElement;
	if (!el || el.closest("message-editor, textarea, input, [contenteditable]")) return undefined;
	const inChat = el.closest(MESSAGE_AREA) !== null || el.querySelector(MESSAGE_AREA) !== null;
	if (!inChat || !selection.toString().trim()) return undefined;
	const rect = range.getBoundingClientRect();
	if (rect.width === 0 && rect.height === 0) return undefined;
	return { selection, rect };
}

function hide(): void {
	if (bar) bar.style.display = "none";
}

function button(label: string, title: string, convert: (s: Selection) => string): HTMLButtonElement {
	const b = document.createElement("button");
	b.type = "button";
	b.textContent = label;
	b.title = title;
	b.className = "sg-selcopy-btn px-2 py-0.5 rounded hover:bg-accent text-foreground";
	b.dataset.label = label;
	b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection
	b.addEventListener("click", (e) => {
		e.preventDefault();
		const selection = window.getSelection();
		if (!selection || selection.isCollapsed) {
			hide();
			return;
		}
		const text = convert(selection) || selection.toString();
		void navigator.clipboard.writeText(text).then(
			() => {
				b.textContent = "Copied";
				clearTimeout(hideTimer);
				hideTimer = setTimeout(() => {
					b.textContent = label;
					hide();
				}, 1000);
			},
			(err: unknown) => {
				b.textContent = "Copy failed";
				console.error("[SelectionCopyBar] copy failed", err);
			},
		);
	});
	return b;
}

function ensureBar(): HTMLDivElement {
	if (bar) return bar;
	const el = document.createElement("div");
	el.className =
		"sg-selection-copy-bar fixed z-[1000] flex items-center gap-1 rounded-md border border-border bg-popover px-1 py-0.5 text-xs shadow-md";
	el.style.display = "none";
	el.setAttribute("role", "toolbar");
	el.setAttribute("aria-label", "Copy selection");
	const label = document.createElement("span");
	label.className = "px-1 text-muted-foreground";
	label.textContent = "Copy as";
	el.append(
		label,
		button("Markdown", "Copy the selection as Markdown", selectionToMarkdown),
		button("LaTeX", "Copy the selection as LaTeX (body fragment for Overleaf)", selectionToLatex),
	);
	el.addEventListener("mousedown", (e) => e.preventDefault());
	document.body.append(el);
	bar = el;
	return el;
}

function place(): void {
	const found = chatSelection();
	if (!found) {
		hide();
		return;
	}
	const el = ensureBar();
	el.style.display = "flex";
	const { rect } = found;
	const width = el.offsetWidth;
	const height = el.offsetHeight;
	const left = Math.min(Math.max(4, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 4);
	const above = rect.top - height - 6;
	const top = above >= 4 ? above : Math.min(rect.bottom + 6, window.innerHeight - height - 4);
	el.style.left = `${Math.round(left)}px`;
	el.style.top = `${Math.round(top)}px`;
}

let placeTimer: ReturnType<typeof setTimeout> | undefined;
const schedule = (): void => {
	clearTimeout(placeTimer);
	placeTimer = setTimeout(place, 120);
};

export function installSelectionCopyBar(): void {
	document.addEventListener("selectionchange", () => {
		const s = window.getSelection();
		if (!s || s.isCollapsed) hide();
		else schedule();
	});
	document.addEventListener("mouseup", schedule);
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" || !e.shiftKey) hide();
	});
	document.addEventListener("scroll", schedule, true); // follows the selection; hidden when it leaves the view
	window.addEventListener("resize", hide);
}
