/**
 * Adding the panel's own scripts to an HTML artifact, without searching the page for tags.
 *
 * Upstream (pi-web-ui) put its runtime after the first text matching `<head…>` or `<html…>`, and its `complete()` call
 * before the first `</html>`. A page with a library inlined has those texts inside the library's strings (DOMPurify in
 * Mermaid: `'<html …><head></head><body>'+x+"</body></html>"`), so the scripts landed in the middle of the page's
 * code and the page stayed blank (Tom, 2026-12-25). Now the runtime goes straight after the doctype and the
 * `complete()` call at the very end; the HTML parser puts both where they belong.
 */

const COMPLETE_SCRIPT = "<script>if (window.complete) window.complete();</script>";

/** Index just after a leading doctype (a BOM, whitespace and comments may come before it), or 0 without one. */
export function afterDoctype(page: string): number {
	let i = page.charCodeAt(0) === 0xfeff ? 1 : 0;
	for (;;) {
		while (i < page.length && " \t\n\r\f".includes(page.charAt(i))) i++;
		if (!page.startsWith("<!--", i)) break;
		const end = page.indexOf("-->", i + 4);
		if (end < 0) return 0;
		i = end + 3;
	}
	if (page.slice(i, i + 9).toLowerCase() !== "<!doctype") return 0;
	const end = page.indexOf(">", i);
	return end < 0 ? 0 : end + 1;
}

/** The page with the runtime (a `<style>` and a `<script>`) before everything of its own. */
export function withRuntime(page: string, runtime: string): string {
	const at = afterDoctype(page);
	return page.slice(0, at) + runtime + page.slice(at);
}

/** The page with the call that tells the panel it has loaded, as the last thing in it. */
export const withCompleteCall = (page: string): string => page + COMPLETE_SCRIPT;
