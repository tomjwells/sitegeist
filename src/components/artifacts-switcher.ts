/**
 * Artifact switcher for a narrow panel (Tom, 2026-12-20: "can you improve the artifacts view when there's many
 * artifacts and I have the viewport for sitegeist relatively thin"; his 493 px panel showed 2.5 of 8 tab names, no
 * count, and the rest only by scrolling the strip sideways).
 *
 * When all tabs fit, pi-web-ui's tab strip stays as it is. When they do not, the strip is hidden and one row takes
 * its place: ‹ › (previous / next, fixed at the left so repeated clicks need no pointer movement), then the active
 * file name (truncated) with "3 / 8" and a chevron. A click on the name opens a list of every artifact (image
 * previews, full names); a click on a row shows it. Escape closes only the list; ← / → switch artifacts when the
 * artifacts cover the chat (overlay below 800 px, maximized, the fullscreen window) or focus is in the panel.
 *
 * Wired into pi-web-ui's compiled ArtifactsPanel by exact-string patches in scripts/build.mjs: the tab bar gets
 * `artifactSwitcher(...)` before the strip, and the strip's hidden class from `artifactTabsHidden(...)`.
 */
import { icon } from "@mariozechner/mini-lit/dist/icons.js";
import type { ArtifactsPanel } from "@mariozechner/pi-web-ui";
import { html, type TemplateResult } from "lit";
import { ChevronDown, ChevronLeft, ChevronRight, File, FileCode, FileText, Film } from "lucide";
import { isArtifactsViewer } from "./artifacts-fullscreen.js";
import { artifactsMaximizeActive } from "./artifacts-maximize.js";

interface ArtifactLike {
	filename: string;
	content: string;
}

/** Per panel: what was rendered last (for keys and the resize check) and the switcher's own state. */
interface PanelState {
	artifacts: ArtifactLike[];
	active: string | undefined;
	show: (filename: string) => void;
	/** The tabs do not fit: show the switcher. */
	switcher: boolean;
	listOpen: boolean;
	/** The row the keyboard points at while the list is open. */
	listIndex: number;
	/** The active artifact when the list was opened: a change of artifact closes it. */
	listFor: string | undefined;
	observer?: ResizeObserver;
	observedBar?: Element;
}

const panels = new Map<ArtifactsPanel, PanelState>();
/** Font of a tab name, read from a rendered tab (kept for when the strip is hidden). */
let tabFont = "";
let canvas: CanvasRenderingContext2D | null | undefined;

/** Width of a tab button: its name in the tab font plus px-3 on both sides. */
function tabWidth(name: string): number {
	if (canvas === undefined) canvas = document.createElement("canvas").getContext("2d");
	if (!canvas) return name.length * 7.3 + 24;
	canvas.font = tabFont || "12px monospace";
	return Math.ceil(canvas.measureText(name).width) + 24 + 1;
}

/** Below this many spare pixels the switcher stays (no flicker at the threshold). */
const HYSTERESIS_PX = 16;

function decide(panel: ArtifactsPanel, s: PanelState): void {
	const bar = panel.querySelector(".sg-artifact-bar");
	const actions = panel.querySelector(".sg-artifact-actions");
	if (!(bar instanceof HTMLElement) || !(actions instanceof HTMLElement)) return;
	if (s.observedBar !== bar) {
		s.observer?.disconnect();
		s.observer = new ResizeObserver(() => decide(panel, s));
		s.observer.observe(bar);
		s.observedBar = bar;
	}
	const span = panel.querySelector(".sg-artifact-tabs button span");
	if (span instanceof HTMLElement && span.getClientRects().length > 0) {
		const cs = getComputedStyle(span);
		tabFont = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
	}
	const available = bar.clientWidth - actions.offsetWidth;
	if (available <= 0) return; // not laid out (hidden panel)
	const needed = s.artifacts.reduce((sum, a) => sum + tabWidth(a.filename), 0);
	const next = s.switcher ? needed > available - HYSTERESIS_PX : needed > available;
	if (next !== s.switcher) {
		s.switcher = next;
		if (!next) s.listOpen = false;
		panel.requestUpdate();
	}
}

function stateOf(panel: ArtifactsPanel): PanelState {
	let s = panels.get(panel);
	if (!s) {
		s = {
			artifacts: [],
			active: undefined,
			show: () => {},
			switcher: false,
			listOpen: false,
			listIndex: 0,
			listFor: undefined,
		};
		panels.set(panel, s);
		panel.addController({
			hostUpdated: () => {
				const st = panels.get(panel);
				if (st) requestAnimationFrame(() => decide(panel, st));
			},
			hostDisconnected: () => {
				panels.get(panel)?.observer?.disconnect();
				panels.delete(panel);
			},
		});
	}
	return s;
}

const IMAGE_MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	bmp: "image/bmp",
	ico: "image/x-icon",
};
const extOf = (name: string): string => name.split(".").pop()?.toLowerCase() ?? "";

/** A small preview for an image artifact (as pi-web-ui's ImageArtifact builds its src), else a type icon. */
function thumb(a: ArtifactLike): TemplateResult {
	const ext = extOf(a.filename);
	const mime = IMAGE_MIME[ext];
	if (mime && a.content) {
		const src = a.content.startsWith("data:") ? a.content : `data:${mime};base64,${a.content}`;
		return html`<img class="sg-artifact-thumb h-10 w-14 shrink-0 rounded object-cover bg-muted" src=${src} alt="" loading="lazy" decoding="async" />`;
	}
	const kind = ["mp4", "webm", "mov", "mp3", "wav", "ogg", "m4a"].includes(ext)
		? Film
		: ["html", "js", "ts", "json", "css", "py", "sh"].includes(ext)
			? FileCode
			: ["md", "txt", "csv", "pdf", "docx", "xlsx"].includes(ext)
				? FileText
				: File;
	return html`<span class="sg-artifact-thumb flex h-10 w-14 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground">${icon(kind, "sm")}</span>`;
}

function step(s: PanelState, by: number): void {
	const i = s.artifacts.findIndex((a) => a.filename === s.active);
	const next = s.artifacts[i + by];
	if (i >= 0 && next) s.show(next.filename);
}

function closeList(panel: ArtifactsPanel, s: PanelState): void {
	if (!s.listOpen) return;
	s.listOpen = false;
	panel.requestUpdate();
}

/** Whether the strip is hidden (the switcher stands in for it). */
export function artifactTabsHidden(panel: ArtifactsPanel): boolean {
	return panels.get(panel)?.switcher === true;
}

/** The switcher row (empty while the tabs fit) and, when open, the list under the tab bar. */
export function artifactSwitcher(
	panel: ArtifactsPanel,
	artifacts: ArtifactLike[],
	active: string | undefined,
	show: (filename: string) => void,
): TemplateResult | string {
	const s = stateOf(panel);
	s.artifacts = artifacts;
	s.active = active;
	s.show = show;
	if (s.listOpen && s.listFor !== active) s.listOpen = false;
	if (!s.switcher) return "";
	const index = artifacts.findIndex((a) => a.filename === active);
	const name = active ?? "";
	const arrow =
		"sg-artifact-step flex h-8 w-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent";
	return html`<div class="sg-artifact-switcher flex min-w-0 flex-1 items-center gap-0.5 pl-1">
		<button class="${arrow} sg-artifact-prev" title="Previous artifact (←)" ?disabled=${index <= 0} @click=${() => step(s, -1)}>
			${icon(ChevronLeft, "sm")}
		</button>
		<button
			class="${arrow} sg-artifact-next"
			title="Next artifact (→)"
			?disabled=${index < 0 || index >= artifacts.length - 1}
			@click=${() => step(s, 1)}
		>
			${icon(ChevronRight, "sm")}
		</button>
		<button
			class="sg-artifact-picker flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-2 text-primary hover:bg-secondary"
			title=${name}
			aria-expanded=${s.listOpen ? "true" : "false"}
			@click=${() => {
				s.listOpen = !s.listOpen;
				s.listFor = active;
				s.listIndex = Math.max(index, 0);
				panel.requestUpdate();
				if (s.listOpen) revealPointed(panel, s);
			}}
		>
			<span class="sg-artifact-name min-w-0 truncate font-mono text-xs">${name}</span>
			<span class="sg-artifact-count shrink-0 text-xs text-muted-foreground">${index + 1} / ${artifacts.length}</span>
			<span class="shrink-0 text-muted-foreground">${icon(ChevronDown, "xs")}</span>
		</button>
	</div>
	${s.listOpen ? list(panel, s) : ""}`;
}

function list(panel: ArtifactsPanel, s: PanelState): TemplateResult {
	return html`<div
		class="sg-artifact-list absolute left-0 right-0 top-full z-50 overflow-y-auto border-b border-border bg-background shadow-xl"
		style="max-height: 70vh;"
		role="listbox"
	>
		${s.artifacts.map((a, i) => {
			const current = a.filename === s.active;
			const pointed = i === s.listIndex;
			return html`<button
				class="sg-artifact-row flex w-full items-center gap-3 px-3 py-1.5 text-left ${current ? "text-primary" : "text-foreground"} ${pointed ? "bg-secondary" : "hover:bg-secondary"}"
				role="option"
				aria-selected=${current ? "true" : "false"}
				data-filename=${a.filename}
				@click=${() => {
					s.listOpen = false;
					s.show(a.filename);
					panel.requestUpdate();
				}}
			>
				${thumb(a)}
				<span class="min-w-0 flex-1 break-all font-mono text-xs">${a.filename}</span>
				${current ? html`<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"></span>` : ""}
			</button>`;
		})}
	</div>`;
}

// Scroll the pointed row into view whenever the list renders.
function revealPointed(panel: ArtifactsPanel, s: PanelState): void {
	requestAnimationFrame(() => {
		const row = panel.querySelectorAll(".sg-artifact-row")[s.listIndex];
		if (row instanceof HTMLElement) row.scrollIntoView({ block: "nearest" });
	});
}

const editable = (t: EventTarget | null): boolean =>
	t instanceof HTMLInputElement ||
	t instanceof HTMLTextAreaElement ||
	t instanceof HTMLSelectElement ||
	(t instanceof HTMLElement && t.isContentEditable);

/** The panel on screen, with artifacts, covering the chat or holding the focus: arrow keys are for it. */
function keysFor(panel: ArtifactsPanel, s: PanelState): boolean {
	if (panel.collapsed || s.artifacts.length === 0 || panel.getClientRects().length === 0) return false;
	if (panel.getBoundingClientRect().width === 0) return false;
	return (
		panel.overlay || isArtifactsViewer() || artifactsMaximizeActive(panel) || panel.contains(document.activeElement)
	);
}

// Capture phase, registered when this module loads (before the side panel's and the viewer window's own Escape
// handling): with the list open, Escape only closes the list.
window.addEventListener(
	"keydown",
	(e) => {
		for (const [panel, s] of panels) {
			if (s.listOpen) {
				if (e.key === "Escape") {
					e.preventDefault();
					e.stopImmediatePropagation();
					closeList(panel, s);
					return;
				}
				if (e.key === "ArrowDown" || e.key === "ArrowUp") {
					e.preventDefault();
					s.listIndex = Math.min(
						Math.max(s.listIndex + (e.key === "ArrowDown" ? 1 : -1), 0),
						s.artifacts.length - 1,
					);
					panel.requestUpdate();
					revealPointed(panel, s);
					return;
				}
				if (e.key === "Enter") {
					const pick = s.artifacts[s.listIndex];
					if (pick) {
						e.preventDefault();
						s.listOpen = false;
						s.show(pick.filename);
						panel.requestUpdate();
					}
					return;
				}
			}
			if (
				(e.key === "ArrowLeft" || e.key === "ArrowRight") &&
				!e.altKey &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.shiftKey
			) {
				if (editable(e.target) || !keysFor(panel, s)) continue;
				e.preventDefault();
				step(s, e.key === "ArrowRight" ? 1 : -1);
				return;
			}
		}
	},
	true,
);

// A click outside the switcher and its list closes the list.
window.addEventListener(
	"pointerdown",
	(e) => {
		for (const [panel, s] of panels) {
			if (!s.listOpen) continue;
			const t = e.target;
			if (
				t instanceof Node &&
				(panel.querySelector(".sg-artifact-list")?.contains(t) ||
					panel.querySelector(".sg-artifact-picker")?.contains(t))
			)
				continue;
			closeList(panel, s);
		}
	},
	true,
);
