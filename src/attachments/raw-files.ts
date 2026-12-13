/**
 * Any file as a prompt attachment (Tom, 2026-12-13: "Can you make sitegeist accept arbitrary files as prompt
 * attachments. I just tried pulling an mp4 into it and got an error message").
 *
 * pi-web-ui's loadAttachment reads pdf/docx/pptx/xlsx/images/text into base64 (with extracted text and a preview)
 * and throws "Unsupported file type" for anything else; its composer also refuses files over 20 MB. The patched
 * composer (scripts/build.mjs) calls loadPanelAttachment instead:
 *  - a file the panel can read itself and at most 20 MB goes exactly as before;
 *  - anything else (an mp4, a zip, a 300 MB PDF, a HEIC photo the model API cannot take, a PDF the reader chokes on)
 *    becomes a "raw file" in an agent (R730) chat: its bytes are never read in the browser; the File rides on the
 *    attachment as `blob` and is streamed to the agent's host on send (relay POST .../files/raw);
 *  - a browser-only chat cannot take a raw file (there is no host to put it on) and says so.
 *
 * No browser or pi-web-ui runtime imports: the composer passes its own loadAttachment in, and the module is
 * unit-tested with node --test (tests/raw-files.test.ts).
 */
import type { Attachment } from "@mariozechner/pi-web-ui";

/** What pi-web-ui's composer could always take: read in the browser, sent as base64. */
export const READABLE_MAX_BYTES = 20 * 1024 * 1024;
/** Raw files: the relay's cap for POST .../files/raw. */
export const RAW_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Image types the model APIs take inline; any other image is a file for the agent, not a picture for the model. */
const MODEL_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** A composer attachment; `blob` is set on raw files only and must never be serialised (stored-messages strips it). */
export type PanelAttachment = Attachment & { blob?: Blob };
export type RawFileAttachment = Attachment & { blob: Blob };

export const isRawFile = (a: Attachment): a is RawFileAttachment =>
	typeof Blob !== "undefined" && (a as PanelAttachment).blob instanceof Blob;

/** An attachment that was raw (empty content, no extracted text) but whose File is gone, e.g. after a panel reload. */
export const isLostRawFile = (a: Attachment): boolean =>
	!isRawFile(a) && a.type === "document" && a.content === "" && a.extractedText === undefined;

export const formatBytes = (bytes: number): string =>
	bytes >= 1024 * 1024 * 1024
		? `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
		: bytes >= 1024 * 1024
			? `${Math.round(bytes / (1024 * 1024))} MB`
			: `${Math.max(1, Math.round(bytes / 1024))} KB`;

export interface FileLike {
	name: string;
	type: string;
	size: number;
}

function rawFile<F extends FileLike>(file: F): Attachment & { blob: F } {
	return {
		id: `${file.name}_${Date.now()}_${Math.random()}`,
		type: "document",
		fileName: file.name || "attachment.bin",
		mimeType: file.type || "application/octet-stream",
		size: file.size,
		content: "",
		blob: file,
	};
}

/**
 * The composer's loader. `load` is pi-web-ui's loadAttachment; `agentChat` = the chat runs on the R730 (prime
 * provider). Throws an Error whose message is shown to Tom as is.
 */
export async function loadPanelAttachment<F extends FileLike>(
	file: F,
	load: (file: F) => Promise<Attachment>,
	agentChat: boolean,
): Promise<Attachment | (Attachment & { blob: F })> {
	const unsupportedImage = file.type.startsWith("image/") && !MODEL_IMAGE_TYPES.has(file.type);
	let readError: unknown;
	if (file.size <= READABLE_MAX_BYTES && !(agentChat && unsupportedImage)) {
		try {
			return await load(file);
		} catch (err) {
			readError = err;
		}
	}
	if (!agentChat) {
		const why =
			file.size > READABLE_MAX_BYTES
				? `it is ${formatBytes(file.size)} and this chat takes up to ${formatBytes(READABLE_MAX_BYTES)}`
				: `this chat can only read images, PDFs, Office files and text (${readError instanceof Error ? readError.message : String(readError)})`;
		throw new Error(
			`${file.name} cannot be attached: ${why}. This chat runs in the browser only; an agent chat takes any file up to ${formatBytes(RAW_FILE_MAX_BYTES)}.`,
		);
	}
	if (file.size > RAW_FILE_MAX_BYTES)
		throw new Error(`${file.name} is ${formatBytes(file.size)}; the limit is ${formatBytes(RAW_FILE_MAX_BYTES)}.`);
	if (file.size === 0) throw new Error(`${file.name} is empty.`);
	return rawFile(file);
}

/** A copy without the File, for anything that is serialised (stored chat messages, sync). */
export function withoutBlob<T extends Attachment>(a: T): T {
	if (!("blob" in a)) return a;
	const { blob: _blob, ...rest } = a as T & { blob?: unknown };
	// rest is T minus one optional fork field; the pi-web-ui Attachment shape is unchanged.
	return rest as T;
}
