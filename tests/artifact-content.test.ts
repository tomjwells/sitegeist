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
