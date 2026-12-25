/**
 * The Firefox / Zen build in REAL Zen (headless), driven through geckodriver's W3C WebDriver HTTP API (no Selenium).
 * Covers what Firefox does differently from Chrome: unsigned permanent install, the extension sidebar opened from the
 * toolbar button, the optional userScripts permission, page scripts (isolated + page world), screenshots, the code
 * sandbox (HTML artifacts), PDFs in Firefox's own viewer, and the page-event input fallback (no debugger API).
 * Fullscreen artifacts (2026-10-17): in a tab the artifacts panel goes fullscreen; where fullscreen is refused (pref off,
 * as in the sidebar) they open in a new window in fullscreen state; Escape leaves or closes it.
 * Second test: sitegeist opened next to a page (2026-10-12): the tab lands right after the page with both selected, the
 * chat and its unsent text move along, and once Tom joins them in Zen's split view prime's browser tools work on the
 * page beside the panel (Zen gives extensions no split ids: the visible tab / remembered page decides).
 *
 * Needs ~/.cache/sitegeist-firefox-test/zen/zen (Zen Linux x86_64, e.g. 1.23.2b = Firefox 157) and
 * ~/.cache/sitegeist-firefox-test/geckodriver (0.37+); the test is skipped when they are missing.
 * Run: npm run build:firefox && npm run test:firefox:extension
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { syntheticInputInPage } from "../src/tools/synthetic-input.ts";
import {
	assertDownloadsAndPageErrors,
	imageOf,
	seededPrimeSession,
	startStandInRelay,
	textOf,
} from "./prime-relay.fixture.ts";
import {
	BASE,
	closeInstallSidebar,
	type Driver,
	isRecord,
	skip,
	sleep,
	startZen,
	until,
} from "./zen-driver.fixture.ts";

function minimalPdf(): Buffer {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		"",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	const stream = "BT /F1 24 Tf 72 700 Td (Zen PDF test page) Tj ET";
	objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	objects.forEach((body, i) => {
		offsets.push(Buffer.byteLength(out));
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = Buffer.byteLength(out);
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out);
}

test(
	"Firefox / Zen build: installs, opens as a sidebar, reads and drives pages, renders artifacts",
	{ skip },
	async () => {
		// a page for the agent to read and drive
		const site = createServer((_req, res) => {
			res.setHeader("content-type", "text/html");
			res.end(`<!doctype html><title>Zen test page</title><h1 id="h">waiting</h1>
			<button id="b" onclick="document.getElementById('h').textContent='clicked'">Go</button>
			<form id="f" onsubmit="event.preventDefault(); document.getElementById('h').textContent='submitted:' + document.getElementById('q').value"><input id="q"></form>
			<script>window.pageSecret = 42;</script>`);
		});
		await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
		const pageUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`; // listen(0) on TCP: always an AddressInfo

		// 1. unsigned, permanent install (startZen)
		const { d, stop } = await startZen();
		try {
			// 2. the toolbar button toggles the sitegeist sidebar (Firefox also opens it once on install)
			await d.context("chrome");
			const sidebar = () =>
				d.run(`const w = Services.wm.getMostRecentWindow("navigator:browser"); const sc = w.SidebarController;
				const b = w.document.getElementById("sidebar")?.contentDocument?.getElementById("webext-panels-browser");
				return { id: sc.currentID, open: sc.isOpen, url: b?.currentURI?.spec ?? null };`);
			const clickToolbar = () =>
				d.run(`Services.wm.getMostRecentWindow("navigator:browser").document
				.getElementById("sitegeist-dev_tjw-private-browser-action")
				.querySelector(".unified-extensions-item-action-button").click();`);
			const first = await until(
				sidebar,
				(v) => isRecord(v) && v.open === true,
				15_000,
				"sidebar open after install",
			);
			assert.ok(isRecord(first));
			await clickToolbar();
			await until(sidebar, (v) => isRecord(v) && v.open === false, 10_000, "toolbar click closes the sidebar");
			await clickToolbar();
			const reopened = await until(
				sidebar,
				(v) => isRecord(v) && v.open === true && v.url === `${BASE}/sidepanel.html`,
				10_000,
				"toolbar click opens the sitegeist sidebar",
			);
			assert.equal(isRecord(reopened) ? reopened.id : "", "sitegeist-dev_tjw-private-sidebar-action");
			await d.context("content");

			// 3. panel UI + the optional userScripts permission (one click on "Grant Permission")
			const pageTab = await d.openTab(pageUrl);
			assert.ok(pageTab);
			const panelTab = await d.openTab(`${BASE}/sidepanel.html`);
			await until(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("Grant Permission"),
				20_000,
				"permission dialog",
			);
			await d.click("xpath", "//button[normalize-space(.)='Grant Permission']");
			const granted = await until(
				() =>
					d.runAsync(
						`return { granted: await chrome.permissions.contains({ permissions: ["userScripts"] }), execute: typeof chrome.userScripts?.execute };`,
					),
				(v) => isRecord(v) && v.granted === true && v.execute === "function",
				10_000,
				"userScripts granted",
			);
			assert.ok(isRecord(granted));

			// 4. page scripts (isolated world and the page's own world) + a screenshot of the page tab
			const pageCheck = await d.runAsync(
				`const page = (await chrome.tabs.query({})).find((t) => (t.url ?? "").startsWith(arguments[0])); // match patterns cannot carry a port
			 const iso = await chrome.userScripts.execute({ js: [{ code: "({ title: document.title, secret: typeof window.pageSecret })" }], target: { tabId: page.id }, world: "USER_SCRIPT" });
			 const main = await chrome.userScripts.execute({ js: [{ code: "window.pageSecret" }], target: { tabId: page.id }, world: "MAIN" });
			 await chrome.tabs.update(page.id, { active: true });
			 await new Promise((r) => setTimeout(r, 300));
			 const shot = await chrome.tabs.captureVisibleTab(page.windowId, { format: "png" });
			 await chrome.tabs.update((await chrome.tabs.getCurrent()).id, { active: true });
			 return { iso: iso[0]?.result, main: main[0]?.result, shot: shot.slice(0, 22), shotLen: shot.length, tabId: page.id };`,
				[pageUrl],
			);
			assert.ok(isRecord(pageCheck), JSON.stringify(pageCheck));
			assert.deepEqual(pageCheck.iso, { title: "Zen test page", secret: "undefined" }, JSON.stringify(pageCheck)); // isolated: no page globals
			assert.equal(pageCheck.main, 42); // page world sees them
			assert.equal(pageCheck.shot, "data:image/png;base64,");
			assert.ok(typeof pageCheck.shotLen === "number" && pageCheck.shotLen > 1000);

			// 5. no debugger API in Firefox: nativeClick/nativeType/nativePress fall back to page events (synthetic-input.ts)
			const input = await d.runAsync(
				`const tabId = arguments[1];
			 const run = async (p) => (await chrome.userScripts.execute({ js: [{ code: "(" + arguments[0] + ")(" + JSON.stringify(p) + ")" }], target: { tabId }, world: "USER_SCRIPT", worldId: "sitegeist-synthetic-input" }))[0]?.result;
			 const m = { alt: false, ctrl: false, meta: false, shift: false };
			 const read = async (code) => (await chrome.userScripts.execute({ js: [{ code }], target: { tabId }, world: "MAIN" }))[0]?.result;
			 const out = {};
			 out.click = await run({ ...m, action: "click", selector: "#b" });
			 out.afterClick = await read("document.getElementById('h').textContent");
			 out.type = await run({ ...m, action: "type", selector: "#q", text: "zen" });
			 out.enter = await run({ ...m, action: "press", key: { key: "Enter", code: "Enter", keyCode: 13 } });
			 out.afterEnter = await read("document.getElementById('h').textContent");
			 out.missing = await run({ ...m, action: "click", selector: "#nope" });
			 return out;`,
				[syntheticInputInPage.toString(), pageCheck.tabId],
			);
			assert.ok(isRecord(input), JSON.stringify(input));
			assert.equal(input.afterClick, "clicked");
			assert.equal(input.afterEnter, "submitted:zen");
			assert.deepEqual(input.missing, { ok: false, error: "Selector not found: #nope" });

			// 6. artifacts: a PDF in Firefox's own viewer, an HTML artifact running its script in the extension sandbox
			const now = new Date().toISOString();
			const usage = {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const model = {
				id: "claude-haiku-4-5",
				name: "Claude Haiku 4.5",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 8192,
			};
			const messages = [
				{ role: "user", content: "Show me the report and a page.", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "Both are in the artifacts panel." }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage,
					stopReason: "stop",
					timestamp: 2,
				},
				{
					role: "artifact",
					action: "create",
					filename: "report.pdf",
					content: minimalPdf().toString("base64"),
					timestamp: now,
				},
				{
					role: "artifact",
					action: "create",
					filename: "page.html",
					content:
						"<!doctype html><div id=o>no</div><script>const lib = '<html><head></head><body></body></html>', sep = '\u0001'; document.getElementById('o').textContent = 'script ran: ' + 6 * 7</script>",
					timestamp: now,
				},
			];
			const sid = "zen-artifacts-test";
			await d.runAsync(
				`const [data, metadata] = arguments;
			 const db = await new Promise((res, rej) => { const q = indexedDB.open("sitegeist-storage"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
			 await new Promise((res, rej) => { const tx = db.transaction(["sessions", "sessions-metadata"], "readwrite"); tx.objectStore("sessions").put(data); tx.objectStore("sessions-metadata").put(metadata); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
			 db.close();
			 location.href = "sidepanel.html?session=" + data.id;`,
				[
					{
						id: sid,
						title: "Zen artifacts",
						model,
						thinkingLevel: "off",
						messages,
						createdAt: now,
						lastModified: now,
					},
					{
						id: sid,
						title: "Zen artifacts",
						createdAt: now,
						lastModified: now,
						messageCount: messages.length,
						usage,
						modelId: model.id,
						thinkingLevel: "off",
						preview: "Zen artifacts",
					},
				],
			);
			await until(
				() =>
					d.run(
						`return [...document.querySelectorAll("artifacts-panel [data-filename]")].map((b) => b.getAttribute("data-filename"))`,
					),
				(v) => Array.isArray(v) && v.includes("report.pdf") && v.includes("page.html"),
				20_000,
				"artifact tabs",
			);
			await d.click("xpath", "//button[@title='Show artifacts' or .//span[normalize-space(.)='Artifacts']]");
			await d.click("css selector", "artifacts-panel [data-filename='report.pdf']");
			await until(
				() => d.run(`return document.querySelector("sg-pdf-artifact iframe")?.src ?? ""`),
				(s) => typeof s === "string" && s.startsWith("blob:"),
				10_000,
				"pdf iframe",
			);
			await d.frame("css selector", "sg-pdf-artifact iframe");
			const viewer = await until(
				() => d.run(`return { title: document.title, pages: document.querySelectorAll(".page").length }`),
				(v) => isRecord(v) && typeof v.pages === "number" && v.pages >= 1,
				15_000,
				"Firefox PDF viewer",
			);
			assert.ok(isRecord(viewer) && viewer.title === "PDF.js viewer", JSON.stringify(viewer));
			await d.parentFrame();
			await d.click("css selector", "artifacts-panel [data-filename='page.html']");
			await until(
				() =>
					d.run(
						`return [...document.querySelectorAll("iframe")].some((f) => f.src.endsWith("/sandbox.html") && f.offsetParent !== null)`,
					),
				(v) => v === true,
				10_000,
				"sandbox iframe",
			);
			await d.frame("css selector", "iframe[src$='/sandbox.html']");
			await until(
				() => d.run(`return document.getElementById("o")?.textContent ?? null`),
				(v) => v === "script ran: 42",
				15_000,
				"HTML artifact script",
			);
			await d.parentFrame();

			// 7. Fullscreen (2026-10-17). In a tab the artifacts panel element itself goes fullscreen; Escape leaves.
			const fullscreenTag = () => d.run("return document.fullscreenElement?.tagName ?? null");
			await d.click("css selector", "artifacts-panel .sg-artifacts-fullscreen");
			await until(fullscreenTag, (t) => t === "ARTIFACTS-PANEL", 10_000, "element fullscreen in Zen");
			assert.equal(
				await d.run(`return document.querySelector("artifacts-panel .sg-artifacts-fullscreen").title`),
				"Exit fullscreen (Esc)",
			);
			await d.press("\uE00C");
			await until(fullscreenTag, (t) => t === null, 10_000, "Escape leaves fullscreen");
			// Where fullscreen is refused (as in the sidebar), the artifacts open in a fullscreen window instead.
			await d.context("chrome");
			await d.run(`Services.prefs.setBoolPref("full-screen-api.enabled", false); return true;`);
			await d.context("content");
			assert.equal(await d.run("return document.fullscreenEnabled"), false);
			const windowsBefore = new Set(await d.handles());
			await d.click("css selector", "artifacts-panel .sg-artifacts-fullscreen");
			const viewerHandle = await until(
				() => d.handles(),
				(hs) => hs.some((h) => !windowsBefore.has(h)),
				15_000,
				"fullscreen window",
			).then((hs) => hs.find((h) => !windowsBefore.has(h)));
			assert.ok(viewerHandle);
			await d.switchTo(viewerHandle);
			const fullscreenWindow = await until(
				() =>
					d.runAsync(
						`const w = await chrome.windows.getCurrent();
					 const tabs = [...document.querySelectorAll("artifacts-panel button[data-filename]")];
					 return { type: w.type, state: w.state, url: location.search, tabs: tabs.map((b) => b.getAttribute("data-filename")),
					   active: tabs.find((b) => b.classList.contains("border-primary"))?.getAttribute("data-filename") ?? null };`,
					),
				(v) => isRecord(v) && Array.isArray(v.tabs) && v.tabs.length === 2,
				15_000,
				"artifacts in the fullscreen window",
			);
			assert.ok(isRecord(fullscreenWindow), JSON.stringify(fullscreenWindow));
			assert.equal(fullscreenWindow.type, "popup");
			assert.equal(fullscreenWindow.state, "fullscreen", "Zen opens the window in fullscreen state");
			assert.equal(fullscreenWindow.active, "page.html", "starts on the artifact Tom was looking at");
			assert.ok(String(fullscreenWindow.url).startsWith("?view=artifacts&token="));
			await d.press("\uE00C");
			await until(
				() => d.handles(),
				(hs) => !hs.includes(viewerHandle),
				10_000,
				"Escape closes the window",
			);
			await d.switchTo(panelTab);
			assert.ok(panelTab);
		} finally {
			await stop();
			site.close();
		}
	},
);

/** Runs a script in the browser chrome (Zen's own UI code), then returns to the page context. */
async function inChrome(d: Driver, script: string, args: unknown[] = []): Promise<unknown> {
	await d.context("chrome");
	try {
		return await d.run(script, args);
	} finally {
		await d.context("content");
	}
}

/** Polls a read that may fail while a page navigates (failures count as "not yet"). */
/** Screenshot of the current tab's viewport (WebDriver) into tests/.out/, for a human look. */
async function zenShot(d: Driver, name: string): Promise<void> {
	const b64 = await d.cmd("GET", d.s("/screenshot"));
	if (typeof b64 !== "string") return;
	const dir = fileURLToPath(new URL("./.out/", import.meta.url));
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, name), Buffer.from(b64, "base64"));
}

async function untilOk<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number, what: string): Promise<T> {
	return until(
		() => read().catch((): undefined => undefined),
		(v): v is T => v !== undefined && ok(v),
		timeoutMs,
		what,
	).then((v) => {
		if (v === undefined) throw new Error(`no value for ${what}`);
		return v;
	});
}

/**
 * A content process that does not answer must not block page scripts (2026-12-15, Quant Coach request b1dd0331).
 * In Tom's Zen every browser_eval / browser_page hung: the tool awaited userScripts.configureWorld before each
 * script, which in Firefox broadcasts to every content process and waits for all of them, as a write task that
 * blocks the add-on's whole userScripts queue. Here a tab of another site (its own process) is frozen with SIGSTOP;
 * a script in the page the tools work on must still answer. Against 1.0.314 this fails with "browser_eval timed out".
 */
async function assertSilentProcessDoesNotBlockPageScripts(
	d: Driver,
	relay: { call(tool: string, args?: Record<string, unknown>): Promise<unknown> },
): Promise<void> {
	const other = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<!doctype html><title>Frozen</title><p>another site</p>");
	});
	await new Promise<void>((resolve) => other.listen(0, "127.0.0.2", () => resolve()));
	const port = (other.address() as AddressInfo).port; // listen(0) on TCP: an AddressInfo
	let frozen = 0;
	try {
		// Opened behind the split, so the selection and the panes stay as they are.
		await inChrome(
			d,
			`const g = Services.wm.getMostRecentWindow("navigator:browser").gBrowser;
			 g.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); return true;`,
			[`http://127.0.0.2:${port}/frozen`],
		);
		const pids = await untilOk(
			() =>
				inChrome(
					d,
					`${ZEN_TABS} const pid = (part) => find(part)?.linkedBrowser?.frameLoader?.remoteTab?.osPid ?? 0;
					 const loaded = find("127.0.0.2")?.linkedBrowser?.contentTitle === "Frozen";
					 return { frozen: loaded ? pid("127.0.0.2") : 0, article: pid("/article") };`,
				),
			(v) =>
				isRecord(v) &&
				typeof v.frozen === "number" &&
				v.frozen > 0 &&
				typeof v.article === "number" &&
				v.article > 0,
			20_000,
			"the other site's content process",
		);
		assert.ok(isRecord(pids) && typeof pids.frozen === "number" && typeof pids.article === "number");
		assert.notEqual(pids.frozen, pids.article, "the other site runs in its own process");
		const titleIn = async (args: Record<string, unknown>): Promise<unknown> =>
			JSON.parse(
				// the value is the first line; a note such as "[ran via …]" may follow
				textOf(await relay.call("browser_eval", { code: "return document.title", timeoutMs: 8000, ...args })).split(
					"\n",
				)[0] ?? "",
			);
		assert.equal(await titleIn({}), "Article");
		execFileSync("kill", ["-STOP", String(pids.frozen)]);
		frozen = pids.frozen;
		for (const world of ["isolated", "main"]) {
			const started = Date.now();
			assert.equal(await titleIn({ world }), "Article", `${world} world with a silent process elsewhere`);
			assert.ok(Date.now() - started < 4000, `answered at once (${Date.now() - started} ms)`);
		}
		assert.ok(textOf(await relay.call("browser_tabs")).includes("Article"), "tabs still list");

		// The state Tom's Zen was in: a settings write is already pending behind the silent process (here: made by
		// the page of the panel, as 1.0.314 did before every script). The tool cannot run a script then; it must say
		// what is stuck and what clears it, not "the page script was stopped".
		await d.run(`void chrome.userScripts.configureWorld({ worldId: "stuck-probe", messaging: false }); return true;`);
		await sleep(300);
		// Tom, 2026-12-15 (request 049545e2): "none of my requests have anything to do with this tab that isn't
		// answering". With the add-on's userScripts queue stuck, page scripts still run on their own tab (scripting +
		// interpreter / page world), at once, and say how they ran.
		for (const world of ["isolated", "main"]) {
			const started = Date.now();
			const out = textOf(
				await relay.call("browser_eval", {
					code: "return document.title + '|' + (await Promise.resolve(7))",
					timeoutMs: 8000,
					world,
				}),
			);
			assert.match(out, /^"Article\|7"/, `${world} world with the queue stuck: ${out}`);
			assert.match(out, /\[ran via (interpreter|page world) \(scripting\) on this tab only/);
			assert.ok(Date.now() - started < 5000, `answered quickly (${Date.now() - started} ms)`);
		}
		const page = textOf(await relay.call("browser_page", {}));
		assert.match(page, /Article/, `browser_page with the queue stuck: ${page.slice(0, 300)}`);
		// Overleaf sends CSP default-src 'none' (no script may run in the page's world, no eval anywhere): the
		// interpreter still runs the agent's code there, in both worlds, and browser_download still returns bytes.
		const strict = createServer((_req, res) => {
			res.writeHead(200, {
				"content-type": "text/html",
				"content-security-policy": "base-uri 'none'; default-src 'none'; img-src 'self'",
			});
			res.end("<!doctype html><title>Strict CSP</title><p id=x>no scripts here</p>");
		});
		await new Promise<void>((resolve) => strict.listen(0, "127.0.0.3", () => resolve()));
		try {
			const strictUrl = `http://127.0.0.3:${(strict.address() as AddressInfo).port}/strict`; // listen(0) on TCP
			await inChrome(
				d,
				`Services.wm.getMostRecentWindow("navigator:browser").gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); return true;`,
				[strictUrl],
			);
			const strictTab = await untilOk(
				() =>
					d.run(
						`return chrome.tabs.query({ url: "http://127.0.0.3/*" }).then((t) => t[0]?.status === "complete" ? t[0].id : 0);`,
					),
				(v) => typeof v === "number" && v > 0,
				20_000,
				"the strict-CSP tab",
			);
			for (const world of ["isolated", "main"]) {
				const out = textOf(
					await relay.call("browser_eval", {
						tabId: strictTab,
						world,
						timeoutMs: 8000,
						code: "try { return document.querySelector('#x').textContent + '|' + (await Promise.resolve(1)); } finally { }",
					}),
				);
				assert.match(out, /^"no scripts here\|1"/, `strict CSP, ${world}: ${out}`);
				assert.match(out, /ran via interpreter \(scripting\)/);
			}
			const dl = await relay.call("browser_download", {
				tabId: strictTab,
				code: "return new Blob([document.title], { type: 'text/plain' })",
			});
			const dd = isRecord(dl) && isRecord(dl.details) ? dl.details : {};
			assert.equal(
				Buffer.from(String(dd.dataBase64 ?? ""), "base64").toString("utf8"),
				"Strict CSP",
				`download: ${JSON.stringify(dl).slice(0, 300)}`,
			);
		} finally {
			await inChrome(d, `${ZEN_TABS} const t = find("127.0.0.3"); if (t) g.removeTab(t); return true;`).catch(
				() => undefined,
			);
			strict.close();
		}
		// Tom will not restart Zen (2026-12-15, request 130c1fa3): the Browser Console snippet releases the wait while
		// the process is STILL silent, names it with its tabs, and page scripts run again.
		const unstick = readFileSync(
			fileURLToPath(new URL("../scripts/zen-unstick-userscripts.js", import.meta.url)),
			"utf8",
		);
		await d.context("chrome");
		const report = await d.runAsync(
			`return await ${unstick
				.replace(/^\/\/.*$/gm, "")
				.trim()
				.replace(/;$/, "")};`,
		);
		await d.context("content");
		assert.ok(isRecord(report) && Array.isArray(report.released), `unstick report: ${JSON.stringify(report)}`);
		const released = report.released.filter(isRecord);
		assert.deepEqual(
			released.map((r) => r.pid),
			[pids.frozen],
			`only the frozen process is released: ${JSON.stringify(report)}`,
		);
		assert.ok(
			Array.isArray(released[0]?.tabs) && released[0].tabs.some((t) => String(t).includes("127.0.0.2")),
			"its tab is named",
		);
		const startedAfter = Date.now();
		assert.equal(await titleIn({}), "Article", "page scripts after the unstick, process still stopped");
		assert.ok(Date.now() - startedAfter < 4000);
		execFileSync("kill", ["-CONT", String(pids.frozen)]);
		frozen = 0;
		await untilOk(
			() => titleIn({}).catch(() => ""),
			(v) => v === "Article",
			15_000,
			"page scripts after the silent process answered",
		);
	} finally {
		if (frozen) execFileSync("kill", ["-CONT", String(frozen)]);
		await inChrome(d, `${ZEN_TABS} const t = find("127.0.0.2"); if (t) g.removeTab(t); return true;`).catch(
			() => undefined,
		);
		other.close();
	}
}

const ZEN_TABS = `const w = Services.wm.getMostRecentWindow("navigator:browser"); const g = w.gBrowser;
	const find = (part) => [...g.tabs].find((t) => t.linkedBrowser.currentURI.spec.includes(part));`;

test(
	"Zen: sitegeist opened next to the page, joined in a split of three, works on the pane Tom clicked last",
	{ skip },
	async () => {
		const SID = "sg-7c2e4a9b1d3f";
		const DRAFT = "Which claim is weakest?";
		const seeded = seededPrimeSession(SID, "Zen reading companion");
		const relay = await startStandInRelay(SID, seeded.messages);
		const { base } = relay;
		const { d, stop } = await startZen();
		try {
			await closeInstallSidebar(d); // the plain tab below stands in for it
			// The pages Tom has open, and a plain panel tab standing in for the sidebar: page scripts granted, chat seeded.
			await d.openTab(`${base}/other`);
			await d.openTab(`${base}/next`);
			await d.openTab(`${base}/article`);
			await d.openTab(`${BASE}/sidepanel.html?new=true`);
			await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("Grant Permission"),
				20_000,
				"permission dialog",
			);
			await d.click("xpath", "//button[normalize-space(.)='Grant Permission']");
			await until(
				() => d.runAsync(`return await chrome.permissions.contains({ permissions: ["userScripts"] });`),
				(v) => v === true,
				10_000,
				"userScripts granted",
			);
			await d.runAsync(
				`const [data, metadata, syncUrl] = arguments;
			 const db = await new Promise((res, rej) => { const q = indexedDB.open("sitegeist-storage"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
			 await new Promise((res, rej) => { const tx = db.transaction(["sessions", "sessions-metadata", "settings"], "readwrite"); tx.objectStore("sessions").put(data); tx.objectStore("sessions-metadata").put(metadata); tx.objectStore("settings").put(syncUrl, "sync.url"); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
			 db.close();
			 location.href = "sidepanel.html?session=" + data.id;`,
				[seeded.data, seeded.metadata, `${base}/sitegeist`],
			);
			await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("ask away"),
				30_000,
				"chat",
			);
			const editor = await d.element("css selector", "message-editor textarea");
			await d.cmd("POST", d.s(`/element/${editor}/value`), { text: DRAFT });

			// Tom is on the article; "Open next to this page" in the panel.
			const articleId = await d.runAsync(
				`const t = (await chrome.tabs.query({})).find((x) => (x.url ?? "").startsWith(arguments[0]));
			 await chrome.tabs.update(t.id, { active: true });
			 return t.id;`,
				[`${base}/article`],
			);
			assert.equal(typeof articleId, "number");
			const before = new Set(await d.handles());
			await untilOk(
				() =>
					d.run(
						`const b = document.querySelector('button[title^="Open next to this page"]'); if (!b) return false; b.click(); return true;`,
					),
				(v) => v === true,
				15_000,
				"move button",
			);

			// Zen cannot be split by extensions: the panel opens as the tab right after the page, both tabs selected.
			const handle = await until(
				() => d.handles(),
				(hs) => hs.some((h) => !before.has(h)),
				15_000,
				"panel tab",
			).then((hs) => hs.find((h) => !before.has(h)));
			assert.ok(handle);
			await d.switchTo(handle);
			const placed = await untilOk(
				() =>
					d.runAsync(
						`const me = await chrome.tabs.getCurrent();
				 const page = await chrome.tabs.get(arguments[0]);
				 return { url: me.url, index: me.index, active: me.active, highlighted: me.highlighted, pageIndex: page.index, pageHighlighted: page.highlighted };`,
						[articleId],
					),
				(v) => isRecord(v) && typeof v.url === "string",
				15_000,
				"panel tab info",
			);
			assert.ok(isRecord(placed), JSON.stringify(placed));
			assert.ok(String(placed.url).includes(`page=${articleId}`) && String(placed.url).includes(`session=${SID}`));
			assert.equal(placed.index, Number(placed.pageIndex) + 1, "right after the page");
			assert.equal(placed.active, true);
			assert.equal(placed.highlighted, true);
			assert.equal(placed.pageHighlighted, true, "both tabs selected, ready for Join 2 Tabs");
			// The sidebar closes after the move (here: the plain tab standing in for it), and its relay socket with it.
			await inChrome(
				d,
				`const w = Services.wm.getMostRecentWindow("navigator:browser"); const g = w.gBrowser;
			 const standIn = [...g.tabs].find((t) => { const s = t.linkedBrowser.currentURI.spec; return s.includes("sidepanel.html") && !s.includes("page="); });
			 if (standIn) g.removeTab(standIn); return !!standIn;`,
			);
			await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("ask away") && t.includes("Join 2 Tabs"),
				20_000,
				"moved chat and the join hint",
			);
			assert.equal(await d.run(`return document.querySelector("message-editor textarea")?.value ?? ""`), DRAFT);
			assert.ok(
				String(await d.run(`return document.querySelector("[data-sg-beside]")?.textContent ?? ""`)).includes(
					"Article",
				),
			);

			// Tom joins them with a third page (Zen splits up to 4) and types in sitegeist.
			const joined = await inChrome(
				d,
				`${ZEN_TABS} w.gZenViewSplitter.splitTabs([find("/article"), find("sidepanel.html?page="), find("/next")]);
				 g.selectedTab = find("sidepanel.html?page="); return w.gZenViewSplitter.splitViewActive;`,
			);
			assert.equal(joined, true);
			const ids = await d.runAsync(
				`const tabs = await chrome.tabs.query({}); const id = (p) => tabs.find((t) => (t.url ?? "").endsWith(p))?.id;
			 return { article: id("/article"), next: id("/next"), other: id("/other") };`,
			);
			assert.ok(
				isRecord(ids) && typeof ids.article === "number" && typeof ids.next === "number",
				JSON.stringify(ids),
			);
			const selected = () => inChrome(d, `${ZEN_TABS} return g.selectedTab.linkedBrowser.currentURI.spec;`);
			const where = async (): Promise<unknown> =>
				JSON.parse(
					textOf(await relay.call("browser_eval", { code: "return document.title + '|' + location.pathname" })),
				);
			await until(
				async () => relay.openSockets(),
				(n) => n === 1,
				20_000,
				"one relay socket",
			);
			assert.equal(await where(), "Article|/article");
			assert.ok(String(await selected()).includes("sidepanel.html?page="), "the chat keeps the focus");
			await assertDownloadsAndPageErrors(relay);
			await assertSilentProcessDoesNotBlockPageScripts(d, relay);

			// It knows every pane on screen: browser_tabs marks them, and the page context of a prompt lists them by tab id.
			const listed = await untilOk(
				async () => textOf(await relay.call("browser_tabs")),
				(t) => t.includes(`${ids.next}\t+\t`),
				10_000,
				"panes marked in browser_tabs",
			);
			assert.ok(listed.includes(`${ids.article}\t+>\tArticle`), listed);
			assert.ok(listed.includes(`${ids.other}\t \tOther`), `a tab outside the split is not marked: ${listed}`);
			await d.cmd("POST", d.s(`/element/${await d.element("css selector", "message-editor textarea")}/value`), {
				text: "\uE007", // Enter: sends the moved question
			});
			await until(
				async () => relay.prompts.length,
				(n) => n > 0,
				10_000,
				"prompt sent to the relay",
			);
			const sent = JSON.stringify(relay.prompts.at(-1));
			assert.ok(sent.includes(`[tab ${ids.article}]`), sent.slice(0, 500));
			assert.ok(
				sent.includes(`Other pages on screen in the split view with the panel: [tab ${ids.next}]`),
				sent.slice(0, 700),
			);
			assert.ok(!sent.includes(`[tab ${ids.other}]`), "a tab outside the split is not listed");

			// The default follows the pane Tom clicked last.
			const clickPane = async (part: string): Promise<void> => {
				await inChrome(d, `${ZEN_TABS} g.selectedTab = find(arguments[0]); return true;`, [part]);
				await new Promise((r) => setTimeout(r, 700)); // sitegeist notes the pane once the click has settled
				await inChrome(d, `${ZEN_TABS} g.selectedTab = find("sidepanel.html?page="); return true;`);
			};
			await clickPane("/next");
			assert.equal(await where(), "Next|/next", "Tom clicked the third pane last");
			await clickPane("/article");
			assert.equal(await where(), "Article|/article", "and back");

			// Reading a tab outside the split does not move Tom (it would hide the split and the chat).
			assert.ok(textOf(await relay.call("browser_page", { tabId: ids.other })).includes("OTHER"));
			assert.ok(String(await selected()).includes("sidepanel.html?page="), "Tom stays in the split view");
			const shot = imageOf(await relay.call("browser_screenshot"));
			assert.ok(shot, "screenshot");
			const pixel = await d.runAsync(
				`const img = await createImageBitmap(await (await fetch("data:image/png;base64," + arguments[0])).blob());
			 const c = new OffscreenCanvas(img.width, img.height); const x = c.getContext("2d"); x.drawImage(img, 0, 0);
			 return Array.from(x.getImageData(Math.floor(img.width / 2), Math.floor(img.height / 2), 1, 1).data);`,
				[shot],
			);
			assert.ok(Array.isArray(pixel) && Number(pixel[0]) > 150 && Number(pixel[1]) < 60, `red page, got ${pixel}`);
			assert.ok(String(await selected()).includes("sidepanel.html?page="), "screenshot took no focus");

			// Tom clicks into the page pane: same page. Tom goes to another tab: the panel is off screen, the tools stay on
			// the page beside it and leave Tom where he is.
			await inChrome(d, `${ZEN_TABS} g.selectedTab = find("/article"); return true;`);
			assert.equal(await d.run("return document.visibilityState"), "visible", "both halves on screen");
			assert.equal(await where(), "Article|/article");
			await inChrome(d, `${ZEN_TABS} g.selectedTab = find("/other"); return true;`);
			await until(
				() => d.run("return document.visibilityState"),
				(v) => v === "hidden",
				10_000,
				"panel off screen",
			);
			assert.equal(await where(), "Article|/article", "the page beside the panel, not the tab Tom went to");
			assert.ok(String(await selected()).includes("/other"), "Tom stays on the tab he went to");
		} finally {
			await stop();
			relay.close();
		}
	},
);

test(
	"Zen: a chat open in another window's sidebar says so (by URL and in the sessions list) and can be taken over",
	{ skip, timeout: 60_000 },
	async () => {
		// Tom, 2026-10-25: a chat in the sessions list would not open - the panel fell back to the landing page without a
		// word. The chat was held by another panel (its sidebar in another window had auto-resumed it from a page anchor).
		const SID = "sg-5d5d5d5d5d5d";
		const seeded = seededPrimeSession(SID, "Held elsewhere");
		const relay = await startStandInRelay(SID, seeded.messages);
		const { base } = relay;
		const { d, stop } = await startZen();
		try {
			// Panel A (a tab stands in for window 1's sidebar) seeds the chat and opens it: A holds the lock.
			await d.openTab(`${BASE}/sidepanel.html?new=true`);
			await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("Grant Permission"),
				20_000,
				"permission dialog",
			);
			await d.click("xpath", "//button[normalize-space(.)='Grant Permission']");
			await d.runAsync(
				`const [data, metadata, syncUrl] = arguments;
			 const db = await new Promise((res, rej) => { const q = indexedDB.open("sitegeist-storage"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
			 await new Promise((res, rej) => { const tx = db.transaction(["sessions", "sessions-metadata", "settings"], "readwrite"); tx.objectStore("sessions").put(data); tx.objectStore("sessions-metadata").put(metadata); tx.objectStore("settings").put(syncUrl, "sync.url"); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
			 db.close(); location.href = "sidepanel.html?session=" + data.id;`,
				[seeded.data, seeded.metadata, `${base}/sitegeist`],
			);
			await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("ask away"),
				30_000,
				"panel A shows the chat",
			);
			const panelA = await d.handle();

			// Panel B, in a SECOND Zen window (another owner, like another window's sidebar), opens the same chat by URL -
			// what a click in its sessions list does.
			const before = new Set(await d.handles());
			await inChrome(d, `Services.wm.getMostRecentWindow("navigator:browser").OpenBrowserWindow(); return true;`);
			await until(
				() => d.handles(),
				(hs) => hs.some((h) => !before.has(h)),
				20_000,
				"second window",
			);
			await inChrome(
				d,
				`const wins = [...Services.wm.getEnumerator("navigator:browser")]; const nw = wins[wins.length - 1];
			 nw.gBrowser.selectedTab = nw.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
			 return wins.length;`,
				[`${BASE}/sidepanel.html?session=${SID}`],
			);
			const panelB = await until(
				() => d.handles(),
				(hs) => hs.filter((h) => !before.has(h)).length >= 2,
				20_000,
				"panel B's tab",
			).then((hs) => hs.filter((h) => !before.has(h)).pop());
			assert.ok(panelB);
			await d.switchTo(panelB);
			const notice = await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("is open in"),
				30_000,
				"panel B says where the chat is",
			);
			assert.match(String(notice), /"Held elsewhere" is open in another window's panel\./);
			assert.ok(String(notice).includes("Open here anyway"));
			assert.ok(!String(notice).includes("ask away"), "B does not show the chat yet");

			// The same from B's sessions list (Tom, 2026-11-07: a held chat was greyed out there and ignored the click; its
			// "Locked" label was cut off). The row says where the chat is, and a click offers the take-over.
			await d.run(`document.querySelectorAll("toast-notification").forEach((t) => t.remove()); return true;`);
			await untilOk(
				() =>
					d.run(
						`const s = document.querySelector("sessions-sidebar"); if (!s?.hasAttribute("open")) document.querySelector('button[title="Sessions"]')?.click(); return s?.hasAttribute("open") ?? false;`,
					),
				(open) => open === true,
				20_000,
				"B's sessions list open",
			);
			const row = await untilOk(
				() =>
					d.run(
						`const r = document.querySelector('sessions-sidebar div[data-locked="true"]'); return r ? r.innerText + "|" + getComputedStyle(r).cursor : "";`,
					),
				(t) => typeof t === "string" && t.includes("Held elsewhere"),
				15_000,
				"the held chat in B's list",
			);
			assert.match(
				String(row),
				/Open in another window · /,
				"the row says where the chat is, first on its second line",
			);
			assert.ok(String(row).endsWith("|pointer"), "the row is clickable");
			await zenShot(d, "zen-locked-row.png");
			await d.run(`document.querySelector('sessions-sidebar div[data-locked="true"]').click(); return true;`);
			const offer = await untilOk(
				() =>
					d.run(
						`return Array.from(document.querySelectorAll("toast-notification")).map((t) => t.innerText).join(" | ")`,
					),
				(t) => typeof t === "string" && t.includes("is open in"),
				10_000,
				"take-over offer after clicking the row",
			);
			assert.match(String(offer), /"Held elsewhere" is open in another window's panel\./);
			await zenShot(d, "zen-locked-offer.png");

			// Take it over: B gets the chat, A is told and starts fresh.
			await d.click("xpath", "//toast-notification//button[normalize-space(.)='Open here anyway']");
			await untilOk(
				() => d.run(`return location.search + "|" + (document.body?.innerText ?? "")`),
				(t) => typeof t === "string" && t.includes(`session=${SID}`) && t.includes("ask away"),
				30_000,
				"panel B has the chat",
			);
			await d.switchTo(panelA);
			await untilOk(
				() => d.run(`return location.search + "|" + (document.body?.innerText ?? "")`),
				(t) => typeof t === "string" && t.includes("new=true") && !t.includes("ask away"),
				30_000,
				"panel A let go (new chat)",
			);
		} finally {
			await stop();
			relay.close();
		}
	},
);

test(
	"Zen: read-aloud player bar - plays, pauses, changes speed, seeks by a click on the slider and an arrow key, closes",
	{ skip, timeout: 60_000 },
	async () => {
		// Tom, 2026-11-09: player controls for read aloud. Zen is where he uses the panel, so the bar is driven here with
		// real clicks and keys against a stand-in speak (real mp3 from ffmpeg); the player's state is read through the
		// relay diagnostic sitegeist_speak, as main-pi does in his browser.
		const SID = "sg-5a5a5a5a5a5a";
		// Each clip is as long as speak's voice would take (10 characters a second), so the bar's estimated timeline
		// matches the real one, as it does with the real speak.
		const clips = new Map<number, Buffer>();
		const tone = (seconds: number): Buffer => {
			const have = clips.get(seconds);
			if (have) return have;
			const mp3 = execFileSync("ffmpeg", [
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				`sine=frequency=440:duration=${seconds}`,
				"-ac",
				"1",
				"-ar",
				"24000",
				"-b:a",
				"32k",
				"-f",
				"mp3",
				"pipe:1",
			]);
			clips.set(seconds, mp3);
			return mp3;
		};
		let requests = 0;
		const speak = createServer((req, res) => {
			let body = "";
			req.on("data", (c: Buffer) => {
				body += c.toString();
			});
			req.on("end", () => {
				if (req.url === "/v1/voices") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ voices: [{ name: "main-pi", locked: true }] }));
				} else if (req.url === "/v1/audio/speech") {
					requests++;
					const parsed: unknown = JSON.parse(body);
					const seconds = isRecord(parsed) && typeof parsed.input === "string" ? parsed.input.length / 10 : 1;
					res.writeHead(200, { "content-type": "audio/mpeg", "x-speak-audio-seconds": seconds.toFixed(2) });
					res.end(tone(seconds));
				} else {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: "not found" } }));
				}
			});
		});
		await new Promise<void>((r) => speak.listen(0, "127.0.0.1", () => r()));
		const speakUrl = `http://127.0.0.1:${(speak.address() as AddressInfo).port}`; // listen(0) on TCP: always an AddressInfo
		const answer = Array.from(
			{ length: 8 },
			(_, i) =>
				`Paragraph ${i + 1} of an answer that is read aloud in Zen. It is long enough that the answer is split into several clips, so the slider has to cross from one clip into another.`,
		).join("\n\n");
		const seeded = seededPrimeSession(SID, "Speak in Zen");
		const [user, assistant] = seeded.messages;
		assert.ok(user && assistant);
		const messages = [user, { ...assistant, content: [{ type: "text", text: answer }] }];
		const data = { ...seeded.data, messages };
		const relay = await startStandInRelay(SID, messages);
		const { d, stop } = await startZen();
		try {
			await d.openTab(`${BASE}/sidepanel.html?new=true`);
			await untilOk(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("Grant Permission"),
				20_000,
				"permission dialog",
			);
			await d.click("xpath", "//button[normalize-space(.)='Grant Permission']");
			await d.runAsync(
				`const [data, metadata, syncUrl, speakUrl] = arguments;
			 const db = await new Promise((res, rej) => { const q = indexedDB.open("sitegeist-storage"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
			 await new Promise((res, rej) => { const tx = db.transaction(["sessions", "sessions-metadata", "settings"], "readwrite"); tx.objectStore("sessions").put(data); tx.objectStore("sessions-metadata").put(metadata); tx.objectStore("settings").put(syncUrl, "sync.url"); tx.objectStore("settings").put(speakUrl, "speak.url"); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
			 db.close(); location.href = "sidepanel.html?session=" + data.id;`,
				[data, seeded.metadata, `${relay.base}/sitegeist`, speakUrl],
			);
			await untilOk(
				() => d.run(`return document.querySelectorAll("sg-speak-button button.sg-speak").length`),
				(n) => n === 1,
				30_000,
				"the answer's read-aloud button",
			);
			await until(
				async () => relay.openSockets(),
				(n) => n >= 1,
				20_000,
				"relay socket",
			);
			interface S {
				phase: string;
				position: number;
				total: number;
				rate: number;
				playbackRate: number;
				paused: boolean;
				chunkIndex: number;
				lastNote: string | null;
			}
			const status = async (): Promise<S> => {
				const r = await relay.call("sitegeist_speak", { action: "status" });
				assert.ok(isRecord(r) && isRecord(r.details));
				return r.details as unknown as S; // the panel's sitegeist_speak answers { content, details: status }
			};
			const bar = () => d.run(`return document.querySelector(".sg-speak-bar")?.getAttribute("data-phase") ?? null`);

			// The R730 has no sound device, and headless Zen stops unmuted audio at once without one (media error 3,
			// OnMediaSinkAudioError). Muted audio plays, through the same media element code.
			await relay.call("sitegeist_speak", { action: "mute" });
			// play: the bar opens, the audio runs at the default 1.75x
			assert.equal(await bar(), null, "no bar while idle");
			await d.click("css selector", "sg-speak-button button.sg-speak");
			const playing = await until(
				status,
				(s) => s.phase === "playing" && !s.paused && s.position > 0.2,
				15_000,
				"playing",
			);
			assert.equal(playing.lastNote, null);
			assert.equal(playing.playbackRate, 1.75);
			assert.equal(await bar(), "playing");

			// pause: the position holds
			await d.click("css selector", ".sg-speak-play");
			const paused = await until(status, (s) => s.phase === "paused" && s.paused, 5_000, "paused");
			await sleep(500);
			assert.equal((await status()).position, paused.position, "position holds while paused");

			// speed menu -> 1x
			await d.click("css selector", ".sg-speak-rate");
			await zenShot(d, "zen-speak-bar.png");
			await d.click("css selector", '.sg-speak-rate-option[data-rate="1"]');
			const slow = await until(status, (s) => s.rate === 1, 5_000, "speed 1x");
			assert.equal(slow.playbackRate, 1);

			// a click in the middle of the slider: half-way through the answer, in a later clip, still paused
			await d.click("css selector", ".sg-speak-seek");
			const mid = await until(
				status,
				(s) => Math.abs(s.position - s.total / 2) < s.total * 0.1 && s.chunkIndex >= 2,
				10_000,
				"position near the middle after a click on the slider",
			);
			assert.equal(mid.phase, "paused");
			assert.ok(Math.abs(mid.total - answer.length / 10) < 3, `timeline = the whole answer (${mid.total} s)`);
			// arrow left on the focused slider: 5 s back
			await d.press("\uE012");
			await until(
				status,
				(s) => Math.abs(s.position - (mid.position - 5)) < 0.6,
				10_000,
				"5 s back after ArrowLeft",
			);

			// resume: plays on from there at 1x
			await d.click("css selector", ".sg-speak-play");
			const resumed = await until(status, (s) => s.phase === "playing" && !s.paused, 10_000, "resumed");
			await sleep(700);
			const later = await status();
			assert.ok(later.position > resumed.position, `position advances (${resumed.position} -> ${later.position})`);
			assert.equal(later.playbackRate, 1);

			// close
			await d.click("css selector", ".sg-speak-close");
			await until(status, (s) => s.phase === "idle" && s.paused, 5_000, "closed");
			assert.equal(await bar(), null, "bar gone");
			assert.ok(requests >= 2, `speak was asked for clips (${requests})`);
		} finally {
			await stop();
			relay.close();
			speak.close();
		}
	},
);
