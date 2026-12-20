import assert from "node:assert/strict";
import test from "node:test";
import { EARLIER_AUTO_MAX, shouldAutoLoadEarlier } from "../src/prime/earlier-auto.ts";

test("the background fill takes pages until everything is in, or the cap", () => {
	assert.equal(shouldAutoLoadEarlier({ cursor: 871, loadedCount: 0 }), true);
	assert.equal(shouldAutoLoadEarlier({ cursor: 100, loadedCount: 771 }), true);
	assert.equal(shouldAutoLoadEarlier({ cursor: 0, loadedCount: 871 }), false, "everything is in");
	assert.equal(
		shouldAutoLoadEarlier({ cursor: 5000, loadedCount: EARLIER_AUTO_MAX }),
		false,
		"past the cap: the button",
	);
	assert.equal(shouldAutoLoadEarlier({ cursor: 5000, loadedCount: 1999 }), true);
	assert.equal(EARLIER_AUTO_MAX, 2000);
});
