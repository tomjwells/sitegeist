/**
 * Zen: Ctrl+Shift+V in the terminal of vscode.tjw-private pastes at once, with no "Paste" button (Tom, 2026-12-26; see
 * src/vscode-paste.ts). Real Zen, real keys, the real VS Code server on the R730 (gateway 127.0.0.2, container
 * `vscode`), in a terminal program that turns on the extended keyboard protocol, as pi does. The first run is the
 * same build without the content script and must NOT paste: that proves the test sees the fault.
 * SITEGEIST_PASTE_PI=1 also starts pi, pastes into it and leaves a screenshot in tests/.out/.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Driver, dist, root, skip, sleep, startZen, until } from "./zen-driver.fixture.ts";

const CTRL = "\uE009";
const SHIFT = "\uE008";
const ENTER = "\uE007";
const TEXT = "first pasted line\nsecond pasted line";

/** A new profile does not trust the folder yet: VS Code asks, at open or before it starts a terminal. */
const TRUST = `Array.from(document.querySelectorAll(".monaco-dialog-box .monaco-button"))
	.find((b) => /trust/i.test(b.textContent ?? "") && !/don.t|no,/i.test(b.textContent ?? ""))?.click();`;

const inContainer = (script: string): string =>
	execFileSync("docker", ["exec", "vscode", "sh", "-c", script], { encoding: "utf8", timeout: 15_000 });

async function keys(d: Driver, actions: Array<{ type: "keyDown" | "keyUp"; value: string }>): Promise<void> {
	await d.cmd("POST", d.s("/actions"), { actions: [{ type: "key", id: "keyboard", actions }] });
	await d.cmd("DELETE", d.s("/actions"));
}
const chord = (d: Driver, ...k: string[]) =>
	keys(d, [
		...k.map((value) => ({ type: "keyDown" as const, value })),
		...[...k].reverse().map((value) => ({ type: "keyUp" as const, value })),
	]);
const type = (d: Driver, text: string) =>
	keys(
		d,
		Array.from(text).flatMap((value) => [
			{ type: "keyDown" as const, value },
			{ type: "keyUp" as const, value },
		]),
	);

async function shot(d: Driver, name: string): Promise<void> {
	const png = await d.cmd("GET", d.s("/screenshot"));
	mkdirSync(join(root, "tests/.out"), { recursive: true });
	writeFileSync(join(root, "tests/.out", name), Buffer.from(String(png), "base64"));
}

/** Opens a VS Code terminal in this build, runs the program, presses Ctrl+Shift+V; returns what the program got. */
async function pasted(build: string, name: string, withPi: boolean): Promise<string> {
	const out = `/tmp/sg-paste-${name}`;
	inContainer(
		`rm -f ${out}*; mkdir -p ${out}.d; cat > ${out}.py <<'PY'
import os, sys, tty, termios, select, time
fd = 0; old = termios.tcgetattr(fd); tty.setraw(fd)
os.write(1, b"\\x1b[>1u\\x1b[?2004h"); open("${out}.ready", "w").close()
got = b""; end = time.time() + 12
while time.time() < end:
    if select.select([fd], [], [], 0.2)[0]:
        got += os.read(fd, 4096); open("${out}.got", "wb").write(got)
os.write(1, b"\\x1b[<u\\x1b[?2004l"); termios.tcsetattr(fd, termios.TCSANOW, old)
PY`,
	);
	const { d, stop } = await startZen({ dist: build });
	try {
		await d.context("chrome");
		await d.run(`Services.prefs.setCharPref("network.dns.forceResolve", "127.0.0.2");
			Cc["@mozilla.org/security/certoverride;1"].getService(Ci.nsICertOverrideService).setDisableAllSecurityChecksAndLetAttackersInterceptMyData(true);`);
		await d.context("content");
		await d.openTab(`https://vscode.tjw-private/?folder=${out}.d`);
		await until(
			() => d.run(`return document.querySelector(".monaco-workbench .statusbar") !== null;`),
			(v) => v === true,
			60_000,
			"the workbench",
		);
		await sleep(4_000);
		await shot(d, `vscode-paste-${name}-open.png`);
		// the Copilot chat takes the focus while it loads: close its side bar first
		await until(
			async () => {
				await d.run(TRUST);
				await sleep(500);
				const open = await d.run(
					`return (document.querySelector(".part.auxiliarybar")?.getBoundingClientRect().width ?? 0) > 0;`,
				);
				// a dialog may still cover it: the next round tries again
				if (open)
					await d.click("css selector", ".part.auxiliarybar .codicon-auxiliarybar-close").catch(() => undefined);
				await sleep(1_500);
				return open;
			},
			(open) => open === false,
			20_000,
			"the chat side bar closed",
		);
		await sleep(3_000);
		await chord(d, "\uE031"); // F1, the command palette
		await sleep(1_500);
		await type(d, "Terminal: Create New Terminal");
		await sleep(1_500);
		await chord(d, ENTER);
		await sleep(3_000);
		await shot(d, `vscode-paste-${name}-terminal.png`);
		await until(
			() => d.run(`${TRUST} return document.querySelector(".xterm-screen") !== null;`),
			(v) => v === true,
			30_000,
			"a terminal",
		);
		await sleep(12_000); // VS Code restarts a fresh terminal while its extensions load
		await until(
			async () => {
				await d.click("css selector", ".xterm-screen");
				await sleep(2_000);
				return d.run(`return document.activeElement?.classList.contains("xterm-helper-textarea") === true;`);
			},
			(v) => v === true,
			30_000,
			"focus in the terminal",
		);
		await type(d, `python3 ${out}.py${ENTER}`);
		await sleep(1_500);
		await shot(d, `vscode-paste-${name}-typed.png`);
		await until(
			async () => inContainer(`ls ${out}.ready 2>/dev/null || true`).trim(),
			(v) => v !== "",
			15_000,
			"the program in the terminal",
		);
		await d.context("chrome");
		await d.run(
			`Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(arguments[0]);`,
			[TEXT],
		);
		await d.context("content");
		await sleep(500);
		await chord(d, CTRL, SHIFT, "v");
		await sleep(2_000);
		await shot(d, `vscode-paste-${name}.png`);
		const got = inContainer(`cat ${out}.got 2>/dev/null || true`);
		if (withPi) {
			await sleep(11_000);
			await type(d, `pi --no-session${ENTER}`);
			await sleep(9_000);
			await chord(d, CTRL, SHIFT, "v");
			await sleep(1_500);
			await shot(d, "vscode-paste-pi.png");
			await chord(d, CTRL, "c");
			await chord(d, CTRL, "c");
			await sleep(1_500);
		}
		await sleep(withPi ? 0 : 11_000);
		await type(d, `exit${ENTER}`);
		await sleep(1_000);
		return got;
	} finally {
		await stop();
		// VS Code keeps the shells of a closed window: end the ones that were started in the test folder
		inContainer(
			`for p in /proc/[0-9]*; do case "$(readlink $p/cwd)" in ${out}.d*) kill -HUP "\${p#/proc/}";; esac; done; rm -rf ${out}*`,
		);
	}
}

const reachable = (): boolean => {
	try {
		return inContainer("echo ok").trim() === "ok";
	} catch {
		return false;
	}
};

test(
	"Zen: Ctrl+Shift+V in the VS Code terminal is a plain browser paste",
	{ skip: skip || (reachable() ? false : "no `vscode` container here"), timeout: 235_000 },
	async () => {
		const without = mkdtempSync(join(tmpdir(), "sitegeist-nopaste-"));
		cpSync(dist, without, { recursive: true });
		const file = join(without, "manifest.json");
		const manifest: Record<string, unknown> = JSON.parse(readFileSync(file, "utf8"));
		delete manifest.content_scripts;
		writeFileSync(file, JSON.stringify(manifest));

		const before = await pasted(without, "before", false);
		console.log("without the script:", JSON.stringify(before));
		assert.ok(!before.includes("first pasted line"), "without the script nothing is pasted");

		const after = await pasted(dist, "after", process.env.SITEGEIST_PASTE_PI === "1");
		console.log("with the script:", JSON.stringify(after));
		// one bracketed paste, once, and no key sequence before or after it
		assert.equal(after.replaceAll("\r", "\n"), `\x1b[200~${TEXT}\x1b[201~`);
	},
);
