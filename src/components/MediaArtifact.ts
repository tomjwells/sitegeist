/**
 * Video and audio artifacts play in the panel (Tom, 2026-11-27: "Yes build a player. Make sure downloading from there
 * is easy too though"). Before this, pi-web-ui showed a `.mp4` as GenericArtifact: "Preview not available for this
 * file type" and a download icon. Agents send Manim videos with telegram_attach (the `video` command); in a sitegeist
 * session those arrive here as base64 artifacts.
 *
 * The bytes go into a blob: URL with the type from the file extension and play in the browser's own <video>/<audio>
 * controls (play, seek, volume, speed, fullscreen, picture-in-picture). Downloading: the usual download icon in the
 * artifact header, and a labelled "Download <name> (size)" button under the player, so it is one click either way.
 * The blob: URL lives only while the element is in the DOM: revoked on rewrite and on removal, made again on return
 * (same pattern as PdfArtifact.ts). scripts/build.mjs patches pi-web-ui's ArtifactsPanel to build this element for
 * the extensions in MEDIA_TYPES.
 */
import { Button } from "@mariozechner/mini-lit/dist/Button.js";
import { icon } from "@mariozechner/mini-lit/dist/icons.js";
import { html, type TemplateResult } from "lit";
import { customElement, state } from "lit/decorators.js";
import { Download } from "lucide";
// Not from the package index: the index re-exports ArtifactsPanel, which imports this file through the build patch.
import { ArtifactElement } from "../../node_modules/@mariozechner/pi-web-ui/dist/tools/artifacts/ArtifactElement.js";

/** File extension → MIME type and which element plays it. */
export const MEDIA_TYPES: Readonly<Record<string, { mime: string; kind: "video" | "audio" }>> = {
	mp4: { mime: "video/mp4", kind: "video" },
	m4v: { mime: "video/mp4", kind: "video" },
	webm: { mime: "video/webm", kind: "video" },
	mov: { mime: "video/quicktime", kind: "video" },
	ogv: { mime: "video/ogg", kind: "video" },
	mp3: { mime: "audio/mpeg", kind: "audio" },
	m4a: { mime: "audio/mp4", kind: "audio" },
	wav: { mime: "audio/wav", kind: "audio" },
	ogg: { mime: "audio/ogg", kind: "audio" },
	oga: { mime: "audio/ogg", kind: "audio" },
	opus: { mime: "audio/ogg", kind: "audio" },
	flac: { mime: "audio/flac", kind: "audio" },
};

export function mediaTypeOf(filename: string): { mime: string; kind: "video" | "audio" } | undefined {
	const ext = filename.split(".").pop()?.toLowerCase() ?? "";
	return Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : undefined;
}

/** Used by the build patch on ArtifactsPanel.getFileType. */
export function isMediaFilename(filename: string): boolean {
	return mediaTypeOf(filename) !== undefined;
}

/** Artifact content (base64, optionally a data: URL) to bytes. Throws a readable error for anything else. */
export function decodeMediaContent(content: string): Uint8Array<ArrayBuffer> {
	const base64 = content.startsWith("data:") ? content.slice(content.indexOf(",") + 1) : content;
	let binary: string;
	try {
		binary = atob(base64);
	} catch {
		throw new Error("The artifact content is not base64-encoded media data.");
	}
	if (binary.length === 0) throw new Error("The artifact is empty.");
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

@customElement("sg-media-artifact")
export class SitegeistMediaArtifact extends ArtifactElement {
	private _content = "";
	private bytes: Uint8Array<ArrayBuffer> | undefined;
	@state() private error: string | undefined;
	@state() private playError: string | undefined;
	@state() private blobUrl: string | undefined;

	get content(): string {
		return this._content;
	}

	set content(value: string) {
		if (value === this._content && (this.bytes || this.error)) return;
		this._content = value;
		this.error = undefined;
		this.playError = undefined;
		this.bytes = undefined;
		try {
			this.bytes = decodeMediaContent(value);
		} catch (err) {
			this.error = err instanceof Error ? err.message : String(err);
		}
		this.releaseBlobUrl();
		if (this.isConnected) this.ensureBlobUrl();
		this.requestUpdate();
	}

	private get type(): { mime: string; kind: "video" | "audio" } {
		return mediaTypeOf(this.filename) ?? { mime: "application/octet-stream", kind: "video" };
	}

	protected override createRenderRoot(): HTMLElement | DocumentFragment {
		return this;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		this.style.display = "block";
		this.style.height = "100%";
		this.ensureBlobUrl();
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		this.releaseBlobUrl();
	}

	private ensureBlobUrl(): void {
		if (this.blobUrl || !this.bytes) return;
		this.blobUrl = URL.createObjectURL(new Blob([this.bytes], { type: this.type.mime }));
	}

	private releaseBlobUrl(): void {
		if (!this.blobUrl) return;
		URL.revokeObjectURL(this.blobUrl);
		this.blobUrl = undefined;
	}

	/** Saves the file through an <a download> on a fresh blob: URL (the browser's normal download, Downloads folder). */
	private saveFile = (): void => {
		if (!this.bytes) return;
		const url = URL.createObjectURL(new Blob([this.bytes], { type: this.type.mime }));
		const a = document.createElement("a");
		a.href = url;
		a.download = this.filename;
		a.click();
		// Firefox starts the download asynchronously: revoking at once can cancel it.
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	};

	getHeaderButtons(): TemplateResult {
		return html`<div class="flex items-center gap-1 sg-media-download-header">
			${this.bytes ? Button({ variant: "ghost", size: "sm", onClick: this.saveFile, title: "Download", children: icon(Download, "sm") }) : ""}
		</div>`;
	}

	private onMediaError = (): void => {
		this.playError =
			"This browser cannot play the file (codec not supported). Download it and open it in a video player.";
	};

	protected override render(): TemplateResult {
		if (this.error) {
			return html`<div class="h-full flex items-center justify-center bg-background p-4">
				<div class="sg-media-error bg-destructive/10 border border-destructive text-destructive p-4 rounded-lg max-w-2xl">
					<div class="font-medium mb-1">Error loading ${this.filename}</div>
					<div class="text-sm opacity-90">${this.error}</div>
				</div>
			</div>`;
		}
		if (!this.blobUrl) return html``;
		const player =
			this.type.kind === "audio"
				? html`<audio class="sg-media-player w-full max-w-xl" controls preload="metadata" src=${this.blobUrl}
						@error=${this.onMediaError}></audio>`
				: html`<video class="sg-media-player block max-w-full min-h-0 flex-1 object-contain bg-black rounded"
						controls preload="auto" playsinline src=${this.blobUrl} @error=${this.onMediaError}></video>`;
		return html`<div class="h-full flex flex-col items-center justify-center gap-3 bg-background p-3 min-h-0">
			${player}
			${this.playError ? html`<div class="sg-media-play-error text-sm text-destructive text-center">${this.playError}</div>` : ""}
			<div class="sg-media-download flex-none">
				${
					this.bytes
						? Button({
								variant: "outline",
								size: "sm",
								onClick: this.saveFile,
								title: `Save ${this.filename} to your Downloads folder`,
								children: html`${icon(Download, "sm")}<span>Download ${this.filename} (${formatBytes(this.bytes.length)})</span>`,
							})
						: ""
				}
			</div>
		</div>`;
	}
}

declare global {
	interface HTMLElementTagNameMap {
		"sg-media-artifact": SitegeistMediaArtifact;
	}
}
