/**
 * What an R730 file becomes in the artifacts panel: text for anything that is text, base64 for binaries (what
 * ImageArtifact / PdfArtifact / MediaArtifact / Excel / Docx expect).
 *
 * Tom, 2026-12-20 (screenshot of `server.py` showing "IiIiV2ViIHNlcnZlciBm…"): "this isn't very helpful". The panel
 * decided by a list of extensions that had no `.py` (nor .sh, .rs, .go, .toml, …), so a Python file stayed base64.
 * Now the bytes decide: a file whose type is not a binary one and whose bytes are clean UTF-8 is text.
 * `readableArtifactContent` mends artifacts already saved as base64 when a chat is rebuilt from its history.
 */

const BINARY_EXT = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"bmp",
	"ico",
	"avif",
	"tif",
	"tiff",
	"heic",
	"pdf",
	"xlsx",
	"xls",
	"docx",
	"doc",
	"pptx",
	"zip",
	"gz",
	"tgz",
	"7z",
	"tar",
	"bin",
	"exe",
	"woff",
	"woff2",
	"ttf",
	"otf",
	"mp4",
	"webm",
	"mov",
	"mkv",
	"m4v",
	"mp3",
	"wav",
	"ogg",
	"oga",
	"m4a",
	"flac",
	"aac",
	"opus",
]);
const extOf = (filename: string): string => filename.split(".").pop()?.toLowerCase() ?? "";

/** A binary type by name: never shown as text. */
export const isBinaryFilename = (filename: string): boolean => BINARY_EXT.has(extOf(filename));

/** The bytes as text, or undefined when they are not clean UTF-8 text (NUL or other control characters). */
export function textOf(bytes: Uint8Array): string | undefined {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
	// Tab, newline, carriage return and form feed are text; any other C0 control character (or DEL) is not.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the check is about control characters
	return /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/.test(text) ? undefined : text;
}

function bytesOf(base64: string): Uint8Array | undefined {
	try {
		return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
	} catch {
		return undefined;
	}
}

/** A file the R730 sent (base64) as artifact content: its text, or the base64 for a binary. */
export function artifactContent(filename: string, dataBase64: string): string {
	if (isBinaryFilename(filename)) return dataBase64;
	const bytes = bytesOf(dataBase64);
	const text = bytes ? textOf(bytes) : undefined;
	return text ?? dataBase64;
}

const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Artifact content from a saved chat: a text file that was stored as base64 (before 1.0.325) comes back as its text.
 * Only content that is strict base64 (no spaces or newlines, at least 24 characters) and decodes to clean UTF-8 text
 * with at least one space or line break is changed, so real text is never touched.
 */
export function readableArtifactContent(filename: string, content: unknown): unknown {
	if (typeof content !== "string" || isBinaryFilename(filename)) return content;
	if (content.length < 24 || !STRICT_BASE64.test(content)) return content;
	const bytes = bytesOf(content);
	const text = bytes ? textOf(bytes) : undefined;
	return text !== undefined && /[\s]/.test(text) ? text : content;
}
