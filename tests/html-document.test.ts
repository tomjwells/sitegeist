import assert from "node:assert/strict";
import test from "node:test";
import { withCompleteCall, withRuntime } from "../src/components/html-document.ts";

const RT = "<style>r{}</style><script>runtime()</script>";
const COMPLETE = "<script>if (window.complete) window.complete();</script>";

test("a page whose own script contains <html>, <head> and </html> is not cut open (Mermaid, 2026-12-25)", () => {
	const page = `<!doctype html><title>t</title><script>const s = '<html xmlns="x"><head></head><body>' + 1 + "</body></html>";</script>`;
	const out = withRuntime(withCompleteCall(page), RT);
	assert.ok(out.startsWith(`<!doctype html>${RT}<title>`), "runtime right after the doctype");
	assert.ok(out.endsWith(COMPLETE), "complete() last");
	assert.equal(out.replace(RT, "").replace(COMPLETE, ""), page, "the page itself is unchanged");
});

test("where the runtime goes", () => {
	assert.equal(withRuntime("<p>x</p>", RT), `${RT}<p>x</p>`, "no doctype: first");
	assert.equal(withRuntime("", RT), RT);
	const full = '<!DOCTYPE html>\n<html lang="en"><head></head><body></body></html>';
	assert.equal(withRuntime(full, RT), full.replace("<!DOCTYPE html>", `<!DOCTYPE html>${RT}`));
	for (const lead of ["\uFEFF", "\n  ", "<!-- a > b -->\n", "\uFEFF <!-- 1 --><!-- 2 -->"])
		assert.equal(
			withRuntime(`${lead}<!doctype html><p>`, RT),
			`${lead}<!doctype html>${RT}<p>`,
			JSON.stringify(lead),
		);
	assert.equal(withRuntime("<!-- never closed <!doctype html>", RT), `${RT}<!-- never closed <!doctype html>`);
	assert.equal(
		withRuntime("<p>a</p><!doctype html>", RT),
		`${RT}<p>a</p><!doctype html>`,
		"only a leading doctype counts",
	);
});
