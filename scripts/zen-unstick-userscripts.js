// sitegeist: unstick page scripts in Zen / Firefox WITHOUT a restart (2026-12-15, Quant Coach request 130c1fa3).
// Paste into the Browser Console (Ctrl+Shift+J; about:config devtools.chrome.enabled = true), press Enter.
// A pending userScripts write waits for every content process to send "Extension:UpdateUserScriptWorldsComplete".
// 1. Every process is asked again with a message that changes nothing (an add-on id that does not exist); its
//    reply also counts for the stuck wait. 2. A process that still does not answer in 5 s is marked disconnected,
//    as Firefox does when a process ends, so the wait stops counting it. Its tabs are listed; nothing is closed.
(async () => {
	const M = "Extension:UpdateUserScriptWorlds",
		ppmm = Services.ppmm,
		kids = [];
	for (let i = 0; i < ppmm.childCount; i++) kids.push(ppmm.getChildAt(i));
	const silent = new Set(kids.filter((k) => !k.isInProcess));
	const heard = (m) => silent.delete(m.target);
	ppmm.addMessageListener(M + "Complete", heard, true);
	for (const k of silent) {
		try {
			k.sendAsyncMessage(M, { id: "sitegeist-unstick-ping@none", reset: null, update: null });
		} catch {
			silent.delete(k);
		}
	}
	await new Promise((r) => setTimeout(r, 5000));
	ppmm.removeMessageListener(M + "Complete", heard);
	const tabsOf = (pid) => {
		const out = [];
		for (const w of Services.wm.getEnumerator("navigator:browser"))
			for (const t of w.gBrowser.tabs)
				if (t.linkedBrowser?.frameLoader?.remoteTab?.osPid === pid)
					out.push(`${t.label} | ${t.linkedBrowser.currentURI.spec}`);
		return out;
	};
	const released = [...silent].map((k) => {
		const row = { pid: k.osPid, type: k.remoteType, tabs: tabsOf(k.osPid) };
		Services.obs.notifyObservers(k, "message-manager-disconnect");
		return row;
	});
	const result = { processes: kids.length, answered: kids.length - 1 - released.length, released };
	console.log("sitegeist unstick:", JSON.stringify(result, null, 1));
	return result;
})();
