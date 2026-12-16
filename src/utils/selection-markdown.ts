/**
 * Selection → Markdown or LaTeX: the side panel's selection bar (Tom, 2026-12-16: "if I highlight ... copy as
 * markdown or copy as latex buttons please"), right-click "Copy as Markdown" / "Copy as LaTeX", and the answer
 * footer's copy buttons. One walker, two emitters (`Fmt`).
 *
 * LaTeX output is a body fragment for an Overleaf document (no preamble): maths as $…$ / \[…\] (a top-level
 * align/equation/gather/multline environment stays bare), text escaped (never inside maths or verbatim), the few
 * Unicode symbols pdflatex cannot set as maths, headings → \section…\paragraph, lists → itemize/enumerate, tables →
 * tabular, code → \texttt / verbatim, links → \href (needs hyperref), images → their alt text.
 *
 * The chat DOM is produced by mini-lit's <markdown-block> (marked + <code-block> + KaTeX), so a small
 * walker over the cloned range recovers the Markdown that produced it: headings, lists, quotes, tables,
 * emphasis, links, images, inline code, fenced code (from <code-block>'s language + <pre> text) and math
 * (TeX recovered from the block's source, see annotateMath).
 *
 * ponytail: plain text is not re-escaped (a literal "*" written as "\*" comes back bare); fine for a copy
 * helper, revisit if it bites.
 */

const BLOCK = new Set([
	"p",
	"div",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"ul",
	"ol",
	"li",
	"blockquote",
	"pre",
	"hr",
	"table",
	"thead",
	"tbody",
	"tfoot",
	"tr",
	"section",
	"article",
	"header",
	"footer",
	"details",
	"summary",
	"figure",
	"dl",
	"dd",
	"dt",
	"form",
	"fieldset",
]);
const SKIP = new Set(["button", "svg", "script", "style", "select", "textarea", "template", "copy-button"]);

// Single-$ branch follows the renderer's Pandoc rule (inline-math.ts): amounts like "$43,766" are not math.
const MATH_RE = /\$\$([^$]+?)\$\$|\\\[(.+?)\\\]|(?<![\\$])\$(?![\s$])([^$\n]*?[^\s$\\])\$(?!\d)|\\\((.+?)\\\)/gs;
const CODE_RE = /```[\s\S]*?```|`[^`\n]+`/g;

/**
 * KaTeX (html output) keeps no TeX source in the DOM, so map every rendered .katex element back to the
 * n-th math expression of its <markdown-block>'s source and stash it in data-tex. Skipped when the
 * counts disagree (raw HTML swallowing a "$" etc.) — the walker then falls back to the rendered text.
 */
function annotateMath(range: Range): void {
	const root = range.commonAncestorContainer;
	const rootEl = root instanceof Element ? root : root.parentElement;
	if (!rootEl) return;
	const blocks = [...rootEl.querySelectorAll("markdown-block")];
	const closest = rootEl.closest("markdown-block");
	if (closest) blocks.push(closest);
	for (const block of blocks) {
		if (!range.intersectsNode(block)) continue;
		const source = (block as HTMLElement & { content?: unknown }).content;
		if (typeof source !== "string") continue;
		const tex: string[] = [];
		for (const m of source.replace(CODE_RE, (c) => " ".repeat(c.length)).matchAll(MATH_RE)) {
			const [, dd, bracket, d, paren] = m;
			if (dd !== undefined) tex.push(`$$${dd.trim()}$$`);
			else if (bracket !== undefined) tex.push(`$$${bracket.trim()}$$`);
			else if (d !== undefined) tex.push(`$${d.trim()}$`);
			else if (paren !== undefined) tex.push(`$${paren.trim()}$`);
		}
		const rendered = block.querySelectorAll(".katex, .katex-error");
		if (rendered.length !== tex.length) continue;
		rendered.forEach((el, i) => {
			const t = tex[i];
			if (t !== undefined) el.setAttribute("data-tex", t);
		});
	}
}

type Fmt = "md" | "tex";

const collapse = (s: string): string => s.replace(/\s+/g, " ");

// ---- LaTeX helpers ----

const TEX_ESCAPES: Record<string, string> = {
	"\\": "\\textbackslash{}",
	"{": "\\{",
	"}": "\\}",
	"#": "\\#",
	$: "\\$",
	"%": "\\%",
	"&": "\\&",
	_: "\\_",
	"^": "\\textasciicircum{}",
	"~": "\\textasciitilde{}",
};
/** Symbols pdflatex cannot set from Unicode in text: as maths. Other Unicode (quotes, dashes, accents) stays. */
const TEX_SYMBOLS: Record<string, string> = {
	"→": "$\\to$",
	"←": "$\\leftarrow$",
	"↔": "$\\leftrightarrow$",
	"⇒": "$\\Rightarrow$",
	"⇐": "$\\Leftarrow$",
	"⇔": "$\\Leftrightarrow$",
	"≤": "$\\le$",
	"≥": "$\\ge$",
	"≠": "$\\ne$",
	"≈": "$\\approx$",
	"×": "$\\times$",
	"·": "$\\cdot$",
	"±": "$\\pm$",
	"∞": "$\\infty$",
};
export const texEscape = (s: string): string =>
	s.replace(/[\\{}#$%&_^~→←↔⇒⇐⇔≤≥≠≈×·±∞]/g, (c) => TEX_ESCAPES[c] ?? TEX_SYMBOLS[c] ?? c);

const TOP_ENV = /^\\begin\{(align|equation|gather|multline|flalign|alignat|eqnarray)\*?\}/;
/** data-tex ("$…$" or "$$…$$") → LaTeX maths. */
export function texMath(tex: string): string {
	const display = /^\$\$([\s\S]*)\$\$$/.exec(tex);
	if (display) {
		const inner = (display[1] ?? "").trim();
		return TOP_ENV.test(inner) ? inner : `\\[ ${inner} \\]`;
	}
	return tex;
}

function texWrap(inner: string, cmd: string): string {
	const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
	if (!m || !m[2]) return inner;
	return `${m[1]}\\${cmd}{${m[2]}}${m[3]}`;
}

// ---- Markdown helpers ----

function codeSpan(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(longest + 1);
	const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
	return `${fence}${pad}${text}${pad}${fence}`;
}

function fenced(code: string, lang: string): string {
	const longest = Math.max(2, ...[...code.matchAll(/`{3,}/g)].map((m) => m[0].length));
	const fence = "`".repeat(longest + 1);
	return `${fence}${lang}\n${code.replace(/\n$/, "")}\n${fence}`;
}

function verbatim(code: string): string {
	// "\end{verbatim}" inside the code would end the environment early; break it up
	return `\\begin{verbatim}\n${code.replace(/\n$/, "").replace(/\\end\{verbatim\}/g, "\\end {verbatim}")}\n\\end{verbatim}`;
}

const codeBlock = (f: Fmt, code: string, lang: string): string => (f === "tex" ? verbatim(code) : fenced(code, lang));
const inlineCode = (f: Fmt, text: string): string => (f === "tex" ? `\\texttt{${texEscape(text)}}` : codeSpan(text));

/** Wrap inline content, keeping leading/trailing whitespace outside the markers ("**a **" is not bold). */
function wrap(inner: string, marker: string): string {
	const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
	if (!m || !m[2]) return inner;
	return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

function inline(node: Node, f: Fmt): string {
	if (node.nodeType === Node.TEXT_NODE) {
		const text = collapse(node.textContent ?? "");
		return f === "tex" ? texEscape(text) : text;
	}
	if (!(node instanceof Element)) return "";
	const tag = node.tagName.toLowerCase();
	if (SKIP.has(tag)) return "";
	const tex = node.getAttribute("data-tex");
	if (tex !== null) return f === "tex" ? texMath(tex) : tex;
	if (node.classList.contains("katex")) {
		const text = collapse(node.textContent ?? "");
		return f === "tex" ? texEscape(text) : text;
	}
	const children = () => [...node.childNodes].map((c) => inline(c, f)).join("");
	switch (tag) {
		case "strong":
		case "b":
			return f === "tex" ? texWrap(children(), "textbf") : wrap(children(), "**");
		case "em":
		case "i":
			return f === "tex" ? texWrap(children(), "emph") : wrap(children(), "*");
		case "del":
		case "s":
		case "strike":
			return f === "tex" ? children() : wrap(children(), "~~");
		case "code":
			return inlineCode(f, node.textContent ?? "");
		case "a": {
			const href = node.getAttribute("href");
			const text = children();
			if (!href) return text;
			return f === "tex" ? `\\href{${href.replace(/([%#\\{}])/g, "\\$1")}}{${text}}` : `[${text}](${href})`;
		}
		case "img":
			return f === "tex"
				? texEscape(node.getAttribute("alt") ?? "")
				: `![${node.getAttribute("alt") ?? ""}](${node.getAttribute("src") ?? ""})`;
		case "br":
			return f === "tex" ? "\\\\\n" : "\n";
		case "input":
			return node.getAttribute("type") === "checkbox" ? (node.hasAttribute("checked") ? "[x]" : "[ ]") : "";
		default:
			return BLOCK.has(tag) || tag.includes("-") ? block(node, f) : children();
	}
}

function listItem(li: Element, marker: string, f: Fmt): string {
	const loose = [...li.children].some((c) => c.tagName === "P");
	const parts = blocks(li, f);
	if (f === "tex") return `  \\item ${parts.join(loose ? "\n\n" : "\n").replace(/\n/g, "\n    ")}`;
	const body = parts
		.join(loose ? "\n\n" : "\n")
		.split("\n")
		.map((line, i) => (i === 0 ? line : line ? " ".repeat(marker.length) + line : line))
		.join("\n");
	return marker + body;
}

const TABLE_PARTS = new Set(["thead", "tbody", "tfoot", "tr"]);

/** Rows of a <table>, or of a run of thead/tbody/tr siblings (a selection that starts inside a table). */
function table(parts: Element[], f: Fmt): string {
	const trs = parts.flatMap((p) => (p.tagName === "TR" ? [p] : [...p.querySelectorAll("tr")]));
	const rows = trs.map((tr) =>
		[...tr.children].map((cell) => ({
			text: [...cell.childNodes]
				.map((c) => inline(c, f))
				.join("")
				.trim()
				.replace(/\n/g, " "),
			align: (cell.getAttribute("align") ?? cell.getAttribute("style") ?? "").match(/center|right/)?.[0] ?? "",
		})),
	);
	const first = rows[0];
	if (!first) return "";
	if (f === "tex") {
		const cols = first.map((c) => (c.align === "center" ? "c" : c.align === "right" ? "r" : "l")).join("");
		const line = (r: { text: string }[]) => `  ${r.map((c) => c.text).join(" & ")} \\\\`;
		return [
			`\\begin{tabular}{${cols}}`,
			"  \\hline",
			line(first),
			"  \\hline",
			...rows.slice(1).map(line),
			"  \\hline",
			"\\end{tabular}",
		].join("\n");
	}
	const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
	const sep = first.map((c) => (c.align === "center" ? ":---:" : c.align === "right" ? "---:" : "---"));
	const cell = (c: { text: string }) => c.text.replace(/\|/g, "\\|");
	return [line(first.map(cell)), line(sep), ...rows.slice(1).map((r) => line(r.map(cell)))].join("\n");
}

const TEX_HEADINGS = ["section", "subsection", "subsubsection", "paragraph", "paragraph", "paragraph"];

/** Children of a block container → list of blocks (inline runs become paragraphs). */
function blocks(node: Node, f: Fmt): string[] {
	const out: string[] = [];
	let run = "";
	const flush = () => {
		const text = run.trim();
		if (text) out.push(text);
		run = "";
	};
	let tableRun: Element[] = [];
	const flushTable = () => {
		if (tableRun.length) out.push(table(tableRun, f));
		tableRun = [];
	};
	const inl = (el: Element) =>
		[...el.childNodes]
			.map((c) => inline(c, f))
			.join("")
			.trim();
	for (const child of node.childNodes) {
		const el = child instanceof Element ? child : null;
		const tag = el?.tagName.toLowerCase() ?? "";
		if (el && TABLE_PARTS.has(tag)) {
			flush();
			tableRun.push(el);
			continue;
		}
		if (!el && !(child.textContent ?? "").trim() && tableRun.length) continue;
		flushTable();
		if (!el || !(BLOCK.has(tag) || tag.includes("-"))) {
			run += inline(child, f);
			continue;
		}
		flush();
		if (SKIP.has(tag)) continue;
		switch (tag) {
			case "p":
				out.push(inl(el));
				break;
			case "h1":
			case "h2":
			case "h3":
			case "h4":
			case "h5":
			case "h6": {
				const level = Number(tag[1]);
				out.push(
					f === "tex"
						? `\\${TEX_HEADINGS[level - 1] ?? "paragraph"}{${inl(el)}}`
						: `${"#".repeat(level)} ${inl(el)}`,
				);
				break;
			}
			case "ul":
			case "ol": {
				const start = Number(el.getAttribute("start") ?? "1") || 1;
				const items = [...el.children].filter((c) => c.tagName === "LI");
				if (f === "tex") {
					const env = tag === "ul" ? "itemize" : "enumerate";
					const setStart = tag === "ol" && start !== 1 ? `\n  \\setcounter{enumi}{${start - 1}}` : "";
					out.push(
						`\\begin{${env}}${setStart}\n${items.map((li) => listItem(li, "", f)).join("\n")}\n\\end{${env}}`,
					);
				} else out.push(items.map((li, i) => listItem(li, tag === "ul" ? "- " : `${start + i}. `, f)).join("\n"));
				break;
			}
			case "blockquote":
				out.push(
					f === "tex"
						? `\\begin{quote}\n${blocks(el, f).join("\n\n")}\n\\end{quote}`
						: blocks(el, f)
								.join("\n\n")
								.split("\n")
								.map((l) => (l ? `> ${l}` : ">"))
								.join("\n"),
				);
				break;
			case "pre": {
				const lang = /language-(\S+)/.exec(el.querySelector("code")?.className ?? "")?.[1] ?? "";
				out.push(codeBlock(f, el.textContent ?? "", lang === "plaintext" ? "" : lang));
				break;
			}
			case "code-block": {
				// Only the selected part of the code survives cloning; the language rides on the element.
				const pre = el.querySelector("pre");
				if (!pre) break;
				const lang = el.getAttribute("language") ?? "";
				out.push(codeBlock(f, pre.textContent ?? "", lang === "text" ? "" : lang));
				break;
			}
			case "hr":
				out.push(f === "tex" ? "\\noindent\\rule{\\linewidth}{0.4pt}" : "---");
				break;
			case "table":
				out.push(table([el], f));
				break;
			case "li":
				out.push(f === "tex" ? `\\begin{itemize}\n${listItem(el, "", f)}\n\\end{itemize}` : listItem(el, "- ", f));
				break;
			default:
				out.push(...blocks(el, f));
		}
	}
	flush();
	flushTable();
	return out.filter(Boolean);
}

function block(node: Node, f: Fmt): string {
	return blocks(node, f).join("\n\n");
}

function rangeTo(range: Range, f: Fmt): string {
	const anchor = range.commonAncestorContainer;
	const anchorEl = anchor instanceof Element ? anchor : anchor.parentElement;
	// Entirely inside one code element: the clone has no <pre>/<code> ancestor, so fence the raw text here.
	const code = anchorEl?.closest("pre, code");
	if (code) {
		const text = range.toString();
		if (code.tagName === "CODE" && !code.closest("pre")) return inlineCode(f, text);
		const lang =
			code.closest("code-block")?.getAttribute("language") ??
			/language-(\S+)/.exec(code.closest("pre")?.querySelector("code")?.className ?? "")?.[1] ??
			"";
		return codeBlock(f, text, lang === "text" || lang === "plaintext" ? "" : lang);
	}
	annotateMath(range);
	// Entirely inside one formula: that formula, whole, with its delimiters.
	const formula = anchorEl?.closest(".katex, .katex-error")?.getAttribute("data-tex");
	if (formula) return f === "tex" ? texMath(formula) : formula;
	return block(range.cloneContents(), f);
}

function selectionTo(selection: Selection, f: Fmt): string {
	const parts: string[] = [];
	for (let i = 0; i < selection.rangeCount; i++) {
		const range = selection.getRangeAt(i);
		if (!range.collapsed) parts.push(rangeTo(range, f));
	}
	return parts
		.filter(Boolean)
		.join("\n\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Markdown for the current selection; "" when nothing usable is selected. */
export const selectionToMarkdown = (selection: Selection): string => selectionTo(selection, "md");
/** LaTeX body fragment for the current selection; "" when nothing usable is selected. */
export const selectionToLatex = (selection: Selection): string => selectionTo(selection, "tex");

/** A whole element's rendered content (an answer's markdown blocks) as Markdown or LaTeX. */
export function elementsTo(elements: Element[], f: Fmt): string {
	return elements
		.map((el) => {
			const range = document.createRange();
			range.selectNodeContents(el);
			return rangeTo(range, f);
		})
		.filter(Boolean)
		.join("\n\n")
		.trim();
}
