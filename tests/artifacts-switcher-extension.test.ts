/**
 * Artifact switcher (Tom, 2026-12-20: "can you improve the artifacts view when there's many artifacts and I have the
 * viewport for sitegeist relatively thin"). Real extension in Chrome, sidepanel.html as a tab:
 *  1. 500 px wide, 9 artifacts (8 images named like Tom's, one markdown): the tab strip gives way to the switcher
 *     "‹ › name  n / 9 ▾"; › and ‹ move and the image changes; ‹ is disabled on the first, › on the last;
 *  2. the list: 9 rows, previews on the image rows, a click switches and closes it; Escape closes only the list;
 *  3. → / ← switch artifacts (the panel covers the chat); download, fullscreen and close stay visible;
 *  4. 1400 px wide with 2 artifacts: plain tabs, no switcher.
 * Run: npm run build && npm run test:artifacts-switcher:extension
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { makePng } from "./png.fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-chrome");
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

const SERVER_PY = '"""Web server for the marble run."""\nimport http.server\n';
// One raw U+0001 in an inlined script (as in Mermaid's build): showed as base64 until 2026-12-25.
const PAGE_HTML =
	'<!doctype html><p id="m">not run</p><script>const sep = "\u0001"; const lib = \'<html xmlns="x"><head></head><body>\' + sep + "</body></html>"; document.getElementById("m").textContent = "drawn " + sep.length;</script>';
const FULL_HTML =
	'<!DOCTYPE html>\n<html lang="en"><head><title>Full</title><script type="application/json">{"a": 1}</script></head><body><p id="m"></p><script>console.log("from the page"); document.getElementById("m").textContent = document.compatMode + " " + document.documentElement.lang;</script></body></html>';
const PAGES: Record<string, string> = {
	"diagram.html": PAGE_HTML,
	"full.html": FULL_HTML,
	"broken.html": "<!doctype html><p>never shown</p><script>const = 1;</script>",
	"throws.html": '<!doctype html><p>page shown</p><script>throw new Error("late trouble");</script>',
};
const IMAGES = [
	"game-peg-slope.png",
	"game-bridge.png",
	"game-sweeper.png",
	"game-funnel.png",
	"game-sandfall-road.png",
	"game-loop-the-loop.png",
	"game-checkpoint-3.png",
	"game-finish-line.png",
];

function seeded(id: string, filenames: string[]) {
	const lastModified = "2026-12-20T13:00:00.000Z";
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
		{ role: "user", content: "Show me the levels.", timestamp: Date.parse(lastModified) - 2000 },
		{
			role: "assistant",
			content: [{ type: "text", text: "They are in the artifacts panel." }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "stop",
			timestamp: Date.parse(lastModified) - 1000,
		},
		...filenames.map((filename, i) => ({
			role: "artifact",
			action: "create",
			filename,
			content: filename.endsWith(".png")
				? makePng(320 + i * 40, 180 + i * 10).toString("base64")
				: filename.endsWith(".py")
					? Buffer.from(SERVER_PY).toString("base64") // saved as base64 by panels before 1.0.325
					: filename.endsWith(".html")
						? Buffer.from(PAGES[filename] ?? "").toString("base64")
						: "# Level notes\n\nEight levels.",
			timestamp: lastModified,
		})),
	];
	return {
		data: { id, title: "Levels", model, thinkingLevel: "off", messages, createdAt: lastModified, lastModified },
		metadata: {
			id,
			title: "Levels",
			createdAt: lastModified,
			lastModified,
			messageCount: messages.length,
			usage,
			modelId: model.id,
			thinkingLevel: "off",
			preview: "Levels",
		},
	};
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
		await new Promise((r) => setTimeout(r, 120));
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

interface Bar {
	switcher: boolean;
	tabsVisible: boolean;
	name: string;
	count: string;
	prevDisabled: boolean;
	nextDisabled: boolean;
	listRows: number;
	thumbs: number;
	imgW: number;
	actions: string[];
}
function bar(page: Page): Promise<Bar> {
	return page.evaluate(() => {
		const p = document.querySelector("artifacts-panel");
		const q = (s: string) => p?.querySelector(s) ?? null;
		const tabs = q(".sg-artifact-tabs");
		const img = [...(p?.querySelectorAll(".flex-1.overflow-hidden img") ?? [])].find(
			(i): i is HTMLImageElement => i instanceof HTMLImageElement && i.offsetParent !== null,
		);
		const visible = (el: Element | null) => el instanceof HTMLElement && el.getClientRects().length > 0;
		return {
			switcher: visible(q(".sg-artifact-switcher")),
			tabsVisible: visible(tabs),
			name: q(".sg-artifact-name")?.textContent?.trim() ?? "",
			count: q(".sg-artifact-count")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
			prevDisabled: (() => {
				const b = q(".sg-artifact-prev");
				return b instanceof HTMLButtonElement && b.disabled;
			})(),
			nextDisabled: (() => {
				const b = q(".sg-artifact-next");
				return b instanceof HTMLButtonElement && b.disabled;
			})(),
			listRows: p?.querySelectorAll(".sg-artifact-list .sg-artifact-row").length ?? 0,
			thumbs: p?.querySelectorAll(".sg-artifact-list img.sg-artifact-thumb").length ?? 0,
			imgW: img?.naturalWidth ?? 0,
			actions: [...(p?.querySelectorAll(".sg-artifact-actions button") ?? [])]
				.filter((b) => visible(b))
				.map((b) => b.getAttribute("title") ?? ""),
		};
	});
}

async function openChat(width: number, filenames: string[], label: string) {
	const SID = `sg-switcher-${label}`;
	const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-switcher-"));
	const context = await chromium.launchPersistentContext(userDataDir, {
		...(chromePath ? { executablePath: chromePath } : {}),
		headless: true,
		viewport: { width, height: 900 },
		args: ["--headless=new", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
	});
	let [worker] = context.serviceWorkers();
	if (!worker) worker = await context.waitForEvent("serviceworker");
	const panelUrl = `chrome-extension://${new URL(worker.url()).host}/sidepanel.html`;
	const page = await context.newPage();
	await page.goto(`${panelUrl}?new=true`);
	await dismissPermissionDialog(page);
	await page.waitForSelector("sessions-sidebar", { timeout: 30_000, state: "attached" });
	const chat = seeded(SID, filenames);
	await page.evaluate(async (session) => {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open("sitegeist-storage");
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction(["sessions", "sessions-metadata"], "readwrite");
			tx.objectStore("sessions").put(session.data);
			tx.objectStore("sessions-metadata").put(session.metadata);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
		db.close();
	}, chat);
	await page.goto(`${panelUrl}?session=${SID}`);
	await dismissPermissionDialog(page);
	await page.waitForSelector('button[title="Show artifacts"]', { timeout: 30_000 });
	await page.click('button[title="Show artifacts"]');
	const done = async () => {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	};
	return { page, done };
}

test("artifact switcher in a narrow panel; tabs when they fit", { timeout: 180_000 }, async () => {
	const narrow = await openChat(500, [...IMAGES, "level-notes.md"], "narrow");
	try {
		const { page } = narrow;
		const first = await until(
			() => bar(page),
			(b) => b.switcher && !b.tabsVisible,
			15_000,
			"switcher shown",
		);
		assert.match(first.count, /^\d+ \/ 9$/);
		assert.ok(first.actions.includes("Close artifacts"), `actions still there: ${first.actions.join(", ")}`);
		assert.ok(
			first.actions.some((t) => /fullscreen/i.test(t)),
			"fullscreen button still there",
		);

		// Go to the first artifact with the list, then walk with ›.
		await page.click(".sg-artifact-picker");
		const listed = await until(
			() => bar(page),
			(b) => b.listRows === 9,
			5_000,
			"list open",
		);
		assert.equal(listed.thumbs, 8, "previews on the 8 image rows");
		await page.screenshot({ path: join(root, "tests/.out/artifacts-switcher-list.png") });
		await page.click('.sg-artifact-row[data-filename="game-peg-slope.png"]');
		const atFirst = await until(
			() => bar(page),
			(b) => b.name === "game-peg-slope.png" && b.listRows === 0,
			5_000,
			"first artifact, list closed",
		);
		assert.equal(atFirst.count, "1 / 9");
		assert.equal(atFirst.prevDisabled, true);
		assert.equal(atFirst.nextDisabled, false);
		const w1 = atFirst.imgW;
		await page.click(".sg-artifact-next");
		const second = await until(
			() => bar(page),
			(b) => b.name === "game-bridge.png",
			5_000,
			"next",
		);
		assert.equal(second.count, "2 / 9");
		await until(
			() => bar(page),
			(b) => b.imgW > 0 && b.imgW !== w1,
			5_000,
			"the image changed",
		);
		await page.click(".sg-artifact-prev");
		await until(
			() => bar(page),
			(b) => b.name === "game-peg-slope.png",
			5_000,
			"prev",
		);
		await page.screenshot({ path: join(root, "tests/.out/artifacts-switcher-closed.png") });

		// Keys: → and ← switch; Escape with the list open closes only the list.
		await page
			.locator("body")
			.click({ position: { x: 5, y: 600 } })
			.catch(() => undefined);
		await page.keyboard.press("ArrowRight");
		await until(
			() => bar(page),
			(b) => b.name === "game-bridge.png",
			5_000,
			"→",
		);
		await page.keyboard.press("ArrowLeft");
		await until(
			() => bar(page),
			(b) => b.name === "game-peg-slope.png",
			5_000,
			"←",
		);
		await page.click(".sg-artifact-picker");
		await until(
			() => bar(page),
			(b) => b.listRows === 9,
			5_000,
			"list open again",
		);
		await page.keyboard.press("Escape");
		const afterEsc = await until(
			() => bar(page),
			(b) => b.listRows === 0,
			5_000,
			"Escape closes the list",
		);
		assert.ok(afterEsc.switcher, "the artifacts panel is still open");

		// The last artifact: › disabled.
		await page.click(".sg-artifact-picker");
		await page.click('.sg-artifact-row[data-filename="level-notes.md"]');
		const last = await until(
			() => bar(page),
			(b) => b.name === "level-notes.md",
			5_000,
			"last",
		);
		assert.equal(last.count, "9 / 9");
		assert.equal(last.nextDisabled, true);
		await page.evaluate(() => document.documentElement.classList.add("dark"));
		await page.click(".sg-artifact-picker");
		await until(
			() => bar(page),
			(b) => b.listRows === 9,
			5_000,
			"list in dark theme",
		);
		await page.screenshot({ path: join(root, "tests/.out/artifacts-switcher-list-dark.png") });
	} finally {
		await narrow.done();
	}

	const wide = await openChat(1400, ["server.py", "diagram.html"], "wide");
	try {
		const b = await until(
			() => bar(wide.page),
			(x) => x.tabsVisible,
			15_000,
			"tabs",
		);
		await new Promise((r) => setTimeout(r, 500));
		const settled = await bar(wide.page);
		assert.equal(settled.switcher, false, "two artifacts in a wide panel: tabs");
		assert.ok(b.tabsVisible);
		// A .py file saved as base64 shows its code (Tom, 2026-12-20: server.py showed "IiIiV2Vi…").
		await wide.page.click('artifacts-panel button[data-filename="server.py"]');
		const text = await until(
			() =>
				wide.page.evaluate(
					() => document.querySelector("artifacts-panel .flex-1.overflow-hidden")?.textContent ?? "",
				),
			(t) => t.includes("import http.server"),
			10_000,
			"server.py as text",
		);
		assert.ok(!text.includes("IiIi"), "no base64 on screen");
		await wide.page.screenshot({ path: join(root, "tests/.out/artifacts-server-py.png") });
		// An HTML page saved as base64 is drawn, its script included (Tom, 2026-12-25).
		await wide.page.click('artifacts-panel button[data-filename="diagram.html"]');
		await until(
			async () => {
				const texts = await Promise.all(
					wide.page.frames().map((f) => f.evaluate(() => document.body?.innerText ?? "").catch(() => "")),
				);
				return texts.join("\n");
			},
			(t) => t.includes("drawn 1"),
			15_000,
			"diagram.html drawn",
		);
		await wide.page.screenshot({ path: join(root, "tests/.out/artifacts-html-control-char.png") });
	} finally {
		await wide.done();
	}
});

// Tom, 2026-12-25: a page with a library inlined stayed blank, and nothing said why.
test("HTML artifacts: full pages, and pages that fail say so", { timeout: 120_000 }, async () => {
	const { page, done } = await openChat(1400, ["full.html", "broken.html", "throws.html"], "pages");
	const show = (name: string) => page.click(`artifacts-panel [data-filename="${name}"]`);
	const shown = () =>
		page.evaluate(() => {
			const el = [...document.querySelectorAll("html-artifact")].find((a) => a.getClientRects().length > 0);
			const logs = el && "getLogs" in el && typeof el.getLogs === "function" ? String(el.getLogs()) : "";
			return { banner: el?.querySelector(".sg-html-load-error")?.textContent?.trim() ?? "", logs };
		});
	const frames = async () =>
		(
			await Promise.all(page.frames().map((f) => f.evaluate(() => document.body?.innerText ?? "").catch(() => "")))
		).join("\n");
	try {
		await show("full.html");
		await until(frames, (t) => t.includes("CSS1Compat en"), 15_000, "standards mode, lang kept");
		const full = await until(shown, (s) => s.logs.includes("from the page"), 5_000, "console captured");
		assert.equal(full.banner, "");
		await show("broken.html");
		const broken = await until(shown, (s) => s.banner !== "", 15_000, "banner on a page that cannot load");
		assert.match(broken.banner, /could not be shown.*syntax error/is);
		assert.match(broken.logs, /\[error\] JavaScript syntax error/);
		await page.screenshot({ path: join(root, "tests/.out/artifacts-html-broken.png") });
		await show("throws.html");
		const throws = await until(shown, (s) => s.logs.includes("late trouble"), 15_000, "script error in the log");
		assert.equal(throws.banner, "", "the page loaded: no banner");
		assert.ok((await frames()).includes("page shown"));
	} finally {
		await done();
	}
});
