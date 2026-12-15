import assert from "node:assert/strict";
import test from "node:test";
import { errorText, GENERIC_BROWSER_ERROR, listEveryTab, type TabsApi } from "../src/prime/tab-listing.ts";

// 2026-12-15 (Quant Coach request b1dd0331): in Tom's Zen tabs.query({}) threw Firefox's generic internal error for
// something in another window, and browser_tabs failed outright although his own window listed fine.

type Tab = { id: number; windowId: number };
const generic = () => new Error(GENERIC_BROWSER_ERROR);

interface Fake {
	windows: Record<number, Array<Tab | "hole" | "broken">>;
	allThrows?: boolean;
	windowsThrow?: boolean;
	windowThrows?: number[];
	calls: string[];
}

function api(f: Fake): TabsApi<Tab> {
	const real = (w: number): Tab[] => (f.windows[w] ?? []).filter((t): t is Tab => typeof t === "object");
	return {
		async queryAll() {
			f.calls.push("all");
			if (f.allThrows) throw generic();
			return Object.keys(f.windows).flatMap((w) => real(Number(w)));
		},
		async windowIds() {
			f.calls.push("windows");
			if (f.windowsThrow) throw generic();
			return Object.keys(f.windows).map(Number);
		},
		async queryWindow(w) {
			f.calls.push(`window ${w}`);
			if (f.windowThrows?.includes(w)) throw generic();
			return real(w);
		},
		async queryIndex(w, i) {
			f.calls.push(`index ${w}/${i}`);
			const slot = (f.windows[w] ?? [])[i];
			if (slot === "broken") throw generic();
			return typeof slot === "object" ? [slot] : [];
		},
	};
}

test("the one-call listing is used as it is when it works", async () => {
	const f: Fake = { windows: { 1: [{ id: 10, windowId: 1 }], 2: [{ id: 20, windowId: 2 }] }, calls: [] };
	const out = await listEveryTab(api(f), 1);
	assert.deepEqual(
		out.tabs.map((t) => t.id),
		[10, 20],
	);
	assert.deepEqual(out.problems, []);
	assert.deepEqual(f.calls, ["all"]);
});

test("one call fails, every window lists on its own: complete list, and it says so", async () => {
	const f: Fake = {
		windows: { 1: [{ id: 10, windowId: 1 }], 2: [{ id: 20, windowId: 2 }] },
		allThrows: true,
		calls: [],
	};
	const out = await listEveryTab(api(f), 1);
	assert.deepEqual(
		out.tabs.map((t) => t.id),
		[10, 20],
	);
	assert.equal(out.problems.length, 2);
	assert.match(
		out.problems[0] ?? "",
		/one call failed in the browser: "An unexpected error occurred" \(the browser's generic text/,
	);
	assert.match(out.problems[1] ?? "", /list below is complete/);
});

test("a window that fails is read tab by tab: holes are skipped, the unreadable position is named", async () => {
	const f: Fake = {
		windows: {
			1: [{ id: 10, windowId: 1 }],
			2: [{ id: 20, windowId: 2 }, "hole", { id: 21, windowId: 2 }, "broken", { id: 22, windowId: 2 }],
		},
		allThrows: true,
		windowThrows: [2],
		calls: [],
	};
	const out = await listEveryTab(api(f), 1);
	assert.deepEqual(
		out.tabs.map((t) => t.id),
		[10, 20, 21, 22],
	);
	assert.match(
		out.problems[1] ?? "",
		/Window 2 could not be listed in one call .*3 tab\(s\) were read one by one; the tab\(s\) at position 3 could not be read/,
	);
	// the scan stops 25 empty positions after the last tab, not at the first hole and not at MAX_INDEX
	assert.equal(f.calls.filter((c) => c.startsWith("index 2/")).length, 5 + 25);
});

test("a window where nothing can be read is given up quickly and reported", async () => {
	const f: Fake = {
		windows: { 7: Array.from({ length: 400 }, () => "broken" as const) },
		allThrows: true,
		windowThrows: [7],
		calls: [],
	};
	const out = await listEveryTab(api(f));
	assert.deepEqual(out.tabs, []);
	assert.match(out.problems[1] ?? "", /Window 7 .*none of its tabs could be read/);
	assert.equal(f.calls.filter((c) => c.startsWith("index 7/")).length, 25);
});

test("the window list fails too: only sitegeist's own window is read", async () => {
	const f: Fake = {
		windows: { 1: [{ id: 10, windowId: 1 }], 2: [{ id: 20, windowId: 2 }] },
		allThrows: true,
		windowsThrow: true,
		calls: [],
	};
	const out = await listEveryTab(api(f), 2);
	assert.deepEqual(
		out.tabs.map((t) => t.id),
		[20],
	);
	assert.match(out.problems[1] ?? "", /only the window sitegeist is in was read/);
	assert.deepEqual((await listEveryTab(api({ ...f, calls: [] }))).tabs, []);
});

test("errorText keeps a real message and explains the generic one", () => {
	assert.equal(errorText(new Error("Invalid tab ID: 5")), "Invalid tab ID: 5");
	assert.match(errorText(new Error(GENERIC_BROWSER_ERROR)), /Browser Console, Ctrl\+Shift\+J/);
	assert.equal(errorText("plain"), "plain");
});
