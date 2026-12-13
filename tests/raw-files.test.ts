import assert from "node:assert/strict";
import test from "node:test";
import type { Attachment } from "@mariozechner/pi-web-ui";
import {
	isLostRawFile,
	isRawFile,
	loadPanelAttachment,
	RAW_FILE_MAX_BYTES,
	READABLE_MAX_BYTES,
	withoutBlob,
} from "../src/attachments/raw-files.ts";
import { buildAttachmentsSection } from "../src/prime/attachments-text.ts";

const MB = 1024 * 1024;
/** A File-like Blob claiming `size` without allocating it (size is a getter on Blob, so it is defined on the instance). */
const blobOf = (name: string, type: string, size: number): Blob & { name: string } => {
	const b = new Blob([new Uint8Array(Math.min(size, 16))], { type });
	Object.defineProperties(b, { name: { value: name }, size: { value: size } });
	// defineProperties added `name`; the Blob type does not know it.
	return b as Blob & { name: string };
};
const unsupported = async (f: { type: string }): Promise<Attachment> => {
	throw new Error(`Unsupported file type: ${f.type}`);
};
const readable = async (f: { name: string; type: string; size: number }): Promise<Attachment> => ({
	id: "x",
	type: "document",
	fileName: f.name,
	mimeType: f.type,
	size: f.size,
	content: "QUJD",
	extractedText: "ABC",
});

test("an mp4 in an agent chat becomes a raw file; its bytes are not read", async () => {
	let loads = 0;
	const file = blobOf("clip.mp4", "video/mp4", 300 * MB);
	const a = await loadPanelAttachment(
		file,
		async (f) => {
			loads++;
			return unsupported(f);
		},
		true,
	);
	assert.equal(loads, 0, "over 20 MB: pi-web-ui's loader is never called");
	assert.ok(isRawFile(a));
	assert.equal(a.type, "document");
	assert.equal(a.content, "");
	assert.equal(a.mimeType, "video/mp4");
	assert.equal(a.size, 300 * MB);
});

test("a small unsupported file in an agent chat is raw too", async () => {
	const a = await loadPanelAttachment(blobOf("a.zip", "application/zip", 2000), unsupported, true);
	assert.ok(isRawFile(a));
});

test("a readable small file goes exactly as before", async () => {
	const a = await loadPanelAttachment(blobOf("cv.pdf", "application/pdf", 2000), readable, true);
	assert.ok(!isRawFile(a));
	assert.equal(a.extractedText, "ABC");
});

test("a 25 MB PDF is raw in an agent chat, refused in a browser chat", async () => {
	const big = blobOf("big.pdf", "application/pdf", 25 * MB);
	assert.ok(isRawFile(await loadPanelAttachment(big, readable, true)));
	await assert.rejects(
		loadPanelAttachment(big, readable, false),
		/big\.pdf cannot be attached: it is 25 MB.*agent chat takes any file/,
	);
});

test("HEIC (no model API takes it) is a file for the agent, not an inline image", async () => {
	let loads = 0;
	const a = await loadPanelAttachment(
		blobOf("IMG_1.heic", "image/heic", 3 * MB),
		async (f) => {
			loads++;
			return readable(f);
		},
		true,
	);
	assert.equal(loads, 0);
	assert.ok(isRawFile(a));
});

test("an mp4 in a browser-only chat is refused in plain words", async () => {
	await assert.rejects(
		loadPanelAttachment(blobOf("clip.mp4", "video/mp4", 5 * MB), unsupported, false),
		/clip\.mp4 cannot be attached: this chat can only read .*runs in the browser only/,
	);
});

test("over 2 GiB and empty files are refused", async () => {
	await assert.rejects(
		loadPanelAttachment(blobOf("huge.mov", "video/quicktime", RAW_FILE_MAX_BYTES + 1), unsupported, true),
		/limit is 2\.0 GB/,
	);
	await assert.rejects(loadPanelAttachment(blobOf("e.bin", "", 0), unsupported, true), /empty/);
	assert.equal(READABLE_MAX_BYTES, 20 * MB);
});

test("withoutBlob drops the File; the leftover tile is a lost raw file", async () => {
	const a = await loadPanelAttachment(blobOf("clip.mp4", "video/mp4", 30 * MB), unsupported, true);
	const stored = withoutBlob(a);
	assert.ok(!("blob" in stored));
	assert.ok(isLostRawFile(stored));
	assert.equal(JSON.stringify(stored).includes("blob"), false);
	assert.ok(!isLostRawFile(await readable({ name: "cv.pdf", type: "application/pdf", size: 1 })));
});

test("prompt block: a saved video and a failed raw upload", () => {
	const section = buildAttachmentsSection([
		{
			fileName: "clip.mp4",
			mimeType: "video/mp4",
			size: 300 * MB,
			kind: "document",
			path: "/home/vscode/inbox/telegram/sg-a/sg-t/clip.mp4",
		},
		{
			fileName: "b.mov",
			mimeType: "video/quicktime",
			size: 3 * MB,
			kind: "document",
			error: "the panel was reloaded before it went; attach it again",
		},
	]);
	assert.match(
		section,
		/^- 1\. "clip\.mp4" \(video\/mp4, 307200 KiB\) saved on this host at \/home\/vscode\/inbox\/telegram\/sg-a\/sg-t\/clip\.mp4$/m,
	);
	assert.match(
		section,
		/^- 2\. "b\.mov" \(video\/quicktime, 3072 KiB\) could NOT be saved on this host \(the panel was reloaded before it went; attach it again\)$/m,
	);
	assert.match(section, /ffprobe\/ffmpeg/);
});
