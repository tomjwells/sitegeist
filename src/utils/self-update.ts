/**
 * Self-update for unpacked Chrome / Edge installs (Tom, 2026-11-07: "all browsers that can also see the extensions,
 * they should do everything"). An unpacked install has no update_url, so Chrome never updates it. The R730 copies each
 * published build into the install folder (sitegeist-browser-sync); this module notices the new files and reloads.
 *
 * The build writes build-info.json with the same identity it bakes into the bundle. Chrome serves an unpacked
 * extension's files from disk, so fetching build-info.json returns what is on disk now; a different builtAt means
 * newer files are in place. The extension reloads at once when no sitegeist page is open (side panel, panel tab),
 * otherwise it flags "update ready" (the panel footer shows a reload link) and tries again on the next alarm.
 * Firefox / Zen updates through updates.json; its packaged files never change, so this is a no-op there.
 */
declare const __SITEGEIST_BUILD__: { sha: string; dirty: boolean; builtAt: string };

export const UPDATE_READY_KEY = "sg_update_ready";
export const SELF_UPDATE_ALARM = "sitegeist-self-update";

export interface BuildInfo {
	sha: string;
	builtAt: string;
}

function isBuildInfo(v: unknown): v is BuildInfo {
	return (
		typeof v === "object" &&
		v !== null &&
		typeof (v as BuildInfo).builtAt === "string" &&
		typeof (v as BuildInfo).sha === "string"
	);
}

/** The build identity currently on disk, or undefined when it cannot be read. */
export async function buildOnDisk(): Promise<BuildInfo | undefined> {
	try {
		const res = await fetch(chrome.runtime.getURL("build-info.json"), { cache: "no-store" });
		if (!res.ok) return undefined;
		const body: unknown = await res.json();
		return isBuildInfo(body) ? body : undefined;
	} catch {
		return undefined;
	}
}

/** Sitegeist pages that a reload would close: the side panel and sidepanel.html opened as a tab. */
async function openPanels(): Promise<number> {
	const getContexts = chrome.runtime.getContexts;
	if (typeof getContexts !== "function") return 1; // unknown: treat as open, never reload under Tom
	const contexts = await getContexts({
		contextTypes: ["SIDE_PANEL" as chrome.runtime.ContextType, "TAB" as chrome.runtime.ContextType],
	});
	return contexts.length;
}

export type SelfUpdateOutcome = "current" | "unreadable" | "reloading" | "ready";

/** One check: reload if newer files are on disk and nothing is open, else flag the update as ready. */
export async function checkForUpdatedFiles(
	reload: () => void = () => chrome.runtime.reload(),
): Promise<SelfUpdateOutcome> {
	const disk = await buildOnDisk();
	if (!disk) return "unreadable";
	if (disk.builtAt === __SITEGEIST_BUILD__.builtAt) {
		await chrome.storage.session.remove(UPDATE_READY_KEY).catch(() => undefined);
		return "current";
	}
	if ((await openPanels().catch(() => 1)) === 0) {
		reload();
		return "reloading";
	}
	await chrome.storage.session.set({ [UPDATE_READY_KEY]: disk }).catch(() => undefined);
	return "ready";
}

/** Background wiring: a 1-minute alarm plus a check whenever the service worker starts. Chrome / Edge only. */
export function startSelfUpdate(): void {
	if (process.env.TARGET_BROWSER === "firefox" || !chrome.alarms) return;
	chrome.alarms.get(SELF_UPDATE_ALARM, (existing) => {
		if (!existing) void chrome.alarms.create(SELF_UPDATE_ALARM, { periodInMinutes: 1 });
	});
	chrome.alarms.onAlarm.addListener((alarm) => {
		if (alarm.name === SELF_UPDATE_ALARM) void checkForUpdatedFiles();
	});
	void checkForUpdatedFiles();
	// Test and diagnostics hook.
	(globalThis as { __sitegeistSelfUpdate?: unknown }).__sitegeistSelfUpdate = {
		build: __SITEGEIST_BUILD__,
		check: checkForUpdatedFiles,
	};
}
