/**
 * Take a message back (Tom, 2026-12-20: "I want to retract this. I hadn't finished writing it. ... It's annoying that I
 * have to stop the whole thread to avoid it going into the context"; "pi offers rewind and branching kind of things").
 * Real extension in Chrome against the stand-in relay, pi chat:
 *  1. a message sent mid-turn is "not read yet" with Take back: the agent's queue loses it, the turn keeps running, the
 *     text is back in the prompt box;
 *  2. Stop hands unread messages back (abort with clearQueue) and they return to the prompt box, not the chat;
 *  3. the chat's last message, already read: Rewind takes the agent to just before it;
 *  4. the same mid-turn says "Rewind" too, and stops first.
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
const SID = "sg-pi-7a4eb0c40001"; // a pi chat: take back needs pi's queue and rewind
const seeded = seededPrimeSession(SID, "Take back");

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

const userBubbles = (v: View) => v.bubbles.slice(1); // the seeded "Help me read this article." comes first

test("take back: unread mid-turn, on Stop, and the last read message (rewind)", { timeout: 240_000 }, async () => {
	const relay = await startStandInRelay(SID, seeded.messages);
	relay.holdSteers = true;
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-takeback-"));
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
				return relay.openSockets();
			},
			(n) => n >= 1,
			30_000,
			"chat open with a live connection",
		);
		const composer = () =>
			page.evaluate(
				() => (document.querySelector("message-editor textarea") as HTMLTextAreaElement | null)?.value ?? "",
			);
		const streaming = () => page.evaluate(() => document.querySelector("message-editor .sg-stop") !== null);
		const send = async (text: string) => {
			await page.fill("message-editor textarea", text);
			await page.keyboard.press("Enter");
		};
		// The seeded last message is read and the chat is idle: it offers Take back (nothing is clicked yet).
		await until(
			() => view(page),
			(x) => x.bubbles.join("|") === "Help me read this article. [read]",
			15_000,
			"last message offers rewind",
		);

		// 1. Mid-turn: the message waits unread in the agent; Take back removes it and the turn keeps running.
		relay.startTurn();
		await until(streaming, (s) => s, 15_000, "turn running");
		await send("What confuses me is");
		await until(
			() => view(page),
			(x) => userBubbles(x).join("|") === "What confuses me is [unread]",
			15_000,
			"unread bubble",
		);
		assert.deepEqual(
			relay.unreadSteers().map((t) => t.slice(-19)),
			["What confuses me is"],
		);
		await page.screenshot({ path: join(root, "tests/.out/take-back-unread.png") });
		await page.click('[data-send-state="unread"] button:has-text("Take back")');
		await until(
			() => view(page),
			(x) => userBubbles(x).length === 0,
			15_000,
			"bubble gone",
		);
		assert.deepEqual(relay.unreadSteers(), [], "the agent's queue no longer has it");
		assert.equal(await composer(), "What confuses me is", "text back in the prompt box");
		assert.equal(await streaming(), true, "the turn keeps running");
		assert.equal(relay.rpcCalls.filter((c) => c.type === "abort").length, 0, "nothing was stopped");

		// 1b. A message the agent reads before it is taken back turns into a normal message.
		await send("What confuses me is the engine");
		await until(
			() => view(page),
			(x) => userBubbles(x).join("|") === "What confuses me is the engine [unread]",
			15_000,
			"unread again",
		);
		relay.readSteers();
		await until(
			() => view(page),
			(x) => userBubbles(x).join("|") === "What confuses me is the engine [read]",
			15_000,
			"read: now the last message",
		);
		assert.equal(await page.textContent("[data-take-back] button"), "Rewind");

		// 2. Stop with an unread message: it comes back to the prompt box and never enters the chat.
		await send("Second half thought");
		await until(
			() => view(page),
			(x) => userBubbles(x).at(-1) === "Second half thought [unread]",
			15_000,
			"second unread",
		);
		await page.click("message-editor .sg-stop");
		await until(streaming, (s) => !s, 15_000, "stopped");
		await until(composer, (t) => t === "Second half thought", 15_000, "unread message back in the prompt box");
		const stop = relay.rpcCalls.filter((c) => c.type === "abort").at(-1);
		assert.equal(stop?.clearQueue, true, "Stop asks for the unread messages back");
		let v = await view(page);
		assert.deepEqual(userBubbles(v), ["What confuses me is the engine [read]"], JSON.stringify(v.bubbles));
		await page.fill("message-editor textarea", "");

		// 3. The last message, read, chat idle: Rewind takes the agent to before it.
		await page.screenshot({ path: join(root, "tests/.out/take-back-read.png") });
		assert.equal(await page.textContent("[data-take-back] button"), "Rewind");
		assert.equal(await page.locator("[data-take-back]").count(), 1, "only the last message offers it");
		await page.click("[data-take-back] button");
		await until(
			() => Promise.resolve(relay.rewinds.length),
			(n) => n === 1,
			15_000,
			"rewind asked",
		);
		assert.equal(relay.rewinds[0], "What confuses me is the engine");
		await until(composer, (t) => t === "What confuses me is the engine", 15_000, "text back in the prompt box");
		v = await until(
			() => view(page),
			(x) => userBubbles(x).length === 0,
			15_000,
			"message gone from the chat",
		);
		await page.fill("message-editor textarea", "");

		// 4. Mid-turn and already read: "Rewind" stops the turn first, then rewinds.
		relay.holdSteers = false;
		await send("Do the thing");
		await until(
			() => view(page),
			(x) => userBubbles(x).join("|") === "Do the thing [read]",
			15_000,
			"sent and read",
		);
		relay.startTurn();
		await until(
			() => page.getAttribute("[data-take-back] button", "title"),
			(t) => t?.startsWith("Stops the running turn") === true,
			15_000,
			"mid-turn tooltip",
		);
		const aborts = relay.rpcCalls.filter((c) => c.type === "abort").length;
		await page.click("[data-take-back] button");
		await until(
			() => Promise.resolve(relay.rewinds.length),
			(n) => n === 2,
			20_000,
			"second rewind",
		);
		assert.equal(relay.rpcCalls.filter((c) => c.type === "abort").length, aborts + 1, "stopped first");
		await until(composer, (t) => t === "Do the thing", 15_000, "text back");
		await until(
			() => view(page),
			(x) => userBubbles(x).length === 0,
			15_000,
			"gone",
		);
		assert.equal(await streaming(), false);
	} finally {
		await context.close();
		relay.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
});
