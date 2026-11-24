/**
 * The board: a list of one checkout's `.omp/issues`, ordered by `updated`.
 *
 * Issues come in four groups — Finished (archived and not yet looked at),
 * Active (everything else not archived), Awaiting deploy (`stage: awaiting-deploy`)
 * and Done (archived and seen), each newest `updated` first — one row per
 * issue. Keys — list: `j`/`k` and arrows move,
 * page keys and `g`/`G` jump, `enter` opens the detail view, `r` queues a reply
 * for the next agent prompt, `e` edits the issue file in nvim, `/` filters, `a`
 * toggles the Done window, `1`-`7` set the state, `q`/`ctrl+c` quits. Detail:
 * arrows/`jk`/page keys scroll, `esc` back, `r` reply, `e` edit.
 *
 * The board is one fullscreen pi-tui app: a column of three `canvas` nodes'
 * worth of rows (header and body, the status row, the hint rows) plus the one
 * `input` node the filter, reply and closing-remarks prompts share, which sits
 * in the status row while a prompt is open. Every state change bumps one
 * signal the canvases read, so they repaint.
 */

import * as fs from "node:fs";
import { type FullscreenScreen, runStandalone } from "@oh-my-pi/pi-coding-agent/ui/apps/fullscreen";
import { formatKeyHint, formatKeyHints } from "@oh-my-pi/pi-coding-agent/ui/keys/hints";
import { openEditorOnPath } from "@oh-my-pi/pi-coding-agent/utils/external-editor";
import { type JSXNode, type KeyEvent, signal, type TextEdit, type UiNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { padTo, spaces, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ForegroundKey } from "@oh-my-pi/pi-tui/theme/schema";
import type { ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { inline, keyValueRows, pathLabel, sanitize, severityTone, statusTone, type Tone } from "@this-is-my-omp/render";
import { inboxDir, loadSeen, type PendingReply } from "omp-issues/src/inbox";
import { type IssueRecord, listIssueRecords } from "omp-issues/src/store";
import { markIssueSeen, moveIssueTo, replyToBoardIssue } from "./actions";
import {
	BOARD_STATES,
	type BoardInbox,
	type BoardStateId,
	buildList,
	categoryTone,
	claimedBy,
	DONE_STATUSES,
	type DoneStatus,
	EMPTY_INBOX,
	EMPTY_SEEN,
	GLYPHS,
	groupTone,
	isUnseen,
	LIST_GROUPS,
	type ListGroupId,
	type ListGroupView,
	loadInbox,
	loadReportBaseUrl,
	pendingReplies,
	relativeAge,
	reportUrl,
	reportValue,
	type SeenState,
	shortSession,
	stateGlyph,
	stateIdTone,
	stateLabel,
	stateOf,
	stateTone,
} from "./model";
import { ScrollRows } from "./scroll";
import { type IssuesWatcher, watchIssues } from "./watch";

/** Width of the id column; wide enough for `#9999`. */
const ID_WIDTH = 5;
/** Width of the state chip column; wide enough for a glyph, a space and `Finished · wontfix`. */
const CHIP_WIDTH = 20;
/** Width of the severity column; wide enough for `critical`. */
const SEVERITY_WIDTH = 8;
/** Title space a row needs before its category, then its age, is dropped. */
const MIN_TITLE_WIDTH = 18;
/** Header lines: identity + per-group counts. */
const HEADER_ROWS = 2;
/** Detail value column: widest key (`category`, `severity`) + gap + the row's leading space. */
const DETAIL_VALUE_INDENT = 11;
/** How often the board re-reads so claims of sessions that went away drop off. */
const LIVENESS_RELOAD_MS = 30_000;

/** Where the board was started: the checkout root that holds `.omp/issues`. */
export interface BoardOptions {
	root: string;
	/** Issue to select and open on start (`--issue`, or a herdr link click). */
	focusIssue?: number;
}

/** One selectable row: the issue and the group it is listed under. */
interface ListEntry {
	record: IssueRecord;
	group: ListGroupId;
}

/** The text prompt that is open: the list filter, a reply to an issue, or the remarks that close one. */
type InputMode =
	| { kind: "filter" }
	| { kind: "reply"; id: number }
	| { kind: "remarks"; id: number; status: DoneStatus };

/** Prompt spans of an input, as the field draws them before its text. */
function promptSpans(mode: InputMode): { t: string; s?: string }[] {
	if (mode.kind === "filter") return [{ t: "/", s: "accent" }, { t: " " }];
	const label = mode.kind === "reply" ? "reply" : "closing remarks";
	return [{ t: `#${mode.id}`, s: "accent" }, { t: " " }, { t: label, s: "muted" }, { t: " " }];
}

function placeholderOf(mode: InputMode): string {
	if (mode.kind === "filter") return "filter title, category, body";
	return mode.kind === "reply" ? "answer for the next agent prompt" : "what was done, or why it's closed";
}

/** Single printable character of a key, if it is one. */
function printableChar(key: KeyEvent): string | undefined {
	if (key.text === undefined || /\p{Cc}/u.test(key.text) || /(?:^|\+)(?:ctrl|alt|super)\+/.test(key.id)) {
		return undefined;
	}
	const chars = [...key.text];
	return chars.length === 1 ? chars[0] : undefined;
}

/** `rows` cut or padded with blank rows to exactly `count`. */
function fit(rows: string[], count: number): string[] {
	while (rows.length < count) rows.push("");
	return rows.slice(0, count);
}

/** Severity as a row shows it: critical stands out from high, unset is a dash. */
function paintSeverity(theme: ResolvedTheme, severity: string | undefined): string {
	if (!severity) return theme.fg("dim", "—");
	const tone = severityTone(severity);
	return theme.fg(tone, severity === "critical" ? theme.style("strong", severity) : severity);
}

/**
 * Run the board until the user quits. The terminal is the shell's: it is
 * restored once the app is done.
 */
export async function runBoard(options: BoardOptions): Promise<void> {
	const board = new Board(options);
	try {
		await board.init();
		await runStandalone({}, screen => ({ view: () => board.view(screen), done: board.run() }));
	} finally {
		board.dispose();
	}
}

/** Fullscreen issue list: state, input, and both views. */
export class Board {
	readonly #root: string;
	readonly #issuesRoot: string;
	readonly #repoName: string;
	readonly #focusIssueId: number | undefined;
	readonly #done = Promise.withResolvers<void>();
	readonly #listScroll = new ScrollRows();
	readonly #detailScroll = new ScrollRows();
	/** Bumped by every state change; the canvases read it, so each change repaints them. */
	readonly #revision = signal(0);
	/** The text under the open prompt, and its caret as a UTF-16 index. */
	readonly #line = signal({ text: "", cursor: 0 });
	/** The open text prompt, if any; its input node takes the keyboard focus while it is. */
	readonly #input = signal<InputMode | undefined>(undefined);
	#screen: FullscreenScreen | undefined;
	/** The column holding the whole view: the node with keyboard focus while no prompt is open. */
	#viewNode: UiNode | undefined;
	#inputNode: UiNode | undefined;
	#records: IssueRecord[] = [];
	/** Machine-local replies and claims, reloaded with the records. */
	#inbox: BoardInbox = EMPTY_INBOX;
	/** What the user has already looked at, reloaded with the records. */
	#seen: SeenState = EMPTY_SEEN;
	/** Base url of the report site, if the user configured one. */
	#reportBase: string | undefined;
	#groups: ListGroupView[] = [];
	/** Every selectable row, in display order. */
	#order: ListEntry[] = [];
	/**
	 * Selected row: an index into {@link #order}, not an issue id. {@link #rebuild}
	 * keeps it on the same issue while other rows move, and on the same index when
	 * the issue under it moves itself.
	 */
	#cursor = 0;
	#view: "list" | "detail" = "list";
	#detailId: number | undefined;
	#markdown: { text: string; width: number; theme: ResolvedTheme; rows: string[] } | undefined;
	#filter = "";
	#showAllDone = false;
	#donePrompt: { id: number } | undefined;
	#status: { text: string; tone: Tone } | undefined;
	#watchers: IssuesWatcher[] = [];
	/**
	 * Re-reads on a clock: a claim goes stale when its session stops heartbeating,
	 * which writes nothing the watchers could see.
	 */
	#livenessTimer: Timer | undefined;
	/** Rows the list body has, for page-sized jumps. */
	#bodyHeight = 1;
	#moving = false;
	#disposed = false;

	constructor(options: BoardOptions) {
		this.#root = options.root;
		this.#issuesRoot = `${options.root}/.omp/issues`;
		this.#repoName = options.root.split("/").filter(Boolean).at(-1) ?? options.root;
		this.#focusIssueId = options.focusIssue;
	}

	/** Load the first snapshot and start watching for agent and inbox writes. */
	async init(): Promise<void> {
		this.#reportBase = await loadReportBaseUrl(this.#root);
		await this.#reload();
		if (this.#focusIssueId !== undefined) this.#revealIssue(this.#focusIssueId);
		const onError = (error: Error): void => this.#setStatus("error", `watch: ${error.message}`);
		this.#watchers.push(watchIssues(this.#issuesRoot, () => void this.#reload(), { onError }));
		// Replies, queue marks and claims live outside the repo; watch them too so
		// an agent taking a reply shows up without a keypress. Watching needs the
		// directory to exist.
		const inbox = inboxDir(this.#root);
		try {
			fs.mkdirSync(inbox, { recursive: true });
			this.#watchers.push(watchIssues(inbox, () => void this.#reload(), { onError }));
		} catch (error) {
			this.#setStatus("error", `inbox: ${error instanceof Error ? error.message : String(error)}`);
		}
		this.#livenessTimer = setInterval(() => void this.#reload(), LIVENESS_RELOAD_MS);
	}

	run(): Promise<void> {
		return this.#done.promise;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const watcher of this.#watchers) watcher.close();
		this.#watchers = [];
		clearInterval(this.#livenessTimer);
		this.#livenessTimer = undefined;
		this.#done.resolve();
	}

	/** The board as nodes, drawn on `screen`: the app view of a fullscreen overlay. */
	view(screen: FullscreenScreen): JSXNode {
		this.#screen = screen;
		return jsx("col", {
			ref: (node: UiNode) => {
				this.#viewNode = node;
			},
			onKey: (key: KeyEvent) => this.#onKey(key),
			children: [
				jsx("canvas", { paint: (width: number) => this.#paintTop(width) }),
				jsx("row", {
					children: [
						jsx("input", {
							ref: (node: UiNode) => {
								this.#inputNode = node;
							},
							hidden: () => this.#input() === undefined,
							grow: () => (this.#input() === undefined ? 0 : 1),
							text: () => this.#line().text,
							cursor: () => this.#line().cursor,
							prompt: () => {
								const mode = this.#input();
								return mode === undefined ? undefined : promptSpans(mode);
							},
							placeholder: () => {
								const mode = this.#input();
								return mode === undefined ? undefined : placeholderOf(mode);
							},
							sendable: false,
							// The terminal draws no placeholder and an inverse blank at the end of the text.
							term: { placeholder: null, caretEnd: "block" },
							onEdit: (edit: TextEdit) => this.#applyEdit(edit),
						}),
						jsx("canvas", { paint: (width: number) => this.#paintStatus(width) }),
					],
				}),
				jsx("canvas", { paint: (width: number) => this.#paintHints(width) }),
			],
		});
	}

	// -- data ------------------------------------------------------------------

	/**
	 * Reload every issue, its inbox state and the seen state, then regroup the
	 * list; {@link #rebuild} decides where the cursor lands.
	 */
	async #reload(): Promise<void> {
		if (this.#disposed) return;
		let records: IssueRecord[];
		let inbox: BoardInbox;
		let seen: SeenState;
		try {
			records = await listIssueRecords(this.#root);
			[inbox, seen] = await Promise.all([loadInbox(this.#root, records), loadSeen(this.#root)]);
		} catch (error) {
			this.#setStatus("error", `reload failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		if (this.#disposed) return;
		this.#records = records;
		this.#inbox = inbox;
		this.#seen = seen;
		this.#rebuild();
		this.#changed();
	}

	/**
	 * Regroup the list and place the cursor.
	 *
	 * The cursor follows the issue it is on when *other* issues move (an agent
	 * edits or archives one, a new issue appears above, the filter or the Done
	 * window changes the rows around it). When the issue under the cursor moves
	 * itself — a state change, a reply, an agent update, or opening a Finished
	 * issue and marking it seen — the cursor stays at its row index instead and
	 * lands on whatever now occupies that slot. A changed group or `updated`
	 * stamp is what tells the two apart.
	 */
	#rebuild(): void {
		const selected = this.#order[this.#cursor];
		const before =
			selected === undefined
				? undefined
				: { id: selected.record.id, group: selected.group, updated: selected.record.frontmatter.updated };
		this.#groups = buildList(this.#records, {
			filter: this.#filter,
			showAllDone: this.#showAllDone,
			seen: this.#seen,
		});
		this.#order = this.#groups.flatMap(view => view.records.map(record => ({ record, group: view.group.id })));
		const after = before === undefined ? undefined : this.#order.find(entry => entry.record.id === before.id);
		const unmoved =
			before !== undefined &&
			after !== undefined &&
			after.group === before.group &&
			after.record.frontmatter.updated === before.updated;
		this.#cursor = unmoved ? this.#order.indexOf(after) : Math.max(0, Math.min(this.#cursor, this.#order.length - 1));
	}

	/**
	 * Swap in a record a store write just returned. Cheaper than a reload and,
	 * unlike one, it cannot race the watcher's own reload of the same change.
	 */
	#replaceRecord(record: IssueRecord): void {
		const index = this.#records.findIndex(candidate => candidate.id === record.id);
		if (index >= 0) this.#records[index] = record;
		else this.#records.push(record);
	}

	/** Note a just-queued reply locally, so its badge shows without a reload. */
	#rememberReply(id: number, reply: PendingReply): void {
		const replies = new Map(this.#inbox.replies);
		replies.set(id, [...(replies.get(id) ?? []), reply]);
		this.#inbox = { replies, claims: this.#inbox.claims };
	}

	#selectedEntry(): ListEntry | undefined {
		return this.#order[this.#cursor];
	}

	/** `--issue`/herdr handoff: show the issue (archived ones need the full window) and open it. */
	#revealIssue(id: number): void {
		const record = this.#records.find(candidate => candidate.id === id);
		if (!record) {
			this.#setStatus("error", `issue #${id} not found`);
			return;
		}
		if (record.archived && !this.#showAllDone) {
			this.#showAllDone = true;
			this.#rebuild();
		}
		const index = this.#order.findIndex(entry => entry.record.id === id);
		if (index < 0) {
			this.#setStatus("error", `issue #${id} not listed`);
			return;
		}
		this.#cursor = index;
		this.#openDetail();
	}

	#detailRecord(): IssueRecord | undefined {
		return this.#detailId === undefined ? undefined : this.#records.find(record => record.id === this.#detailId);
	}

	/** Repaint: every canvas reads this signal. */
	#changed(): void {
		this.#revision.update(count => count + 1);
	}

	#setStatus(tone: Tone, text: string): void {
		this.#status = { text, tone };
		this.#changed();
	}

	// -- actions ---------------------------------------------------------------

	#quit(): void {
		this.#done.resolve();
	}

	#moveSelection(delta: number): void {
		if (this.#order.length === 0) return;
		this.#cursor = Math.max(0, Math.min(this.#order.length - 1, this.#cursor + delta));
		this.#changed();
	}

	#selectEdge(edge: "first" | "last"): void {
		if (this.#order.length === 0) return;
		this.#cursor = edge === "first" ? 0 : this.#order.length - 1;
		this.#changed();
	}

	/** Set the selected issue's state; Done asks for the terminal status first. */
	#moveTo(state: BoardStateId): void {
		const entry = this.#selectedEntry();
		if (!entry || this.#moving) return;
		if (state === "done") {
			this.#donePrompt = { id: entry.record.id };
			this.#changed();
			return;
		}
		if (!entry.record.archived && stateOf(entry.record) === state) return;
		void this.#applyMove(entry.record.id, state);
	}

	async #applyMove(id: number, state: BoardStateId, doneStatus?: DoneStatus, remarks?: string): Promise<void> {
		const record = this.#records.find(candidate => candidate.id === id);
		if (!record || this.#moving) return;
		this.#moving = true;
		try {
			const { message } = await moveIssueTo(this.#root, record, state, doneStatus, remarks);
			this.#status = { text: message, tone: "success" };
			// The issue's group may have changed; the cursor stays at its row.
			await this.#reload();
		} catch (error) {
			this.#setStatus("error", `#${id}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.#moving = false;
			this.#changed();
		}
	}

	#openDetail(): void {
		const entry = this.#selectedEntry();
		if (!entry) return;
		this.#detailId = entry.record.id;
		this.#view = "detail";
		this.#detailScroll.scrollToTop();
		void this.#markSeen(entry);
		this.#changed();
	}

	/**
	 * Opening a Finished issue is the user seeing it: it moves to Done. The cursor
	 * stays at its row, which now holds whatever issue takes that slot.
	 */
	async #markSeen(entry: ListEntry): Promise<void> {
		if (entry.group !== "finished" || !isUnseen(entry.record, this.#seen)) return;
		try {
			await markIssueSeen(this.#root, entry.record);
		} catch (error) {
			this.#setStatus("error", `#${entry.record.id}: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		await this.#reload();
	}

	async #edit(): Promise<void> {
		const record = this.#view === "detail" ? this.#detailRecord() : this.#selectedEntry()?.record;
		if (!record) return;
		const editor = "nvim";
		const open = (): Promise<number> => openEditorOnPath(editor, record.filePath);
		try {
			// The shell hands the terminal to the editor and redraws the board once it exits.
			const host = this.#screen?.shell.host;
			await (host ? host.suspend(open) : open());
		} catch (error) {
			this.#status = { text: `editor: ${error instanceof Error ? error.message : String(error)}`, tone: "error" };
		} finally {
			this.#changed();
		}
		await this.#reload();
	}

	// -- prompts ---------------------------------------------------------------

	/** Open the text prompt `mode` over `initial` and give it the keyboard. */
	#openInput(mode: InputMode, initial = ""): void {
		this.#line.set({ text: initial, cursor: initial.length });
		this.#input.set(mode);
		if (this.#inputNode) this.#screen?.shell.focus(this.#inputNode);
		this.#changed();
	}

	/** Close the open prompt and take the keyboard back. */
	#closeInput(): void {
		this.#input.set(undefined);
		if (this.#viewNode) this.#screen?.shell.focus(this.#viewNode);
		this.#changed();
	}

	/** The open prompt's field changed: an edit event the focused `input` node sent. */
	#applyEdit(edit: TextEdit): void {
		const line = this.#line();
		// An edit made against text the program has since replaced is stale.
		if (edit.len !== line.text.length) return;
		const text = `${line.text.slice(0, edit.from)}${edit.text}${line.text.slice(edit.to)}`;
		this.#line.set({ text, cursor: edit.cursor });
		if (this.#input()?.kind === "filter" && text !== this.#filter) {
			this.#filter = text;
			this.#rebuild();
		}
		this.#changed();
	}

	#startFilter(): void {
		this.#openInput({ kind: "filter" }, this.#filter);
	}

	#stopFilter(clear: boolean): void {
		this.#closeInput();
		if (clear) this.#filter = "";
		this.#rebuild();
	}

	#toggleDoneWindow(): void {
		this.#showAllDone = !this.#showAllDone;
		this.#rebuild();
		this.#setStatus("muted", this.#showAllDone ? "Done: every archived issue" : "Done: last 7 days");
	}

	/** Open the reply prompt on the selected issue (or the open detail issue). */
	#startReply(): void {
		const record = this.#view === "detail" ? this.#detailRecord() : this.#selectedEntry()?.record;
		if (!record) return;
		this.#openInput({ kind: "reply", id: record.id });
	}

	/**
	 * Queue the typed reply. The store moves the issue back to Up next (and
	 * unarchives it), which is the "back to unsolved" path; the cursor stays put.
	 */
	async #submitReply(id: number, text: string): Promise<void> {
		const reply = text.trim();
		this.#closeInput();
		if (reply === "") return;
		try {
			const { record, reply: queued, message } = await replyToBoardIssue(this.#root, id, reply);
			this.#replaceRecord(record);
			this.#rememberReply(id, queued);
			this.#rebuild();
			this.#status = { text: message, tone: "success" };
		} catch (error) {
			this.#status = { text: `#${id}: ${error instanceof Error ? error.message : String(error)}`, tone: "error" };
		}
		this.#changed();
	}

	/**
	 * Ask how the issue ended. Closing an active issue needs closing remarks, on
	 * the board's own Done too, so the status pick is followed by this input.
	 */
	#startRemarks(id: number, status: DoneStatus): void {
		this.#openInput({ kind: "remarks", id, status });
	}

	/** `enter` or `escape` in the open prompt; every other key is the field's own editing. */
	#inputKey(key: KeyEvent, mode: InputMode): boolean {
		if (key.id === "escape") {
			if (mode.kind === "filter") this.#stopFilter(true);
			else this.#closeInput();
			return true;
		}
		if (key.id !== "enter") return false;
		const text = this.#line().text;
		if (mode.kind === "filter") this.#stopFilter(false);
		else if (mode.kind === "reply") void this.#submitReply(mode.id, text);
		else if (text.trim() === "") {
			// The store refuses a blank reason, so say so here and keep the input
			// open rather than losing a picked status to a failed write.
			this.#setStatus("error", "closing remarks need text");
		} else {
			this.#closeInput();
			void this.#applyMove(mode.id, "done", mode.status, text.trim());
		}
		return true;
	}

	// -- input -----------------------------------------------------------------

	/**
	 * Every key of the view, first on the path from the focused node up. While a
	 * prompt is open only `enter`/`escape` are the board's: the others return
	 * false so the focused `input` edits its text.
	 */
	#onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (key.id === "ctrl+c") {
			this.#quit();
			return true;
		}
		this.#status = undefined;
		const input = this.#input();
		if (input) {
			const handled = this.#inputKey(key, input);
			this.#changed();
			return handled;
		}
		if (this.#donePrompt) this.#doneKey(key);
		else if (this.#view === "detail") this.#detailKey(key);
		else this.#listKey(key);
		this.#changed();
		return true;
	}

	#listKey(key: KeyEvent): void {
		const char = printableChar(key);
		if (key.id === "escape") {
			if (this.#filter !== "") this.#stopFilter(true);
			return;
		}
		if (char === "q") {
			this.#quit();
			return;
		}
		if (char === "a") {
			this.#toggleDoneWindow();
			return;
		}
		if (char === "/") {
			this.#startFilter();
			return;
		}
		if (char === "r") {
			this.#startReply();
			return;
		}
		if (char === "e") {
			void this.#edit();
			return;
		}
		if (key.id === "enter" || char === "i") {
			this.#openDetail();
			return;
		}
		if (key.id === "up" || char === "k") {
			this.#moveSelection(-1);
			return;
		}
		if (key.id === "down" || char === "j") {
			this.#moveSelection(1);
			return;
		}
		if (key.id === "pageUp") {
			this.#moveSelection(-Math.max(1, this.#bodyHeight - 1));
			return;
		}
		if (key.id === "pageDown") {
			this.#moveSelection(Math.max(1, this.#bodyHeight - 1));
			return;
		}
		if (char === "g") {
			this.#selectEdge("first");
			return;
		}
		if (char === "G") {
			this.#selectEdge("last");
			return;
		}
		if (char !== undefined && char >= "1" && char <= "7") {
			const target = BOARD_STATES[Number(char) - 1];
			if (target) this.#moveTo(target.id);
		}
	}

	#doneKey(key: KeyEvent): void {
		const prompt = this.#donePrompt;
		if (!prompt) return;
		const char = printableChar(key);
		if (key.id === "escape" || char === "q") {
			this.#donePrompt = undefined;
			return;
		}
		const picked = DONE_STATUSES.find(status => status[0] === char);
		if (!picked) return;
		this.#donePrompt = undefined;
		this.#startRemarks(prompt.id, picked);
	}

	#detailKey(key: KeyEvent): void {
		const char = printableChar(key);
		if (key.id === "escape" || char === "h") {
			this.#view = "list";
			return;
		}
		if (char === "q") {
			this.#quit();
			return;
		}
		if (char === "r") {
			this.#startReply();
			return;
		}
		if (char === "e") {
			void this.#edit();
			return;
		}
		if (this.#detailScroll.scrollKey(key.id)) return;
		if (char === "j") this.#detailScroll.scroll(1);
		else if (char === "k") this.#detailScroll.scroll(-1);
		else if (char === "g") this.#detailScroll.scrollToTop();
		else if (char === "G") this.#detailScroll.scrollToBottom();
	}

	// -- render ----------------------------------------------------------------

	/** The terminal's rows, never fewer than the view can lay out. */
	#height(): number {
		return Math.max(8, this.#screen?.rows() ?? 24);
	}

	/** Header and body: everything above the status row. */
	#paintTop(width: number): string[] {
		this.#revision();
		const theme = currentTheme();
		const safeWidth = Math.max(20, width);
		const height = this.#height();
		const view = this.#view;
		const footerRows = this.#hintLines(theme, safeWidth, view).length + 1;
		const top = height - footerRows;
		if (view === "detail") return fit(this.#detailLines(theme, safeWidth, height - 1 - footerRows), top);
		const bodyHeight = Math.max(3, height - HEADER_ROWS - 1 - footerRows);
		this.#bodyHeight = bodyHeight;
		const rule = truncate(theme.fg("dim", "─".repeat(safeWidth)), safeWidth, "");
		const { lines, selectedLine } = this.#listLines(theme, safeWidth);
		this.#listScroll.setLines(lines);
		this.#listScroll.setHeight(bodyHeight);
		if (selectedLine >= 0) this.#listScroll.reveal(selectedLine);
		return fit([...this.#headerLines(theme, safeWidth), rule, ...this.#listScroll.render(safeWidth)], top);
	}

	/**
	 * The status row beside the prompt's input (or by itself): the done prompt,
	 * the hint of an open input, or the last status message.
	 */
	#paintStatus(width: number): string[] {
		this.#revision();
		const theme = currentTheme();
		const safeWidth = Math.max(20, width);
		const prompt = this.#donePrompt;
		const input = this.#input();
		let text = "";
		if (prompt) {
			const choices = DONE_STATUSES.map(status => `${theme.fg("accent", status[0]!)} ${status}`).join(
				theme.fg("dim", " · "),
			);
			text = ` ${theme.style("strong", `#${prompt.id}`)} → Done as: ${choices} ${theme.fg("dim", `· ${formatKeyHint("escape")} cancel`)}`;
		} else if (input?.kind === "remarks") {
			// While the input is open the status line is its own: an error from a
			// blank `enter` takes the hint's place, so it shows without closing it.
			text =
				this.#status !== undefined
					? ` ${theme.fg(this.#status.tone, inline(this.#status.text))}`
					: ` ${theme.fg("dim", `${formatKeyHint("enter")} done · ${formatKeyHint("escape")} cancel`)}`;
		} else if (input?.kind === "reply") {
			text = ` ${theme.fg("dim", `${formatKeyHint("enter")} queue · ${formatKeyHint("escape")} cancel`)}`;
		} else if (input === undefined && this.#status) {
			text = ` ${theme.fg(this.#status.tone, inline(this.#status.text))}`;
		}
		// A flex row draws nothing for a child without cells, so with no prompt and no message one
		// blank cell keeps the status row's height; without it the layout would shift up a row.
		return [text === "" && input === undefined ? " " : truncate(text, safeWidth, "")];
	}

	/** The key hints under the status row. */
	#paintHints(width: number): string[] {
		this.#revision();
		return this.#hintLines(currentTheme(), Math.max(20, width), this.#view);
	}

	#headerLines(theme: ResolvedTheme, width: number): string[] {
		const identity = ` ${theme.fg("accent", "▌")} ${theme.style("strong", "omp-board")} ${theme.fg("dim", "·")} ${theme.style("strong", this.#repoName)} ${theme.fg("dim", pathLabel(this.#root))}`;
		const right = this.#headerChips(theme);
		const gap = Math.max(1, width - visibleWidth(identity) - visibleWidth(right));
		const line1 = truncate(`${identity}${spaces(gap)}${right}`, width, "");

		const counts = LIST_GROUPS.map(group => {
			const total = this.#groups.find(view => view.group.id === group.id)?.records.length ?? 0;
			return `${theme.fg(groupTone(group.id), group.title)} ${theme.style("strong", String(total))}`;
		}).join(theme.fg("dim", " · "));
		const line2 = truncate(` ${counts}`, width, "");
		return [line1, line2];
	}

	#headerChips(theme: ResolvedTheme): string {
		const chips: string[] = [];
		if (this.#filter !== "") chips.push(theme.fg("accent", `/${inline(this.#filter)}`));
		if (this.#showAllDone) chips.push(theme.fg("warning", "done: all"));
		if (chips.length === 0) {
			const total = this.#groups.reduce((sum, view) => sum + view.records.length, 0);
			chips.push(theme.fg("dim", `${total} issue${total === 1 ? "" : "s"}`));
		}
		return `${chips.join(theme.fg("dim", " · "))} `;
	}

	/** Every list row plus the line index of the selected one, for the scroll view. */
	#listLines(theme: ResolvedTheme, width: number): { lines: string[]; selectedLine: number } {
		const lines: string[] = [];
		let selectedLine = -1;
		let row = 0;
		const now = Date.now();
		if (this.#groups.length === 0) {
			lines.push(theme.fg("dim", this.#filter === "" ? " (no issues)" : " (no match)"));
			return { lines, selectedLine };
		}
		for (const [index, view] of this.#groups.entries()) {
			const count = view.records.length;
			// A blank line and a coloured, ruled header make each group boundary obvious.
			if (index > 0) lines.push("");
			const tone = groupTone(view.group.id);
			const label = ` ${theme.fg(tone, "▌")} ${theme.style("strong", theme.fg(tone, view.group.title))} ${theme.fg("muted", String(count))} `;
			const rule = theme.fg(tone, "─".repeat(Math.max(0, width - visibleWidth(label))));
			lines.push(truncate(`${label}${rule}`, width, ""));
			for (const record of view.records) {
				const selected = row === this.#cursor;
				if (selected) selectedLine = lines.length;
				row++;
				lines.push(this.#rowLine(theme, record, view.group.id, width, selected, now));
			}
		}
		return { lines, selectedLine };
	}

	/**
	 * One issue on one line: `#id`, state chip, severity, title, then the badges,
	 * category and age on the right. Category goes first, then the age, when the
	 * terminal leaves too little room for the title.
	 */
	#rowLine(
		theme: ResolvedTheme,
		record: IssueRecord,
		group: ListGroupId,
		width: number,
		selected: boolean,
		now: number,
	): string {
		const marker = selected ? theme.fg("accent", "▌") : " ";
		const settled = group === "done";
		const idText = theme.style("strong", theme.fg(settled ? "muted" : "text", `#${record.id}`));
		const id = `${idText}${spaces(ID_WIDTH - visibleWidth(idText))}`;
		const tone = stateTone(record, group);
		const label = `${stateGlyph(record, group)} ${stateLabel(record, group)}`;
		const chip = theme.fg(tone, `${label}${spaces(CHIP_WIDTH - visibleWidth(label))}`);
		const severityText = paintSeverity(theme, record.frontmatter.severity);
		const severity = `${severityText}${spaces(SEVERITY_WIDTH - visibleWidth(severityText))}`;
		const left = `${marker}${id} ${chip} ${severity} `;
		const leftWidth = visibleWidth(left);
		const badges = this.#rowBadges(theme, record);
		const category = theme.fg(settled ? "dim" : categoryTone(record.category), inline(record.category));
		const age = theme.fg("dim", relativeAge(record, now));
		let right = [badges, category, age].filter(part => part !== "");
		const titleRoom = (parts: readonly string[]): number =>
			width - leftWidth - (parts.length === 0 ? 0 : visibleWidth(parts.join(" ")) + 2);
		if (titleRoom(right) < MIN_TITLE_WIDTH) right = right.filter(part => part !== category);
		if (titleRoom(right) < MIN_TITLE_WIDTH) right = right.filter(part => part !== age);
		const rightText = right.join(" ");
		const titleText = truncate(inline(record.frontmatter.title ?? "(untitled)"), Math.max(4, titleRoom(right)));
		const title = settled ? theme.fg("muted", titleText) : titleText;
		const gap = Math.max(
			1,
			width - leftWidth - visibleWidth(title) - (rightText === "" ? 0 : visibleWidth(rightText) + 1),
		);
		const line = `${left}${title}${spaces(gap)}${rightText}`;
		return selected ? theme.bgFill("selectedBg", padTo(line, width)) : line;
	}

	/**
	 * Badges before the category: a pending user reply, the omp session that
	 * claimed the issue, and a report link. All optional, so an untouched issue
	 * keeps a plain `#id state severity title` line.
	 */
	#rowBadges(theme: ResolvedTheme, record: IssueRecord): string {
		const badges: string[] = [];
		if (pendingReplies(this.#inbox, record.id).length > 0) badges.push(theme.fg("warning", "reply"));
		const claim = claimedBy(this.#inbox, record.id);
		if (claim !== undefined) badges.push(theme.fg("accent", `${GLYPHS.claim} ${shortSession(claim)}`));
		if (reportValue(record) !== undefined) badges.push(theme.fg("accent", "report"));
		return badges.length === 0 ? "" : `${badges.join(theme.fg("dim", " · "))} `;
	}

	/** The rows under the status row: the key hints, and in the list what each state key sets. */
	#hintLines(theme: ResolvedTheme, width: number, view: "list" | "detail"): string[] {
		const hints =
			view === "list"
				? [
						`${formatKeyHints(["up", "down"])} ${formatKeyHint("j")}${formatKeyHint("k")} move`,
						`${formatKeyHint("enter")} detail`,
						`${formatKeyHint("r")} reply`,
						`${formatKeyHint("e")} edit`,
						"/ filter",
						`${formatKeyHint("a")} done`,
						`${formatKeyHint("q")} quit`,
					].join(theme.fg("dim", " · "))
				: [
						`${formatKeyHints(["up", "down"])} ${formatKeyHint("j")}${formatKeyHint("k")} scroll`,
						`${formatKeyHint("escape")} back`,
						`${formatKeyHint("r")} reply`,
						`${formatKeyHint("e")} edit`,
						`${formatKeyHint("q")} quit`,
					].join(theme.fg("dim", " · "));
		const lines = [truncate(` ${theme.fg("dim", hints)}`, width, "")];
		if (view === "list") {
			// What each state key sets, in the colour its chip will take.
			const keys = BOARD_STATES.map(
				(state, index) => `${index + 1} ${theme.fg(stateIdTone(state.id), state.title)}`,
			).join(theme.fg("dim", " · "));
			lines.push(truncate(` ${keys}`, width, ""));
		}
		return lines;
	}

	/** The detail view above the status row: its title, then the scrolled body of `bodyHeight` rows. */
	#detailLines(theme: ResolvedTheme, width: number, bodyHeight: number): string[] {
		const record = this.#detailRecord();
		const title = record
			? ` ${theme.style("strong", `#${record.id}`)} ${theme.style("strong", inline(record.frontmatter.title ?? "(untitled)"))}`
			: ` ${theme.fg("dim", "issue")}`;
		const header = truncate(title, width, "");
		let body: string[];
		if (!record) {
			body = ["", theme.fg("dim", " This issue is no longer on disk.")];
		} else {
			const top = this.#detailTop(theme, record, width);
			body = [
				...top,
				...(top.length > 0 ? [""] : []),
				...this.#detailFields(theme, record, width),
				"",
				...this.#detailBody(theme, record, width),
			];
		}
		this.#detailScroll.setLines(body);
		this.#detailScroll.setHeight(Math.max(3, bodyHeight));
		return [header, ...this.#detailScroll.render(width)];
	}

	/**
	 * The first block of the detail view, above the fields and the body. An
	 * archived issue shows its closing remarks; an active `needs-you` issue shows
	 * what it waits on and one without a `needs` text (set from the board, or by
	 * a session older than the field) says so, so the user is not left looking
	 * for an ask that is not there; an `awaiting-deploy` issue gets a "Deploy"
	 * block, and only when the roll is spelled out in its `needs` text.
	 */
	#detailTop(theme: ResolvedTheme, record: IssueRecord, width: number): string[] {
		if (record.archived) {
			const remarks = record.frontmatter.archive_reason?.trim();
			if (remarks === undefined || remarks === "") return [];
			const tone = record.frontmatter.status ? statusTone(record.frontmatter.status) : "dim";
			return this.#detailTopBlock(theme, "Closing remarks", tone, remarks, width);
		}
		const stage = record.frontmatter.stage;
		if (stage !== "needs-you" && stage !== "awaiting-deploy") return [];
		const tone = stateIdTone(stage);
		const deploy = stage === "awaiting-deploy";
		const needs = record.frontmatter.needs?.trim();
		if (needs === undefined || needs === "") {
			if (deploy) return [];
			return [
				` ${theme.style("strong", theme.fg(tone, "Needs you"))}`,
				` ${theme.fg("dim", "No ask recorded; read the issue below.")}`,
			];
		}
		return this.#detailTopBlock(theme, deploy ? "Deploy" : "Needs you", tone, needs, width);
	}

	/** A bold header in `tone`, then its text below in the same tone, at the detail view's width. */
	#detailTopBlock(theme: ResolvedTheme, header: string, tone: ForegroundKey, text: string, width: number): string[] {
		const lines = [` ${theme.style("strong", theme.fg(tone, header))}`];
		const wrapWidth = Math.max(20, width - 2);
		// Line breaks the agent wrote are kept: each line wraps on its own, a blank
		// one stays blank.
		for (const raw of sanitize(text).split("\n")) {
			const line = raw.trim();
			if (line === "") {
				lines.push("");
				continue;
			}
			for (const wrapped of wrap(line, wrapWidth)) lines.push(` ${theme.fg(tone, wrapped)}`);
		}
		return lines;
	}

	#detailFields(theme: ResolvedTheme, record: IssueRecord, width: number): string[] {
		const frontmatter = record.frontmatter;
		const group = this.#groups.find(view => view.records.some(candidate => candidate.id === record.id))?.group.id;
		const rows: [string, string][] = [
			["id", `#${record.id}`],
			["title", inline(frontmatter.title ?? "(untitled)")],
			["category", record.category],
			[
				"state",
				group === undefined
					? theme.fg(stateTone(record, "active"), stateLabel(record, "active"))
					: theme.fg(stateTone(record, group), stateLabel(record, group)),
			],
			["severity", frontmatter.severity ? paintSeverity(theme, frontmatter.severity) : theme.fg("dim", "—")],
			[
				"status",
				frontmatter.status ? theme.fg(statusTone(frontmatter.status), frontmatter.status) : theme.fg("dim", "—"),
			],
			["stage", frontmatter.stage ?? theme.fg("dim", "—")],
			["created", frontmatter.created ?? theme.fg("dim", "—")],
			["updated", frontmatter.updated ?? theme.fg("dim", "—")],
		];
		const locations = frontmatter.location ?? [];
		for (const location of locations) rows.push(["location", inline(location)]);
		const report = reportValue(record);
		// Plain text, not an OSC 8 link: herdr auto-detects `http(s)://` on ctrl+click,
		// and an escape sequence cut by the viewport swallows the rest of the screen.
		if (report !== undefined) rows.push(["report", theme.fg("accent", inline(reportUrl(report, this.#reportBase)))]);
		const claim = claimedBy(this.#inbox, record.id);
		if (claim !== undefined) rows.push(["claimed", theme.fg("accent", claim)]);
		const replies = pendingReplies(this.#inbox, record.id);
		for (const [index, reply] of replies.entries()) {
			// Wrapped under the value column: the first line carries the key, the
			// rest continue with an empty one so `keyValueRows` keeps them aligned.
			const wrapped = wrap(inline(reply.text), Math.max(20, width - DETAIL_VALUE_INDENT));
			rows.push([index === 0 ? "reply" : "", theme.fg("warning", wrapped[0] ?? "")]);
			for (const line of wrapped.slice(1)) rows.push(["", theme.fg("warning", line)]);
			rows.push(["", theme.fg("dim", reply.at)]);
		}
		return keyValueRows(theme, rows).map(row => ` ${row}`);
	}

	#detailBody(theme: ResolvedTheme, record: IssueRecord, width: number): string[] {
		const text = record.body.trim() === "" ? "_No description._" : record.body;
		const bodyWidth = Math.max(20, width - 2);
		if (this.#markdown?.text !== text || this.#markdown.width !== bodyWidth || this.#markdown.theme !== theme) {
			this.#markdown = { text, width: bodyWidth, theme, rows: renderMarkdown(text, bodyWidth, { theme }) };
		}
		return this.#markdown.rows.map(line => ` ${line}`);
	}
}
