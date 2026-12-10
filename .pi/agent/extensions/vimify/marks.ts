/**
 * Marks: the cells `m<char>` remembers, the text that stands in for a row the
 * transcript no longer draws, the `/marks` finder, and the session record that
 * keeps them across a reload or a branch switch.
 */

import type { SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { keyHint, rawKeyHint } from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager } from "@earendil-works/pi-tui";
import { fuzzyFilter, Input, truncateToWidth } from "@earendil-works/pi-tui";

import { listRow, padLeft } from "../utils/overlay.ts";
import { PAGE_PADDING_X, windowStart } from "../utils/page.ts";
import { isRecord } from "./config.ts";
import { typedChar } from "./keys.ts";
import type { ActionEffects, Mark, State } from "./state.ts";
import { clampCol, lastRow } from "./state.ts";
import type { Pos } from "./text.ts";
import { clamp } from "./text.ts";

/** A mark as the session stores it. */
interface MarkRecord {
  readonly char: string;
  readonly entry: string | null;
  readonly offset: number;
  readonly row: number;
  readonly col: number;
  readonly text: string;
}

/**
 * What the reader keeps in the session: its marks and its jump list. Custom
 * entries are branch-scoped, so a branch switch brings back the marks and
 * jumps of the branch it lands on, not the ones left behind.
 */
export interface ReaderRecord {
  readonly marks: readonly MarkRecord[];
  readonly jumps: readonly Pos[];
  readonly jumpIndex: number;
}

/** Session entry type that holds the reader's marks and jump list. */
export const READER_ENTRY = "vimify-reader";

/**
 * Characters of a marked row the reader keeps. A mark is rewritten whenever the
 * jump list moves, so a whole row of minified output would be paid for again
 * on every jump; the start of the row is enough to name it in `/marks`.
 */
const MARK_TEXT_LIMIT = 200;

/** The character a mark key names, or null for a key that names none. */
export function markChar(token: string): string | null {
  const char = typedChar(token);
  return char === null || char === " " ? null : char;
}

/** `m<char>`: remember the cursor's cell, the text of its row and the message it is in. */
export function setMark(
  state: State,
  effects: ActionEffects,
  mark: string,
): State {
  const row = state.cursor.row;
  const entry = state.lineAnchors[row] ?? null;
  const range = entry === null ? null : anchorRange(state, entry);
  const marks = new Map(state.marks);
  marks.set(mark, {
    pos: state.cursor,
    text: (state.lines[row] ?? "").slice(0, MARK_TEXT_LIMIT),
    entry,
    offset: range === null ? 0 : row - range.start,
  });
  effects.notify(`Mark ${mark} set`);
  return { ...state, marks };
}

/**
 * The cell a mark names in the transcript as it stands now: its message's own
 * rows when the chat still draws them, and the row it had when it was set
 * otherwise, clipped to the buffer.
 */
export function markPos(state: State, mark: Mark): Pos {
  const range = mark.entry === null ? null : anchorRange(state, mark.entry);
  const row =
    range === null
      ? clamp(mark.pos.row, 0, lastRow(state))
      : range.start + Math.min(mark.offset, range.end - range.start);
  return { row, col: clampCol(state, row, mark.pos.col) };
}

/** First and last row the session entry `entry` shows, or null when it shows none. */
function anchorRange(
  state: Pick<State, "lineAnchors">,
  entry: string,
): { start: number; end: number } | null {
  let start = -1;
  let end = -1;
  for (let row = 0; row < state.lineAnchors.length; row++) {
    if (state.lineAnchors[row] !== entry) continue;
    if (start < 0) start = row;
    end = row;
  }
  return start < 0 ? null : { start, end };
}

/** The marks a session record holds, by the character that names them. */
export function marksOf(
  record: ReaderRecord | undefined,
): ReadonlyMap<string, Mark> {
  const marks = new Map<string, Mark>();
  for (const mark of record?.marks ?? []) {
    marks.set(mark.char, {
      pos: { row: mark.row, col: mark.col },
      text: mark.text,
      entry: mark.entry,
      offset: mark.offset,
    });
  }
  return marks;
}

/**
 * The marks and jump list as the session stores them: marks keep their message
 * and offset as well as the cell they had, so a later read of the transcript
 * can put them back.
 */
export function recordOf(state: State): ReaderRecord {
  return {
    marks: [...state.marks].map(([char, mark]) => ({
      char,
      entry: mark.entry,
      offset: mark.offset,
      row: mark.pos.row,
      col: mark.pos.col,
      text: mark.text,
    })),
    jumps: state.jumps,
    jumpIndex: state.jumpIndex,
  };
}

/**
 * Whether `next` changed what the session keeps. Nothing else is recorded, so a
 * plain motion that moves neither the marks nor the jump list costs no entry.
 */
export function recordChanged(previous: State, next: State): boolean {
  return (
    next.marks !== previous.marks ||
    next.jumps !== previous.jumps ||
    next.jumpIndex !== previous.jumpIndex
  );
}

/** Whether a session entry's data holds a row and a column. */
const isPos = (value: unknown): value is Pos =>
  isRecord(value) && Number.isInteger(value.row) && Number.isInteger(value.col);

/**
 * The marks and jumps the last record on `branch` holds, or an empty reader
 * when the branch has none. Custom entries belong to a branch, so the record
 * read here is the one the reader left on this branch, not another's.
 *
 * @param branch - Entries of the session path the reader is on.
 */
export function readReaderRecord(
  branch: readonly SessionEntry[],
): ReaderRecord {
  let record: ReaderRecord = { marks: [], jumps: [], jumpIndex: -1 };
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== READER_ENTRY) continue;
    const parsed = parseReaderRecord(entry.data);
    if (parsed !== null) record = parsed;
  }
  return record;
}

/** One session entry's record, or null when it does not hold a readable one. */
function parseReaderRecord(data: unknown): ReaderRecord | null {
  if (!isRecord(data) || !Array.isArray(data.marks)) return null;
  const marks: MarkRecord[] = [];
  for (const mark of data.marks) {
    if (!isRecord(mark)) continue;
    const { char, entry, offset, row, col, text } = mark;
    if (
      typeof char !== "string" ||
      typeof offset !== "number" ||
      typeof row !== "number" ||
      typeof col !== "number" ||
      typeof text !== "string" ||
      (entry !== null && typeof entry !== "string")
    ) {
      continue;
    }
    marks.push({ char, entry, offset, row, col, text });
  }
  const jumps = Array.isArray(data.jumps) ? data.jumps.filter(isPos) : [];
  const index = data.jumpIndex;
  return {
    marks,
    jumps,
    jumpIndex:
      typeof index === "number" && Number.isInteger(index)
        ? clamp(index, -1, jumps.length - 1)
        : -1,
  };
}

/**
 * One row of the `/marks` finder: the mark, its 1-based place and the marked
 * row's text, all computed once from the mark it names.
 */
interface MarkRow {
  readonly mark: string;
  /** `line:col`, 1-based as vim's own `:marks` lists them. */
  readonly place: string;
  readonly text: string;
}

/** Rows the `/marks` finder shows at once, the window `SelectList` and `/resume` use. */
const MARKS_MAX_VISIBLE = 10;

/**
 * Fuzzy finder the `/marks` command opens.
 *
 * The query is pi-tui's `Input`, so the readline keys, the kill ring, undo and
 * IME are the ones every other Pi finder has; typing narrows the marks with
 * pi-tui's `fuzzyFilter`. Pi's list keys move the selection, Enter returns the
 * chosen mark's character and Escape cancels. A row is nothing but its columns
 * -- the mark, its `line:col` and the marked row's text -- with no title and no
 * column header, the three starting in the same columns for every row.
 */
export class MarksFinder implements Component {
  /** Wheel events scroll the list instead of the chat behind it. */
  readonly capturesViewportInput = true;
  private readonly entries: MarkRow[];
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly finish: (mark: string | undefined) => void;
  /** The query line, with Pi's own editing keys and cursor. */
  private readonly query: Input;
  private rows: readonly MarkRow[];
  private selected = 0;

  /**
   * @param theme - Active theme.
   * @param keybindings - Pi's list keys, for moving and choosing.
   * @param marks - Marks the reader holds, by the character that names them.
   * @param finish - Called with the chosen mark, or undefined when cancelled.
   */
  constructor(
    theme: Theme,
    keybindings: KeybindingsManager,
    marks: ReadonlyMap<string, Mark>,
    finish: (mark: string | undefined) => void,
  ) {
    this.theme = theme;
    this.keybindings = keybindings;
    this.finish = finish;
    this.query = new Input({ prompt: theme.fg("accent", "> ") });
    this.query.focused = true;
    this.entries = [...marks]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([mark, markValue]) => ({
        mark,
        place: `${markValue.pos.row + 1}:${markValue.pos.col + 1}`,
        text: markValue.text.trim(),
      }));
    this.rows = this.entries;
  }

  render(width: number): string[] {
    const { theme } = this;
    const inner = Math.max(1, width - PAGE_PADDING_X * 2);
    const pad = " ".repeat(PAGE_PADDING_X);
    const row = (line: string): string => `${pad}${line}${pad}`;
    const frame = theme.fg("borderMuted", "─".repeat(width));
    const placeWidth = this.rows.reduce(
      (widest, entry) => Math.max(widest, entry.place.length),
      0,
    );
    const start = this.start();
    const body =
      this.rows.length === 0
        ? [theme.fg("dim", "(no matches)")]
        : this.rows
            .slice(start, start + MARKS_MAX_VISIBLE)
            .map((entry, offset) =>
              listRow(
                theme,
                entry.mark,
                [
                  theme.fg("muted", padLeft(entry.place, placeWidth)),
                  theme.fg("dim", entry.text),
                ],
                inner,
                start + offset === this.selected,
              ),
            );
    const hint =
      rawKeyHint("↑↓", "move") +
      "  " +
      keyHint("tui.select.confirm", "jump") +
      "  " +
      keyHint("tui.select.cancel", "cancel");
    return [
      frame,
      ...this.query.render(inner).map(row),
      ...body.map(row),
      "",
      row(truncateToWidth(hint, inner, "...", true)),
      frame,
    ];
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.moveSelection(-1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.moveSelection(1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm")) {
      this.choose();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.finish(undefined);
      return;
    }
    const before = this.query.getValue();
    this.query.handleInput(data);
    const query = this.query.getValue();
    if (query !== before) this.filter(query);
  }

  /** Index of the first row the window shows. */
  private start(): number {
    return windowStart(this.selected, this.rows.length, MARKS_MAX_VISIBLE);
  }

  /** Move the selection, wrapping to the other end as a finder does. */
  private moveSelection(step: number): void {
    const total = this.rows.length;
    if (total === 0) return;
    this.selected = (this.selected + step + total) % total;
  }

  /** Filter to `query`, starting the selection over at the best match. */
  private filter(query: string): void {
    this.rows = fuzzyFilter(
      this.entries,
      query,
      (entry) => `${entry.mark} ${entry.text}`,
    );
    this.selected = 0;
  }

  private choose(): void {
    const row = this.rows[this.selected];
    if (row !== undefined) this.finish(row.mark);
  }
}
