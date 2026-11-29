/**
 * Read aloud in the real extension (Tom, 2026-11-07): an R730 chat against the stand-in relay, plus a stand-in speak
 * server that answers like the real one (no CORS headers, OpenAI-style errors, real mp3 audio made with ffmpeg).
 * Checks: 🔊 on each answer (tooltip names Fish Audio); click -> spinner while chunk 1 renders -> playing, the audio's
 * currentTime advances; the later chunks are requested while the first one plays, one request at a time; all chunks play in order and the
 * requests are exactly chunkMarkdown(message) in order; replay comes from memory (no request); click while playing
 * stops; failures keep the player bar (Tom, 2026-11-29: "I didn't tell it to go!"): a dropped connection shows
 * "speak is offline (M4 asleep?) · trying again" in the bar and retries by itself 3 s later, and plays once speak
 * answers; a 502 shows "speak error 502" with no automatic retry, Try again plays, X closes bar and note; Settings → Read aloud switches the buttons off. Player state comes from the panel's sitegeist_speak diagnostic over
 * the relay socket, the path main-pi uses in Tom's real browser. Screenshots of each button state in tests/.out/.
 *
 * Player bar (Tom, 2026-11-09): while an answer is read, a bar under the header has pause/resume, back/forward 10 s,
 * a position slider over the whole answer, the time, a speed menu and close. Checked here with real clicks: default
 * speed 1.75x; pause holds the position; the speed menu changes playbackRate and is stored; a click on the slider
 * jumps to that position in another chunk; back/forward and the arrow keys move it; resume plays from there to the
 * end and the bar closes; close stops. On a second long answer: a seek to the end while paused plays the last chunk;
 * every chunk is requested once at most.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { chunkMarkdown, targetsForRate } from "../src/speak/chunk.ts";
import { seededPrimeSession, startStandInRelay } from "./prime-relay.fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-chrome");
const out = join(root, "tests/.out");
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const SID = "sg-5e5e5e5e5e5e";

const LONG = [
	"Here is the plan for the speak button. It reads an answer aloud with main-pi's voice, chunk by chunk, so it starts quickly.",
	"## What it does",
	"The panel splits the answer at block boundaries and sends each chunk to speak. The first chunk is short, so the first words arrive within seconds. Each later chunk renders while the one before it plays.",
	"- Click the speaker to play.\n- Click again to stop.\n- Only one answer plays at a time.\n  - Starting another stops the first.",
	"| State | Icon |\n| --- | --- |\n| idle | speaker |\n| rendering | spinner |\n| playing | stop square |",
	"```ts\nconst audio = new Audio();\n\naudio.play();\n```",
	"Audio for each answer stays in memory, so a replay is instant. If speak is offline, the button says so once and does not retry. The voice is the agent's own when speak has one by that name, otherwise main-pi.",
	"## Why the first chunk is short",
	"speak renders about two and a half times faster than real time. An eight hundred character chunk is close to a minute of speech and takes around twenty seconds to render, which is too long to wait for the first word. A short opening chunk renders in about five seconds instead.",
	"After that the chunks grow. Each one is longer than the one before, so the next chunk is always ready before the current one ends, and the answer plays without gaps.",
	"## Limits",
	"speak takes at most five thousand characters per request, so every chunk stays well under that. A table or a list is never cut in the middle; only a very long paragraph is cut, and only at the end of a sentence.",
	"When the Mac is asleep, speak is offline. The button then shows a short note instead of trying again and again.",
	"That is the whole feature. The tooltip credits Fish Audio, as the licence asks.",
].join("\n\n");
const SHORT = "A second, short answer for the offline check.";
/** The first answer starts at the default speed (1.75x), so it is chunked with that speed's ramp. */
const EXPECTED = chunkMarkdown(LONG, targetsForRate(1.75));
/** A second long answer, never played before the seek check, so its later chunks are not in memory. */
const LONG2 = Array.from(
	{ length: 9 },
	(_, i) =>
		`Paragraph ${i + 1} of the second answer talks about seeking. The slider covers the whole answer, so a jump can land in a part that speak has not rendered yet, and the player then fetches that part first. This sentence only adds length to paragraph ${i + 1}.`,
).join("\n\n");
/** By then the speed is 1x (set in step 6b): the default ramp. */
const EXPECTED2 = chunkMarkdown(LONG2, targetsForRate(1));
const CLIP_SECONDS = 1.2;

function tone(seconds: number): Buffer {
	return execFileSync("ffmpeg", [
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
		"48k",
		"-f",
		"mp3",
		"pipe:1",
	]);
}

interface SpeechRequest {
	input: string;
	voice: string;
	at: number;
}

async function startStandInSpeak() {
	const mp3 = tone(CLIP_SECONDS);
	const speech: SpeechRequest[] = [];
	const state = {
		mode: "ok" as "ok" | "offline" | "drop" | "error502",
		firstDelayMs: 1500,
		inFlight: 0,
		maxInFlight: 0,
	};
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => {
			const json = (status: number, v: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(v));
			};
			if (req.url === "/v1/voices")
				return json(200, {
					voices: [
						{ name: "random", locked: false },
						{ name: "main-pi", locked: true },
					],
					attribution: "Built with Fish Audio",
				});
			if (req.url === "/health") return json(state.mode === "ok" ? 200 : 503, { ok: state.mode === "ok" });
			if (req.url !== "/v1/audio/speech" || req.method !== "POST")
				return json(404, { error: { message: "not found", type: "not_found" } });
			const parsed: unknown = JSON.parse(body);
			assert.ok(typeof parsed === "object" && parsed !== null);
			const r = parsed as Record<string, unknown>; // checked above: a JSON object
			assert.equal(r.prepare, true);
			assert.equal(r.response_format, "mp3");
			speech.push({ input: String(r.input), voice: String(r.voice), at: Date.now() });
			if (state.mode === "offline")
				return json(503, { error: { message: "engine unavailable", type: "engine_unavailable" } });
			if (state.mode === "error502") return json(502, { error: { message: "bad gateway", type: "bad_gateway" } });
			if (state.mode === "drop") {
				req.socket.destroy(); // the link drops mid-request, as on 2026-11-29 (Tom's tunnel)
				return;
			}
			const delay = speech.length === 1 ? state.firstDelayMs : 250;
			state.inFlight++;
			state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
			setTimeout(() => {
				state.inFlight--;
				res.writeHead(200, {
					"content-type": "audio/mpeg",
					"x-speak-attribution": "Built with Fish Audio",
					"x-speak-audio-seconds": CLIP_SECONDS.toFixed(2),
				});
				res.end(mp3);
			}, delay);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo; // listen() on a TCP port: address() is an AddressInfo
	return { url: `http://127.0.0.1:${port}`, speech, state, close: () => server.close() };
}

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
		await new Promise((r) => setTimeout(r, 80));
	}
	throw new Error(`timed out waiting for ${what}; last = ${JSON.stringify(last)}`);
}

// The panel bundle starts after the page's load event (boot.js imports it), so wait for the dialog or the app.
const dismiss = async (page: Page) => {
	await page.waitForFunction(
		() => document.querySelector("userscripts-permission-dialog, sessions-sidebar, [data-boot-error]") !== null,
		undefined,
		{ timeout: 30_000 },
	);
	await page.evaluate(() =>
		document.querySelector("userscripts-permission-dialog")?.dispatchEvent(new Event("close")),
	);
};
const phases = (page: Page) =>
	page.evaluate(() =>
		Array.from(document.querySelectorAll("sg-speak-button button.sg-speak")).map(
			(b) => b.getAttribute("data-phase") ?? "",
		),
	);

interface Status {
	phase: string;
	chunkIndex: number;
	chunkCount: number;
	played: number[];
	fetched: number[];
	currentTime: number;
	paused: boolean;
	position: number;
	total: number;
	rate: number;
	playbackRate: number;
	lastNote: string | null;
	buttons: number;
	events: string[];
}

/** Shot of one message's footer row (usage + copy + 🔊 + note), with a margin. */
async function footerShot(page: Page, index: number, name: string) {
	const box = await page.evaluate((i) => {
		const btn = document.querySelectorAll("sg-speak-button")[i];
		const row = btn?.parentElement;
		const r = row?.getBoundingClientRect();
		return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
	}, index);
	assert.ok(box, "footer row present");
	await page.screenshot({
		path: join(out, name),
		clip: { x: 0, y: Math.max(0, box.y - 70), width: 520, height: box.height + 100 },
	});
}

test(
	"read aloud: spinner, plays chunks in order with prefetch, replay from memory, stop, offline note, settings switch",
	{ timeout: 240_000 },
	async () => {
		assert.ok(EXPECTED.length >= 4, `expected several chunks, got ${EXPECTED.length}`);
		assert.ok(EXPECTED2.length >= 5, `expected at least 5 chunks in the second answer, got ${EXPECTED2.length}`);
		const speak = await startStandInSpeak();
		const seeded = seededPrimeSession(SID, "Speak test");
		const [user, assistant] = seeded.messages;
		assert.ok(user && assistant);
		const messages = [
			user,
			{ ...assistant, content: [{ type: "text", text: LONG }] },
			{ ...user, content: "And another?", timestamp: user.timestamp + 5000 },
			{ ...assistant, content: [{ type: "text", text: SHORT }], timestamp: assistant.timestamp + 6000 },
			{ ...user, content: "And a third?", timestamp: user.timestamp + 7000 },
			{ ...assistant, content: [{ type: "text", text: LONG2 }], timestamp: assistant.timestamp + 8000 },
		];
		const data = { ...seeded.data, messages };
		const metadata = { ...seeded.metadata, messageCount: messages.length };
		const relay = await startStandInRelay(SID, messages);
		const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-speak-"));
		const context = await chromium.launchPersistentContext(userDataDir, {
			...(chromePath ? { executablePath: chromePath } : {}),
			headless: true,
			viewport: { width: 520, height: 900 },
			args: ["--headless=new", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
		});
		try {
			await mkdir(out, { recursive: true });
			let [worker] = context.serviceWorkers();
			if (!worker) worker = await context.waitForEvent("serviceworker");
			const panelUrl = `chrome-extension://${new URL(worker.url()).host}/sidepanel.html`;
			const page = await context.newPage();
			await page.goto(`${panelUrl}?new=true`);
			await dismiss(page);
			await page.waitForSelector("sessions-sidebar", { timeout: 30_000, state: "attached" });
			await page.evaluate(
				async ({ session, syncUrl, speakUrl }) => {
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
						tx.objectStore("settings").put(speakUrl, "speak.url");
						tx.oncomplete = () => resolve();
						tx.onerror = () => reject(tx.error);
					});
					db.close();
				},
				{ session: { data, metadata }, syncUrl: `${relay.base}/sitegeist`, speakUrl: speak.url },
			);
			await page.goto(`${panelUrl}?session=${SID}`);
			await until(
				async () => {
					await dismiss(page);
					return relay.openSockets();
				},
				(n) => n >= 1,
				30_000,
				"chat open with a live connection",
			);
			const status = async (action = "status", extra: Record<string, unknown> = {}): Promise<Status> => {
				const r = await relay.call("sitegeist_speak", { action, ...extra });
				assert.ok(typeof r === "object" && r !== null && "details" in r);
				return (r as { details: Status }).details; // the panel's sitegeist_speak answers { content, details: status }
			};

			// browser_tabs honours query in the panel too (a raw relay call once got every tab back)
			const none = await relay.call("browser_tabs", { query: "zz-no-such-tab-zz" });
			assert.deepEqual((none as { details: { tabs: unknown[] } }).details.tabs, []); // listTabs answers { details: { tabs } }

			// 1. a 🔊 on both answers, idle, tooltip credits Fish Audio
			await until(
				() => phases(page),
				(p) => p.length === 3 && p.every((x) => x === "idle"),
				15_000,
				"three idle speak buttons",
			);
			const title = await page.getAttribute("sg-speak-button button.sg-speak", "title");
			assert.equal(title, "Read aloud · Built with Fish Audio");
			await footerShot(page, 0, "speak-idle.png");
			assert.equal(await page.locator(".sg-speak-bar").count(), 0, "no player bar while idle");

			// 2. click: spinner while chunk 1 renders (the stand-in holds it 1.5 s)
			await page.locator("sg-speak-button button.sg-speak").first().click();
			await until(
				() => phases(page),
				(p) => p[0] === "loading",
				3_000,
				"spinner",
			);
			await footerShot(page, 0, "speak-loading.png");

			// 3. playing: currentTime advances; chunk 2 was requested while chunk 1 plays
			await until(
				() => phases(page),
				(p) => p[0] === "playing",
				10_000,
				"playing",
			);
			await footerShot(page, 0, "speak-playing.png");
			await page.waitForSelector(".sg-speak-bar", { timeout: 2_000 });
			const s1 = await status();
			assert.equal(s1.rate, 1.75, "default speed");
			assert.equal(s1.playbackRate, 1.75, "the audio element plays at the default speed");
			await new Promise((r) => setTimeout(r, 400));
			const s2 = await status();
			assert.equal(s2.chunkCount, EXPECTED.length);
			assert.ok(
				s2.currentTime > s1.currentTime || s2.chunkIndex > s1.chunkIndex,
				`currentTime advances (${s1.currentTime} -> ${s2.currentTime})`,
			);
			assert.ok(
				speak.speech.length >= 3,
				`later chunks are fetched while the first one plays (${speak.speech.length})`,
			);
			assert.equal(speak.speech[0]?.voice, "main-pi");

			// 4. all chunks play, in order; the requests are the chunks, in order
			const done = await until(
				() => status(),
				(s) => s.phase === "idle",
				60_000,
				"playback finished",
			);
			assert.deepEqual(
				done.played,
				EXPECTED.map((_, i) => i),
			);
			assert.deepEqual(
				speak.speech.map((r) => r.input),
				EXPECTED,
			);
			assert.equal(speak.state.maxInFlight, 1, "one request to speak at a time");
			assert.deepEqual(await phases(page), ["idle", "idle", "idle"]);

			// 5. replay: from memory (no request), starts at once
			const before = speak.speech.length;
			await page.locator("sg-speak-button button.sg-speak").first().click();
			await until(
				() => phases(page),
				(p) => p[0] === "playing",
				1_500,
				"replay playing at once",
			);
			assert.equal(speak.speech.length, before, "replay made no request");

			// 6. player bar: every clip's real length is known now, so the timeline is exact
			const n = EXPECTED.length;
			const bar = page.locator(".sg-speak-bar");
			const full = await status();
			assert.ok(
				Math.abs(full.total - n * CLIP_SECONDS) < 0.05,
				`timeline = all clips (${full.total} s for ${n} clips)`,
			);
			assert.match((await page.textContent(".sg-speak-time")) ?? "", /^\d+:\d\d \/ \d+:\d\d$/);

			// 6a. pause holds the position; the answer's own button still offers Stop
			await page.click(".sg-speak-play");
			const paused = await until(
				() => status(),
				(s) => s.phase === "paused" && s.paused,
				3_000,
				"paused",
			);
			await new Promise((r) => setTimeout(r, 500));
			assert.equal((await status()).position, paused.position, "position does not move while paused");
			assert.equal((await phases(page))[0], "paused");
			assert.equal(await page.getAttribute(".sg-speak-play", "title"), "Play");
			await page.screenshot({
				path: join(out, "speak-bar-paused.png"),
				clip: { x: 0, y: 0, width: 520, height: 140 },
			});

			// 6b. speed menu: 1x is applied to the audio at once and stored for next time
			await page.click(".sg-speak-rate");
			await page.waitForSelector(".sg-speak-rate-menu");
			assert.equal(await page.getAttribute('.sg-speak-rate-option[data-rate="1.75"]', "aria-checked"), "true");
			await page.screenshot({
				path: join(out, "speak-bar-speed.png"),
				clip: { x: 0, y: 0, width: 520, height: 300 },
			});
			await page.click('.sg-speak-rate-option[data-rate="1"]');
			const slow = await until(
				() => status(),
				(s) => s.rate === 1,
				2_000,
				"speed 1x",
			);
			assert.equal(slow.playbackRate, 1, "audio element at 1x");
			assert.equal(await page.locator(".sg-speak-rate-menu").count(), 0, "menu closed after a choice");
			assert.match((await page.textContent(".sg-speak-rate")) ?? "", /1×/);
			const storedRate = await until(
				() =>
					page.evaluate(
						() =>
							new Promise<unknown>((resolve, reject) => {
								const req = indexedDB.open("sitegeist-storage");
								req.onerror = () => reject(req.error);
								req.onsuccess = () => {
									const get = req.result.transaction("settings").objectStore("settings").get("speak.rate");
									get.onsuccess = () => resolve(get.result);
									get.onerror = () => reject(get.error);
								};
							}),
					),
				(v) => v === 1,
				3_000,
				"speed stored",
			);
			assert.equal(storedRate, 1);

			// 6c. a real click on the slider at 3/4 of its width jumps into another chunk, still paused
			const box = await page.locator(".sg-speak-seek").boundingBox();
			assert.ok(box && box.width >= 40, `slider wide enough to drag (${box?.width}px)`);
			await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
			const jumped = await until(
				() => status(),
				(s) =>
					Math.abs(s.position - full.total * 0.75) < 0.6 && s.chunkIndex === Math.floor(s.position / CLIP_SECONDS),
				3_000,
				"position near 75% in the matching chunk",
			);
			assert.equal(jumped.phase, "paused", "a seek while paused stays paused");
			assert.ok(jumped.chunkIndex >= 2, `landed in a later chunk (${jumped.chunkIndex})`);

			// 6d. back 10 s (the answer is shorter: start), forward 10 s (just before the end), arrow key: 5 s back
			await page.click(".sg-speak-back");
			await until(
				() => status(),
				(s) => s.position === 0 && s.chunkIndex === 0,
				3_000,
				"back to the start",
			);
			await page.click(".sg-speak-forward");
			const fwd = await until(
				() => status(),
				(s) => s.position >= Math.min(10, full.total - 0.3) - 0.05,
				3_000,
				"forward 10 s",
			);
			await page.locator(".sg-speak-seek").focus();
			await page.keyboard.press("ArrowLeft");
			const keyed = await until(
				() => status(),
				(s) => Math.abs(s.position - (fwd.position - 5)) < 0.1,
				3_000,
				"arrow left = 5 s back",
			);
			assert.equal(keyed.phase, "paused");

			// 6e. resume: plays from there to the end at 1x, then the bar closes
			const resumeFrom = keyed.chunkIndex;
			await page.click(".sg-speak-play");
			await until(
				() => status(),
				(s) => s.phase === "playing" && !s.paused,
				3_000,
				"resumed",
			);
			await page.screenshot({
				path: join(out, "speak-bar-playing.png"),
				clip: { x: 0, y: 0, width: 520, height: 140 },
			});
			const ended = await until(
				() => status(),
				(s) => s.phase === "idle",
				20_000,
				"played to the end",
			);
			assert.deepEqual(
				ended.played.slice(-(n - resumeFrom)),
				Array.from({ length: n - resumeFrom }, (_, i) => resumeFrom + i),
				`chunks ${resumeFrom}..${n - 1} played in order after the resume`,
			);
			assert.equal(await bar.count(), 0, "bar closes at the end");
			assert.equal(speak.speech.length, before, "none of this made a request");

			// 6f. the bar's close button stops
			await page.locator("sg-speak-button button.sg-speak").first().click();
			await until(
				() => phases(page),
				(p) => p[0] === "playing",
				1_500,
				"playing again",
			);
			await page.click(".sg-speak-close");
			await until(
				() => status(),
				(s) => s.phase === "idle" && s.paused,
				3_000,
				"closed",
			);
			assert.equal(await bar.count(), 0);

			// 6g. click the answer's button while playing: stops
			await page.locator("sg-speak-button button.sg-speak").first().click();
			await until(
				() => phases(page),
				(p) => p[0] === "playing",
				1_500,
				"playing again",
			);
			await new Promise((r) => setTimeout(r, 300));
			await page.locator("sg-speak-button button.sg-speak").first().click();
			const stopped = await until(
				() => status(),
				(s) => s.phase === "idle",
				3_000,
				"stopped",
			);
			assert.ok(stopped.paused, "audio paused");
			const playedAtStop = stopped.played.length;
			await new Promise((r) => setTimeout(r, 1_500));
			assert.equal((await status()).played.length, playedAtStop, "nothing more plays after stop");
			assert.deepEqual(await phases(page), ["idle", "idle", "idle"]);

			// 6h. second long answer: pause on chunk 1, seek to the end -> the last chunk plays; no chunk is requested twice
			const n2 = EXPECTED2.length;
			const before2 = speak.speech.length;
			await page.locator("sg-speak-button button.sg-speak").nth(2).click();
			await until(
				() => phases(page),
				(p) => p[2] === "playing",
				5_000,
				"second answer playing",
			);
			await page.click(".sg-speak-play");
			await until(
				() => status(),
				(s) => s.phase === "paused",
				3_000,
				"second answer paused",
			);
			const est = await status();
			assert.ok(est.total > n2 * CLIP_SECONDS, `unrendered chunks are estimated from their text (${est.total} s)`);
			await status("seek", { seconds: 99_999 });
			const atEnd = await until(
				() => status(),
				(s) => s.chunkIndex === n2 - 1 && s.currentTime > 0,
				5_000,
				"last chunk loaded after the seek",
			);
			assert.equal(atEnd.phase, "paused");
			await page.click(".sg-speak-play");
			const end2 = await until(
				() => status(),
				(s) => s.phase === "idle",
				5_000,
				"second answer finished",
			);
			assert.deepEqual(end2.played, [0, n2 - 1], "chunk 1, then the last chunk");
			const asked2 = speak.speech.slice(before2).map((r) => EXPECTED2.indexOf(r.input));
			assert.ok(asked2.includes(n2 - 1), "the seek target was fetched");
			assert.ok(
				asked2.every((i) => i >= 0) && new Set(asked2).size === asked2.length,
				`every request is a chunk of the answer, none twice (${asked2.join(",")})`,
			);
			assert.equal(await bar.count(), 0);

			// 7a. a 502 (speak answered with an error): the bar stays and says why, no automatic retry; Try again asks
			// again; X closes the bar and the note. The short answer was never played, so nothing is in memory.
			speak.state.mode = "error502";
			const before502 = speak.speech.length;
			await page.locator("sg-speak-button button.sg-speak").nth(1).click();
			const e502 = await until(
				() => status(),
				(s) => s.phase === "error",
				5_000,
				"error phase after a 502",
			);
			assert.equal(e502.lastNote, "speak error 502");
			assert.equal(await bar.count(), 1, "the bar stays after a failure");
			assert.equal(await page.getAttribute(".sg-speak-bar", "data-phase"), "error");
			assert.equal((await page.textContent(".sg-speak-error-text"))?.trim(), "speak error 502");
			assert.equal(await page.getAttribute(".sg-speak-play", "title"), "Try again");
			assert.equal((await page.textContent("sg-speak-button .sg-speak-note"))?.trim(), "speak error 502");
			assert.equal((await phases(page))[1], "error");
			await new Promise((r) => setTimeout(r, 4_000));
			assert.equal(speak.speech.length - before502, 1, "no automatic retry after a 502");
			assert.equal(await bar.count(), 1, "bar still there 4 s after the failure");
			await page.click(".sg-speak-retry");
			await until(
				() => Promise.resolve(speak.speech.length - before502),
				(n) => n === 2,
				3_000,
				"Try again asks speak again",
			);
			await until(
				() => status(),
				(s) => s.phase === "error",
				3_000,
				"error again (still 502)",
			);
			assert.equal(await bar.count(), 1);
			await page.click(".sg-speak-close");
			await until(
				() => status(),
				(s) => s.phase === "idle",
				3_000,
				"X closes",
			);
			assert.equal(await bar.count(), 0, "X closes the bar");
			assert.equal(await page.locator("sg-speak-button .sg-speak-note").count(), 0, "and the note");

			// 7b. the link drops mid-request (2026-11-29): the bar stays, "trying again", one retry after 3 s that plays
			speak.state.mode = "drop";
			const dropBefore = speak.speech.length;
			await page.locator("sg-speak-button button.sg-speak").nth(1).click();
			const dropped = await until(
				() => status(),
				(s) => s.phase === "error",
				5_000,
				"error phase after the drop",
			);
			// counted from here: Chrome itself resends a POST once when a reused connection is cut, so the stand-in may
			// have seen more than one request for the first try
			const atError = speak.speech.length;
			const errorAt = Date.now();
			const note = "speak is offline (M4 asleep?) · trying again";
			assert.equal(dropped.lastNote, note);
			assert.equal(await bar.count(), 1, "the bar stays after the drop");
			assert.equal((await page.textContent(".sg-speak-error-text"))?.trim(), note);
			assert.equal((await page.textContent("sg-speak-button .sg-speak-note"))?.trim(), note);
			await page.screenshot({
				path: join(out, "speak-bar-error.png"),
				clip: { x: 0, y: 0, width: 520, height: 160 },
			});
			await page.setViewportSize({ width: 360, height: 900 });
			await page.screenshot({
				path: join(out, "speak-bar-error-360.png"),
				clip: { x: 0, y: 0, width: 360, height: 160 },
			});
			await page.setViewportSize({ width: 520, height: 900 });
			await new Promise((r) => setTimeout(r, Math.max(0, errorAt + 2_000 - Date.now())));
			assert.equal(speak.speech.length, atError, "no retry before 3 s");
			assert.equal(await bar.count(), 1, "bar still there 2 s later");
			speak.state.mode = "ok";
			await until(
				() => status(),
				(s) => s.phase === "playing",
				6_000,
				"the automatic retry plays once speak answers",
			);
			assert.ok(
				speak.speech.length > atError && speak.speech.length - dropBefore <= 4,
				"the automatic retry asked again",
			);
			assert.equal(await page.locator("sg-speak-button .sg-speak-note").count(), 0, "note gone once playing");
			assert.equal(await page.locator(".sg-speak-error").count(), 0, "error row gone once playing");
			await until(
				() => status(),
				(s) => s.phase === "idle",
				10_000,
				"short answer played to the end",
			);
			assert.equal(await bar.count(), 0, "the end of the message still closes the bar");

			// 7c. speak offline (503) on the Settings test below needs the offline mode
			speak.state.mode = "offline";

			// 8. Settings → Read aloud: URL shown, switch off hides the buttons
			await page.click('button[title="Settings"]');
			await page.getByText("Read aloud", { exact: true }).filter({ visible: true }).click();
			await page.waitForSelector("speak-tab input[type=url]");
			assert.equal(await page.inputValue("speak-tab input[type=url]"), speak.url);
			await page.click("speak-tab button:has-text('Test')");
			await page.waitForFunction(() =>
				document.querySelector("speak-tab .sg-speak-status")?.textContent?.includes("engine is down"),
			);
			await page.screenshot({ path: join(out, "speak-settings.png") });
			await page.click("speak-tab input[type=checkbox]");
			await page.keyboard.press("Escape");
			await until(
				() => phases(page),
				(p) => p.length === 0,
				5_000,
				"buttons hidden when switched off",
			);
		} finally {
			await context.close();
			relay.close();
			speak.close();
			await rm(userDataDir, { recursive: true, force: true });
		}
	},
);
