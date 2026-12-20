/**
 * Zen / Firefox: an add-on update does not lose the sidebars' chats (Tom, 2026-12-20: "zen loses its sitegeist sessions
 * on each reload ... each time I need to re-choose all the sessions. It's fine for 1 session, but for like 6 it gets
 * confusing and annoying"). Real Zen, the REAL sidebar in two windows (a tab cannot stand in: the update closes
 * extension tabs), a real update install over the running add-on.
 *
 * Before: every sidebar restarted at the bare address with an empty sessionStorage; one took the latest chat and the
 * others fell to a new one. Now each window's sidebar goes back to its own place (src/utils/panel-place.ts).
 * Setup: see tests/firefox-extension.test.ts.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seededPrimeSession, startStandInRelay } from "./prime-relay.fixture.ts";
import { BASE, type Driver, dist, EXT_ID, isRecord, skip, sleep, startZen, until } from "./zen-driver.fixture.ts";

const SIDEBAR_ID = "sitegeist-dev_tjw-private-sidebar-action";

/** The same build under a higher version: what an update from the download page installs. */
function nextVersionXpi(): string {
	const work = mkdtempSync(join(tmpdir(), "sitegeist-update-"));
	const next = join(work, "next");
	cpSync(dist, next, { recursive: true });
	const manifest: unknown = JSON.parse(readFileSync(join(next, "manifest.json"), "utf8"));
	assert.ok(isRecord(manifest));
	writeFileSync(join(next, "manifest.json"), JSON.stringify({ ...manifest, version: "9.9.9" }));
	const xpi = join(work, "next.xpi");
	execFileSync("zip", ["-qr", "-X", xpi, ".", "-x", "*.map"], { cwd: next });
	return xpi;
}

async function inChrome(d: Driver, body: string, args: unknown[] = []): Promise<unknown> {
	await d.context("chrome");
	try {
		return await d.runAsync(body, args);
	} finally {
		await d.context("content");
	}
}

interface SidebarView {
	win: number;
	search: string;
	text: string;
	back: string | null;
	leftAgoMs: number | null;
	seenAgoMs: number | null;
}

function isSidebarView(v: unknown): v is SidebarView {
	return isRecord(v) && typeof v.win === "number" && typeof v.search === "string" && typeof v.text === "string";
}

/** Every window's real sitegeist sidebar, read from an extension page (WebDriver cannot reach a sidebar itself). */
async function sidebars(d: Driver): Promise<SidebarView[]> {
	const got = await d.runAsync(
		`const out = [];
		 for (const v of chrome.extension.getViews({ type: "sidebar" })) {
			const place = (v.wrappedJSObject ?? v).__sgSidebarPlace ?? {};
			out.push({ win: (await v.browser.windows.getCurrent()).id, search: v.location.search,
				text: (v.document.body?.innerText ?? "").slice(0, 3000),
				back: place.back ?? null, leftAgoMs: place.leftAgoMs ?? null, seenAgoMs: place.seenAgoMs ?? null });
		 }
		 return out;`,
	);
	return Array.isArray(got) ? got.filter(isSidebarView) : [];
}

test(
	"Zen: after an add-on update each window's sidebar is back on its own chat",
	{ skip, timeout: 150_000 },
	async () => {
		const SID = "sg-7e7e7e7e7e7e";
		const seeded = seededPrimeSession(SID, "Kept across the update");
		const relay = await startStandInRelay(SID, seeded.messages);
		const xpi = nextVersionXpi();
		const { d, stop } = await startZen();
		try {
			const blank = await d.handle();
			// The page-script permission, once (a panel tab: WebDriver can click there; the grant releases every panel).
			await d.openTab(`${BASE}/sidepanel.html?new=true`);
			await until(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("Grant Permission"),
				20_000,
				"permission dialog",
			);
			await d.click("xpath", "//button[normalize-space(.)='Grant Permission']");
			// The chat and the relay address, then window 1's real sidebar opens the chat.
			await d.runAsync(
				`const [data, metadata, syncUrl] = arguments;
				 const db = await new Promise((res, rej) => { const q = indexedDB.open("sitegeist-storage"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
				 await new Promise((res, rej) => { const tx = db.transaction(["sessions", "sessions-metadata", "settings"], "readwrite"); tx.objectStore("sessions").put(data); tx.objectStore("sessions-metadata").put(metadata); tx.objectStore("settings").put(syncUrl, "sync.url"); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
				 db.close(); location.href = "icons.html";`,
				[seeded.data, seeded.metadata, `${relay.base}/sitegeist`],
			);
			await until(
				() => d.run(`return location.pathname`),
				(p) => p === "/icons.html",
				10_000,
				"helper page",
			);
			await until(
				() => sidebars(d),
				(s) => s.length === 1,
				20_000,
				"window 1's sidebar",
			);
			await d.runAsync(
				`chrome.extension.getViews({ type: "sidebar" })[0].location.href = "sidepanel.html?session=" + arguments[0];`,
				[SID],
			);
			const one = await until(
				() => sidebars(d),
				(s) => s.length === 1 && s[0]?.text.includes("ask away") === true,
				30_000,
				"window 1's sidebar shows the chat",
			);
			const win1 = one[0]?.win;
			assert.ok(win1 !== undefined);

			// Window 2: its sidebar on a new chat with the agent picked.
			await inChrome(
				d,
				`const w = Services.wm.getMostRecentWindow("navigator:browser"); const nw = w.OpenBrowserWindow();
				 await new Promise((res) => nw.addEventListener("load", res, { once: true }));
				 await new Promise((res) => nw.setTimeout(res, 1500));
				 if (!nw.SidebarController.isOpen) await nw.SidebarController.show(arguments[0]);
				 return true;`,
				[SIDEBAR_ID],
			);
			await until(
				() => sidebars(d),
				(s) => s.length === 2,
				30_000,
				"window 2's sidebar",
			);
			await d.runAsync(
				`for (const v of chrome.extension.getViews({ type: "sidebar" })) {
					if ((await v.browser.windows.getCurrent()).id !== arguments[0]) v.location.href = "sidepanel.html?new=true&agent=prime";
				 }`,
				[win1],
			);
			const before = await until(
				() => sidebars(d),
				(s) =>
					s.length === 2 &&
					s.some((v) => v.win === win1 && v.search === `?session=${SID}` && v.text.includes("ask away")) &&
					s.some((v) => v.win !== win1 && v.search === "?new=true&agent=prime" && v.text.includes("new session")),
				30_000,
				"both sidebars on their places",
			);
			const win2 = before.find((v) => v.win !== win1)?.win;
			assert.ok(win2 !== undefined);
			await sleep(1500); // the places are stored on a render

			// The update: installed over the running add-on, as Zen does from updates.json.
			const installed = await inChrome(
				d,
				`const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
				 const f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile); f.initWithPath(arguments[0]);
				 const install = await AddonManager.getInstallForFile(f);
				 await install.install();
				 return (await AddonManager.getAddonByID(arguments[1])).version;`,
				[xpi, EXT_ID],
			);
			assert.equal(installed, "9.9.9", "the update is installed");

			// The update closed every extension tab (the helper page too): a new helper page, then look at the sidebars.
			await d.switchTo(blank);
			await d.openTab(`${BASE}/icons.html`);
			const after = await until(
				() => sidebars(d),
				(s) =>
					s.length === 2 &&
					s.some((v) => v.win === win1 && v.text.includes("ask away")) &&
					s.some((v) => v.win === win2 && v.text.includes("new session")),
				45_000,
				"both sidebars loaded again",
			);
			const a1 = after.find((v) => v.win === win1);
			const a2 = after.find((v) => v.win === win2);
			console.log("after the update:", JSON.stringify(after.map(({ text: _t, ...rest }) => rest)));
			assert.equal(a1?.search, `?session=${SID}`, "window 1's sidebar is back on its chat");
			assert.equal(a1?.back, `?session=${SID}`);
			assert.equal(a2?.search, "?new=true&agent=prime", "window 2's sidebar is back on its new chat");
			assert.ok(!a2?.text.includes("ask away"), "window 2 did not take window 1's chat");
			assert.ok(!a2?.text.includes("is open in"), "and was not sent to a held chat");
		} finally {
			await stop();
			relay.close();
		}
	},
);
