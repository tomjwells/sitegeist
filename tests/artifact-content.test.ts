import assert from "node:assert/strict";
import test from "node:test";
import { artifactContent, readableArtifactContent } from "../src/prime/artifact-content.ts";
import { makePng } from "./png.fixture.ts";

const py = '"""Web server for the marble run."""\nimport http.server\n\nprint("hi")\n';
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");

test("a file from the R730: text by its bytes, binaries stay base64", () => {
	assert.equal(artifactContent("server.py", b64(py)), py, ".py is text (Tom's server.py)");
	for (const name of ["run.sh", "main.rs", "Cargo.toml", "Makefile", "notes"])
		assert.equal(artifactContent(name, b64("a b\n")), "a b\n", name);
	const png = makePng(20, 10).toString("base64");
	assert.equal(artifactContent("shot.png", png), png);
	assert.equal(
		artifactContent("blob.dat", b64(Buffer.from([0, 1, 2, 255, 254]))),
		b64(Buffer.from([0, 1, 2, 255, 254])),
		"binary bytes stay base64",
	);
	assert.equal(artifactContent("a.mp4", b64("plain text")), b64("plain text"), "a media name is never text");
});

test("saved artifacts: base64 text is mended, real text never touched", () => {
	assert.equal(readableArtifactContent("server.py", b64(py)), py);
	assert.equal(readableArtifactContent("server.py", py), py);
	const png = makePng(20, 10).toString("base64");
	assert.equal(readableArtifactContent("shot.png", png), png);
	assert.equal(
		readableArtifactContent("token.txt", "QUJDREVGR0hJSktMTU5PUFFSU1RVVldY"),
		"QUJDREVGR0hJSktMTU5PUFFSU1RVVldY",
		"decodes to text without spaces: left alone",
	);
	assert.equal(readableArtifactContent("x.txt", "short"), "short");
	assert.equal(readableArtifactContent("x.txt", undefined), undefined);
});

// Tom, 2026-12-25 ("Ehhh. What!?"): a page with an inlined library that holds one raw U+0001 showed as base64.
const page = '<!doctype html><title>Diagram</title><script>const sep = "\u0001";</script>\n';

test("one control character does not turn a text file into base64", () => {
	assert.equal(artifactContent("diagram.html", b64(page)), page, "fresh");
	assert.equal(readableArtifactContent("diagram.html", b64(page)), page, "saved as base64: mended");
	assert.equal(readableArtifactContent("diagram.html", page), page, "real text untouched");
	assert.equal(artifactContent("run.py", b64('a = "\u0001"\n')), 'a = "\u0001"\n');
	assert.equal(
		artifactContent("notes", b64('a = "\u0001"\n')),
		'a = "\u0001"\n',
		"no extension: only a NUL is binary",
	);
	assert.equal(artifactContent("notes", b64("a \0 b")), b64("a \0 b"), "a NUL in an unknown type is binary");
	assert.equal(artifactContent("page.html", b64("a \0 b")), "a \0 b", "html is always text");
	const latin1 = Buffer.from("<p>caf\u00e9 au lait</p>", "latin1");
	assert.equal(artifactContent("old.html", b64(latin1)), "<p>caf\uFFFD au lait</p>", "not UTF-8: still text");
	assert.equal(
		artifactContent("export.dat", b64(latin1), "text/plain"),
		"<p>caf\uFFFD au lait</p>",
		"text by MIME type",
	);
});

test("a saved page of several MB is mended", () => {
	const big = page + "// filler line\n".repeat(320_000);
	const saved = b64(big);
	const t0 = performance.now();
	assert.ok(readableArtifactContent("big.html", saved) === big);
	assert.ok(performance.now() - t0 < 2000, `took ${Math.round(performance.now() - t0)} ms`);
});
