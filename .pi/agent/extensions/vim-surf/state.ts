/**
 * The reader's state: the buffer it reads, where it stands in it, the
 * transitions on both, and the record it keeps across sessions.
 *
 * A transition takes a `State` and returns the next one, asking Pi and the OS
 * through `ActionEffects` where it must. The session record is the only part
 * that meets Pi: `createState` builds the first state, `readReaderRecord` reads
 * a branch.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { cells, GRAPHEMES, PRINTABLE_ASCII } from "./cells.ts";
import { DEFAULT_SCROLLOFF, isRecord, typedChar } from "./config.ts";
import type { Bounds, CharMotion, Pos } from "./text.ts";
import { clamp } from "./text.ts";

export type Mode =
  | "normal"
  | "search"
  | "visual"
  | "visual-line"
  | "visual-block";

/** A `/` or `?` in progress: where it started, and the search it replaced. */
export interface SearchPrompt {
  /** Cursor position the prompt opened at; cancelling returns there. */
  readonly anchor: Pos;
  /** The search before this prompt, put back when it is cancelled. */
  readonly previous: {
    readonly query: string | null;
    readonly wholeWord: boolean;
    readonly highlight: boolean;
    readonly forward: boolean;
    readonly scope: Bounds | null;
  };
}

/** `y` waiting for the motion or the object it copies. */
export interface Operator {
  /** Digits typed before the operator. */
  readonly count: number;
  /** The key that started it, so `yy` and `y.` can still be found as sequences. */
  readonly key: string;
  /** `i` or `a` typed: the object prefix, waiting for the object's key. */
  readonly object: "i" | "a" | null;
}

/** A character motion waiting for its character, as `f` does. */
interface CharWaiting {
  readonly kind: CharMotion;
  /** Occurrences to pass, already multiplied by the operator's count. */
  readonly count: number;
}

/** A place remembered with `m<char>`: the cell it named and the message it is in. */
export interface Mark {
  readonly pos: Pos;
  /** The marked row's text when the mark was set, as a stand-in when the row is gone. */
  readonly text: string;
  /**
   * Session entry whose rows held the mark, when the chat named one: the mark
   * lives that many rows into the entry, so it survives a reload or a branch
   * switch that moved every row.
   */
  readonly entry: string | null;
  readonly offset: number;
}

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
export const READER_ENTRY = "vim-surf-reader";

/**
 * Characters of a marked row the reader keeps. A mark is rewritten whenever the
 * jump list moves, so a whole row of minified output would be paid for again
 * on every jump; the start of the row is enough to name it in `/marks`.
 */
const MARK_TEXT_LIMIT = 200;

/** What a key after `m`, `` ` ``, `` g` ``, `'` or `g'` is for. */
export type MarkWaiting =
  | "set"
  | "exact"
  | "exactKeepJumps"
  | "line"
  | "lineKeepJumps";

/** A visual selection that was left, so `gv` can put it back. */
interface VisualSelection {
  readonly mode: Mode;
  /** Both ends the selection had; `cursor` is where the cursor was left. */
  readonly anchor: Pos;
  readonly cursor: Pos;
  /** Last selection of a blockwise `$`; this is the column it asked for. */
  readonly wantCol: number | null;
}

export type OpenTarget =
  /** `gx`: a URI with a scheme, or a path, for the system's own handler. */
  | { type: "open-uri"; uri: string }
  /** `gf`: a file at its line, for `$VISUAL`/`$EDITOR` when one is set. */
  | { type: "open-file"; path: string; line?: number };

/**
 * What the reader asks the command that opened it to do once it has closed:
 * quit Pi, or reload it. `force` skips a response still in flight, and `fresh`
 * restarts into an empty session, as vim's `:restart!` does.
 */
export type Leave =
  | { type: "quit"; force: boolean }
  | { type: "restart"; fresh: boolean; force: boolean };

/**
 * What an action asks the host to do: the reader's only door to Pi and the OS.
 *
 * Every method is synchronous, so an action runs to completion before the view
 * starts a promise or takes the overlay down; a failure is the view's to show.
 */
export interface ActionEffects {
  /** Take the overlay down; `insert` returns to the prompt in INSERT mode. */
  close(insert: boolean, cursor: Pos): void;
  /** Quit or restart Pi; false when a running response blocks it. */
  leave(request: Leave): boolean;
  notify(text: string): void;
  copy(text: string): void;
  paste(register: string | null, after: boolean): void;
  open(target: OpenTarget): void;
  fold(mode: FoldMode): void;
  foldAll(mode: FoldAllMode): void;
}

export interface State {
  readonly lines: readonly string[];
  /**
   * What joins each row to the next in the text the chat rendered: `"\n"` for
   * a line the message itself broke and a soft wrap's own separator otherwise.
   * Empty when the reader does not know, which reads as every row a line.
   */
  readonly breaks: readonly string[];
  /** Message index per row; a change between two rows marks a new message. */
  readonly lineMeta: readonly number[];
  /** Per message index: true when the user sent it. */
  readonly userMessages: readonly boolean[];
  /**
   * Session entry id the row's message came from, per row; null before the
   * chat named one. Marks use it to find their row again after a reload or on
   * another branch, where row numbers have moved.
   */
  readonly lineAnchors: readonly (string | null)[];
  /** The visible part of its message each row came from; `y.` copies one as a block. */
  readonly lineParts: readonly unknown[];
  readonly cursor: Pos;
  /** Column a vertical motion aims for; null means the cursor column. */
  readonly wantCol: number | null;
  readonly top: number;
  readonly height: number;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  readonly scrolloff: number;
  /** Columns of Pi's `outputPad` left out of `lines`; the chat still draws them. */
  readonly pad: number;
  /** Digits typed before a key, or null when none are waiting. */
  readonly count: number | null;
  readonly mode: Mode;
  /** Other end of a visual selection. */
  readonly anchor: Pos | null;
  /** The last selection left behind, which `gv` reselects; null before one. */
  readonly lastVisual: VisualSelection | null;
  /** `i` or `a` typed in a selection, waiting for the object's key. */
  readonly visualObject: "i" | "a" | null;
  /**
   * The last yank, in the shape the clipboard takes: whole rows end with a
   * newline. `p` and `P` put it where there is no clipboard to read; null
   * before the first yank.
   */
  readonly register: string | null;
  /** Keys held back while a longer key sequence is still possible. */
  readonly pending: readonly string[];
  /** `y` waiting for the motion or the object it copies; null outside one. */
  readonly operator: Operator | null;
  /** Keys held back while a longer motion after the operator is still possible. */
  readonly operatorKeys: readonly string[];
  readonly charWaiting: CharWaiting | null;
  /**
   * The last `f`/`F`/`t`/`T` typed, which `;` and `,` repeat. Its `kind` is the
   * direction of that explicit motion: `;` repeats it and `,` reverses it, so
   * pressing `,` twice keeps going the same way, as vim's does.
   */
  readonly charSearch: {
    readonly kind: CharMotion;
    readonly char: string;
    /** Where the character was found, so a repeat skips it. */
    readonly at: Pos;
  } | null;
  readonly searchInput: string;
  /** Cursor offset in `searchInput`, on a grapheme boundary. */
  readonly searchCursor: number;
  /** The text the last `ctrl+w`/`ctrl+u`/`ctrl+k` removed, which `ctrl+y` puts back. */
  readonly searchKill: string;
  /** The `/` or `?` in progress; null outside one. */
  readonly prompt: SearchPrompt | null;
  readonly searchQuery: string | null;
  /** The selection a scoped search matches in; null matches the whole buffer. */
  readonly searchScope: Bounds | null;
  /** The query came from `*` / `#`, so it only matches whole words. */
  readonly searchWholeWord: boolean;
  /** Whether the query's matches are painted; `ctrl+l` turns that off. */
  readonly searchHighlight: boolean;
  readonly searchForward: boolean;
  /** Mode `/` and `?` return to when they finish. */
  readonly searchReturn: Mode;
  readonly following: boolean;
  /** Marks set with `m<char>`, by the character that names them. */
  readonly marks: ReadonlyMap<string, Mark>;
  /** `m`, `` ` `` or `'` typed, waiting for the mark's character. */
  readonly markWaiting: MarkWaiting | null;
  /**
   * Jump list, oldest first and holding one entry per row, with `jumpIndex` on
   * the entry the cursor stands on; `ctrl+o` steps back from it and `ctrl+i`
   * forward. The cursor can be off the list, on a row it reached without a
   * jump, and `ctrl+o` then records it before stepping back.
   */
  readonly jumps: readonly Pos[];
  readonly jumpIndex: number;
}

interface CreateOptions {
  /** What joins each row to the next; empty reads as a line break between every pair. */
  breaks?: readonly string[];
  lineMeta?: readonly number[];
  userMessages?: readonly boolean[];
  /** Session entry id per row, which marks anchor to; empty without the chat. */
  lineAnchors?: readonly (string | null)[];
  /** The visible part of its message each row came from, for `y.`. */
  lineParts?: readonly unknown[];
  height?: number;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  scrolloff?: number;
  /** Columns of Pi's `outputPad` left out of `lines`. */
  pad?: number;
  /** Open on the last row following live output (default true). */
  follow?: boolean;
  /** Marks and jumps an earlier open recorded; empty on a first visit. */
  record?: ReaderRecord;
}

/** What a fold key asks for. */
export type FoldMode = "open" | "toggle" | "close";

export const FOLD_MODES: Record<
  "openFold" | "toggleFold" | "closeFold",
  FoldMode
> = {
  openFold: "open",
  toggleFold: "toggle",
  closeFold: "close",
};

/** What `zR` and `zM` ask for; every block goes one way, so no toggling. */
export type FoldAllMode = Exclude<FoldMode, "toggle">;

export const FOLD_ALL_MODES: Record<
  "openAllFolds" | "closeAllFolds",
  FoldAllMode
> = {
  openAllFolds: "open",
  closeAllFolds: "close",
};

/**
 * Start a reader on `lines`.
 *
 * @param lines - Transcript rows.
 * @param options - Buffer metadata, viewport height and whether to open following.
 */
export function createState(
  lines: readonly string[],
  options: CreateOptions = {},
): State {
  const state: State = {
    lines: [...lines],
    breaks: [...(options.breaks ?? [])],
    lineMeta: [...(options.lineMeta ?? [])],
    userMessages: [...(options.userMessages ?? [])],
    lineAnchors: [...(options.lineAnchors ?? [])],
    lineParts: [...(options.lineParts ?? [])],
    cursor: { row: 0, col: 0 },
    wantCol: null,
    top: 0,
    height: Math.max(1, options.height ?? 20),
    scrolloff: Math.max(0, Math.floor(options.scrolloff ?? DEFAULT_SCROLLOFF)),
    pad: Math.max(0, Math.floor(options.pad ?? 0)),
    count: null,
    mode: "normal",
    anchor: null,
    lastVisual: null,
    visualObject: null,
    register: null,
    pending: [],
    operator: null,
    operatorKeys: [],
    charWaiting: null,
    charSearch: null,
    searchInput: "",
    searchCursor: 0,
    searchKill: "",
    prompt: null,
    searchQuery: null,
    searchScope: null,
    searchWholeWord: false,
    searchHighlight: true,
    searchForward: true,
    searchReturn: "normal",
    following: false,
    marks: marksOf(options.record),
    markWaiting: null,
    jumps: [...(options.record?.jumps ?? [])],
    jumpIndex: options.record?.jumpIndex ?? -1,
  };
  return (options.follow ?? true)
    ? move(state, { row: lastRow(state), col: 0 })
    : state;
}

/** Replace the buffer (live output). A following reader stays on the new last row. */
export function setLines(
  state: State,
  lines: readonly string[],
  lineMeta: readonly number[],
  userMessages: readonly boolean[],
  lineAnchors: readonly (string | null)[] = [],
  lineParts: readonly unknown[] = [],
  breaks: readonly string[] = [],
): State {
  const next: State = {
    ...state,
    lines: [...lines],
    breaks: [...breaks],
    lineMeta: [...lineMeta],
    userMessages: [...userMessages],
    lineAnchors: [...lineAnchors],
    lineParts: [...lineParts],
  };
  if (state.following) {
    return scroll({
      ...next,
      cursor: { row: lastRow(next), col: 0 },
      wantCol: null,
    });
  }
  const row = clamp(state.cursor.row, 0, lastRow(next));
  return clampTop({
    ...next,
    cursor: { row, col: clampCol(next, row, state.cursor.col) },
  });
}

/** Put the cursor on the start of `row`, clamped to the buffer, as a jump. */
export function jumpTo(state: State, row: number): State {
  return jumped(state, {
    row: clamp(Math.floor(row), 0, lastRow(state)),
    col: 0,
  });
}

/**
 * Resize the viewport, keeping the cursor visible.
 *
 * @param state - Reader state.
 * @param height - Rows the transcript may use.
 */
export function setHeight(state: State, height: number): State {
  return keepVisible({ ...state, height: Math.max(1, Math.floor(height)) });
}

/**
 * Scroll the viewport just enough to keep the cursor on screen. Re-reading the
 * chat or resizing the overlay uses this, not `scroll`, so the margin of
 * `scrolloff` cannot move a viewport that nothing scrolled -- an explicit `zt`
 * or the position the reader opened at stay put until the cursor moves.
 */
function keepVisible(state: State): State {
  let top = state.top;
  if (state.cursor.row < top) top = state.cursor.row;
  if (state.cursor.row >= top + state.height)
    top = state.cursor.row - state.height + 1;
  return clampTop({ ...state, top });
}

/** Drop the operator and everything held for it. */
export function clearOperator(state: State): State {
  return {
    ...state,
    operator: null,
    operatorKeys: [],
    charWaiting: null,
    count: null,
  };
}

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
 * Mouse wheel and `ctrl+e`/`ctrl+y`: scroll the viewport by `delta` rows
 * (negative scrolls up). The cursor stays where it is while `scrolloff` rows
 * remain around it and moves to the nearest row that keeps them otherwise;
 * scrolling past the last row follows live output again.
 */
export function scrollBy(state: State, delta: number): State {
  if (delta === 0) return state;
  const top = clamp(state.top + Math.trunc(delta), 0, maxTop(state));
  // Nothing moved: the buffer fits or is already at an end, so leave the cursor alone.
  if (top === state.top) return state;
  const atEnd = delta > 0 && top === maxTop(state);
  const keep = scrollMargin(state);
  const bottom = Math.min(top + state.height - 1 - keep, lastRow(state));
  const row = atEnd
    ? lastRow(state)
    : clamp(state.cursor.row, Math.min(top + keep, bottom), bottom);
  if (row === state.cursor.row) {
    return { ...state, top, following: row === lastRow(state) };
  }
  const want = state.wantCol ?? state.cursor.col;
  return {
    ...state,
    top,
    cursor: { row, col: clampCol(state, row, want) },
    wantCol: want,
    following: row === lastRow(state),
  };
}

/**
 * The offset in `text` of the cell drawn at display column `column`. A tab
 * fills `TAB` spaces and a wide character two, so columns do not count units;
 * a column past the end lands on the last cell, as a click beyond it does.
 */
function offsetAtColumn(text: string, column: number): number {
  let offset = 0;
  let last = 0;
  let used = 0;
  for (const cell of cells(text)) {
    if (column < used + cell.width) return offset;
    last = offset;
    used += cell.width;
    offset += cell.units;
  }
  return last;
}

/**
 * Put the cursor on the cell a click hit: the row drawn at `y` and the cell at
 * column `x` of it. A row the chat drew (`styled`) starts `pad` columns in,
 * which the reader's text leaves out, so a click there drops them first.
 *
 * @param state - Reader state, as the clicked frame was rendered from.
 * @param x - Column of the click, from the left of the reader's rows.
 * @param y - Row of the click, from the top of the viewport.
 * @param styled - The chat's rendering per transcript row.
 */
export function clickAt(
  state: State,
  x: number,
  y: number,
  styled: readonly string[],
): State {
  const row = clamp(state.top + y, 0, lastRow(state));
  const pad = styled[row] === undefined ? 0 : state.pad;
  const col = offsetAtColumn(state.lines[row] ?? "", x - pad);
  return move(state, { row, col: clampCol(state, row, col) });
}

/** Start of the next (or previous) message the user sent; forward past the last one goes to the end. */
export function messageStart(state: State, forward: boolean): Pos {
  const isUserStart = (row: number): boolean =>
    (row === 0 || state.lineMeta[row] !== state.lineMeta[row - 1]) &&
    state.userMessages[state.lineMeta[row]] === true;
  const here = Math.min(state.cursor.row, lastRow(state));
  if (forward) {
    for (let row = here + 1; row < state.lines.length; row++) {
      if (isUserStart(row)) return { row, col: 0 };
    }
    return { row: lastRow(state), col: 0 };
  }
  for (let row = here - 1; row >= 0; row--) {
    if (isUserStart(row)) return { row, col: 0 };
  }
  return state.cursor;
}

/**
 * Put the cursor on `pos` and keep it on screen. Landing on the start of the
 * last row means the reader is back at the tail of the transcript and follows
 * new output again; a cursor anywhere else, even later on that row, does not,
 * so a match or `$` there is left alone.
 */
export function move(state: State, pos: Pos & { want?: number }): State {
  const next: State = {
    ...state,
    cursor: { row: pos.row, col: pos.col },
    wantCol: pos.want === undefined ? null : pos.want,
  };
  const tail = next.cursor.row === lastRow(next) && next.cursor.col === 0;
  return scroll({ ...next, following: tail });
}

/** Jump list entries kept, as vim keeps the last 100 jumps. */
const MAX_JUMP_LIST = 100;

const samePos = (a: Pos, b: Pos): boolean => a.row === b.row && a.col === b.col;

/** Jump list entries are keyed by row, as vim's list keeps one entry per line. */
const sameRow = (a: Pos, b: Pos): boolean => a.row === b.row;

/**
 * `jumps` with `pos` appended, after the entry on its row if there is one: vim
 * adds the position it leaves at the end of the list and drops the older entry
 * for the same line, so `ctrl+o` reaches a line only once.
 *
 * @param jumps - Jump list to extend; not modified.
 * @param pos - Position to record as the newest entry.
 * @returns The new list, at most `MAX_JUMP_LIST` entries long.
 */
function addJump(jumps: readonly Pos[], pos: Pos): Pos[] {
  const kept = jumps.filter((entry) => !sameRow(entry, pos));
  return [...kept, pos].slice(-MAX_JUMP_LIST);
}

/**
 * Put the cursor on `pos` as a jump motion does, so the cell left behind joins
 * the jump list that `ctrl+o` walks back and `ctrl+i` forward.
 */
export function jumped(state: State, pos: Pos & { want?: number }): State {
  return jumpedFrom(state, state.cursor, pos);
}

/**
 * `jumped` for a move that already happened, such as the preview a `/` prompt
 * walked to: `from` is where the jump started, which is what `ctrl+o` returns
 * to, and `pos` is where it ends.
 */
export function jumpedFrom(
  state: State,
  from: Pos,
  pos: Pos & { want?: number },
): State {
  if (samePos(from, pos)) return move(state, pos);
  return move({ ...state, ...withJump(state, from, pos) }, pos);
}

/**
 * The jump list after a jump from `from` to `to`. Entries past the current one
 * go, as vim drops what `ctrl+i` had left to redo; the cell left behind and the
 * cell landed on then follow, each taking the place of the row's older entry -
 * a jump that stays on one row leaves that row once, as vim leaves its line.
 */
function withJump(
  state: State,
  from: Pos,
  to: Pos,
): Pick<State, "jumps" | "jumpIndex"> {
  const kept = state.jumps.slice(0, state.jumpIndex + 1);
  const jumps = addJump(addJump(kept, from), to);
  return { jumps, jumpIndex: jumps.length - 1 };
}

/**
 * `state` with the cursor on the jump list as its newest entry, which is what
 * vim does when `ctrl+o` finds the cursor off the list: "the cursor position [is]
 * added to the jump list, so you can get back to the position before the
 * CTRL-O". A cursor the list already points at, or one off a list that still
 * has entries `ctrl+i` can reach, is left alone: walking from an older entry
 * goes on from that entry, as vim's pointer does.
 */
function recordCursor(state: State): State {
  const newest = state.jumps.length - 1;
  if (state.jumpIndex !== newest) return state;
  const at = state.jumps[newest];
  if (at !== undefined && samePos(at, state.cursor)) return state;
  const jumps = addJump(state.jumps, state.cursor);
  return { ...state, jumps, jumpIndex: jumps.length - 1 };
}

/** `ctrl+o` and `ctrl+i`: step the jump list one entry back or forward. */
export function walkJumps(state: State, step: 1 | -1): State {
  // Going back is what records a cursor no jump put on the list; `ctrl+i` has
  // nothing newer to leave behind.
  const from = step === -1 ? recordCursor(state) : state;
  const index = from.jumpIndex + step;
  const target = from.jumps[index];
  if (target === undefined) return from;
  const row = clamp(target.row, 0, lastRow(from));
  return move(
    { ...from, jumpIndex: index },
    { row, col: clampCol(from, row, target.col) },
  );
}

/** First non-blank column of `row`, where `'` puts the cursor. */
export function firstNonBlank(state: State, row: number): Pos {
  const line = state.lines[row] ?? "";
  return {
    row,
    col: clampCol(state, row, line.length - line.trimStart().length),
  };
}

export const lastRow = (state: Pick<State, "lines">): number =>
  Math.max(0, state.lines.length - 1);

export const maxTop = (state: State): number =>
  Math.max(0, state.lines.length - state.height);

export function clampCol(
  state: Pick<State, "lines">,
  row: number,
  col: number,
): number {
  return clamp(col, 0, Math.max(0, (state.lines[row]?.length ?? 0) - 1));
}

/** Offsets where the graphemes of `line` start. */
export function clusterStarts(line: string): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const { segment } of GRAPHEMES.segment(line)) {
    starts.push(at);
    at += segment.length;
  }
  return starts;
}

/** Start of the grapheme one step from the cursor, so a combining mark or emoji moves as one cell. */
export function clusterStep(line: string, col: number, step: 1 | -1): number {
  if (line.length === 0) return 0;
  if (PRINTABLE_ASCII.test(line)) {
    const index = clamp(col, 0, line.length - 1);
    return clamp(index + step, 0, line.length - 1);
  }
  const starts = clusterStarts(line);
  if (starts.length === 0) return 0;
  const found = starts.findIndex((start) => start >= col);
  const index = found < 0 ? starts.length - 1 : found;
  return starts[clamp(index + step, 0, starts.length - 1)];
}

/** Start of the last grapheme of `line`. */
export function lastCluster(line: string): number {
  if (line.length === 0) return 0;
  if (PRINTABLE_ASCII.test(line)) return line.length - 1;
  const starts = clusterStarts(line);
  return starts.length === 0 ? 0 : starts[starts.length - 1];
}

export function clampTop(state: State): State {
  return { ...state, top: clamp(state.top, 0, maxTop(state)) };
}

/**
 * The rows `scrolloff` can keep clear: vim halves a margin that does not fit, so
 * a huge setting centres the cursor instead of fighting itself.
 */
export const scrollMargin = (
  state: Pick<State, "scrolloff" | "height">,
): number => Math.min(state.scrolloff, Math.floor((state.height - 1) / 2));

/** Scroll the viewport just enough to keep `scrolloff` rows around the cursor. */
function scroll(state: State): State {
  const keep = scrollMargin(state);
  let top = state.top;
  if (state.cursor.row - keep < top) top = state.cursor.row - keep;
  if (state.cursor.row + keep >= top + state.height)
    top = state.cursor.row + keep - state.height + 1;
  return clampTop({ ...state, top });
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
