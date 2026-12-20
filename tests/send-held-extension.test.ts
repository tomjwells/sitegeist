/**
 * Send straight into "held" (Tom, 2026-12-20: "We have send, sort of steer. We have queue, but the other send mode is
 * kind of hold ... it shows when you queue a message, but it would be nicer actually to just send it direct in the hold
 * mode"). Real extension in Chrome against the stand-in relay:
 *  1. idle chat: the Hold button puts the message on the shelf as Held; nothing is sent, no turn starts;
 *  2. Alt+Shift+Enter does the same; Shift+Enter alone is still a new line;
 *  3. mid-turn: Hold button next to Queue and Steer; the held ones stay when the turn ends, a queued one behind them goes;
 *  4. Release sends a held one; a reload shows the held ones again.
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
const seeded = seededPrimeSession(SID, "Send held");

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

/** What the chat shows: user bubbles (text, send state), assistant texts, the editor's mid-turn controls. */
interface View {
	bubbles: string[];
	answers: string[];
	queueButton: boolean;
	steerButton: boolean;
	placeholder: string;
	unsentPill: string;
}

function view(page: Page): Promise<View> {
	return page.evaluate(() => ({
		// chat bubbles, then the queue shelf's rows (shown as "[queued]"): the shelf sits below the chat, on the prompt box
		bubbles: [
			...Array.from(document.querySelectorAll("sitegeist-user-message"))
				.filter((el) => el.querySelector(".user-message-container") !== null)
				.map((el) => {
					const text = el.querySelector(".user-message-container")?.textContent?.trim().slice(0, 40) ?? "";
					const state =
						el.querySelector("[data-send-state]")?.getAttribute("data-send-state") ??
						(el.querySelector("[data-take-back]") ? "read" : "sent");
					return `${text} [${state}]`;
				}),
			...Array.from(document.querySelectorAll("sg-queue-shelf .sg-queued-item")).map(
				(el) => `${el.querySelector(".sg-queued-text")?.textContent?.trim().slice(0, 40) ?? ""} [queued]`,
			),
		],
		answers: Array.from(document.querySelectorAll("assistant-message")).map(
			(el) => el.textContent?.trim().slice(0, 40) ?? "",
		),
		queueButton: document.querySelector("message-editor .sg-queue-send") !== null,
		steerButton: document.querySelector("message-editor .sg-steer-send") !== null,
		placeholder: document.querySelector("message-editor textarea")?.getAttribute("placeholder") ?? "",
		unsentPill: document.querySelector(".sg-unsent-count")?.textContent?.trim() ?? "",
	}));
}

const userBubbles = (v: View) => v.bubbles.slice(1);

const shelf = (page: Page) =>
	page.evaluate(() =>
		Array.from(document.querySelectorAll("sg-queue-shelf .sg-queued-item")).map((el) => {
			const text = el.querySelector(".sg-queued-text")?.textContent?.trim() ?? "";
			return `${text} [${el.querySelector(".sg-queued-release") ? "held" : "queued"}]`;
		}),
	);

test("send held: Hold button and Alt+Shift+Enter, idle and mid-turn", { timeout: 240_000 }, async () => {
	const relay = await startStandInRelay(SID, seeded.messages);
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-sendheld-"));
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
		const open = async () => {
			await page.goto(`${panelUrl}?session=${SID}`);
			await until(
				async () => {
					await dismissPermissionDialog(page);
					return page.evaluate(() => document.querySelector("message-editor textarea") !== null);
				},
				(ok) => ok,
				30_000,
				"chat open",
			);
		};
		await open();
		await until(
			() => Promise.resolve(relay.openSockets()),
			(n) => n >= 1,
			30_000,
			"live connection",
		);
		const composer = () =>
			page.evaluate(
				() => (document.querySelector("message-editor textarea") as HTMLTextAreaElement | null)?.value ?? "",
			);
		const streaming = () => page.evaluate(() => document.querySelector("message-editor .sg-stop") !== null);
		const sentTexts = () => relay.prompts.map((p) => String(p.message).split("\n\n").at(-1));

		// 1. Idle: no Hold button on an empty box; with text, Hold puts it on the shelf and nothing is sent.
		assert.equal(await page.locator("message-editor .sg-hold-send").count(), 0);
		await page.fill("message-editor textarea", "Idea for later: check the invoices");
		await page.screenshot({ path: join(root, "tests/.out/send-held-button.png") });
		await page.click("message-editor .sg-hold-send");
		await until(
			() => shelf(page),
			(s) => s.join("|") === "Idea for later: check the invoices [held]",
			15_000,
			"held on the shelf",
		);
		assert.equal(await composer(), "");
		await new Promise((r) => setTimeout(r, 1500));
		assert.deepEqual(sentTexts(), [], "nothing went to the agent");
		assert.equal(await streaming(), false, "no turn started");
		assert.deepEqual(
			userBubbles(await view(page)),
			["Idea for later: check the invoices [queued]"],
			"not in the chat, only the shelf",
		);

		// 2. Alt+Shift+Enter holds; Shift+Enter alone is a new line.
		await page.fill("message-editor textarea", "Second parked thought");
		await page.keyboard.press("Shift+Enter");
		assert.equal(await composer(), "Second parked thought\n", "Shift+Enter is still a new line");
		await page.fill("message-editor textarea", "Second parked thought");
		await page.keyboard.press("Alt+Shift+Enter");
		await until(
			() => shelf(page),
			(s) => s.length === 2 && s[1] === "Second parked thought [held]",
			15_000,
			"second held",
		);
		assert.deepEqual(sentTexts(), []);

		// 3. Mid-turn: Hold sits next to Queue and Steer. Held ones stay when the turn ends; a queued one goes.
		relay.startTurn();
		await until(streaming, (s) => s, 15_000, "turn running");
		await page.fill("message-editor textarea", "Held mid-turn");
		await until(
			() => page.locator("message-editor .sg-hold-send").count(),
			(n) => n === 1,
			5_000,
			"hold button mid-turn",
		);
		assert.equal(await page.locator("message-editor .sg-queue-send").count(), 1);
		assert.equal(await page.locator("message-editor .sg-steer-send").count(), 1);
		await page.click("message-editor .sg-hold-send");
		await until(
			() => shelf(page),
			(s) => s.length === 3 && s[2] === "Held mid-turn [held]",
			15_000,
			"third held",
		);
		await page.fill("message-editor textarea", "Queued behind them");
		await page.keyboard.press("Alt+Enter");
		await until(
			() => shelf(page),
			(s) => s.length === 4 && s[3] === "Queued behind them [queued]",
			15_000,
			"queued one",
		);
		await page.screenshot({ path: join(root, "tests/.out/send-held-shelf.png") });
		relay.endTurn();
		await until(
			() => Promise.resolve(sentTexts()),
			(t) => t.length === 1,
			15_000,
			"the queued one ran",
		);
		assert.deepEqual(sentTexts(), ["Queued behind them"]);
		await until(
			() => shelf(page),
			(s) => s.length === 3 && s.every((x) => x.endsWith("[held]")),
			15_000,
			"the three held ones stay",
		);

		// 4. A reload shows them again; Release sends one.
		relay.endTurn();
		await open();
		await until(
			() => shelf(page),
			(s) => s.length === 3 && s.every((x) => x.endsWith("[held]")),
			20_000,
			"held after reload",
		);
		await page.click("sg-queue-shelf .sg-queued-item:first-child .sg-queued-release");
		await until(
			() => Promise.resolve(sentTexts()),
			(t) => t.length === 2,
			15_000,
			"released one ran",
		);
		assert.equal(sentTexts()[1], "Idea for later: check the invoices");
		await until(
			() => shelf(page),
			(s) => s.length === 2,
			15_000,
			"two left",
		);
	} finally {
		await context.close();
		relay.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
});
