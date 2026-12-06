import assert from "node:assert/strict";
import test from "node:test";
import { buildAttachmentsSection, compactAttachmentsText, hasAttachmentsBlock } from "../src/prime/attachments-text.ts";

const cv = {
	fileName: "Tomos Wells - CV.pdf",
	mimeType: "application/pdf",
	size: 186_000,
	kind: "document" as const,
	extractedText: '<pdf filename="Tomos Wells - CV.pdf"><page number="1">Tomos Wells …</page></pdf>',
};
const shot = { fileName: "shot.png", mimeType: "image/png", size: 40_000, kind: "image" as const };
const path = "/home/vscode/inbox/telegram/sg-abc123/sg-turn1/Tomos-Wells---CV.pdf";

test("shipped files are named by host path, never text-dumped", () => {
	const section = buildAttachmentsSection([
		{ ...cv, path },
		{ ...shot, path: "/home/vscode/inbox/telegram/sg-abc123/sg-turn1/shot.png" },
	]);
	assert.ok(section.startsWith("[sitegeist attachments]\n"));
	assert.ok(section.endsWith("[/sitegeist attachments]"));
	assert.match(
		section,
		/^- 1\. "Tomos Wells - CV\.pdf" \(application\/pdf, 182 KiB\) saved on this host at \/home\/vscode\/inbox\/telegram\/sg-abc123\/sg-turn1\/Tomos-Wells---CV\.pdf$/m,
	);
	assert.match(
		section,
		/^- 2\. "shot\.png" \(image\/png, 39 KiB\) saved on this host at .* \(also attached to this message as an image\)$/m,
	);
	assert.match(section, /browser_upload_file/);
	assert.doesNotMatch(section, /<pdf filename=/, "extracted text must not be in the prompt when the file was shipped");
	assert.ok(hasAttachmentsBlock(section));
});

test("upload failure falls back to the browser-extracted text after the block", () => {
	const section = buildAttachmentsSection([{ ...cv, error: "prime relay POST /files: HTTP 502" }]);
	assert.match(
		section,
		/could NOT be saved on this host \(prime relay POST \/files: HTTP 502\); its browser-extracted text follows this block/,
	);
	const close = section.indexOf("[/sitegeist attachments]");
	assert.ok(section.indexOf("[Document: Tomos Wells - CV.pdf]") > close, "fallback text sits after the block");
	assert.match(section, /<pdf filename=/);
});

test("transcript view: tiles hide the block, otherwise a one-line Attached summary", () => {
	const section = buildAttachmentsSection([
		{ ...cv, path },
		{ ...shot, path: "/x/shot.png" },
	]);
	const prompt = `Can you fill out the form for me?\n\n${section}`;
	assert.equal(compactAttachmentsText(prompt, true), "Can you fill out the form for me?");
	assert.equal(
		compactAttachmentsText(prompt, false),
		"Can you fill out the form for me?\n\nAttached: Tomos Wells - CV.pdf (182 KiB), shot.png (39 KiB)",
	);
	// Only an attachment, no typed text
	assert.equal(compactAttachmentsText(section, true), "");
	assert.equal(
		compactAttachmentsText(section, false),
		"\n\nAttached: Tomos Wells - CV.pdf (182 KiB), shot.png (39 KiB)",
	);
	// Unrelated text is untouched
	assert.equal(compactAttachmentsText("plain question", false), "plain question");
	assert.equal(hasAttachmentsBlock("plain question"), false);
});

test("an image the model gets scaled down says so; the file is the full-size original", () => {
	const shownAs = { width: 2000, height: 1169, originalWidth: 3432, originalHeight: 2006 };
	const section = buildAttachmentsSection([{ ...shot, size: 1_097_699, path: "/x/shot.png", shownAs }]);
	assert.match(
		section,
		/^- 1\. "shot\.png" \(image\/png, 1072 KiB\) saved on this host at \/x\/shot\.png \(also attached to this message as an image, scaled to 2000x1169 from 3432x2006; the file is full size\)$/m,
	);
	const failed = buildAttachmentsSection([{ ...shot, error: "HTTP 502", shownAs }]);
	assert.match(
		failed,
		/could NOT be saved on this host \(HTTP 502\); the image is still attached to this message, scaled to 2000x1169 from 3432x2006$/m,
	);
	// the transcript view still recognises the line
	assert.equal(compactAttachmentsText(section, false), "\n\nAttached: shot.png (1072 KiB)");
});

test("upload timeout covers the whole batch, capped at the gateway's 15 min", async () => {
	const { uploadTimeoutMs, UPLOAD_BASE_MS, UPLOAD_MAX_MS } = await import("../src/prime/upload-limits.ts");
	assert.equal(uploadTimeoutMs(0), UPLOAD_BASE_MS);
	// one 15 MiB photo (base64 ~21 M chars): 90 s + ~158 s
	const one = Math.ceil((15 * 1024 * 1024) / 3) * 4;
	assert.equal(uploadTimeoutMs(one), 90_000 + Math.ceil((one * 0.75) / 100_000) * 1000);
	assert.ok(uploadTimeoutMs(one) > 200_000);
	// five of them (the 2026-12-06 batch): 877 s, inside the cap
	assert.equal(uploadTimeoutMs(one * 5), 877_000);
	assert.equal(uploadTimeoutMs(one * 50), UPLOAD_MAX_MS);
});

test("a non-JSON reply is blamed on the gateway and quoted", async () => {
	const { nonJsonError } = await import("../src/prime/upload-limits.ts");
	const m = nonJsonError("POST", "/sessions/s1/files", 502, "Bad Gateway");
	assert.match(m, /gateway in front of the relay answered 502 "Bad Gateway" \(the relay never replied\)/);
	assert.doesNotMatch(nonJsonError("POST", "/x", 502, ""), /""/);
	assert.ok(nonJsonError("GET", "/x", 504, "x".repeat(500)).length < 260);
});
