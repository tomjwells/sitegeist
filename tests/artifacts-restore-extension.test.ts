/**
 * Files fetched back from the R730 when a chat opens (Tom, 2026-12-26: "I'm pressing this X button and nothing
 * happens"). Real extension in Chrome, narrow panel, slow line, one file a 3.5 MB HTML page:
 *  1. restored files do not open the artifacts panel over the chat;
 *  2. opened by hand and closed with X while more files arrive, it stays closed;
 *  3. the big page does not freeze the panel (upstream highlighted its source on every render), and its code view opens.
 * Run: npm run build && npm run test:artifacts-restore:extension
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { seededPrimeSession, startStandInRelay } from "./prime-relay.fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-chrome");
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const SID = "sg-pi-7a4eb0c40002";
const seeded = seededPrimeSession(SID, "Restored files");

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number, what: string): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: T | undefined;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (ok(last)) return last;
		} catch {
			/* evaluating mid-navigation: not yet */
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`timed out waiting for ${what}; last = ${JSON.stringify(last)}`);
}

async function dismissPermissionDialog(page: Page): Promise<void> {
	// The panel bundle starts after the page's load event (boot.js imports it), so wait for the dialog or the app.
	await page.waitForFunction(
		() => document.querySelector("userscripts-permission-dialog, sessions-sidebar, [data-boot-error]") !== null,
		undefined,
		{ timeout: 30_000 },
	);
	await page.evaluate(() =>
		document.querySelector("userscripts-permission-dialog")?.dispatchEvent(new Event("close")),
	);
}

const BIG = `<!doctype html><p>big page</p><script>const lib = [${'{a:1,b:"x<y",c:function(q){return q+1}},'.repeat(90_000)}];</script>`;
const md = (name: string, delayMs: number) => ({
	filename: name,
	mime: "text/markdown",
	body: Buffer.from(`# ${name}`),
	delayMs,
});

test("restored files leave the panel closed, and a big page does not freeze it", { timeout: 120_000 }, async () => {
	const relay = await startStandInRelay(SID, seeded.messages, {
		artifacts: [
			md("one.md", 500),
			{ filename: "big.html", mime: "text/html", body: Buffer.from(BIG), delayMs: 1500 },
			md("two.md", 2500),
			md("three.md", 500),
		],
	});
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-restore-"));
	const context = await chromium.launchPersistentContext(userDataDir, {
		...(chromePath ? { executablePath: chromePath } : {}),
		headless: true,
		viewport: { width: 500, height: 900 },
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
				return relay.openSockets();
			},
			(n) => n >= 1,
			30_000,
			"chat open with a live connection",
		);
		await page.evaluate(() => {
			let last = performance.now();
			document.documentElement.dataset.gap = "0";
			setInterval(() => {
				const now = performance.now();
				const gap = Math.max(Number(document.documentElement.dataset.gap), Math.round(now - last));
				document.documentElement.dataset.gap = String(gap);
				last = now;
			}, 50);
		});
		const state = () =>
			page.evaluate(() => ({
				open: (document.querySelector('button[title="Close artifacts"]')?.getClientRects().length ?? 0) > 0,
				files: document.querySelectorAll("artifacts-panel .sg-artifact-tabs [data-filename]").length,
				gap: Number(document.documentElement.dataset.gap),
			}));
		const files = (n: number) => until(state, (s) => s.files >= n, 30_000, `${n} files`);
		assert.equal((await files(1)).open, false, "a restored file does not open the panel");
		await page.click('button[title="Show artifacts"]');
		await files(2);
		await page.click('button[title="Close artifacts"]');
		await until(state, (s) => !s.open, 2_000, "closed by X");
		assert.ok((await state()).files < 4, "files were still arriving when X was pressed");
		const all = await files(4);
		await new Promise((r) => setTimeout(r, 500));
		assert.equal((await state()).open, false, "still closed after the last file");
		console.log(`longest freeze: ${all.gap} ms`);
		assert.ok(all.gap < 1500, `the panel froze for ${all.gap} ms`);

		await page.click('button[title="Show artifacts"]');
		await page.evaluate(() =>
			document.querySelector<HTMLElement>('artifacts-panel [data-filename="big.html"]')?.click(),
		);
		await page.click('artifacts-panel button[title="Code"]');
		await until(
			() => page.evaluate(() => document.querySelector("html-artifact code")?.textContent?.length ?? 0),
			(n) => n === BIG.length,
			15_000,
			"code view shows the whole source",
		);
	} finally {
		await context.close();
		relay.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
});
