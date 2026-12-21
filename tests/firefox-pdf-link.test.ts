/**
 * Zen / Firefox: a link in a PDF artifact opens in a normal tab and the panel stays (Tom, 2026-12-20: "How do I exit
 * this without closing the extension! ... I clicked on a link in a pdf and it opened inside the extension").
 *
 * Firefox's PDF viewer gives PDF links target="_top": a click replaced the whole panel with the linked page, and a
 * sidebar has no Back. Real Zen, the real sidebar, Firefox's own PDF viewer in an iframe that fills it, a real mouse
 * click (WebDriver pointer actions in the browser chrome: WebDriver cannot reach into a sidebar). Then the same in a
 * panel tab, and a PDF read in a normal tab, which must behave as before. Fix: src/utils/keep-panel.ts.
 * Setup: see tests/firefox-extension.test.ts.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { BASE, type Driver, isRecord, skip, sleep, startZen, until } from "./zen-driver.fixture.ts";

/** One page whose whole area is a link to `url`. */
function linkPdf(url: string): Buffer {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>",
		"",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Type /Annot /Subtype /Link /Rect [0 0 612 792] /Border [0 0 0] /A << /S /URI /URI (${url}) >> >>`,
	];
	const stream = "BT /F1 24 Tf 72 700 Td (A page that is one link) Tj ET";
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

async function inChrome(d: Driver, body: string, args: unknown[] = []): Promise<unknown> {
	await d.context("chrome");
	try {
		return await d.runAsync(body, args);
	} finally {
		await d.context("content");
	}
}

const SIDEBAR = `const w = Services.wm.getMostRecentWindow("navigator:browser");
	const sb = w.document.getElementById("sidebar");
	const b = sb?.contentDocument?.getElementById("webext-panels-browser");`;

interface Where {
	sidebar: string;
	tabs: string[];
	frames: number;
}

async function where(d: Driver): Promise<Where> {
	const v = await inChrome(
		d,
		`${SIDEBAR} return { sidebar: b?.currentURI?.spec ?? "", tabs: w.gBrowser.tabs.map((t) => t.linkedBrowser.currentURI.spec),
			frames: b?.browsingContext?.children?.length ?? 0 };`,
	);
	assert.ok(isRecord(v) && typeof v.sidebar === "string" && Array.isArray(v.tabs) && typeof v.frames === "number");
	return { sidebar: v.sidebar, tabs: v.tabs.filter((t): t is string => typeof t === "string"), frames: v.frames };
}

test(
	"Zen: a link in a PDF opens in a normal tab; the sidebar and a panel tab stay",
	{ skip, timeout: 150_000 },
	async () => {
		const site = createServer((req, res) => {
			if (req.url === "/doc.pdf") {
				res.setHeader("content-type", "application/pdf");
				res.end(linkPdf(`${origin}/from-a-pdf-in-a-tab`));
				return;
			}
			res.setHeader("content-type", "text/html");
			res.end(`<!doctype html><title>Landing ${req.url}</title><h1>landing</h1>`);
		});
		await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
		const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`; // listen(0) on TCP: always an AddressInfo
		const pdf = (path: string) => linkPdf(origin + path).toString("base64");
		const { d, stop } = await startZen();
		try {
			// 1. A panel tab (sitegeist beside a page). Also grants the page-script permission, which releases the sidebar.
			await d.openTab(`${BASE}/sidepanel.html?new=true&page=1`);
			await until(
				() => d.run(`return document.body?.innerText ?? ""`),
				(t) => typeof t === "string" && t.includes("Grant Permission"),
				20_000,
				"permission dialog",
			);
			await d.click("xpath", "//button[normalize-space(.)='Grant Permission']");
			await until(
				() => d.run(`return document.querySelector("message-editor textarea") !== null`),
				(v) => v === true,
				30_000,
				"panel tab loaded",
			);
			const panelUrl = String(await d.run(`return location.href`));
			await d.run(
				`window.__sameDocument = true;
				 const bytes = Uint8Array.from(atob(arguments[0]), (c) => c.charCodeAt(0));
				 const f = document.createElement("iframe"); f.id = "pdf";
				 f.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;border:0;background:white";
				 f.src = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })) + "#view=FitH&navpanes=0";
				 document.body.append(f); return true;`,
				[pdf("/from-the-panel-tab")],
			);
			await d.frame("css selector", "#pdf");
			const link = await until(
				() =>
					d.run(
						`const a = document.querySelector(".annotationLayer a"); return a ? { target: a.target, href: a.href } : null;`,
					),
				(v) => v !== null,
				20_000,
				"the link in Firefox's PDF viewer",
			);
			assert.ok(isRecord(link));
			assert.equal(link.target, "_top", "Firefox's viewer aims PDF links at the top document (the cause)");
			await d.click("css selector", ".annotationLayer a");
			const afterTab = await until(
				() => where(d),
				(s) => s.tabs.includes(`${origin}/from-the-panel-tab`),
				15_000,
				"the link from the panel tab opened in a tab",
			);
			assert.ok(
				afterTab.tabs.includes(panelUrl),
				`the panel tab is still the panel: ${JSON.stringify(afterTab.tabs)}`,
			);
			assert.equal(
				afterTab.tabs.indexOf(`${origin}/from-the-panel-tab`),
				afterTab.tabs.indexOf(panelUrl) + 1,
				"the new tab is right after the panel tab",
			);
			await d.parentFrame();
			assert.equal(
				await d.run(`return window.__sameDocument === true`),
				true,
				"the panel document was not reloaded",
			);

			// 2. The real sidebar: a real click on the link in the PDF.
			await d.openTab(`${BASE}/icons.html`);
			await until(
				() => d.runAsync(`return chrome.extension.getViews({ type: "sidebar" }).length;`),
				(n) => n === 1,
				20_000,
				"the sidebar",
			);
			await d.runAsync(
				`const v = chrome.extension.getViews({ type: "sidebar" })[0];
				 (v.wrappedJSObject ?? v).__sameDocument = true;
				 const bytes = Uint8Array.from(atob(arguments[0]), (c) => c.charCodeAt(0));
				 const f = v.document.createElement("iframe"); f.id = "pdf";
				 f.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;border:0;background:white";
				 f.src = v.URL.createObjectURL(new v.Blob([bytes], { type: "application/pdf" })) + "#view=FitH&navpanes=0";
				 v.document.body.append(f);`,
				[pdf("/from-the-sidebar")],
			);
			await until(
				() => where(d),
				(s) => s.frames >= 1,
				15_000,
				"the PDF frame in the sidebar",
			);
			await sleep(3000); // the viewer draws the page and its link layer
			const at = await inChrome(
				d,
				`${SIDEBAR} const r = b.getBoundingClientRect(); const fr = sb.getBoundingClientRect();
				 return { x: Math.round(fr.left + r.left + r.width / 2), y: Math.round(fr.top + r.top + r.height / 2) };`,
			);
			assert.ok(isRecord(at) && typeof at.x === "number" && typeof at.y === "number");
			await d.context("chrome");
			try {
				await d.cmd("POST", d.s("/actions"), {
					actions: [
						{
							type: "pointer",
							id: "mouse",
							parameters: { pointerType: "mouse" },
							actions: [
								{ type: "pointerMove", duration: 50, x: at.x, y: at.y, origin: "viewport" },
								{ type: "pointerDown", button: 0 },
								{ type: "pause", duration: 80 },
								{ type: "pointerUp", button: 0 },
							],
						},
					],
				});
				await d.cmd("DELETE", d.s("/actions")).catch(() => undefined);
			} finally {
				await d.context("content");
			}
			const afterSidebar = await until(
				() => where(d),
				(s) => s.tabs.includes(`${origin}/from-the-sidebar`) || !s.sidebar.startsWith(BASE),
				15_000,
				"the click on the PDF link in the sidebar did something",
			);
			assert.ok(
				afterSidebar.sidebar.startsWith(`${BASE}/sidepanel.html`),
				`the sidebar left: ${afterSidebar.sidebar}`,
			);
			assert.ok(afterSidebar.tabs.includes(`${origin}/from-the-sidebar`), "the link opened in a tab");
			// the new tab came to the front; look at the sidebar from an extension page again
			await d.openTab(`${BASE}/icons.html`);
			const kept = await d.runAsync(
				`const v = chrome.extension.getViews({ type: "sidebar" })[0];
				 return { same: (v.wrappedJSObject ?? v).__sameDocument === true, pdf: v.document.querySelector("#pdf") !== null };`,
			);
			assert.deepEqual(kept, { same: true, pdf: true }, "the sidebar document was not reloaded");

			// 3. A PDF read in a normal tab is not our business: its link loads in that tab, as before.
			await d.openTab(`${origin}/doc.pdf`);
			await until(
				() => d.run(`return document.querySelector(".annotationLayer a") !== null`),
				(v) => v === true,
				20_000,
				"the PDF in a tab",
			);
			await d.click("css selector", ".annotationLayer a");
			await until(
				() => d.run(`return location.href`),
				(u) => u === `${origin}/from-a-pdf-in-a-tab`,
				15_000,
				"the PDF's own tab followed the link",
			);
		} finally {
			await stop();
			site.close();
		}
	},
);
