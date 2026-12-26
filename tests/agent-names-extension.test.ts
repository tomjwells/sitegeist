import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { seededPrimeSession, startStandInRelay } from "./prime-relay.fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist-chrome");
const out = join(root, "tests/.out");
const chromePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const SID = "sg-quantcoach-pi-4c4c4c4c4c4c";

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
		await new Promise((r) => setTimeout(r, 100));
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

const badge = (page: Page) =>
	page.evaluate(() => document.querySelector(".sg-agent-badge")?.textContent?.trim() ?? null);

test(
	"the badge keeps the agent's name when the relay fails, and gets it by itself later",
	{ timeout: 90_000 },
	async () => {
		const seeded = seededPrimeSession(SID, "A chat with a coach");
		const main = { id: "prime", label: "main-pi (prime-agent)", ok: true, harnesses: ["prime", "pi"] };
		const coach = (label: string, ok: boolean) => [main, { id: "quantcoach", label, ok, harnesses: ["prime", "pi"] }];
		let agents: unknown[] | undefined;
		const relay = await startStandInRelay(SID, seeded.messages, { agents: () => agents });
		const userDataDir = await mkdtemp(join(tmpdir(), "sitegeist-names-"));
		const context = await chromium.launchPersistentContext(userDataDir, {
			...(chromePath ? { executablePath: chromePath } : {}),
			headless: true,
			viewport: { width: 520, height: 700 },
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
			await page.waitForSelector("sessions-sidebar", { timeout: 20_000, state: "attached" });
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
						tx.objectStore("settings").delete("prime.agentList");
						tx.oncomplete = () => resolve();
						tx.onerror = () => reject(tx.error);
					});
					db.close();
				},
				{ session: { data: seeded.data, metadata: seeded.metadata }, syncUrl: `${relay.base}/sitegeist` },
			);
			const open = async (what: string, want: string) => {
				await page.goto(`${panelUrl}?session=${SID}`);
				return until(
					async () => {
						await dismiss(page);
						return badge(page);
					},
					(b) => b === want,
					25_000,
					what,
				);
			};
			const shot = (name: string) =>
				page.screenshot({ path: join(out, name), clip: { x: 0, y: 0, width: 520, height: 60 } });

			// 1. no list ever, relay down: only the id is known; the name comes by itself once the relay answers
			await open("the id while no list ever arrived", "quantcoach");
			agents = coach("Mastery Coach", true);
			await until(
				() => badge(page),
				(b) => b === "Mastery Coach",
				25_000,
				"the name after a retry, without a reload",
			);
			await shot("agent-name-after-retry.png");

			// 2. relay down at open: the name from the last list
			agents = undefined;
			await open("the stored name while the relay is down", "Mastery Coach");
			await shot("agent-name-relay-down.png");

			// 3. the agent does not answer: the badge has the plain name; a rename arrives at the next open
			agents = coach("Renamed Coach", false);
			await open("the new name, without (offline)", "Renamed Coach");
		} finally {
			await context.close();
			relay.close();
			await rm(userDataDir, { recursive: true, force: true });
		}
	},
);
