/**
 * Files fetched back from the R730 when a chat opens are added without opening the artifacts panel (Tom, 2026-12-26:
 * "I'm pressing this X button and nothing happens"): pi-web-ui's ChatPanel opens the panel for every new artifact, so
 * each restored file undid the close X. The "Artifacts N" pill still shows. Wired in by scripts/build.mjs.
 */
let quiet = false;

export const artifactsQuiet = (): boolean => quiet;

/** The artifacts tool reports a new file before its first await, so covering the synchronous part of `add` is enough. */
export function addQuietly<T>(add: () => T): T {
	quiet = true;
	try {
		return add();
	} finally {
		quiet = false;
	}
}
