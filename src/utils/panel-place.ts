/**
 * Where a real side panel is: a chat, or a new chat and its agent (Tom, 2026-11-10: "It opens a new tab successfully,
 * but then loads a new sitegeist session").
 *
 * Edge 156 reloads the side panel at its start address ("sidepanel.html") on every tab switch while the panel's
 * address is anything else, such as "sidepanel.html?session=…" (measured in Edge 156.0.4314.50; Edge 157 and Chrome
 * do not). The reloaded panel opened the most recently changed chat, or a blank one when another window held that
 * chat, and an agent's browser call in flight got no answer. So a real side panel keeps its address bare, which
 * Edge 156 leaves alone, and keeps its place here, in the panel's own sessionStorage. A panel the browser reloads
 * anyway goes back to that place. sessionStorage belongs to one panel and ends with it.
 */

export const PANEL_PLACE_KEY = "sg.panelPlace";
/** A panel that starts later than this after the last one left is a newly opened panel, not a reload. */
export const RELOAD_WINDOW_MS = 5_000;

/**
 * The Firefox / Zen sidebar (Tom, 2026-12-20: "zen loses its sitegeist sessions on each reload ... for like 6 it gets
 * confusing and annoying"). An add-on update restarts every window's sidebar at the bare start address with an empty
 * sessionStorage (measured in Zen 1.23.2b; panel tabs are closed by the update). One sidebar then took the latest chat
 * and the others fell to a new one. So a sidebar keeps its place in localStorage, which the update keeps, under its
 * window ("w:<windowId>": window ids outlive an update), with the time it was last alive: the time its document left
 * (pagehide) and a heartbeat in case that never ran. A sidebar that starts within SIDEBAR_RELOAD_WINDOW_MS of that time
 * goes back to the place. Also true for a sidebar closed and opened again within that minute, and for a window that
 * gets the same id after a quick browser restart.
 */
export const SIDEBAR_PLACE_PREFIX = "sg.panelPlace.";
export const sidebarPlaceKey = (owner: string): string => `${SIDEBAR_PLACE_PREFIX}${owner}`;
export const SIDEBAR_RELOAD_WINDOW_MS = 60_000;
export const SIDEBAR_HEARTBEAT_MS = 10_000;
/** Stored places not alive for this long are removed (their windows are long gone). */
export const SIDEBAR_PLACE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PanelPlace {
	/** The open chat. Absent: a new chat. */
	session?: string;
	/** The agent picked for a new chat. Absent: not picked yet. */
	agent?: string;
	/** When the panel's document last went away (pagehide). Absent: it is still there, or it died without saying. */
	leftAt?: number;
	/** Sidebar only: the last heartbeat of the panel's document. */
	seenAt?: number;
}

const SESSION_RE = /^[A-Za-z0-9_.:-]{1,150}$/;
const AGENT_RE = /^[a-z0-9]{1,40}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The stored place, or undefined when there is none or it is not one. */
export function parsePanelPlace(raw: string | null): PanelPlace | undefined {
	if (!raw) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const place: PanelPlace = {};
	if (typeof parsed.session === "string" && SESSION_RE.test(parsed.session)) place.session = parsed.session;
	if (typeof parsed.agent === "string" && AGENT_RE.test(parsed.agent)) place.agent = parsed.agent;
	if (typeof parsed.leftAt === "number" && Number.isFinite(parsed.leftAt)) place.leftAt = parsed.leftAt;
	if (typeof parsed.seenAt === "number" && Number.isFinite(parsed.seenAt)) place.seenAt = parsed.seenAt;
	return place;
}

/** The place as the panel's address query. */
export function placeQuery(place: PanelPlace): string {
	if (place.session) return `?session=${encodeURIComponent(place.session)}`;
	return place.agent ? `?new=true&agent=${encodeURIComponent(place.agent)}` : "?new=true";
}

export function samePlace(a: PanelPlace | undefined, b: PanelPlace): boolean {
	return (
		a !== undefined &&
		a.session === b.session &&
		a.agent === b.agent &&
		a.leftAt === b.leftAt &&
		a.seenAt === b.seenAt
	);
}

/**
 * The query to go back to, when this start is the browser reloading a living panel: the address is the bare start
 * address, a place is stored, and the last document left a moment ago (or never said it left: a crash). A panel
 * opened some time after the last one closed gets undefined and starts the usual way.
 */
export function queryToRestore(
	search: string,
	hash: string,
	saved: PanelPlace | undefined,
	now: number,
): string | undefined {
	if (search !== "" || hash !== "" || !saved) return undefined;
	if (saved.leftAt !== undefined && now - saved.leftAt > RELOAD_WINDOW_MS) return undefined;
	return placeQuery(saved);
}

/** When a stored sidebar place was last alive, or undefined when it does not say. */
export function sidebarLastAlive(place: PanelPlace): number | undefined {
	const last = Math.max(place.leftAt ?? 0, place.seenAt ?? 0);
	return last > 0 ? last : undefined;
}

/**
 * The query a starting sidebar goes back to: the address is the bare start address and the sidebar of this window
 * was alive up to a minute before this document started. Unlike the side panel's sessionStorage, localStorage outlives
 * the panel, so a place that does not say when it was last alive is never restored.
 */
export function sidebarQueryToRestore(
	search: string,
	hash: string,
	saved: PanelPlace | undefined,
	startedAt: number,
): string | undefined {
	if (search !== "" || hash !== "" || !saved) return undefined;
	const last = sidebarLastAlive(saved);
	if (last === undefined || startedAt - last > SIDEBAR_RELOAD_WINDOW_MS) return undefined;
	return placeQuery(saved);
}

/** Keys of stored sidebar places that were last alive too long ago (or do not say): to be removed. */
export function staleSidebarPlaceKeys(entries: ReadonlyArray<readonly [string, string | null]>, now: number): string[] {
	const stale: string[] = [];
	for (const [key, raw] of entries) {
		if (!key.startsWith(SIDEBAR_PLACE_PREFIX)) continue;
		const place = parsePanelPlace(raw);
		const last = place ? sidebarLastAlive(place) : undefined;
		if (last === undefined || now - last > SIDEBAR_PLACE_MAX_AGE_MS) stale.push(key);
	}
	return stale;
}
