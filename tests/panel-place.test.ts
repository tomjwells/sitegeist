/** The side panel's stored place (src/utils/panel-place.ts): what is restored after a browser reload, and when. */
import assert from "node:assert/strict";
import test from "node:test";
import {
	parsePanelPlace,
	placeQuery,
	queryToRestore,
	RELOAD_WINDOW_MS,
	SIDEBAR_PLACE_MAX_AGE_MS,
	SIDEBAR_RELOAD_WINDOW_MS,
	samePlace,
	sidebarPlaceKey,
	sidebarQueryToRestore,
	staleSidebarPlaceKeys,
} from "../src/utils/panel-place.ts";

test("place <-> address query", () => {
	assert.equal(placeQuery({ session: "sg-jennifer-8c084791f6a6" }), "?session=sg-jennifer-8c084791f6a6");
	assert.equal(placeQuery({ agent: "jennifer" }), "?new=true&agent=jennifer");
	assert.equal(placeQuery({}), "?new=true");
	assert.equal(placeQuery({ session: "sg-1", agent: "jennifer" }), "?session=sg-1", "a chat wins over the agent");
});

test("stored place is validated", () => {
	assert.deepEqual(parsePanelPlace('{"session":"sg-jennifer-8c084791f6a6","leftAt":5}'), {
		session: "sg-jennifer-8c084791f6a6",
		leftAt: 5,
	});
	assert.deepEqual(parsePanelPlace('{"agent":"jennifer"}'), { agent: "jennifer" });
	assert.deepEqual(parsePanelPlace("{}"), {});
	assert.equal(parsePanelPlace(null), undefined);
	assert.equal(parsePanelPlace(""), undefined);
	assert.equal(parsePanelPlace("not json"), undefined);
	assert.equal(parsePanelPlace("[1]"), undefined);
	assert.deepEqual(
		parsePanelPlace('{"session":"a b&new=true","agent":"Jennifer!","leftAt":"x"}'),
		{},
		"bad fields are dropped",
	);
});

test("restore only for a bare address, a stored place, and a document that left a moment ago", () => {
	const chat = { session: "sg-1" };
	assert.equal(
		queryToRestore("", "", chat, 1000),
		"?session=sg-1",
		"no leave time: the last document died without saying",
	);
	assert.equal(queryToRestore("", "", { ...chat, leftAt: 900 }, 1000), "?session=sg-1", "left 100 ms ago: a reload");
	assert.equal(queryToRestore("", "", { ...chat, leftAt: 1000 }, 1000 + RELOAD_WINDOW_MS), "?session=sg-1");
	assert.equal(
		queryToRestore("", "", { ...chat, leftAt: 1000 }, 1001 + RELOAD_WINDOW_MS),
		undefined,
		"a panel opened later starts the usual way",
	);
	assert.equal(queryToRestore("", "", undefined, 1000), undefined, "nothing stored");
	assert.equal(queryToRestore("?session=sg-2", "", chat, 1000), undefined, "an address that names a chat is obeyed");
	assert.equal(queryToRestore("?new=true", "", chat, 1000), undefined, "Tom's New is obeyed");
	assert.equal(queryToRestore("", "#x", chat, 1000), undefined);
	assert.equal(
		queryToRestore("", "", { agent: "jennifer", leftAt: 990 }, 1000),
		"?new=true&agent=jennifer",
		"a new chat keeps its agent",
	);
	assert.equal(queryToRestore("", "", { leftAt: 990 }, 1000), "?new=true");
});

test("samePlace", () => {
	assert.ok(samePlace({ session: "a" }, { session: "a" }));
	assert.ok(!samePlace({ session: "a" }, { session: "a", leftAt: 1 }));
	assert.ok(!samePlace(undefined, {}));
	assert.ok(!samePlace({ agent: "x" }, { agent: "y" }));
});

test("Zen sidebar: back to its place only when the last sidebar of the window was alive a moment ago", () => {
	const t = 1_000_000;
	const chat = { session: "sg-1" };
	assert.equal(sidebarQueryToRestore("", "", { ...chat, leftAt: t - 150 }, t), "?session=sg-1", "an add-on update");
	assert.equal(
		sidebarQueryToRestore("", "", { ...chat, seenAt: t - 9_000 }, t),
		"?session=sg-1",
		"no leave time: the heartbeat says it was alive",
	);
	assert.equal(
		sidebarQueryToRestore("", "", { agent: "quantcoach", leftAt: t - 150 }, t),
		"?new=true&agent=quantcoach",
		"a new chat keeps its agent",
	);
	assert.equal(sidebarQueryToRestore("", "", { leftAt: t - 150 }, t), "?new=true", "a new chat stays a new chat");
	assert.equal(sidebarQueryToRestore("", "", { ...chat, leftAt: t - SIDEBAR_RELOAD_WINDOW_MS }, t), "?session=sg-1");
	assert.equal(
		sidebarQueryToRestore("", "", { ...chat, leftAt: t - SIDEBAR_RELOAD_WINDOW_MS - 1 }, t),
		undefined,
		"left over a minute ago: a sidebar opened later",
	);
	assert.equal(
		sidebarQueryToRestore("", "", { ...chat, leftAt: t - 3_600_000, seenAt: t - 3_610_000 }, t),
		undefined,
		"another day's window with the same id",
	);
	assert.equal(sidebarQueryToRestore("", "", chat, t), undefined, "no time at all: never restored");
	assert.equal(sidebarQueryToRestore("", "", undefined, t), undefined);
	assert.equal(
		sidebarQueryToRestore("?session=sg-2", "", { ...chat, leftAt: t - 150 }, t),
		undefined,
		"an address wins",
	);
	assert.equal(sidebarPlaceKey("w:12"), "sg.panelPlace.w:12");
	assert.deepEqual(parsePanelPlace('{"session":"sg-1","seenAt":7}'), { session: "sg-1", seenAt: 7 });
	assert.equal(samePlace({ ...chat, seenAt: 1 }, { ...chat, seenAt: 2 }), false, "a heartbeat is written");
});

test("Zen sidebar: places of windows long gone are removed, nothing else", () => {
	const now = 10 * SIDEBAR_PLACE_MAX_AGE_MS;
	const fresh = JSON.stringify({ session: "sg-1", seenAt: now - 5_000 });
	const old = JSON.stringify({ session: "sg-2", leftAt: now - SIDEBAR_PLACE_MAX_AGE_MS - 1 });
	assert.deepEqual(
		staleSidebarPlaceKeys(
			[
				["sg.panelPlace.w:1", fresh],
				["sg.panelPlace.w:2", old],
				["sg.panelPlace.w:3", "not json"],
				["sg.panelPlace.w:4", '{"session":"sg-4"}'],
				["sg_last_agent", "prime"],
				["theme", null],
			],
			now,
		),
		["sg.panelPlace.w:2", "sg.panelPlace.w:3", "sg.panelPlace.w:4"],
	);
});
