/**
 * userScripts.configureWorld only when the world is not set up that way already (2026-12-15, Quant Coach 130c1fa3).
 * In Firefox every configureWorld is a WRITE in the add-on's one userScripts queue: it waits for every content
 * process to reply, and one silent process leaves it pending, so every later page script waits behind it until the
 * browser restarts (or scripts/zen-unstick-userscripts.js is run in the Browser Console). Settings persist until the
 * add-on updates, so a read (getWorldConfigurations) answers "already done" for all later calls. The write is never
 * awaited for more than 3 s: a stuck one must not hang the tool that asked.
 */
type WorldProperties = chrome.userScripts.WorldProperties;

const configured = new Set<string>();

const same = (a: WorldProperties, b: WorldProperties): boolean =>
	(a.worldId ?? "") === (b.worldId ?? "") &&
	Boolean(a.messaging) === Boolean(b.messaging) &&
	(a.csp ?? "") === (b.csp ?? "");

export async function ensureUserScriptWorld(props: WorldProperties): Promise<void> {
	const key = JSON.stringify([props.worldId ?? "", Boolean(props.messaging), props.csp ?? ""]);
	if (configured.has(key)) return;
	const timeout = <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> =>
		Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
	try {
		const existing = await timeout(chrome.userScripts.getWorldConfigurations(), 1500);
		if (existing !== "timeout" && existing.some((w) => same(w, props))) {
			configured.add(key);
			return;
		}
		if (existing === "timeout") return; // the queue is stuck; a write would only add to it
		const wrote = await timeout(chrome.userScripts.configureWorld(props), 3000);
		if (wrote !== "timeout") configured.add(key);
	} catch (e) {
		console.warn("[userScripts] world not configured:", props.worldId, e);
	}
}
