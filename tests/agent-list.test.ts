/**
 * The agents' names in the panel (Tom, 2026-12-26: "Mastery coach is on old name in sitegeist"): the badge never shows
 * "(offline)", the id only when no list ever named the agent, and a failed fetch is tried again. Pure parts, plain node.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	agentListRetryMs,
	agentMenuOptions,
	agentNameFor,
	newChatHarnessFor,
	parseAgentList,
} from "../src/prime/agent-list.ts";

const RELAY = [
	{ id: "prime", label: "main-pi (prime-agent)", ok: true, harnesses: ["prime", "pi"], sessions: 4 },
	{ id: "quantcoach", label: "Mastery Coach", ok: false, harnesses: ["prime", "pi"], error: "down" },
	{ id: "old", label: "Old", ok: true, harnesses: ["prime"] },
];

test("a relay answer, and the same list read back from the store", () => {
	const list = parseAgentList(RELAY);
	assert.deepEqual(
		list.map((a) => a.id),
		["prime", "quantcoach", "old"],
	);
	assert.deepEqual(parseAgentList(JSON.parse(JSON.stringify(list))), list);
	for (const junk of [undefined, null, "x", {}, [1, null, { id: "x" }, { id: "x", label: 3, ok: true }]])
		assert.deepEqual(parseAgentList(junk), []);
});

test("the badge has the plain name; only the menu marks an agent that does not answer", () => {
	const list = parseAgentList(RELAY);
	assert.equal(agentNameFor(list, "quantcoach"), "Mastery Coach");
	assert.equal(agentNameFor(list, "prime"), "main-pi");
	assert.equal(agentNameFor(list, "unknown"), "unknown");
	assert.deepEqual(
		agentMenuOptions(list).map((o) => o.label),
		["main-pi", "Mastery Coach (offline)", "Old"],
	);
});

test("a new chat is a pi chat unless the list names the agent without pi", () => {
	const list = parseAgentList(RELAY);
	assert.equal(newChatHarnessFor(list, "quantcoach"), "pi");
	assert.equal(newChatHarnessFor(list, "old"), "prime");
	assert.equal(newChatHarnessFor([], "quantcoach"), "pi", "no list yet");
});

test("retries: 5 s, 15 s, then every minute", () => {
	assert.deepEqual([1, 2, 3, 40].map(agentListRetryMs), [5_000, 15_000, 60_000, 60_000]);
});
