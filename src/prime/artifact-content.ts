/**
 * What an R730 file becomes in the artifacts panel: text for anything that is text, base64 for binaries (what
 * ImageArtifact / PdfArtifact / MediaArtifact / Excel / Docx expect).
 *
 * Tom, 2026-12-20 (screenshot of `server.py` showing "IiIiV2ViIHNlcnZlciBm…"): "this isn't very helpful". The panel
 * decided by a list of extensions that had no `.py` (nor .sh, .rs, .go, .toml, …), so a Python file stayed base64.
 * Now the bytes decide: a file whose type is not a binary one and whose bytes are UTF-8 without a NUL is text.
 *
 * Tom, 2026-12-25 (photo of an HTML page showing a wall of base64): "Ehhh. What!?". The page had Mermaid inlined, and
 * that library holds one raw U+0001 in a string; any control character used to mean "binary". So a type the panel
 * shows as text or renders (html, svg, md, …) is now ALWAYS text, and elsewhere only a NUL means binary (git's rule).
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
/** Types that are text whatever their bytes: the panel renders or highlights them, so base64 is never right. */
const TEXT_EXT = new Set([
	"html",
	"htm",
	"svg",
	"md",
	"markdown",
	"txt",
	"json",
	"jsonl",
	"csv",
	"tsv",
	"js",
	"mjs",
	"cjs",
	"ts",
	"tsx",
	"jsx",
	"css",
	"xml",
	"yaml",
	"yml",
	"log",
	"py",
	"sh",
	"toml",
	"ini",
]);
const extOf = (filename: string): string => filename.split(".").pop()?.toLowerCase() ?? "";

/** A binary type by name: never shown as text. */
export const isBinaryFilename = (filename: string): boolean => BINARY_EXT.has(extOf(filename));

const isTextFile = (filename: string, mime = ""): boolean => TEXT_EXT.has(extOf(filename)) || /^text\//i.test(mime);

/** The bytes as text, or undefined when they are not UTF-8. */
function utf8(bytes: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

function bytesOf(base64: string): Uint8Array | undefined {
	try {
		return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
	} catch {
		return undefined;
	}
}

/** A file the R730 sent (base64) as artifact content: its text, or the base64 for a binary. */
export function artifactContent(filename: string, dataBase64: string, mime?: string): string {
	if (isBinaryFilename(filename)) return dataBase64;
	const bytes = bytesOf(dataBase64);
	if (!bytes) return dataBase64;
	const text = utf8(bytes);
	if (isTextFile(filename, mime)) return text ?? new TextDecoder("utf-8").decode(bytes);
	return text === undefined || text.includes("\0") ? dataBase64 : text;
}

/** Strict base64: whole groups of four, `=` only as padding. A loop: a regular expression ran out of stack at 4 MB. */
function isStrictBase64(s: string): boolean {
	if (s.length === 0 || s.length % 4 !== 0) return false;
	const end = s.endsWith("==") ? s.length - 2 : s.endsWith("=") ? s.length - 1 : s.length;
	for (let i = 0; i < end; i++) {
		const c = s.charCodeAt(i);
		const ok =
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 47; /* A-Z a-z 0-9 + / */
		if (!ok) return false;
	}
	return true;
}

/**
 * Artifact content from a saved chat: a text file that an older panel stored as base64 comes back as its text.
 * Only content that is strict base64 (no spaces or newlines, at least 24 characters) and decodes to UTF-8 text with
 * at least one space or line break is changed, so real text is never touched.
 */
export function readableArtifactContent(filename: string, content: unknown): unknown {
	if (typeof content !== "string" || isBinaryFilename(filename)) return content;
	if (content.length < 24 || !isStrictBase64(content)) return content;
	const bytes = bytesOf(content);
	const text = bytes ? utf8(bytes) : undefined;
	if (text === undefined || !/\s/.test(text)) return content;
	return isTextFile(filename) || !text.includes("\0") ? text : content;
}
