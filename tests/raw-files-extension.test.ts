/**
 * Any file as a prompt attachment (Tom, 2026-12-13: "I just tried pulling an mp4 into it and got an error message").
 * Real extension in Chromium against the stand-in relay: a 30 MB mp4 chosen in the file picker and a zip dropped on
 * the composer are attached with no alert, go to the relay's streamed POST …/files/raw byte for byte, and the prompt
 * names their saved paths; a small text file still takes the old base64 route.
 */
import assert from "node:assert/strict";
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
const SID = "sg-0a0a0a0a0a0a";
const seeded = seededPrimeSession(SID, "Raw files");
const MB = 1024 * 1024;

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
	await page.waitForFunction(
		() => document.querySelector("userscripts-permission-dialog, sessions-sidebar, [data-boot-error]") !== null,
		undefined,
		{ timeout: 30_000 },
	);
	await page.evaluate(() =>
		document.querySelector("userscripts-permission-dialog")?.dispatchEvent(new Event("close")),
	);
}

async function seedPanelStorage(page: Page, syncUrl: string): Promise<void> {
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
		{ session: { data: seeded.data, metadata: seeded.metadata }, syncUrl },
	);
}

test("an mp4, a zip and a text file attach in an agent chat and reach the R730", { timeout: 180_000 }, async () => {
	const relay = await startStandInRelay(SID, seeded.messages);
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-raw-files-"));
	const fileDir = await mkdtemp(join(tmpdir(), "sitegeist-raw-files-in-"));
	const mp4 = join(fileDir, "Holiday clip.mp4");
	await writeFile(mp4, Buffer.alloc(30 * MB, 7));
	const notes = join(fileDir, "notes.txt");
	await writeFile(notes, "plain text still goes the old way\n");
	const context = await chromium.launchPersistentContext(userDataDir, {
		...(chromePath ? { executablePath: chromePath } : {}),
		headless: true,
		args: ["--headless=new", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
	});
	const alerts: string[] = [];
	try {
		let [worker] = context.serviceWorkers();
		if (!worker) worker = await context.waitForEvent("serviceworker");
		const panelUrl = `chrome-extension://${new URL(worker.url()).host}/sidepanel.html`;
		const page = await context.newPage();
		page.on("dialog", (d) => {
			alerts.push(d.message());
			void d.dismiss();
		});
		await page.goto(`${panelUrl}?new=true`);
		await dismissPermissionDialog(page);
		await page.waitForSelector("sessions-sidebar", { timeout: 30_000, state: "attached" });
		await seedPanelStorage(page, `${relay.base}/sitegeist`);
		await page.goto(`${panelUrl}?session=${SID}`);
		await until(
			async () => {
				await dismissPermissionDialog(page);
				return page.evaluate(() => document.body.innerText);
			},
			(t) => t.includes("ask away"),
			30_000,
			"chat",
		);

		// The file picker shows every file now (pi-web-ui's list of types is gone).
		const accept = await page.evaluate(
			() =>
				document.querySelector<HTMLInputElement>("message-editor input[type=file]")?.getAttribute("accept") ?? null,
		);
		assert.ok(accept === null || accept === "", `file picker accept = ${accept}`);

		// 1. A 30 MB mp4 and a text file through the picker, a zip dropped on the composer.
		await page.setInputFiles("message-editor input[type=file]", [mp4, notes]);
		await page.evaluate(() => {
			const target = document.querySelector("message-editor > div") ?? document.querySelector("message-editor");
			const dt = new DataTransfer();
			dt.items.add(new File([new Uint8Array(4096).fill(3)], "bundle.zip", { type: "application/zip" }));
			target?.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
		});
		const tiles = await until(
			() => page.evaluate(() => Array.from(document.querySelectorAll("message-editor attachment-tile")).length),
			(n) => n === 3,
			20_000,
			"three attachment tiles",
		);
		assert.equal(tiles, 3);
		assert.deepEqual(alerts, [], "no error dialog");
		await page.screenshot({ path: join(tmpdir(), "sitegeist-raw-files-composer.png") });

		// 2. Send: the mp4 and the zip stream to …/files/raw, the text file goes base64 to …/files.
		// The link is slowed to ~6 MB/s so the 30 MB upload takes a few seconds: the bubble must say how far it is.
		const cdp = await context.newCDPSession(page);
		await cdp.send("Network.enable");
		await cdp.send("Network.emulateNetworkConditions", {
			offline: false,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: 6 * MB,
		});
		await page.fill("message-editor textarea", "what is in these?");
		await page.keyboard.press("Enter");
		const progress = await until(
			() => page.evaluate(() => document.querySelector("[data-upload-progress]")?.textContent ?? ""),
			(t) => /Holiday clip\.mp4|2 files/.test(t) && /[1-9]\d?% \(\d+ MB of 30 MB\)/.test(t),
			20_000,
			"upload progress under the bubble",
		);
		await page.screenshot({ path: join(tmpdir(), "sitegeist-raw-files-progress.png") });
		assert.match(progress, /uploading/);
		await until(
			() => Promise.resolve(relay.prompts.length),
			(n) => n >= 1,
			60_000,
			"the prompt",
		);
		const byName = new Map(relay.uploads.map((u) => [u.filename, u]));
		assert.deepEqual(
			{
				route: byName.get("Holiday clip.mp4")?.route,
				bytes: byName.get("Holiday clip.mp4")?.bytes,
				mime: byName.get("Holiday clip.mp4")?.mime,
			},
			{ route: "raw", bytes: 30 * MB, mime: "video/mp4" },
		);
		assert.equal(byName.get("Holiday clip.mp4")?.declared, 30 * MB);
		assert.deepEqual(
			{ route: byName.get("bundle.zip")?.route, bytes: byName.get("bundle.zip")?.bytes },
			{ route: "raw", bytes: 4096 },
		);
		assert.equal(byName.get("notes.txt")?.route, "files");
		const message = String(relay.prompts[relay.prompts.length - 1]?.message ?? "");
		assert.match(
			message,
			/"Holiday clip\.mp4" \(video\/mp4, 30720 KiB\) saved on this host at \/home\/vscode\/inbox\/telegram\/.*Holiday-clip\.mp4/,
		);
		assert.match(message, /"bundle\.zip" \(application\/zip, 4 KiB\) saved on this host at /);
		assert.match(message, /"notes\.txt" \(text\/plain, 1 KiB\) saved on this host at /);
		assert.doesNotMatch(message, /could NOT be saved/);
		await until(
			() =>
				page.evaluate(() => document.querySelector("[data-send-state]")?.getAttribute("data-send-state") ?? "sent"),
			(s) => s === "sent",
			20_000,
			"the bubble to show sent",
		);
		await page.screenshot({ path: join(tmpdir(), "sitegeist-raw-files-sent.png") });
		assert.deepEqual(alerts, []);
	} finally {
		await context.close();
		relay.close();
		await rm(userDataDir, { recursive: true, force: true });
		await rm(fileDir, { recursive: true, force: true });
	}
});
