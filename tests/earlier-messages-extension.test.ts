/**
 * Earlier messages (Tom, 2026-12-20: "Sitegeist not showing whole conversation history"; the scrollbar was at the top
 * and the chat began mid-way: after a compaction the R730 hands out the agent's current context only).
 * Real extension in Chrome against the stand-in relay, whose hydrate says 320 messages came before the context:
 *  1. with no click or scroll, every earlier message comes in by itself (1.0.327, Tom: "is it really too much to keep
 *     the whole conversation in the sitegeist chat UI"), dividers at both compactions, the view stays at the end;
 *  2. while pages come in, what Tom is reading stays where it is;
 *  3. a failed page is tried again by itself;
 *  4. the browser's stored copy does not hold the earlier messages (they come from the R730 again).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { STAND_IN_MODEL, seededPrimeSession, startStandInRelay } from "./prime-relay.fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-chrome");
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const SID = "sg-pi-ea41e7000001";
const seeded = seededPrimeSession(SID, "Earlier messages");

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content: unknown[], at: number) => ({
	role: "assistant",
	content,
	api: STAND_IN_MODEL.api,
	provider: STAND_IN_MODEL.provider,
	model: STAND_IN_MODEL.id,
	usage,
	stopReason: content.some((c) => (c as { type?: string }).type === "toolCall") ? "toolUse" : "stop",
	timestamp: at,
});
/** 80 rounds (user, tool call, tool result, answer) = 320 messages, an older compaction after round 40. */
function earlierItems(): unknown[] {
	const out: unknown[] = [];
	const t0 = Date.parse("2026-10-12T10:00:00.000Z");
	for (let i = 0; i < 80; i++) {
		const at = t0 + i * 10_000;
		out.push({ role: "user", content: `early message ${i}`, timestamp: at });
		out.push(
			assistant([{ type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: `echo ${i}` } }], at + 1),
		);
		out.push({
			role: "toolResult",
			toolCallId: `t${i}`,
			toolName: "bash",
			content: [{ type: "text", text: `${i}` }],
			isError: false,
			timestamp: at + 2,
		});
		out.push(assistant([{ type: "text", text: `answer ${i}` }], at + 3));
		if (i === 40) out.push({ role: "compactionMarker", timestamp: at + 4, tokensBefore: 500_000 });
	}
	return out;
}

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

interface View {
	row: string;
	dividers: string[];
	firstUser: string;
	users: number;
	scrollTop: number;
	rowInView: boolean;
}
function view(page: Page): Promise<View> {
	return page.evaluate(() => {
		const scroller = document.querySelector("agent-interface .overflow-y-auto");
		const row = document.querySelector(".sg-earlier-messages");
		const users = Array.from(document.querySelectorAll("sitegeist-user-message .user-message-container")).map(
			(el) => el.textContent?.trim() ?? "",
		);
		let rowInView = false;
		if (row && scroller) {
			const a = row.getBoundingClientRect();
			const b = scroller.getBoundingClientRect();
			rowInView = a.bottom > b.top && a.top < b.bottom;
		}
		return {
			row: row?.textContent?.trim() ?? "",
			dividers: Array.from(document.querySelectorAll(".sg-compaction-marker")).map(
				(el) => el.textContent?.trim() ?? "",
			),
			firstUser: users[0] ?? "",
			users: users.length,
			scrollTop: scroller?.scrollTop ?? -1,
			rowInView,
		};
	});
}

/** Where a user bubble with this text sits relative to the top of the scroller (px), or null. */
function offsetOf(page: Page, text: string): Promise<number | null> {
	return page.evaluate((t) => {
		const scroller = document.querySelector("agent-interface .overflow-y-auto");
		const el = Array.from(document.querySelectorAll("sitegeist-user-message .user-message-container")).find(
			(e) => e.textContent?.trim() === t,
		);
		if (!scroller || !el) return null;
		return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
	}, text);
}

test("earlier messages: shown on scroll, reading position kept, not stored", { timeout: 180_000 }, async () => {
	const earlier = earlierItems();
	const relay = await startStandInRelay(SID, seeded.messages, { earlier });
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-earlier-"));
	const context = await chromium.launchPersistentContext(userDataDir, {
		...(chromePath ? { executablePath: chromePath } : {}),
		headless: true,
		viewport: { width: 500, height: 800 },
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

		const atEnd = () =>
			page.evaluate(() => {
				const s = document.querySelector("agent-interface .overflow-y-auto");
				return s ? s.scrollHeight - s.scrollTop - s.clientHeight : -1;
			});

		// 1. Nothing clicked, nothing scrolled: the whole conversation comes in by itself, and the view stays at the end.
		const done = await until(
			() => view(page),
			(v) => v.firstUser === "early message 0" && v.row === "",
			30_000,
			"every earlier message in by itself",
		);
		assert.equal(done.users, 80 + 1);
		assert.deepEqual(done.dividers, [
			"Compacted here",
			"Earlier messages above: the agent now works from a summary of them",
		]);
		assert.equal(relay.earlierRequests.length, 4, "4 pages of up to 100 (321 items)");
		assert.match(relay.earlierRequests[0] ?? "", /before=321&limit=100&images=refs/);
		assert.ok((await atEnd()) < 20, `view still at the end: ${await atEnd()} px from it`);
		await page.screenshot({ path: join(root, "tests/.out/earlier-messages-all-in.png") });

		// 2. Reading while pages come in: what is on screen stays where it is. Slow pages, open the chat again.
		relay.earlierControl.delayMs = 1500;
		await page.goto(page.url());
		await until(
			async () => {
				await dismissPermissionDialog(page);
				return relay.openSockets();
			},
			(n) => n >= 1,
			30_000,
			"chat open again",
		);
		await until(
			() => view(page),
			(v) => v.row.startsWith("Loading earlier messages"),
			15_000,
			"status line",
		);
		await page.screenshot({ path: join(root, "tests/.out/earlier-messages-loading.png") });
		await until(
			() => view(page),
			(v) => v.firstUser === "early message 55",
			15_000,
			"first page in",
		);
		// Typing while pages are still coming in stays quick.
		await page.click("message-editor textarea");
		const k0 = Date.now();
		await page.keyboard.type("abcdefghijklmnopqrst");
		const perKey = (Date.now() - k0) / 20;
		console.log(`typing during the fill: ${perKey.toFixed(1)} ms per key`);
		assert.ok(perKey < 50, `typing ${perKey} ms per key`);
		await page.fill("message-editor textarea", "");
		await page.evaluate(() => {
			const el = Array.from(document.querySelectorAll("sitegeist-user-message .user-message-container")).find(
				(e) => e.textContent?.trim() === "early message 70",
			);
			el?.scrollIntoView({ block: "start" });
		});
		const before = await offsetOf(page, "early message 70");
		await until(
			() => view(page),
			(v) => v.firstUser !== "early message 55" && !v.row.startsWith("Loading earlier messages… (2"),
			15_000,
			"next page in",
		);
		await new Promise((r) => setTimeout(r, 300));
		const after = await offsetOf(page, "early message 70");
		assert.ok(
			before !== null && after !== null && Math.abs(after - before) < 40,
			`kept in place: ${before} -> ${after}`,
		);

		// 3. A page that fails is tried again by itself.
		relay.earlierControl.delayMs = 200;
		relay.earlierControl.failNext = 1;
		const requestsStep3 = relay.earlierRequests.length;
		await page.goto(page.url());
		await until(
			async () => {
				await dismissPermissionDialog(page);
				return relay.openSockets();
			},
			(n) => n >= 1,
			30_000,
			"chat open a third time",
		);
		const healed = await until(
			() => view(page),
			(v) => v.firstUser === "early message 0" && v.row === "",
			30_000,
			"every earlier message in after a failed page",
		);
		assert.equal(healed.users, 81);
		assert.equal(relay.earlierRequests.length - requestsStep3, 4 + 1, "4 pages, the failed one asked for again");

		// 4. The stored copy holds the context only.
		const stored = await until(
			() =>
				page.evaluate(async (id) => {
					const db = await new Promise<IDBDatabase>((resolve, reject) => {
						const req = indexedDB.open("sitegeist-storage");
						req.onsuccess = () => resolve(req.result);
						req.onerror = () => reject(req.error);
					});
					const rec = await new Promise<unknown>((resolve, reject) => {
						const r = db.transaction("sessions").objectStore("sessions").get(id);
						r.onsuccess = () => resolve(r.result);
						r.onerror = () => reject(r.error);
					});
					db.close();
					return JSON.stringify(rec ?? null);
				}, SID),
			(s) => s.includes("Help me read this article."),
			10_000,
			"stored copy",
		);
		assert.ok(!stored.includes("early message"), "earlier messages are not stored in the browser");
		assert.ok(!stored.includes("compaction-marker") && !stored.includes("earlier-messages"));

		// 5. Search after compaction (Tom, 2026-12-20: "this is strongly needed"): the R730 builds the chat's text from
		// the whole session; the sidebar finds the chat by a word from before the compaction, also after this panel
		// saves the chat again, and the panel never sends its own (context-only) text for it.
		const WORD = "quetzalcoatlus";
		relay.setR730Text(SID, `Help me read this article.\nearly message 0 about ${WORD}\nanswer 0`);
		const pushesBefore = relay.textPushes.filter((id) => id === SID).length;
		const searchFor = async (word: string) =>
			until(
				async () => {
					await page.evaluate(() => {
						if (!document.querySelector("sessions-sidebar")?.hasAttribute("open"))
							document.querySelector<HTMLButtonElement>('button[title="Sessions"]')?.click();
					});
					await page.fill("sessions-sidebar input", word);
					await new Promise((r) => setTimeout(r, 400));
					return page.evaluate(() =>
						Array.from(document.querySelectorAll<HTMLElement>("sessions-sidebar [data-session-id]")).map(
							(r) => r.dataset.sessionId ?? "",
						),
					);
				},
				(ids) => ids.includes(SID),
				60_000,
				`the chat found by "${word}"`,
			);
		await searchFor(WORD);
		await page.screenshot({ path: join(root, "tests/.out/search-after-compaction.png") });
		// The panel saves the chat again (reload: hydrate, save, index): the R730 text stays.
		await page.goto(page.url());
		await until(
			async () => {
				await dismissPermissionDialog(page);
				return relay.openSockets();
			},
			(n) => n >= 1,
			30_000,
			"chat open again",
		);
		await new Promise((r) => setTimeout(r, 2000));
		await searchFor(WORD);
		// At most one push, refused: the relay leaves a browser's own list update out of its answer, so the refusal
		// is where the panel learns the R730 builds this text. After that, never again.
		const pushesAfterFirst = relay.textPushes.filter((id) => id === SID).length;
		assert.ok(pushesAfterFirst - pushesBefore <= 1, `pushes: ${pushesAfterFirst - pushesBefore}`);
		await page.goto(page.url());
		await until(
			async () => {
				await dismissPermissionDialog(page);
				return relay.openSockets();
			},
			(n) => n >= 1,
			30_000,
			"chat open a third time",
		);
		await new Promise((r) => setTimeout(r, 2000));
		await searchFor(WORD);
		assert.equal(relay.textPushes.filter((id) => id === SID).length, pushesAfterFirst, "no text sent once it knows");
	} finally {
		await context.close();
		relay.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
});
