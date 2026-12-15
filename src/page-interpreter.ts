/**
 * Page scripts without userScripts and without eval (2026-12-15, Quant Coach 130c1fa3/049545e2; Tom: "none of my
 * requests have anything to do with this tab that isn't answering").
 *
 * In Firefox / Zen every userScripts call of the add-on shares ONE queue across all tabs; a settings write waiting
 * for an unrelated content process blocks every page script on every tab until it clears. When that queue does not
 * answer, browser_eval / browser_page / browser_download inject this file into the target tab only
 * (scripting.executeScript, isolated world) and run the agent's code in sval, a JavaScript interpreter written in
 * JavaScript. It needs no eval, so neither the add-on's CSP (which blocks eval in the isolated world) nor the page's
 * CSP (Overleaf: default-src 'none') can refuse it. The code sees the page's real DOM and window, as in the isolated
 * world. Slower than native for heavy loops; fine for DOM reads.
 */
import Sval from "sval";

declare global {
	// eslint-disable-next-line no-var
	var __sgInterpret: ((code: string) => Promise<unknown>) | undefined;
}

// Installed inside a function: the injected file's completion value must be structured-clonable (undefined), not
// the function (executeScript({ files }) returns the file's last value).
function install(): void {
	globalThis.__sgInterpret = async (code: string): Promise<unknown> => {
		const interpreter = new Sval({ ecmaVer: "latest", sourceType: "script", sandBox: false });
		interpreter.run(`exports.result = ${code};`);
		// sval's exports object is a plain object it owns; `result` is whatever the wrapped expression produced.
		const exported: { result?: unknown } = interpreter.exports;
		return await exported.result;
	};
}
install();
