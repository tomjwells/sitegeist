/**
 * Content script for Tom's VS Code in the browser (https://vscode.tjw-private only): Ctrl+Shift+V in the terminal is
 * the browser's own paste, so nothing has to be clicked (Tom, 2026-12-26: "Can we fix the pasting situation in this
 * vscode instance ... I have to do some dance of trying to hit this momentary menu that shows up when I paste").
 *
 * VS Code answers the key by reading the clipboard from page code, and Firefox / Zen then shows a small "Paste" button
 * every time. With that command unbound, xterm.js still takes the key when the program in the terminal uses the
 * extended keyboard protocol (pi does). So the key is kept from the page, and not cancelled: the browser then pastes
 * into the terminal's text field and xterm.js handles that as any paste. This script never reads the clipboard.
 */
function keepPasteForTheBrowser(event: KeyboardEvent): void {
	if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || event.key.toLowerCase() !== "v") return;
	if (!(event.target instanceof Element) || !event.target.closest(".xterm")) return;
	event.stopImmediatePropagation();
}

for (const type of ["keydown", "keypress", "keyup"] as const)
	window.addEventListener(type, keepPasteForTheBrowser, { capture: true });
