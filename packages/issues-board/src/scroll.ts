/**
 * A fixed-height window over pre-rendered rows, with a one-column scrollbar
 * (`│` track, `█` thumb) at the right edge while the rows overflow it. The
 * board's list and detail bodies draw through one each.
 */
import { padTo, replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";

const TRACK = "│";
const THUMB = "█";
/** Rows Shift+Up/Down move. */
const FAST_SCROLL_ROWS = 5;

export class ScrollRows {
	#lines: readonly string[] = [];
	#height = 1;
	/** Index of the first row in view. */
	#top = 0;

	setLines(lines: readonly string[]): void {
		this.#lines = lines;
		this.#clamp();
	}

	setHeight(height: number): void {
		this.#height = Math.max(0, Math.trunc(height));
		this.#clamp();
	}

	/** Scroll just far enough that `row` is in view. */
	reveal(row: number): void {
		if (row < this.#top) this.#top = row;
		else if (row >= this.#top + this.#height) this.#top = row - this.#height + 1;
		this.#clamp();
	}

	scroll(delta: number): void {
		this.#top += Math.trunc(delta);
		this.#clamp();
	}

	scrollToTop(): void {
		this.#top = 0;
	}

	scrollToBottom(): void {
		this.#top = this.#lastTop();
	}

	/** Apply an arrow, Shift+arrow, page, Home or End key (a `KeyEvent` id); false for any other key. */
	scrollKey(id: string): boolean {
		switch (id) {
			case "shift+up":
				this.scroll(-FAST_SCROLL_ROWS);
				return true;
			case "shift+down":
				this.scroll(FAST_SCROLL_ROWS);
				return true;
			case "up":
				this.scroll(-1);
				return true;
			case "down":
				this.scroll(1);
				return true;
			case "pageUp":
				this.scroll(-Math.max(1, this.#height - 1));
				return true;
			case "pageDown":
				this.scroll(Math.max(1, this.#height - 1));
				return true;
			case "home":
				this.scrollToTop();
				return true;
			case "end":
				this.scrollToBottom();
				return true;
			default:
				return false;
		}
	}

	/** The rows in view at `width`, each cut to fit (to one cell less while the scrollbar shows). */
	render(width: number): string[] {
		const total = this.#lines.length;
		const height = this.#height;
		const overflow = total > height;
		const contentWidth = Math.max(0, width - (overflow ? 1 : 0));
		// Thumb size follows the visible share; its position the scrolled share of the travel.
		const size = overflow ? Math.max(1, Math.min(Math.floor((height * height) / total), height)) : height;
		const last = this.#lastTop();
		const thumbStart = last === 0 ? 0 : Math.round((this.#top / last) * (height - size));
		const rows: string[] = [];
		for (let row = 0; row < height; row++) {
			const line = truncate(replaceTabs(this.#lines[this.#top + row] ?? ""), contentWidth, "");
			if (!overflow) {
				rows.push(line);
				continue;
			}
			const onThumb = row >= thumbStart && row < thumbStart + size;
			rows.push(`${padTo(line, contentWidth)}${onThumb ? THUMB : TRACK}`);
		}
		return rows;
	}

	/** The largest first-row index that still fills the window. */
	#lastTop(): number {
		return Math.max(0, this.#lines.length - this.#height);
	}

	#clamp(): void {
		this.#top = Math.max(0, Math.min(this.#top, this.#lastTop()));
	}
}
