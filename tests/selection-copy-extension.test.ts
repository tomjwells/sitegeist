/**
 * Copy a chat selection as Markdown or LaTeX (Tom, 2026-12-16: "if I highlight ... copy as markdown or copy as latex
 * buttons please"). Real extension in Chrome against the stand-in relay: selecting in an answer shows the bar above
 * it, the click keeps the selection and copies; the LaTeX of a whole answer compiles with pdflatex; a selection inside
 * one formula copies that formula; the answer footer's TeX button copies the whole answer.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { seededPrimeSession, startStandInRelay } from "./prime-relay.fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-chrome");
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const SID = "sg-5e1ec7c09e00";
const seeded = seededPrimeSession(SID, "Copy as LaTeX");
const ANSWER =
	String.raw`## Results

Some **bold** and *italic* text: 50% & \$5 for a_b, a [site](https://example.com/a%20b#c), and → ≤ ~x^y.

Inline maths $a^2+b^2=c^2$ and display:

$$\int_0^1 x\,dx = \frac12$$

$$\begin{align} a &= b \\ c &= d \end{align}$$

- one ` +
	"`code_x`" +
	String.raw`
- two
  1. nested

| Asset | Weight |
|:--|--:|
| AAPL | 40% |

` +
	'```python\nprint("a_b {}")\n```' +
	`

> quoted`;

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number, what: string): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: T | undefined;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (ok(last)) return last;
		} catch {
			/* mid-navigation */
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`timed out waiting for ${what}; last = ${JSON.stringify(last)}`);
}

async function dismissPermissionDialog(page: Page): Promise<void> {
	await page.waitForFunction(
		() => document.querySelector("userscripts-permission-dialog, sessions-sidebar, [data-boot-error]") !== null,
		undefined,
		{ timeout: 30_000 },
	);
	await page.evaluate(() =>
		document.querySelector("userscripts-permission-dialog")?.dispatchEvent(new Event("close")),
	);
}

test("selection bar copies Markdown and LaTeX; the LaTeX compiles", { timeout: 180_000 }, async () => {
	const messages = [
		...seeded.messages,
		{ role: "user", content: "Show me the results.", timestamp: Date.now() - 500 },
		{ ...seeded.messages[1], content: [{ type: "text", text: ANSWER }], timestamp: Date.now() },
	];
	const relay = await startStandInRelay(SID, messages);
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-selcopy-"));
	const texDir = await mkdtemp(join(tmpdir(), "sitegeist-selcopy-tex-"));
	const context = await chromium.launchPersistentContext(userDataDir, {
		...(chromePath ? { executablePath: chromePath } : {}),
		headless: true,
		args: ["--headless=new", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
	});
	try {
		let [worker] = context.serviceWorkers();
		if (!worker) worker = await context.waitForEvent("serviceworker");
		const panelUrl = `chrome-extension://${new URL(worker.url()).host}/sidepanel.html`;
		const page = await context.newPage();
		await page.goto(`${panelUrl}?new=true`);
		await dismissPermissionDialog(page);
		await page.waitForSelector("sessions-sidebar", { timeout: 30_000, state: "attached" });
		await page.evaluate(
			async ({ session, syncUrl }) => {
				const db = await new Promise<IDBDatabase>((resolve, reject) => {
					const req = indexedDB.open("sitegeist-storage");
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error);
				});
				await new Promise<void>((resolve, reject) => {
					const tx = db.transaction(["sessions", "sessions-metadata", "settings"], "readwrite");
					tx.objectStore("sessions").put(session.data);
					tx.objectStore("sessions-metadata").put(session.metadata);
					tx.objectStore("settings").put(syncUrl, "sync.url");
					tx.objectStore("settings").put("test-token", "sync.token");
					tx.oncomplete = () => resolve();
					tx.onerror = () => reject(tx.error);
				});
				db.close();
			},
			{ session: { data: seeded.data, metadata: seeded.metadata }, syncUrl: `${relay.base}/sitegeist` },
		);
		await page.goto(`${panelUrl}?session=${SID}`);
		await until(
			async () => {
				await dismissPermissionDialog(page);
				return page.evaluate(() => document.querySelectorAll("assistant-message .katex").length);
			},
			(n) => n >= 3,
			30_000,
			"the answer with its maths",
		);
		// Record what is copied (the real clipboard is not readable in headless Chrome).
		await page.evaluate(() => {
			const w = window as unknown as { __copied: string[] };
			w.__copied = [];
			navigator.clipboard.writeText = async (t: string) => {
				w.__copied.push(t);
			};
		});
		const lastCopy = () => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1) ?? "");
		const selectAnswer = () =>
			page.evaluate(() => {
				const msgs = document.querySelectorAll("assistant-message");
				const blocks = msgs[msgs.length - 1]?.querySelectorAll("markdown-block") ?? [];
				const first = blocks[0];
				const last = blocks[blocks.length - 1];
				if (!first || !last) return false;
				const r = document.createRange();
				r.setStartBefore(first);
				r.setEndAfter(last);
				const s = window.getSelection();
				s?.removeAllRanges();
				s?.addRange(r);
				document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
				return true;
			});
		assert.ok(await selectAnswer());
		await page.waitForSelector(".sg-selection-copy-bar", { state: "visible", timeout: 5000 });
		await page.screenshot({ path: join(root, "tests/.out/selection-copy-bar.png") });

		// LaTeX
		await page.click('.sg-selection-copy-bar button[data-label="LaTeX"]');
		const tex = await until(lastCopy, (t) => t.length > 0, 5000, "LaTeX copied");
		assert.equal(
			await page.evaluate(() => window.getSelection()?.isCollapsed),
			false,
			"the click kept the selection",
		);
		for (const want of [
			"\\subsection{Results}",
			"\\textbf{bold}",
			"\\emph{italic}",
			"50\\% \\& \\$5 for a\\_b",
			"\\href{https://example.com/a\\%20b\\#c}{site}",
			"$\\to$ $\\le$ \\textasciitilde{}x\\textasciicircum{}y",
			"$a^2+b^2=c^2$",
			"\\[ \\int_0^1 x\\,dx = \\frac12 \\]",
			"\\begin{itemize}",
			"\\item one \\texttt{code\\_x}",
			"\\begin{enumerate}",
			"\\begin{tabular}{lr}",
			"AAPL & 40\\% \\\\",
			'\\begin{verbatim}\nprint("a_b {}")\n\\end{verbatim}',
			"\\begin{quote}\nquoted\n\\end{quote}",
		])
			assert.ok(tex.includes(want), `LaTeX lacks ${JSON.stringify(want)}:\n${tex}`);
		assert.match(tex, /^\\begin\{align\}/m, `align stays bare:\n${tex}`);
		assert.doesNotMatch(tex, /\\\[ *\\begin\{align\}/);
		// it compiles
		await writeFile(
			join(texDir, "t.tex"),
			`\\documentclass{article}\n\\usepackage{amsmath,amssymb,hyperref}\n\\begin{document}\n${tex}\n\\end{document}\n`,
		);
		try {
			execFileSync("pdflatex", ["-interaction=nonstopmode", "-halt-on-error", "t.tex"], {
				cwd: texDir,
				stdio: "pipe",
				timeout: 60_000,
			});
		} catch (err) {
			const out = String((err as { stdout?: Buffer }).stdout ?? err); // execFileSync error carries stdout
			assert.fail(`pdflatex failed:\n${out.slice(-2000)}\n---\n${tex}`);
		}

		// Markdown
		assert.ok(await selectAnswer());
		await page.waitForSelector(".sg-selection-copy-bar", { state: "visible", timeout: 5000 });
		await page.click('.sg-selection-copy-bar button[data-label="Markdown"]');
		const md = await until(lastCopy, (t) => t !== tex && t.length > 0, 5000, "Markdown copied");
		for (const want of [
			"## Results",
			"**bold**",
			"$a^2+b^2=c^2$",
			"$$\\int_0^1 x\\,dx = \\frac12$$",
			"| AAPL | 40% |",
			"```python",
		])
			assert.ok(md.includes(want), `Markdown lacks ${JSON.stringify(want)}:\n${md}`);

		// A selection inside one formula: that formula, whole.
		await page.evaluate(() => {
			const k = [...document.querySelectorAll("assistant-message .katex")].find((e) =>
				(e.textContent ?? "").includes("c"),
			);
			const text = k?.querySelector(".katex-html");
			if (!text) return;
			const r = document.createRange();
			r.selectNodeContents(text);
			window.getSelection()?.removeAllRanges();
			window.getSelection()?.addRange(r);
			document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
		});
		await page.waitForSelector(".sg-selection-copy-bar", { state: "visible", timeout: 5000 });
		await page.click('.sg-selection-copy-bar button[data-label="LaTeX"]');
		assert.equal(await until(lastCopy, (t) => t === "$a^2+b^2=c^2$", 5000, "one formula"), "$a^2+b^2=c^2$");

		// No bar for the prompt box.
		await page.fill("message-editor textarea", "some text");
		await page.evaluate(() => {
			const ta = document.querySelector<HTMLTextAreaElement>("message-editor textarea");
			ta?.focus();
			ta?.select();
			window.getSelection()?.removeAllRanges();
			document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
		});
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(await page.isVisible(".sg-selection-copy-bar"), false);

		// Footer: whole answer as LaTeX.
		await page.evaluate(() => window.getSelection()?.removeAllRanges());
		const before = await lastCopy();
		await page.locator("assistant-message").last().locator("sg-copy-latex button").click();
		const footer = await until(lastCopy, (t) => t !== before, 5000, "footer TeX copy");
		assert.ok(footer.includes("\\subsection{Results}") && footer.includes("\\end{quote}"), footer);
	} finally {
		await context.close();
		relay.close();
		await rm(userDataDir, { recursive: true, force: true });
		await rm(texDir, { recursive: true, force: true });
	}
});
