/**
 * TUI rendering for the `issues` tool and its subprocess (reviewer) events.
 *
 * Everything renders from `details` — the tool result the host already carries —
 * never from the model-facing text, so the card cannot drift from the store.
 * Collapsed views stay one or two rows; `options.expanded` adds body previews,
 * locations, and the full listing.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type Badge,
	badge,
	collapsedList,
	type ExtensionRows,
	errorCard,
	headerLine,
	inline,
	keyValueRows,
	lines,
	severityTone,
	statusTone,
	type Theme,
	type Tone,
	toolCard,
	toolHeader,
} from "@this-is-my-omp/render";
import type { NeedsDetails, RepliesDetails } from "./replies";
import type { IssueSeverity, IssueStage, IssueStatus, IssueSummary } from "./store";
import type { IssueFilters, IssuesToolDetails, IssuesToolParams } from "./tool";

const TOOL_LABEL = "Issues";

/** Collapsed listings stop here; the footer counts the rest. */
const LIST_PREVIEW_LIMIT = 8;

const SEVERITY_RANK: Record<IssueSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function opOf(args: unknown): IssuesToolParams["op"] | undefined {
	if (!isRecord(args)) return undefined;
	const op = args.op;
	return op === "add" || op === "archive" || op === "unarchive" || op === "stage" || op === "list" ? op : undefined;
}

function severityBadge(theme: Theme, severity: IssueSeverity | undefined): string | undefined {
	if (severity === undefined) return undefined;
	return badge(theme, { text: severity, tone: severityTone(severity) });
}

function statusBadge(theme: Theme, status: IssueStatus | undefined): string | undefined {
	if (status === undefined) return undefined;
	return badge(theme, { text: status, tone: statusTone(status) });
}

/** Board stages keep the board's own colors: needs-you red, running green, deferred dim. */
const STAGE_TONE: Record<IssueStage | "none", Tone> = {
	"needs-you": "error",
	"up-next": "accent",
	running: "success",
	"awaiting-deploy": "warning",
	deferred: "dim",
	none: "dim",
};

function stageBadge(theme: Theme, stage: IssueStage | "none" | undefined): string | undefined {
	if (stage === undefined) return undefined;
	return badge(theme, { text: stage, tone: STAGE_TONE[stage] });
}

/** `open → fixed`: the state the file left, then the state it landed in. */
function transitionRow(theme: Theme, details: IssuesToolDetails): string {
	const next = statusBadge(theme, details.status ?? (details.archived ? "fixed" : "open")) ?? "";
	if (details.previousStatus === undefined) return next;
	const arrow = theme.fg("dim", theme.symbols.symbol("key.right"));
	return `${statusBadge(theme, details.previousStatus)} ${arrow} ${next}`;
}

/** One listing row: severity, id, title, status, category, URL. */
function listingRow(theme: Theme, summary: IssueSummary): string {
	const severity = severityBadge(theme, summary.severity);
	const status = statusBadge(theme, summary.status);
	const scope = `${summary.category}${summary.archived ? " · archived" : ""}`;
	return [
		severity ?? theme.fg("dim", "[–]"),
		theme.fg("accent", `#${summary.id}`),
		inline(summary.title),
		status ?? "",
		theme.fg("dim", `${scope} · issues://${summary.filename}`),
	]
		.filter(part => part.length > 0)
		.join(" ");
}

/** Severity first (critical → low, unlabelled last), then newest issue first. */
function sortForDisplay(summaries: readonly IssueSummary[]): IssueSummary[] {
	const rank = (summary: IssueSummary): number => (summary.severity ? SEVERITY_RANK[summary.severity] : 4);
	return [...summaries].sort((a, b) => rank(a) - rank(b) || b.id - a.id);
}

function filterMeta(filters: IssueFilters): string[] {
	const meta: string[] = [];
	if (filters.category) meta.push(`category=${filters.category}`);
	if (filters.archived === true) meta.push("archived");
	else if (filters.archived === false) meta.push("active");
	if (filters.severity) meta.push(`severity=${filters.severity}`);
	if (filters.status) meta.push(`status=${filters.status}`);
	if (filters.stage) meta.push(`stage=${filters.stage}`);
	if (filters.query) meta.push(`q=${filters.query}`);
	if (filters.limit !== undefined) meta.push(`limit=${filters.limit}`);
	return meta;
}

/** Call row: operation badge, the subject the op names, then its filters. */
export function renderIssuesCall(args: unknown, options: ToolRenderResultOptions, theme: Theme): ExtensionRows {
	const op = opOf(args);
	const record = isRecord(args) ? args : {};
	let title = "";
	if (op === "add" && typeof record.title === "string" && record.title.trim().length > 0) {
		title = inline(record.title);
	} else if ((op === "archive" || op === "unarchive") && typeof record.id === "number") {
		title = `#${record.id}`;
	} else if (op === "stage" && typeof record.id === "number") {
		const next = typeof record.stage === "string" ? record.stage : "?";
		title = `#${record.id} ${theme.symbols.symbol("key.right")} ${next}`;
	} else if (op === "list") {
		title = filterMeta({
			category: typeof record.category === "string" ? record.category : undefined,
			archived: typeof record.archived === "boolean" ? record.archived : undefined,
			severity: typeof record.severity === "string" ? (record.severity as IssueSeverity) : undefined,
			status: typeof record.status === "string" ? (record.status as IssueStatus) : undefined,
			stage: typeof record.stage === "string" ? (record.stage as IssueStage | "none") : undefined,
			query: typeof record.query === "string" ? record.query : undefined,
		}).join(" ");
	}
	return headerLine(theme, {
		tool: TOOL_LABEL,
		icon: options.isPartial ? "running" : "pending",
		spinnerFrame: options.spinnerFrame,
		title,
		badges: op ? [{ text: op, tone: "accent" }] : [],
	});
}

/** `add` result: the new issue as a card — id, badges, category, location, URL. */
function addCard(theme: Theme, details: IssuesToolDetails, expanded: boolean): ExtensionRows {
	const badges: Badge[] = [];
	if (details.severity) badges.push({ text: details.severity, tone: severityTone(details.severity) });
	if (details.status) badges.push({ text: details.status, tone: statusTone(details.status) });
	if (details.stage) badges.push({ text: details.stage, tone: STAGE_TONE[details.stage] });
	const rows: Array<readonly [string, string]> = [];
	if (details.needs) rows.push(["needs", details.needs]);
	if (details.category) rows.push(["category", details.category]);
	if (details.location) rows.push(["location", details.location]);
	if (details.confidence !== undefined) rows.push(["confidence", details.confidence.toFixed(2)]);
	const body: string[] = [];
	if (expanded && details.bodyPreview) body.push(theme.fg("dim", inline(details.bodyPreview)));
	if (expanded && rows.length > 0) body.push(...keyValueRows(theme, rows));
	if (!expanded) {
		const head = rows.slice(0, 2).map(([key, value]) => `${theme.fg("dim", key)} ${inline(value)}`);
		if (head.length > 0) body.push(head.join(theme.fg("dim", theme.symbols.symbol("sep.dot"))));
	}
	return toolCard(theme, {
		header: {
			tool: TOOL_LABEL,
			icon: "success",
			title: `#${details.id ?? "?"} ${inline(details.title ?? "(untitled)")}`,
			badges,
		},
		body,
		footer: details.url ?? (details.filename ? `issues://${details.filename}` : undefined),
	});
}

/** `archive`/`unarchive` result: where the issue was and where it is now. */
function moveCard(theme: Theme, details: IssuesToolDetails, expanded: boolean): ExtensionRows {
	const rows: Array<readonly [string, string]> = [];
	if (details.category) rows.push(["category", details.category]);
	if (details.location) rows.push(["location", details.location]);
	const body = [transitionRow(theme, details)];
	if (expanded && rows.length > 0) body.push(...keyValueRows(theme, rows));
	return toolCard(theme, {
		header: {
			tool: TOOL_LABEL,
			icon: details.unchanged === true ? "warning" : "success",
			title: `#${details.id ?? "?"} ${inline(details.title ?? "(untitled)")}`,
			badges: details.archived === true ? [{ text: "archived", tone: "dim" }] : [],
		},
		body,
		footer: details.url ?? (details.filename ? `issues://${details.filename}` : undefined),
	});
}

/** `stage` result: the board column the issue left, then the one it landed in. */
function stageCard(theme: Theme, details: IssuesToolDetails, expanded: boolean): ExtensionRows {
	const next = details.stage;
	const body: string[] = [];
	if (details.previousStage !== undefined) {
		const arrow = theme.fg("dim", theme.symbols.symbol("key.right"));
		body.push(`${stageBadge(theme, details.previousStage)} ${arrow} ${stageBadge(theme, next ?? "none")}`);
	}
	// The `needs` text is the point of a hand-off, so it rides collapsed too.
	if (details.needs) body.push(...keyValueRows(theme, [["needs", details.needs]]));
	if (expanded && details.category) body.push(...keyValueRows(theme, [["category", details.category]]));
	return toolCard(theme, {
		header: {
			tool: TOOL_LABEL,
			icon: details.unchanged === true ? "warning" : "success",
			title: `#${details.id ?? "?"} ${inline(details.title ?? "(untitled)")}`,
			badges: next === undefined ? [{ text: "no stage", tone: "dim" }] : [{ text: next, tone: STAGE_TONE[next] }],
		},
		body,
		footer: details.url ?? (details.filename ? `issues://${details.filename}` : undefined),
	});
}

/** `list` result: severity-sorted rows, collapsed with a counted footer. */
function listView(theme: Theme, details: IssuesToolDetails, expanded: boolean): ExtensionRows {
	const summaries = sortForDisplay(details.listing ?? []);
	const header = toolHeader(theme, {
		tool: TOOL_LABEL,
		icon: "success",
		title: `${summaries.length} ${summaries.length === 1 ? "issue" : "issues"}`,
		meta: filterMeta(details.filters ?? {}),
	});
	if (summaries.length === 0) return lines([header, `  ${theme.fg("dim", "no matching issues")}`]);
	return lines([
		header,
		...collapsedList(summaries, summary => listingRow(theme, summary), {
			expanded,
			limit: LIST_PREVIEW_LIMIT,
			noun: "issue",
			theme,
		}),
	]);
}

export function renderIssuesResult(
	result: AgentToolResult<IssuesToolDetails>,
	options: ToolRenderResultOptions,
	theme: Theme,
	_args?: unknown,
): ExtensionRows {
	const details = result.details;
	if (result.isError === true || details === undefined || details.error !== undefined) {
		const text = result.content.find(part => part.type === "text");
		const message = details?.error ?? (text?.type === "text" ? text.text : "issues failed");
		return errorCard(theme, TOOL_LABEL, message);
	}
	switch (details.op) {
		case "list":
			return listView(theme, details, options.expanded);
		case "archive":
		case "unarchive":
			return moveCard(theme, details, options.expanded);
		case "stage":
			return stageCard(theme, details, options.expanded);
		default:
			return addCard(theme, details, options.expanded);
	}
}

/**
 * `registerMessageRenderer` callback for {@link REPLIES_MESSAGE_TYPE}: the
 * reminder that delivered queued board replies on this prompt.
 *
 * Collapsed, one compact row per issue keeps the prompt header small; expanded
 * returns `undefined` so the frame falls back to the reminder text itself, which
 * is where the verbatim reply bodies are.
 */
export function renderRepliesMessage(
	message: { details?: unknown },
	options: { expanded: boolean },
	theme: Theme,
): ExtensionRows | undefined {
	const details = message.details as RepliesDetails | undefined;
	if (details === undefined) return undefined;
	// A prompt that also listed the issues waiting on the user carries both, so
	// the card shows them under the replies.
	const waiting = details.waiting ?? [];
	if (details.replies.length === 0 && waiting.length === 0) return undefined;
	if (options.expanded) return undefined;
	const count = details.replies.length;
	return toolCard(theme, {
		header: {
			tool: "Issue replies",
			icon: "success",
			title: count === 0 ? `${waiting.length} waiting on you` : `${count} ${count === 1 ? "issue" : "issues"}`,
		},
		body: [
			...collapsedList(details.replies, reply => `${theme.fg("accent", reply.url)} ${inline(reply.title)}`, {
				expanded: false,
				noun: "issue",
				theme,
			}),
			...collapsedList(
				waiting,
				issue => `${theme.fg("warning", issue.url)} ${inline(issue.title)} ${theme.fg("dim", inline(issue.needs))}`,
				{ expanded: false, noun: "issue", theme },
			),
		],
	});
}

/**
 * `registerMessageRenderer` callback for {@link NEEDS_MESSAGE_TYPE}: the
 * reminder that lists the issues this session holds that wait on the user.
 *
 * Collapsed, one row per issue — its URL, title and what it needs — keeps the
 * prompt header small; expanded returns `undefined` so the frame falls back to
 * the reminder text itself.
 */
export function renderNeedsMessage(
	message: { details?: unknown },
	options: { expanded: boolean },
	theme: Theme,
): ExtensionRows | undefined {
	const details = message.details as NeedsDetails | undefined;
	if (details === undefined || details.issues.length === 0) return undefined;
	if (options.expanded) return undefined;
	const count = details.issues.length;
	return toolCard(theme, {
		header: {
			tool: "Waiting on you",
			icon: "warning",
			title: `${count} ${count === 1 ? "issue" : "issues"}`,
		},
		body: collapsedList(
			details.issues,
			issue => `${theme.fg("accent", issue.url)} ${inline(issue.title)} ${theme.fg("dim", inline(issue.needs))}`,
			{ expanded: false, noun: "issue", theme },
		),
	});
}

/** One styled run of a task-card text: `s` is a theme color token. */
interface Span {
	t: string;
	s?: string;
}

/** `parts` joined by single spaces. */
function joinSpans(parts: readonly (Span | undefined)[]): Span[] {
	const out: Span[] = [];
	for (const part of parts) {
		if (part === undefined || part.t.length === 0) continue;
		if (out.length > 0) out.push({ t: " " });
		out.push(part);
	}
	return out;
}

function badgeSpan(theme: Theme, text: string, tone: Tone): Span {
	const left = theme.symbols.symbol("format.bracketLeft");
	const right = theme.symbols.symbol("format.bracketRight");
	return { t: `${left}${inline(text)}${right}`, s: tone };
}

/** One listing row of a subagent's filed issue: {@link listingRow} as styled spans. */
function listingSpans(theme: Theme, summary: IssueSummary): Span[] {
	const scope = `${summary.category}${summary.archived ? " · archived" : ""}`;
	return joinSpans([
		summary.severity ? badgeSpan(theme, summary.severity, severityTone(summary.severity)) : { t: "[–]", s: "dim" },
		{ t: `#${summary.id}`, s: "accent" },
		{ t: inline(summary.title) },
		summary.status ? badgeSpan(theme, summary.status, statusTone(summary.status)) : undefined,
		{ t: `${scope} · issues://${summary.filename}`, s: "dim" },
	]);
}

/**
 * Inline row for an `issues add` event streamed by a subagent.
 *
 * The parent task card draws subprocess output as styled spans, so these two
 * renderers return spans rather than kit rows.
 */
export function renderFiledIssueInline(data: IssuesToolDetails, theme: Theme): Span[] {
	const url = data.url ?? `issues://${data.filename ?? "?"}`;
	return joinSpans([
		{ t: theme.symbols.symbol("status.success"), s: "success" },
		data.severity ? badgeSpan(theme, data.severity, severityTone(data.severity)) : undefined,
		{ t: `#${data.id ?? "?"}`, s: "accent" },
		{ t: inline(data.title ?? "(untitled)") },
		{ t: url, s: "dim" },
	]);
}

/** Accumulated filed issues under a finished task card. */
export function renderFiledIssuesFinal(
	additions: readonly IssuesToolDetails[],
	theme: Theme,
	expanded: boolean,
): Span[] {
	if (additions.length === 0) return [];
	const summaries = sortForDisplay(
		additions.map(
			(data): IssueSummary => ({
				id: data.id ?? 0,
				category: data.category ?? "",
				title: data.title ?? "(untitled)",
				severity: data.severity,
				status: data.status,
				archived: data.archived === true,
				filename: data.filename ?? "",
			}),
		),
	);
	const limit = 5;
	const shown = expanded ? summaries.length : Math.min(limit, summaries.length);
	const hidden = summaries.length - shown;
	const tree = (key: "branch" | "last"): Span => ({ t: theme.symbols.symbol(`tree.${key}`), s: "dim" });
	const out: Span[] = [
		{ t: theme.symbols.symbol("status.success"), s: "success" },
		{ t: " " },
		{ t: "Filed issues", s: "accent" },
		{ t: ": " },
		{ t: `${additions.length} ${additions.length === 1 ? "issue" : "issues"}`, s: "muted" },
	];
	for (let i = 0; i < shown; i++) {
		out.push({ t: "\n" }, tree(i === shown - 1 && hidden === 0 ? "last" : "branch"), { t: " " });
		out.push(...listingSpans(theme, summaries[i]!));
	}
	if (hidden > 0) {
		out.push(
			{ t: "\n" },
			tree("last"),
			{ t: " " },
			{ t: `… ${hidden} more ${hidden === 1 ? "issue" : "issues"}`, s: "dim" },
		);
	}
	return out;
}
