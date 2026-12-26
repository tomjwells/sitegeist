import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, context } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageRoot = join(__dirname, "..");
const isWatch = process.argv.includes("--watch");
const staticDir = join(packageRoot, "static");

// --target chrome (default) -> dist-chrome/, --target firefox -> dist-firefox/ (Firefox / Zen). Same source, same
// bundle; only the manifest differs (static/manifest.<target>.json). Code feature-detects what a browser lacks.
const TARGETS = ["chrome", "firefox"];
const targetArg = process.argv.indexOf("--target");
const targetBrowser = targetArg >= 0 ? process.argv[targetArg + 1] : "chrome";
if (!TARGETS.includes(targetBrowser ?? "")) {
	throw new Error(`build.mjs: --target must be one of ${TARGETS.join(", ")} (got ${String(targetBrowser)})`);
}
const outDir = join(packageRoot, `dist-${targetBrowser}`);

const entryPoints = {
	sidepanel: join(packageRoot, "src/sidepanel.ts"),
	// sidepanel.html loads boot.js (a classic script), which loads sidepanel.js: see src/boot.ts
	boot: join(packageRoot, "src/boot.ts"),
	debug: join(packageRoot, "src/debug.ts"),
	icons: join(packageRoot, "src/icons.ts"),
	background: join(packageRoot, "src/background.ts"),
	// injected into a tab only when the userScripts queue does not answer (src/page-interpreter.ts)
	"page-interpreter": join(packageRoot, "src/page-interpreter.ts"),
	// content script on vscode.tjw-private only (static/manifest.firefox.json; Chrome shows no Paste button)
	"vscode-paste": join(packageRoot, "src/vscode-paste.ts"),
};

// Swap pi-ai's static model registry for src/models-registry.ts (same API, mutable) so a fresh model
// catalog can be merged in at runtime. Catches pi-ai's own relative imports of ./models.js as well as
// the package entry point re-export.
const modelsRegistryPlugin = {
	name: "models-registry",
	setup(build) {
		build.onResolve({ filter: /^\.{1,2}\/models\.js$/ }, (args) => {
			if (!args.importer.includes(`${join("@mariozechner", "pi-ai", "dist")}`)) return null;
			return { path: join(packageRoot, "src/models-registry.ts") };
		});
	},
};

// Small, exact patches to pi-web-ui's compiled components (we cannot subclass what the ChatPanel
// instantiates). Each patch is an exact-string replace that fails the build loudly if upstream changes
// shape, so a bump of pi-web-ui never silently loses fork behaviour.
//  - MessageEditor: thinking dropdown follows the model (src/thinking-options.ts);
//    prime-agent sessions can send while streaming: steer (Enter or the steer button) or queue for after the turn
//    (Alt+Enter or the queue button; src/prime/send-state.ts markNextSendQueued).
//  - AgentInterface: lets prime-agent sessions prompt while streaming (PrimeRemoteAgent turns it into a steer).
//  - ArtifactsPanel + ChatPanel: PDF artifacts in Chrome's PDF viewer, maximize toggle (see the entries below).
const PRIME = 'this.currentModel?.provider === "prime"';
const srcImport = (names, file) =>
	`import { ${names} } from ${JSON.stringify(join(packageRoot, file).replace(/\\/g, "/"))};`;
const piWebUiPatches = [
	{
		// sval (src/page-interpreter.ts, the page-script path when the userScripts queue is stuck): its try statement
		// let the finally block's completion replace the try/catch result even when the finally ended normally, so
		// `try { return x } finally {}` returned undefined (sval 0.6.12; the wrapper of every browser_eval has one).
		// A finally now replaces the result only when it ends abruptly itself (return / break / continue signal).
		file: /[\\/]sval[\\/]dist[\\/]sval\.js$/,
		imports: [],
		replacements: [
			{
				find: "e.finalizer && (i = yield* ce(e.finalizer, t));",
				replace: "if (e.finalizer) { const __sgF = yield* ce(e.finalizer, t); if (__sgF !== void 0) i = __sgF; }",
			},
			{
				find: "e.finalizer && (i = fe(e.finalizer, t));",
				replace: "if (e.finalizer) { const __sgF = fe(e.finalizer, t); if (__sgF !== void 0) i = __sgF; }",
			},
		],
	},
	{
		// mini-lit CodeBlock: line numbers (Tom, 2026-11-21: "Can we have things like syntax highlighting and things like
		// line numbers in sitegeist code blocks?"); src/utils/code-lines.ts, styles in src/app.css (.sg-code-*).
		file: /@mariozechner[\\/]mini-lit[\\/]dist[\\/]CodeBlock\.js$/,
		imports: [srcImport("numberedCodeHtml as __sgNumberedCode", "src/utils/code-lines.ts")],
		replacements: [
			{
				find: '<code class="hljs language-${this.language || "plaintext"}">${unsafeHTML(highlighted)}</code>',
				replace:
					'<code class="hljs sg-code language-${this.language || "plaintext"}">${unsafeHTML(__sgNumberedCode(highlighted).html)}</code>',
			},
		],
	},
	{
		// mini-lit MarkdownBlock: "$...$" is inline math only under Pandoc's rule (src/utils/inline-math.ts), so dollar
		// amounts ("for $43,766. ... "$43,000"") stay text instead of one italic KaTeX run (Cassian, 2026-11-15).
		file: /@mariozechner[\\/]mini-lit[\\/]dist[\\/]MarkdownBlock\.js$/,
		imports: [srcImport("INLINE_MATH_DOLLAR as __sgInlineMathDollar", "src/utils/inline-math.ts")],
		replacements: [
			{
				find: String.raw`const match = /^\$([^$\n]+?)\$/s.exec(src);`,
				replace: "const match = __sgInlineMathDollar.exec(src);",
			},
		],
	},
	{
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]components[\\/]MessageEditor\.js$/,
		imports: [
			`import { thinkingOptionsFor as __thinkingOptionsFor } from ${JSON.stringify(join(packageRoot, "src/thinking-options.ts").replace(/\\/g, "/"))};`,
			`import { connectPromptDraft, disconnectPromptDraft, rememberPromptDraft } from ${JSON.stringify(join(packageRoot, "src/storage/prompt-drafts.ts").replace(/\\/g, "/"))};`,
			`import { connectDraftAttachments, disconnectDraftAttachments, rememberDraftAttachments } from ${JSON.stringify(join(packageRoot, "src/storage/draft-attachments.ts").replace(/\\/g, "/"))};`,
			srcImport(
				"markNextSendQueued as __sgMarkNextSendQueued, markNextSendHeld as __sgMarkNextSendHeld",
				"src/prime/send-state.ts",
			),
			srcImport(
				"loadPanelAttachment as __sgLoadPanelAttachment, RAW_FILE_MAX_BYTES as __SG_RAW_FILE_MAX_BYTES",
				"src/attachments/raw-files.ts",
			),
			'import { ListEnd as __SgListEnd, Hand as __SgHand } from "lucide";',
		],
		replacements: [
			{
				// Any file (Tom, 2026-12-13, an mp4 was refused): what the panel cannot read, or over 20 MB, goes to an agent
				// chat as a raw file streamed to the R730 on send; a browser-only chat says why it cannot take it
				// (src/attachments/raw-files.ts). Drop, file picker and pasted images all load through it.
				find: "const attachment = await loadAttachment(file);",
				replace: `const attachment = await __sgLoadPanelAttachment(file, loadAttachment, ${PRIME});`,
				all: true,
			},
			{
				find: "alert(`Failed to process ${file.name}: ${String(error)}`);",
				replace:
					"alert(error instanceof Error ? error.message : `Failed to process ${file.name}: ${String(error)}`);",
				all: true,
			},
			{
				find: "this.maxFileSize = 20 * 1024 * 1024; // 20MB",
				replace: "this.maxFileSize = __SG_RAW_FILE_MAX_BYTES; // per-chat limits: src/attachments/raw-files.ts",
			},
			{
				// the file picker shows every file, not just the types pi-web-ui can read
				find: 'this.acceptedTypes = "image/*,application/pdf,.docx,.pptx,.xlsx,.xls,.txt,.md,.json,.xml,.html,.css,.js,.ts,.jsx,.tsx,.yml,.yaml";',
				replace: 'this.acceptedTypes = "";',
			},
			{
				// Unsent files stay with the draft (2026-10-24): every change of the list is saved at once.
				find: "this.onFilesChange?.(this.attachments);",
				replace:
					"rememberDraftAttachments(this, this.attachments);\n        this.onFilesChange?.(this.attachments);",
				all: true,
			},
			{
				find: '        this._value = val;\n        this.requestUpdate("value", oldValue);',
				replace:
					'        this._value = val;\n        rememberPromptDraft(this, val);\n        this.requestUpdate("value", oldValue);',
			},
			{
				find: "    firstUpdated() {\n",
				replace:
					"    connectedCallback() {\n        super.connectedCallback();\n        connectPromptDraft(this);\n        connectDraftAttachments(this);\n    }\n    disconnectedCallback() {\n        disconnectPromptDraft(this);\n        disconnectDraftAttachments(this);\n        super.disconnectedCallback();\n    }\n    firstUpdated() {\n",
			},
			{
				find: /options: \[\n\s*\{ value: "off"[\s\S]*?\],/,
				replace:
					'options: __thinkingOptionsFor(this.currentModel, this.thinkingLevel).map((o) => ({ value: o.value, label: i18n(o.label), icon: icon(Brain, "sm") })),',
			},
			{
				// Reflect the chosen level at once: Agent.setThinkingLevel() only mutates state (no event), so the
				// editor would keep showing the old value until something else re-rendered it.
				find: "onChange: (value) => {\n                    this.onThinkingChange?.(value);\n                },",
				replace:
					"onChange: (value) => {\n                    this.thinkingLevel = value;\n                    this.onThinkingChange?.(value);\n                },",
			},
			{
				// Mid-turn in a prime session: Enter steers, Alt+Enter queues for after the turn (Tom, 2026-10-25).
				find: "if (!this.isStreaming && !this.processingFiles && (this.value.trim() || this.attachments.length > 0)) {\n                    this.handleSend();",
				replace: `if ((!this.isStreaming || ${PRIME}) && !this.processingFiles && (this.value.trim() || this.attachments.length > 0)) {\n                    if (e.altKey && e.shiftKey && ${PRIME}) __sgMarkNextSendHeld();\n                    else if (e.altKey && this.isStreaming) __sgMarkNextSendQueued();\n                    this.handleSend();`,
			},
			{
				// Alt+Shift+Enter = Hold (2026-12-20): straight onto the queue shelf, held. Shift+Enter alone stays a new line.
				find: 'if (e.key === "Enter" && !e.shiftKey) {\n                e.preventDefault();',
				replace: `if (e.key === "Enter" && (!e.shiftKey || (e.altKey && ${PRIME}))) {\n                e.preventDefault();`,
			},
			{
				// Stop: named, and it says what happens to messages the agent has not read yet (2026-12-20)
				find: 'onClick: this.onAbort,\n                children: icon(Square, "sm"),\n                className: "h-8 w-8",',
				replace:
					'onClick: this.onAbort,\n                children: icon(Square, "sm"),\n                title: "Stop the turn. Messages the agent has not read yet come back to this box",\n                className: "h-8 w-8 sg-stop",',
			},
			{
				// idle footer: prime chats get Hold next to Send (2026-12-20)
				find: '            : html `\n\t\t\t\t\t\t\t\t\t${Button({\n                variant: "ghost",\n                size: "icon",\n                onClick: this.handleSend,',
				replace:
					"            : html `\n\t\t\t\t\t\t\t\t\t${" +
					PRIME +
					' && !this.processingFiles && (this.value.trim() || this.attachments.length > 0) ? html `${Button({ variant: "ghost", size: "icon", onClick: () => { __sgMarkNextSendHeld(); this.handleSend(); }, title: "Hold: keep it on the shelf, not sent until you release it or press Send now (Alt+Shift+Enter)", children: icon(__SgHand, "sm"), className: "h-8 w-8 sg-hold-send" })}` : ""}\n\t\t\t\t\t\t\t\t\t${Button({\n                variant: "ghost",\n                size: "icon",\n                onClick: this.handleSend,',
			},
			{
				find: 'placeholder=${i18n("Type a message...")}',
				replace: `placeholder=\${this.isStreaming && ${PRIME} ? "Enter steers · Alt+Enter queues · Alt+Shift+Enter holds" : i18n("Type a message...")}`,
			},
			{
				// streaming footer: prime sessions get a steer-send button next to the stop button
				find: '${this.isStreaming\n            ? html `\n\t\t\t\t\t\t\t\t\t${Button({\n                variant: "ghost",\n                size: "icon",\n                onClick: this.onAbort,',
				replace:
					"${this.isStreaming\n            ? html `\n\t\t\t\t\t\t\t\t\t${" +
					PRIME +
					' && (this.value.trim() || this.attachments.length > 0) ? html `${Button({ variant: "ghost", size: "icon", onClick: () => { __sgMarkNextSendHeld(); this.handleSend(); }, title: "Hold: keep it on the shelf, not sent until you release it or press Send now (Alt+Shift+Enter)", children: icon(__SgHand, "sm"), className: "h-8 w-8 sg-hold-send" })}${Button({ variant: "ghost", size: "icon", onClick: () => { __sgMarkNextSendQueued(); this.handleSend(); }, title: "Queue: send when this turn ends (Alt+Enter)", children: icon(__SgListEnd, "sm"), className: "h-8 w-8 sg-queue-send" })}${Button({ variant: "ghost", size: "icon", onClick: this.handleSend, title: "Steer: deliver this now, mid-turn (Enter)", children: html `<div style="transform: rotate(-45deg)">${icon(Send, "sm")}</div>`, className: "h-8 w-8 sg-steer-send" })}` : ""}\n\t\t\t\t\t\t\t\t\t${Button({\n                variant: "ghost",\n                size: "icon",\n                onClick: this.onAbort,',
			},
		],
	},
	{
		// ToolMessage: a global "collapse all tool calls" mode (header +/- button, sidepanel.ts). Collapsed
		// cards render as one compact row (status dot, tool name, one-line summary of the arguments); clicking
		// a row expands that card, clicking the row above an expanded card collapses it again.
		// AssistantMessage: footer row = usage + a small "copy answer as Markdown" button (mini-lit copy-button,
		// text = the message's text parts joined, i.e. the Markdown the model wrote) + the 🔊 read-aloud button
		// (sg-speak-button, src/components/SpeakButton.ts; same Markdown).
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]components[\\/]Messages\.js$/,
		imports: [
			// a running tool call: live card (src/components/RunningTool.ts, Tom 2026-11-15)
			`import { toolFrame as __sgToolFrame } from ${JSON.stringify(join(packageRoot, "src/components/RunningTool.ts").replace(/\\/g, "/"))};`,

			// footer "Copy answer as LaTeX" (src/components/CopyLatexButton.ts, Tom 2026-12-16)
			`import ${JSON.stringify(join(packageRoot, "src/components/CopyLatexButton.ts").replace(/\\/g, "/"))};`,
		],
		replacements: [
			{
				// the assistant message's time, for "running since about HH:MM" when the relay did not see the start
				find: "							.toolCall=${chunk}\n",
				replace:
					"							.toolCall=${chunk}\n							.sgMessageTime=${this.message.timestamp}\n",
			},
			{
				find: "        // Render content in the order it appears\n        const orderedParts = [];\n",
				replace:
					"        // Render content in the order it appears\n        const orderedParts = [];\n" +
					'        const sgMarkdown = this.message.content.filter((c) => c.type === "text" && c.text.trim() !== "").map((c) => c.text.trim()).join("\\n\\n");\n',
			},
			{
				find:
					"				${this.message.usage && !this.isStreaming\n" +
					"            ? this.onCostClick\n" +
					'                ? html ` <div class="px-4 mt-2 text-xs text-muted-foreground cursor-pointer hover:text-foreground transition-colors" @click=${this.onCostClick}>${formatUsage(this.message.usage)}</div> `\n' +
					'                : html ` <div class="px-4 mt-2 text-xs text-muted-foreground">${formatUsage(this.message.usage)}</div> `\n' +
					'            : ""}\n',
				replace:
					"				${!this.isStreaming && (this.message.usage || sgMarkdown)\n" +
					'            ? html ` <div class="px-4 mt-1 text-xs text-muted-foreground flex items-center gap-1 min-h-6">' +
					'${this.message.usage ? (this.onCostClick ? html `<span class="cursor-pointer hover:text-foreground transition-colors" @click=${this.onCostClick}>${formatUsage(this.message.usage)}</span>` : html `<span>${formatUsage(this.message.usage)}</span>`) : ""}' +
					'${sgMarkdown ? html `<copy-button class="sg-copy-md [&>button]:!h-6 [&>button]:!w-6 [&>button]:!p-0 [&>button]:!bg-transparent [&>button]:hover:!bg-accent [&>button]:text-muted-foreground [&>button]:hover:text-foreground" .text=${sgMarkdown} title="Copy answer as Markdown"></copy-button><sg-copy-latex></sg-copy-latex><sg-speak-button .text=${sgMarkdown}></sg-speak-button>` : ""}' +
					"</div> `\n" +
					'            : ""}\n',
			},
			{
				find: "    render() {\n        const toolName = this.tool?.name || this.toolCall.name;\n",
				replace:
					"    sgSummary() {\n" +
					"        try {\n" +
					"            const a = typeof this.toolCall.arguments === 'string' ? JSON.parse(this.toolCall.arguments) : this.toolCall.arguments;\n" +
					"            if (!a || typeof a !== 'object') return '';\n" +
					"            for (const k of ['title', 'description', 'command', 'code', 'path', 'url', 'query', 'pattern', 'prompt', 'message', 'text', 'item', 'name', 'skill', 'selector', 'file']) {\n" +
					"                const v = a[k];\n" +
					"                if (typeof v !== 'string' || !v.trim()) continue;\n" +
					"                const lines = v.split('\\n').map((l) => l.trim()).filter(Boolean);\n" +
					"                return lines.find((l) => !l.startsWith('%%') && !l.startsWith('#') && !l.startsWith('//')) || lines[0] || '';\n" +
					"            }\n" +
					"            return Object.entries(a).filter(([, v]) => v != null && typeof v !== 'object' && String(v).trim()).map(([k, v]) => k + '=' + String(v).trim()).join('  ');\n" +
					"        } catch { return ''; }\n" +
					"    }\n" +
					"    sgRow(expanded) {\n" +
					"        const toolName = this.tool?.name || this.toolCall.name;\n" +
					"        const status = this.aborted ? 'aborted' : this.result ? (this.result.isError ? 'error' : 'done') : (this.isStreaming || this.pending) ? 'running' : 'done';\n" +
					"        const dot = status === 'error' || status === 'aborted' ? 'bg-destructive' : status === 'running' ? 'bg-yellow-500 animate-pulse' : 'bg-green-600';\n" +
					'        return html `<button class="sg-tool-collapsed w-full text-left px-2.5 py-1.5 border border-border rounded-md bg-card text-xs text-muted-foreground flex items-center gap-2 hover:text-foreground" title=${expanded ? \'Collapse this tool call\' : \'Expand this tool call\'} @click=${() => { this.sgForceExpanded = !expanded; this.requestUpdate(); }}><span class="inline-block w-2 h-2 rounded-full shrink-0 ${dot}"></span><span class="font-medium shrink-0">${toolName}</span><span class="truncate min-w-0 flex-1 font-mono opacity-80">${this.sgSummary()}</span><span class="shrink-0 w-3 text-center">${expanded ? \'\u2212\' : \'+\'}</span></button>`;\n' +
					"    }\n" +
					"    render() {\n" +
					"        return __sgToolFrame(this, () => this.sgRenderNormal());\n" +
					"    }\n" +
					"    sgRenderNormal() {\n" +
					"        if (globalThis.__sgToolCallsCollapsed !== true) return this.sgRenderFull();\n" +
					"        if (!this.sgForceExpanded) return this.sgRow(false);\n" +
					'        return html `<div class="space-y-1">${this.sgRow(true)}${this.sgRenderFull()}</div>`;\n' +
					"    }\n" +
					"    sgRenderFull() {\n        const toolName = this.tool?.name || this.toolCall.name;\n",
			},
		],
	},
	{
		// A running tool call stays visible (Tom 2026-11-15: "why can't I see the cell?"). pi-web-ui hid a pending call
		// in the list while the turn streams, expecting its live box to show it, but the live box drops the message at
		// message_end, before the tool even starts. The list now always draws it (as <sg-running-tool>); the live box
		// only ever holds the message still being written, which is not in the list yet, so nothing is drawn twice.
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]components[\\/]MessageList\.js$/,
		imports: [],
		replacements: [
			{
				find: ".hidePendingToolCalls=${this.isStreaming}",
				replace: ".hidePendingToolCalls=${false}",
			},
		],
	},
	{
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]components[\\/]AgentInterface\.js$/,
		imports: [
			`import { beginPromptSubmission, restoreRejectedPrompt } from ${JSON.stringify(join(packageRoot, "src/storage/prompt-drafts.ts").replace(/\\/g, "/"))};`,
			`import { rememberDraftAttachments } from ${JSON.stringify(join(packageRoot, "src/storage/draft-attachments.ts").replace(/\\/g, "/"))};`,
			`import { footerInfo as __sgFooterInfo } from ${JSON.stringify(join(packageRoot, "src/components/footer-info.ts").replace(/\\/g, "/"))};`,
			`import ${JSON.stringify(join(packageRoot, "src/components/QueueShelf.ts").replace(/\\/g, "/"))};`,
			`import ${JSON.stringify(join(packageRoot, "src/components/RunStatus.ts").replace(/\\/g, "/"))};`,
		],
		replacements: [
			{
				// queued messages shelved on top of the prompt box (src/components/QueueShelf.ts, Tom 2026-11-15), and above
				// them the running-command line (src/components/RunStatus.ts, Tom 2026-11-15)
				find: "						<message-editor\n",
				replace:
					"						<sg-run-status></sg-run-status>\n						<sg-queue-shelf .messages=${state.messages}></sg-queue-shelf>\n						<message-editor\n",
			},
			{
				// bottom-left of the prompt box: build + session id (src/components/footer-info.ts)
				find: "					${this.showThemeToggle ? html `<theme-toggle></theme-toggle>` : html ``}\n				</div>",
				replace:
					"					${this.showThemeToggle ? html `<theme-toggle></theme-toggle>` : html ``}\n					${__sgFooterInfo(() => this.requestUpdate())}\n				</div>",
			},
			{
				find: "if ((!input.trim() && attachments?.length === 0) || this.session?.state.isStreaming)\n            return;",
				replace:
					'if ((!input.trim() && attachments?.length === 0) || (this.session?.state.isStreaming && this.session?.state.model?.provider !== "prime"))\n            return;',
			},
			{
				find: '        this._messageEditor.value = "";\n        this._messageEditor.attachments = [];',
				replace:
					"        const draftSubmission = beginPromptSubmission(this._messageEditor, input);\n        if (this._messageEditor.attachments === attachments) { this._messageEditor.attachments = []; rememberDraftAttachments(this._messageEditor, []); }",
			},
			{
				find: "        // Compose message with attachments if any\n",
				replace: "        try {\n        // Compose message with attachments if any\n",
			},
			{
				find: "            await this.session?.prompt(input);\n        }\n    }",
				replace:
					"            await this.session?.prompt(input);\n        }\n        } catch (error) {\n            restoreRejectedPrompt(draftSubmission);\n            if (attachments && this._messageEditor.attachments.length === 0) { this._messageEditor.attachments = attachments; rememberDraftAttachments(this._messageEditor, attachments); }\n            throw error;\n        }\n    }",
			},
		],
	},
	{
		// ArtifactsPanel: `.pdf` artifacts render in Chrome's built-in PDF viewer (src/components/PdfArtifact.ts)
		// instead of pi-web-ui's blurry fixed-scale canvases; right of the artifact's own buttons (download) a fullscreen
		// button (src/components/artifacts-fullscreen.ts), then a maximize toggle that lets the artifacts take the whole
		// side panel (src/components/artifacts-maximize.ts); closing the panel restores 50/50.
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]tools[\\/]artifacts[\\/]artifacts\.js$/,
		imports: [
			srcImport("SitegeistPdfArtifact as __SgPdfArtifact", "src/components/PdfArtifact.ts"),
			// video/audio artifacts play in the panel (src/components/MediaArtifact.ts, Tom 2026-11-27)
			srcImport(
				"SitegeistMediaArtifact as __SgMediaArtifact, isMediaFilename as __sgIsMediaFilename",
				"src/components/MediaArtifact.ts",
			),
			srcImport(
				"maximizeButton as __sgMaximizeButton, setArtifactsMaximized as __sgSetArtifactsMaximized, watchArtifactsMaximized as __sgWatchArtifactsMaximized",
				"src/components/artifacts-maximize.ts",
			),
			srcImport(
				"fullscreenButton as __sgFullscreenButton, watchArtifactsFullscreen as __sgWatchArtifactsFullscreen",
				"src/components/artifacts-fullscreen.ts",
			),
			// a text file stored as base64 by older panels shows as text (src/prime/artifact-content.ts)
			srcImport("readableArtifactContent as __sgReadableArtifactContent", "src/prime/artifact-content.ts"),
			// many artifacts in a narrow panel: a switcher (‹ › name 3 / 8 ▾ + list) instead of a cut-off tab strip
			srcImport(
				"artifactSwitcher as __sgArtifactSwitcher, artifactTabsHidden as __sgArtifactTabsHidden",
				"src/components/artifacts-switcher.ts",
			),
		],
		replacements: [
			{
				find: '<div class="flex items-center justify-between border-b border-border bg-background">\n\t\t\t\t\t<div class="flex overflow-x-auto">',
				replace:
					'<div class="sg-artifact-bar relative flex items-center justify-between border-b border-border bg-background">\n\t\t\t\t\t${__sgArtifactSwitcher(this, artifacts, this._activeFilename, (f) => this.showArtifact(f))}\n\t\t\t\t\t<div class="sg-artifact-tabs flex min-w-0 flex-1 overflow-x-auto ${__sgArtifactTabsHidden(this) ? "hidden" : ""}">',
			},
			{
				find: "content: artifactMsg.content,",
				replace: "content: __sgReadableArtifactContent(artifactMsg.filename, artifactMsg.content),",
				all: true,
			},
			{
				find: '<div class="flex items-center gap-1 px-2">',
				replace: '<div class="sg-artifact-actions flex shrink-0 items-center gap-1 px-2">',
			},
			{
				find: 'else if (type === "pdf") {\n                element = new PdfArtifact();',
				replace: 'else if (type === "pdf") {\n                element = new __SgPdfArtifact();',
			},
			{
				find: '    getFileType(filename) {\n        const ext = filename.split(".").pop()?.toLowerCase();',
				replace:
					'    getFileType(filename) {\n        if (__sgIsMediaFilename(filename))\n            return "media";\n        const ext = filename.split(".").pop()?.toLowerCase();',
			},
			{
				find: "            else {\n                element = new GenericArtifact();",
				replace:
					'            else if (type === "media") {\n                element = new __SgMediaArtifact();\n            }\n            else {\n                element = new GenericArtifact();',
			},
			{
				find: "    constructor() {\n        super(...arguments);\n        this._artifacts = new Map();",
				replace:
					"    constructor() {\n        super(...arguments);\n        __sgWatchArtifactsMaximized(this);\n        __sgWatchArtifactsFullscreen(this);\n        this._artifacts = new Map();",
			},
			{
				find: '\t\t\t\t\t\t${Button({\n            variant: "ghost",\n            size: "sm",\n            onClick: () => this.onClose?.(),',
				replace:
					'\t\t\t\t\t\t${__sgFullscreenButton(this, this._activeFilename)}\n\t\t\t\t\t\t${__sgMaximizeButton(this)}\n\t\t\t\t\t\t${Button({\n            variant: "ghost",\n            size: "sm",\n            onClick: () => {\n                __sgSetArtifactsMaximized(false);\n                this.onClose?.();\n            },',
			},
		],
	},
	{
		// HTML artifacts (Tom, 2026-12-25): the runtime goes after the doctype, never at the first text that looks like a
		// tag (src/components/html-document.ts); and a page the sandbox refuses is reported. Upstream dropped its
		// sandbox-error listener before the page was even sent, so such a page was silently blank.
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]components[\\/]SandboxedIframe\.js$/,
		imports: [srcImport("withRuntime as __sgWithRuntime", "src/components/html-document.ts")],
		replacements: [
			{
				find: /const headMatch = userCode\.match[\s\S]*?return runtime \+ userCode;/,
				replace: "return __sgWithRuntime(userCode, runtime);",
			},
			{
				find: `        this.iframe?.remove();
    }
    /**
     * Load HTML content into sandbox and keep it displayed`,
				replace: `        this.iframe?.remove();
        this.__sgDropErrorListener?.();
    }
    /**
     * Load HTML content into sandbox and keep it displayed`,
			},
			{
				find: `        // Listen for sandbox-ready and sandbox-error messages directly
        const readyHandler = (e) => {
            if (e.data.type === "sandbox-ready" && e.source === this.iframe?.contentWindow) {
                window.removeEventListener("message", readyHandler);
                window.removeEventListener("message", errorHandler);
`,
				replace: `        // The error listener lives as long as this iframe: the error comes after sandbox-ready.
        this.__sgDropErrorListener?.();
        this.__sgDropErrorListener = () => window.removeEventListener("message", errorHandler);
        const readyHandler = (e) => {
            if (e.data.type === "sandbox-ready" && e.source === this.iframe?.contentWindow) {
                window.removeEventListener("message", readyHandler);
`,
			},
			{
				find: `                window.removeEventListener("message", errorHandler);
                // The sandbox.js already sent us the error via postMessage.`,
				replace: "                // The sandbox.js already sent us the error via postMessage.",
			},
			{
				find: `                    type: "execution-error",
                    error: { message: e.data.error, stack: e.data.stack },`,
				replace: `                    type: "execution-error",
                    loadFailed: true,
                    error: { message: e.data.error, stack: e.data.stack },`,
			},
		],
	},
	{
		// HtmlArtifact: errors reach the console strip under the page; a page that did not load at all says so above it.
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]tools[\\/]artifacts[\\/]HtmlArtifact\.js$/,
		imports: [srcImport("withCompleteCall as __sgWithCompleteCall", "src/components/html-document.ts")],
		replacements: [
			{
				// Upstream highlights the source on every render, also while the preview is shown: a 3.5 MB page froze the
				// panel for 4 s each time (2026-12-26). Only in the code view, and plain text above 300,000 characters.
				find: '${unsafeHTML(hljs.highlight(this._content, { language: "html" }).value)}',
				replace:
					'${this.viewMode !== "code" ? "" : this._content.length > 300000 ? this._content : unsafeHTML(hljs.highlight(this._content, { language: "html" }).value)}',
			},
			{
				find: /let modifiedHtml = html;[\s\S]*?\n {8}\/\/ Load content/,
				replace: "const modifiedHtml = __sgWithCompleteCall(html);\n        // Load content",
			},
			{
				find: "        const sandboxId = `artifact-${this.filename}`;\n        // Create consumer for console messages\n",
				replace:
					"        const sandboxId = `artifact-${this.filename}`;\n        if (this.__sgLoadError) {\n            this.__sgLoadError = undefined;\n            this.requestUpdate();\n        }\n        // Create consumer for console messages\n",
			},
			{
				find: `            handleMessage: async (message) => {
`,
				replace: `            handleMessage: async (message) => {
                if (message.type === "execution-error") {
                    const text = String(message.error?.message ?? "Unknown error");
                    if (message.loadFailed)
                        this.__sgLoadError = text;
                    this.logs = [...this.logs, { type: "error", text }];
                    this.requestUpdate();
                }
`,
			},
			{
				find: '\t\t\t\t\t\t<sandbox-iframe class="flex-1"',
				replace:
					'\t\t\t\t\t\t${this.__sgLoadError ? html `<div class="sg-html-load-error p-3 text-sm border-b border-destructive/40 bg-destructive/10 text-destructive" role="alert"><b>This page could not be shown.</b> <span class="break-words">${this.__sgLoadError}</span></div>` : ""}\n\t\t\t\t\t\t<sandbox-iframe class="flex-1"',
			},
		],
	},
	{
		// ImageArtifact: the image fits inside the panel, as upstream's max-w-full max-h-full object-contain intends.
		// The flex row's min-height: auto let an image taller than the panel push past it (cut off, scrolling); with
		// maximize, landscape images hit that too.
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]tools[\\/]artifacts[\\/]ImageArtifact\.js$/,
		imports: [],
		replacements: [
			{
				find: '<div class="flex-1 flex items-center justify-center p-4">',
				replace: '<div class="flex-1 min-h-0 flex items-center justify-center p-4">',
			},
		],
	},
	{
		// ChatPanel: column widths from src/components/artifacts-maximize.ts (upstream 50/50 unless maximized: then
		// the artifacts take the full width and the chat is hidden); maximize ends when the last artifact is deleted.
		file: /@mariozechner[\\/]pi-web-ui[\\/]dist[\\/]ChatPanel\.js$/,
		imports: [
			srcImport(
				"artifactsLayout as __sgArtifactsLayout, setArtifactsMaximized as __sgSetArtifactsMaximized, watchArtifactsMaximized as __sgWatchArtifactsMaximized",
				"src/components/artifacts-maximize.ts",
			),
			srcImport("artifactsQuiet as __sgArtifactsQuiet", "src/components/artifacts-quiet.ts"),
		],
		replacements: [
			{
				// files restored from the R730 do not reopen a panel Tom closed
				find: "if (this.hasArtifacts && created) {",
				replace: "if (this.hasArtifacts && created && !__sgArtifactsQuiet()) {",
			},
			{
				find: "    constructor() {\n        super(...arguments);\n        this.hasArtifacts = false;",
				replace:
					"    constructor() {\n        super(...arguments);\n        __sgWatchArtifactsMaximized(this);\n        this.hasArtifacts = false;",
			},
			{
				find: '<div class="h-full" style="${!isMobile && this.showArtifactsPanel && this.hasArtifacts ? "width: 50%;" : "width: 100%;"}">',
				replace:
					'<div class="h-full sg-chat-column" style="${__sgArtifactsLayout(isMobile, this.showArtifactsPanel && this.hasArtifacts).chat}">',
			},
			{
				find: '<div class="h-full ${isMobile ? "absolute inset-0 pointer-events-none" : ""}" style="${!isMobile ? (!this.hasArtifacts || !this.showArtifactsPanel ? "display: none;" : "width: 50%;") : ""}">',
				replace:
					'<div class="h-full sg-artifacts-column ${isMobile ? "absolute inset-0 pointer-events-none" : ""}" style="${__sgArtifactsLayout(isMobile, this.showArtifactsPanel && this.hasArtifacts).artifacts}">',
			},
			{
				find: "            this.hasArtifacts = count > 0;\n",
				replace:
					"            this.hasArtifacts = count > 0;\n            if (count === 0)\n                __sgSetArtifactsMaximized(false);\n",
			},
		],
	},
];
export const piWebUiPatchPlugin = {
	name: "pi-web-ui-patches",
	setup(build) {
		for (const patch of piWebUiPatches) {
			build.onLoad({ filter: patch.file }, async (args) => {
				const { readFile } = await import("node:fs/promises");
				let source = await readFile(args.path, "utf8");
				for (const { find, replace, all } of patch.replacements) {
					const hit = typeof find === "string" ? source.includes(find) : find.test(source);
					if (!hit)
						throw new Error(
							`pi-web-ui-patches: ${args.path} no longer contains the expected snippet: ${String(find).slice(0, 80)}`,
						);
					// `all`: every occurrence of a string snippet (the editor changes its attachment list in four places)
					source =
						all && typeof find === "string" ? source.split(find).join(replace) : source.replace(find, replace);
				}
				return { contents: `${patch.imports.join("\n")}\n${source}`, loader: "js", resolveDir: dirname(args.path) };
			});
		}
	},
};

function git(args) {
	try {
		return execFileSync("git", ["-C", packageRoot, ...args], { encoding: "utf8" }).trim();
	} catch {
		return "";
	}
}

// Build identity shown bottom-left in the panel (src/components/footer-info.ts): the commit this build is from.
function buildIdentity() {
	const sha = git(["rev-parse", "--short", "HEAD"]) || "dev";
	const dirty = git(["status", "--porcelain", "--untracked-files=no"]).length > 0;
	return { sha, dirty, builtAt: new Date().toISOString() };
}

const buildOptions = {
	absWorkingDir: packageRoot,
	plugins: [modelsRegistryPlugin, piWebUiPatchPlugin],
	entryPoints,
	bundle: true,
	outdir: outDir,
	format: "esm",
	target: targetBrowser === "firefox" ? ["firefox154"] : ["chrome120"],
	platform: "browser",
	sourcemap: isWatch ? "inline" : true,
	entryNames: "[name]",
	loader: {
		".ts": "ts",
		".tsx": "tsx",
	},
	define: {
		"process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? (isWatch ? "development" : "production")),
		"process.env.TARGET_BROWSER": JSON.stringify(targetBrowser),
		__SITEGEIST_BUILD__: JSON.stringify(buildIdentity()),
		global: "globalThis",
	},
	inject: [join(packageRoot, "scripts/process-shim.js")],
	// Force all mini-lit and lit imports to resolve to sitegeist's node_modules
	alias: {
		process: join(packageRoot, "scripts/process-shim.js"),
		"@mariozechner/mini-lit": join(packageRoot, "node_modules/@mariozechner/mini-lit"),
		lit: join(packageRoot, "node_modules/lit"),
		"lit/decorators.js": join(packageRoot, "node_modules/lit/decorators.js"),
		"lit/directives/class-map.js": join(packageRoot, "node_modules/lit/directives/class-map.js"),
		"lit/directives/unsafe-html.js": join(packageRoot, "node_modules/lit/directives/unsafe-html.js"),
	},
};

// Get all files from static directory
const getStaticFiles = () => {
	return readdirSync(staticDir).map((file) => join("static", file));
};

/**
 * One version per build, the same in every browser (Tom, 2026-11-10: "establish the convention that the extension
 * version is consistent"): "<major>.<minor>.<number of commits>" (1.0.289). Firefox needs a number that grows: it
 * updates an installed add-on only when updates.json carries a higher version, and two builds of the same commit
 * share the number (a republish is not offered as an update). Chrome gets the same number, so both browsers show
 * one version; version_name is dropped because Chrome would show it instead. publish-extension refuses to publish a
 * build whose Chrome and Firefox versions differ.
 */
function extensionVersion(staticVersion) {
	const [major = "1", minor = "0"] = String(staticVersion).split(".");
	const commits = git(["rev-list", "--count", "HEAD"]);
	return `${major}.${minor}.${/^[0-9]+$/.test(commits) ? commits : "0"}`;
}

const writeManifest = () => {
	const manifestSource = join(packageRoot, `static/manifest.${targetBrowser}.json`);
	const manifestDest = join(outDir, "manifest.json");
	const manifest = JSON.parse(readFileSync(manifestSource, "utf8"));
	manifest.version = extensionVersion(manifest.version);
	delete manifest.version_name;
	writeFileSync(manifestDest, `${JSON.stringify(manifest, null, "\t")}\n`);
};

const copyStatic = () => {
	// Use browser-specific manifest
	writeManifest();

	// Copy all files from static/ directory (except manifest files)
	const staticFiles = getStaticFiles();
	for (const relative of staticFiles) {
		const filename = relative.replace("static/", "");
		// Skip manifest files - we already copied the correct one above
		if (filename.startsWith("manifest.")) continue;

		const source = join(packageRoot, relative);
		const destination = join(outDir, filename);
		copyFileSync(source, destination);
	}

	// Copy PDF.js worker from node_modules (check both local and monorepo root)
	let pdfWorkerSource = join(packageRoot, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs");
	if (!existsSync(pdfWorkerSource)) {
		pdfWorkerSource = join(packageRoot, "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs");
	}
	const pdfWorkerDestDir = join(outDir, "pdfjs-dist/build");
	mkdirSync(pdfWorkerDestDir, { recursive: true });
	const pdfWorkerDest = join(pdfWorkerDestDir, "pdf.worker.min.mjs");
	copyFileSync(pdfWorkerSource, pdfWorkerDest);

	console.log(`Built for ${targetBrowser} in ${outDir}`);
};

const run = async () => {
	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(outDir, { recursive: true });
	if (isWatch) {
		const ctx = await context(buildOptions);
		await ctx.watch();
		copyStatic();

		// Watch the entire static directory
		watch(staticDir, { recursive: true }, (eventType) => {
			if (eventType === "change") {
				console.log(`\nStatic files changed, copying...`);
				copyStatic();
			}
		});

		// Watch the manifest file for the target browser
		const manifestSource = join(packageRoot, `static/manifest.${targetBrowser}.json`);
		watch(manifestSource, (eventType) => {
			if (eventType === "change") {
				console.log(`\nManifest changed, copying...`);
				copyStatic();
			}
		});

		process.stdout.write("Watching for changes...\n");
	} else {
		await build(buildOptions);
		copyStatic();
	}
};

if (process.argv[1] === __filename) {
	run().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
