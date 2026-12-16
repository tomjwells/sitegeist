/**
 * "Copy answer as LaTeX" in an answer's footer, next to the Markdown copy button (Tom, 2026-12-16). Converts what the
 * answer shows (its rendered markdown blocks, maths from their source) with the same emitter as the selection bar.
 * Imported by the patched pi-web-ui Messages.js (scripts/build.mjs); no prime-client import (see the build log gotcha).
 */
import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { elementsTo } from "../utils/selection-markdown.js";

@customElement("sg-copy-latex")
export class CopyLatexButton extends LitElement {
	@state() private copied = false;

	protected override createRenderRoot(): HTMLElement | DocumentFragment {
		return this;
	}

	private async copy(): Promise<void> {
		const message = this.closest("assistant-message");
		const blocks = message ? [...message.querySelectorAll("markdown-block")] : [];
		const tex = elementsTo(blocks, "tex");
		if (!tex) return;
		try {
			await navigator.clipboard.writeText(tex);
			this.copied = true;
			setTimeout(() => {
				this.copied = false;
			}, 1200);
		} catch (err) {
			console.error("[CopyLatexButton] copy failed", err);
		}
	}

	override render() {
		return html`<button type="button" class="sg-copy-tex h-6 px-1 rounded text-[10px] font-semibold text-muted-foreground hover:text-foreground hover:bg-accent" title="Copy answer as LaTeX" @click=${() => void this.copy()}>${this.copied ? "✓" : "TeX"}</button>`;
	}
}

declare global {
	interface HTMLElementTagNameMap {
		"sg-copy-latex": CopyLatexButton;
	}
}
