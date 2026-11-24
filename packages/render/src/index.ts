/**
 * Shared TUI rendering kit for this-is-my-omp plugins.
 *
 * Draws plugin tool cards in the built-in look (status header, rounded frame
 * with the header in its top edge and facts in its bottom edge, tree-branched
 * lists) from the host theme's colors and glyphs. Cards are rows objects
 * (`{ render(width) }`), the extension render the host draws in the terminal.
 * Every caller-supplied string is sanitized (control chars, ANSI and tabs
 * removed) and every rendered row is truncated to the width it is drawn at.
 */
import type { ExtensionRows } from "@oh-my-pi/pi-coding-agent";
import { formatMoreItems, PREVIEW_LIMITS, shortenPath } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { pluralize, sanitizeText } from "@oh-my-pi/pi-utils";

export type { ExtensionRows } from "@oh-my-pi/pi-coding-agent";
export type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

/** Semantic color of a badge or label; every tone is a host theme color. */
export type Tone = "accent" | "muted" | "dim" | "success" | "warning" | "error";

/** A bracketed, colored label such as `[high]`. */
export interface Badge {
	text: string;
	tone: Tone;
}

/** Status glyph shown at the start of a header row. */
export type HeaderIcon = "pending" | "running" | "success" | "error" | "warning";

/** Inputs for a single tool status row. */
export interface HeaderSpec {
	/** Tool display name, rendered as the accent title (e.g. `Issues`). */
	tool: string;
	icon?: HeaderIcon;
	/** Spinner frame index; animates the `running` icon. */
	spinnerFrame?: number;
	/** Short subject after the tool name, rendered muted (`Tool: title`). */
	title?: string;
	badges?: Badge[];
	/** Dim facts joined by the theme dot separator. */
	meta?: string[];
}

/** Inputs for a framed tool card. */
export interface CardSpec {
	header: HeaderSpec;
	/** Pre-styled body rows; split on newlines, tab/control-sanitized, truncated to width. */
	body?: string[];
	/** Short facts drawn into the bottom border (wrapped above it when too wide). */
	footer?: string;
}

/** Render options the host passes to `renderCall` / `renderResult`. */
export interface RenderOptions {
	expanded: boolean;
	isPartial: boolean;
	spinnerFrame?: number;
}

// ── Sanitization ────────────────────────────────────────────────────────────

/**
 * Display-safe text: strips ANSI escapes and control characters (keeping
 * newlines) and expands tabs, so raw model or file text can never move the
 * cursor or misalign a frame.
 */
export function sanitize(text: string): string {
	return replaceTabs(sanitizeText(text));
}

/** {@link sanitize} plus newline flattening, for single-row labels. */
export function inline(text: string): string {
	return sanitize(text)
		.replace(/\s*\n\s*/g, " ")
		.trim();
}

/** Home directory shortened to `~`, sanitized for display. */
export function pathLabel(path: string): string {
	return inline(shortenPath(path));
}

/**
 * Escape sequences that are not SGR styling: string sequences (OSC, DCS, SOS,
 * PM, APC) up to their terminator or the end of the row, CSI sequences with a
 * final byte other than `m` (or cut short), and two-byte escapes. Left in a
 * row they could move the cursor, retitle the window or swallow what follows.
 */
const NON_SGR_ESCAPES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the pattern matches terminal escape sequences
	/\u001b(?:[\]PX^_][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\[[0-?]*[ -/]*(?:[@-ln-~]|$)|(?!\[)[ -~]?)/g;

/**
 * Sanitize an already-styled row: keep SGR styling, expand tabs and drop every
 * other escape sequence and stray control byte (C0 except ESC/LF, DEL, C1) so
 * nothing but printable text and the caller's own color codes reaches the
 * terminal.
 */
function cleanStyled(line: string): string {
	const tabbed = replaceTabs(line);
	const plain = tabbed.includes("\u001b") ? tabbed.replace(NON_SGR_ESCAPES, "") : tabbed;
	let clean: string | undefined;
	for (let i = 0; i < plain.length; i++) {
		const code = plain.charCodeAt(i);
		if (code === 10 || code === 27 || (code >= 32 && (code < 127 || code > 159))) {
			if (clean !== undefined) clean += plain[i];
			continue;
		}
		clean ??= plain.slice(0, i);
	}
	return clean ?? plain;
}

/** Split styled rows on newlines and clean each one. */
function styledRows(lines: readonly string[]): string[] {
	const rows: string[] = [];
	for (const line of lines) {
		for (const row of line.split(/\r?\n/)) rows.push(cleanStyled(row));
	}
	return rows;
}

// ── Tones and badges ────────────────────────────────────────────────────────

function normalizeKey(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, "-");
}

/** Bracketed, tone-colored label in the theme's bracket glyphs. */
export function badge(theme: Theme, b: Badge): string {
	const left = theme.symbols.symbol("format.bracketLeft");
	const right = theme.symbols.symbol("format.bracketRight");
	return theme.fg(b.tone, `${left}${inline(b.text)}${right}`);
}

/** critical/high → error, medium → warning, low → muted, info → dim; unknown → muted. */
export function severityTone(severity: string): Tone {
	switch (normalizeKey(severity)) {
		case "critical":
		case "high":
		case "p0":
		case "p1":
			return "error";
		case "medium":
		case "p2":
			return "warning";
		case "info":
			return "dim";
		default:
			return "muted";
	}
}

/**
 * open → accent, in-progress → warning, done/closed/committed → success,
 * failed/error → error, archived/skipped → dim; unknown → muted.
 */
export function statusTone(status: string): Tone {
	switch (normalizeKey(status)) {
		case "open":
		case "new":
		case "pending":
			return "accent";
		case "in-progress":
		case "running":
		case "active":
			return "warning";
		case "done":
		case "closed":
		case "committed":
		case "completed":
		case "resolved":
		case "success":
			return "success";
		case "failed":
		case "error":
			return "error";
		case "archived":
		case "skipped":
			return "dim";
		default:
			return "muted";
	}
}

// ── Headers ─────────────────────────────────────────────────────────────────

/** The header's status glyph in its color; a `running` icon with a frame index is that spinner frame. */
function statusGlyph(theme: Theme, icon: HeaderIcon, spinnerFrame: number | undefined): string {
	const symbol = (key: string, color: string): string => theme.fg(color, theme.symbols.symbol(key));
	switch (icon) {
		case "success":
			return symbol("status.success", "success");
		case "error":
			return symbol("status.error", "error");
		case "warning":
			return symbol("status.warning", "warning");
		case "pending":
			return symbol("status.pending", "muted");
		case "running": {
			const frames = theme.symbols.spinnerFrames;
			if (spinnerFrame !== undefined && frames.length > 0) return frames[spinnerFrame % frames.length]!;
			return symbol("status.running", "accent");
		}
	}
}

/**
 * One status row in the built-in look: `<icon> Tool: title [badge] meta·meta`.
 * The row is not truncated (callers embed it in frames that clip their label);
 * use {@link headerLine} for a standalone, width-safe row.
 */
export function toolHeader(theme: Theme, spec: HeaderSpec): string {
	const title = spec.title === undefined ? "" : inline(spec.title);
	const tool = theme.fg("accent", inline(spec.tool));
	let line = spec.icon ? `${statusGlyph(theme, spec.icon, spec.spinnerFrame)} ${tool}` : tool;
	if (title) line += `: ${theme.fg("muted", title)}`;
	for (const b of spec.badges ?? []) {
		if (inline(b.text)) line += ` ${badge(theme, b)}`;
	}
	const meta = (spec.meta ?? []).map(inline).filter(value => value.length > 0);
	if (meta.length > 0) line += ` ${theme.fg("dim", meta.join(theme.symbols.symbol("sep.dot")))}`;
	return line;
}

/** Rows drawn at a width, recomputed only when the width changes. */
function widthRows(draw: (width: number) => string[]): ExtensionRows {
	let memoWidth = -1;
	let memoRows: string[] = [];
	return {
		render(width: number): readonly string[] {
			if (width !== memoWidth) {
				memoWidth = width;
				memoRows = draw(width);
			}
			return memoRows;
		},
	};
}

/** Pre-styled rows, each cleaned and truncated to the render width. */
function truncatedRows(rows: readonly string[]): ExtensionRows {
	const clean = styledRows(rows);
	return widthRows(width => {
		const max = Math.max(1, width);
		return clean.map(row => truncate(row, max));
	});
}

/** Header row as a standalone rows object (typical `renderCall` output), truncated to width. */
export function headerLine(theme: Theme, spec: HeaderSpec): ExtensionRows {
	return truncatedRows([toolHeader(theme, spec)]);
}

/** Pre-styled rows as an unframed rows object (inline results), truncated to width. */
export function lines(rows: readonly string[]): ExtensionRows {
	return truncatedRows(rows);
}

// ── Cards ───────────────────────────────────────────────────────────────────

/** Rule glyphs before a label in a frame edge. */
const EDGE_LEAD = 3;

/** Border color of a card: error/warning keep theirs, live cards are accent, settled ones muted. */
function borderFor(icon: HeaderIcon | undefined): Tone | "borderMuted" {
	switch (icon) {
		case "error":
			return "error";
		case "warning":
			return "warning";
		case "pending":
		case "running":
			return "accent";
		default:
			return "borderMuted";
	}
}

/** An edge row: `left───` + ` label ` (cut to fit) + rule fill + `right`. */
function edgeRow(theme: Theme, width: number, left: string, right: string, label: string | undefined, border: string) {
	const rule = theme.symbols.box.horizontal;
	const lead = `${left}${rule.repeat(EDGE_LEAD)}`;
	const room = Math.max(0, width - visibleWidth(lead) - visibleWidth(right));
	const text = label ? truncate(` ${label} `, room) : "";
	const fill = Math.max(0, room - visibleWidth(text));
	return `${theme.fg(border, lead)}${text}${theme.fg(border, `${rule.repeat(fill)}${right}`)}`;
}

/** The resolved theme's background that resumes after a row's own resets. */
function hasBgFill(theme: Theme): theme is Theme & { bgFill(color: string, text: string): string } {
	return "bgFill" in theme && typeof theme.bgFill === "function";
}

/** A row padded to `width`, on the `bg` background when given (kept across the row's own resets). */
function fillRow(theme: Theme, bg: string | undefined, row: string, width: number): string {
	const padded = padTo(row, width);
	if (!bg) return padded;
	return hasBgFill(theme) ? theme.bgFill(bg, padded) : theme.bg(bg, padded);
}

/**
 * Framed card matching built-in tool cards: the header rides the top border,
 * body rows are cleaned and truncated to the frame's inner width at render
 * time, the footer rides the bottom border (wrapped above it when it does not
 * fit). Error cards are tinted with the theme's tool error background.
 */
export function toolCard(theme: Theme, spec: CardSpec): ExtensionRows {
	const header = toolHeader(theme, spec.header);
	const body = styledRows(spec.body ?? []);
	const footer = spec.footer === undefined ? "" : inline(spec.footer);
	const foot = footer ? theme.fg("dim", footer) : undefined;
	const icon = spec.header.icon;
	const border = borderFor(icon);
	const bg = icon === "error" ? "toolErrorBg" : undefined;
	return widthRows(width => {
		const box = theme.symbols.box;
		const inner = Math.max(1, width - 4);
		const side = theme.fg(border, box.vertical);
		const content = (row: string): string => `${side} ${padTo(row, inner)} ${side}`;
		const rows = [edgeRow(theme, width, box.topLeft, box.topRight, header, border)];
		for (const row of body) rows.push(content(truncate(row, inner).trimEnd()));
		const footFits =
			foot === undefined ||
			visibleWidth(` ${foot} `) <=
				width -
					visibleWidth(`${box.bottomLeft}${box.horizontal.repeat(EDGE_LEAD)}`) -
					visibleWidth(box.bottomRight);
		if (foot !== undefined && !footFits) for (const row of wrap(foot, inner)) rows.push(content(row));
		rows.push(edgeRow(theme, width, box.bottomLeft, box.bottomRight, footFits ? foot : undefined, border));
		return rows.map(row => fillRow(theme, bg, truncate(row, Math.max(1, width), ""), Math.max(1, width)));
	});
}

/** Framed error card: error icon header plus the sanitized message in the theme error color. */
export function errorCard(theme: Theme, tool: string, message: string): ExtensionRows {
	const text = sanitize(message)
		.replace(/^\s*Error:\s*/, "")
		.trimEnd();
	const all = (text || "Unknown error").split("\n");
	const max = PREVIEW_LIMITS.EXPANDED_LINES;
	const shown = all.length > max ? all.slice(0, max - 1) : all;
	const body = shown.map(line => `  ${theme.fg("error", line)}`);
	const hidden = all.length - shown.length;
	if (hidden > 0) body.push(`  ${theme.fg("dim", `… ${hidden} more ${pluralize("line", hidden)}`)}`);
	return toolCard(theme, { header: { tool, icon: "error" }, body });
}

// ── Lists and rows ──────────────────────────────────────────────────────────

/**
 * Tree-branched rows in the built-in list look. Collapsed, only the first
 * `limit` items render (default {@link PREVIEW_LIMITS.COLLAPSED_ITEMS}) and a
 * dim `… N more <noun>s` footer counts the rest; expanded renders all items.
 * Multi-line item renders continue under the branch with the vertical glyph.
 * Rows carry no width of their own: compose them into {@link toolCard} (which
 * truncates to the frame's inner width) or {@link lines}.
 */
export function collapsedList<T>(
	items: readonly T[],
	render: (item: T) => string,
	opts: { expanded: boolean; limit?: number; noun: string; theme: Theme },
): string[] {
	const { theme } = opts;
	const tree = (key: "branch" | "last" | "vertical"): string => theme.symbols.symbol(`tree.${key}`);
	const limit = Math.max(1, Math.floor(opts.limit ?? PREVIEW_LIMITS.COLLAPSED_ITEMS));
	const shown = opts.expanded ? items.length : Math.min(limit, items.length);
	const hidden = items.length - shown;
	const out: string[] = [];
	for (let i = 0; i < shown; i++) {
		const isLast = i === shown - 1 && hidden === 0;
		const branch = theme.fg("dim", tree(isLast ? "last" : "branch"));
		const cont = isLast ? "   " : `${theme.fg("dim", tree("vertical"))}  `;
		const rows = styledRows([render(items[i]!)]);
		out.push(`${branch} ${rows[0] ?? ""}`);
		for (let r = 1; r < rows.length; r++) out.push(`${cont}${rows[r]}`);
	}
	if (hidden > 0) out.push(`${theme.fg("dim", tree("last"))} ${theme.fg("dim", formatMoreItems(hidden, opts.noun))}`);
	return out;
}

/**
 * `key  value` rows with dim keys padded to a shared column. Values may carry
 * the caller's own theme styling; pass raw external text through
 * {@link sanitize} first.
 */
export function keyValueRows(theme: Theme, rows: ReadonlyArray<readonly [string, string]>): string[] {
	const keys = rows.map(([key]) => inline(key));
	const width = keys.reduce((max, key) => Math.max(max, Bun.stringWidth(key)), 0);
	return rows.map(([, value], i) => {
		const key = keys[i]!;
		const pad = " ".repeat(width - Bun.stringWidth(key));
		return `${theme.fg("dim", `${key}${pad}`)}  ${cleanStyled(value.replace(/\s*\r?\n\s*/g, " "))}`;
	});
}
