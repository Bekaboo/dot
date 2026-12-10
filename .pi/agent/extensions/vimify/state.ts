/**
 * The reader's state: the buffer it reads, where it stands in it, and the
 * transitions on both.
 *
 * A transition takes a `State` and returns the next one, asking Pi and the OS
 * through `ActionEffects` where it must. `createState` builds the first one.
 */

import { cells, GRAPHEMES, PRINTABLE_ASCII } from "./cells.ts";
import { DEFAULT_OPTS } from "./config.ts";
import type { Action } from "./keys.ts";
import type { Register } from "./register.ts";
import type { SearchPrompt } from "./search.ts";
import type { Bounds, CharMotion, Pos } from "./text.ts";
import { clamp } from "./text.ts";

export type Mode =
  | "normal"
  | "insert"
  | "replace"
  | "search"
  | "visual"
  | "visual-line"
  | "visual-block";

/** `y` waiting for the motion or the object it copies. */
export interface Operator {
  /** Digits typed before the operator. */
  readonly count: number;
  /** The key that started it, so `yy` can still be found as a sequence. */
  readonly key: string;
  /** The action the operator runs when its range arrives. */
  readonly action: Action;
  /** `v` typed: force the motion characterwise and inclusive. */
  readonly force: boolean;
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
 * What `ZZ`, `ZQ` and `ZR` ask the command that carries the leaving out: quit
 * Pi, or reload it. `force` skips a response still in flight, and `fresh`
 * restarts into an empty session, as vim's `:restart!` does.
 */
export type Leave =
  | { type: "quit"; force: boolean }
  | { type: "restart"; fresh: boolean; force: boolean };

/**
 * How the prompt takes the keyboard back when the reader closes: NORMAL, or
 * INSERT before the caret as `i` leaves it, or past it as `a` does.
 */
export type PromptEntry = "normal" | "insert" | "append";

/**
 * What an action asks the host to do: the reader's only door to Pi and the OS.
 *
 * Every method is synchronous, so an action runs to completion before the view
 * starts a promise or takes the overlay down; a failure is the view's to show.
 */
export interface ActionEffects {
  /** Take the overlay down, leaving the prompt in `entry`. */
  close(entry: PromptEntry, cursor: Pos): void;
  /** Abort the running response and its tools, as Pi's `app.interrupt`. */
  interrupt(): void;
  /** Quit or restart Pi; false when a running response blocks it. */
  leave(request: Leave): boolean;
  notify(text: string): void;
  copy(text: string): void;
  /**
   * Put the clipboard at the cursor, `count` times over as vim's counted put
   * does; `after` is `p`, which puts below the rows or after the character.
   */
  paste(register: Register | null, after: boolean, count: number): void;
  open(target: OpenTarget): void;
  fold(mode: FoldMode): void;
  foldAll(mode: FoldAllMode): void;
}

/** Run one action against a reader state; the prompt editor supplies its own table. */
export type ActionRunner = (
  state: State,
  action: Action,
  effects: ActionEffects,
  count?: number,
  styled?: readonly string[],
) => State;

/** The text an operator covers: characters end included, or whole rows. */
export type OperatorRange = {
  readonly linewise: boolean;
  readonly start: Pos;
  readonly end: Pos;
};

/** Apply an operator to the range it found; null when the motion found nothing. */
export type OperatorApplier = (
  state: State,
  effects: ActionEffects,
  action: Action,
  range: OperatorRange | null,
) => State;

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
  /** The visible part of its message each row came from; `i.` copies one as a block. */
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
  /** Whether an uppercase character in the query makes a search case-sensitive. */
  readonly smartcase: boolean;
  /** Digits typed before a key, or null when none are waiting. */
  readonly count: number | null;
  readonly mode: Mode;
  /** Other end of a visual selection. */
  readonly anchor: Pos | null;
  /** The last selection left behind, which `gv` reselects; null before one. */
  readonly lastVisual: VisualSelection | null;
  /**
   * Keys of a text object's sequence, while an operator or a selection waits
   * for the object they name; empty outside one.
   */
  readonly objectKeys: readonly string[];
  /**
   * The last yank, with the shape the clipboard takes: whole rows end with a
   * newline and a block's rows are its own. `p` and `P` put it where there is
   * no clipboard to read; null before the first yank.
   */
  readonly register: Register | null;
  /** Keys held back while a longer key sequence is still possible. */
  readonly pending: readonly string[];
  /** `y` waiting for the motion or the object it copies; null outside one. */
  readonly operator: Operator | null;
  /** Keys held back while a longer motion after the operator is still possible. */
  readonly operatorKeys: readonly string[];
  readonly charWaiting: CharWaiting | null;
  /** `r` waiting for its replacement character; the prompt editor's own. */
  readonly replaceWaiting: number | null;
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
  /** The `/` or `?` in progress; null outside one. */
  readonly prompt: SearchPrompt | null;
  readonly searchQuery: string | null;
  /** The selection a scoped search matches in; null matches the whole buffer. */
  readonly searchScope: Bounds | null;
  /**
   * The query came from `*` / `#`, so it only matches whole words; `g*` and
   * `g#` leave it off.
   */
  readonly searchWholeWord: boolean;
  /** Whether the query's matches are painted; `ctrl+l` turns that off. */
  readonly searchHighlight: boolean;
  readonly searchForward: boolean;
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
  /** The visible part of its message each row came from, for `i.`/`a.`. */
  lineParts?: readonly unknown[];
  height?: number;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  scrolloff?: number;
  /** Columns of Pi's `outputPad` left out of `lines`. */
  pad?: number;
  /** Whether an uppercase character in the query makes a search case-sensitive. */
  smartcase?: boolean;
  /** Open on the last row following live output (default true). */
  follow?: boolean;
  /** Marks an earlier open kept, by the character that names them; empty on a first visit. */
  marks?: ReadonlyMap<string, Mark>;
  /** Jump list an earlier open kept; empty on a first visit. */
  jumps?: readonly Pos[];
  /** Entry of `jumps` the cursor stands on; -1 when none. */
  jumpIndex?: number;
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
    scrolloff: Math.max(
      0,
      Math.floor(options.scrolloff ?? DEFAULT_OPTS.scrolloff),
    ),
    pad: Math.max(0, Math.floor(options.pad ?? 0)),
    smartcase: options.smartcase ?? DEFAULT_OPTS.smartcase,
    count: null,
    mode: "normal",
    anchor: null,
    lastVisual: null,
    objectKeys: [],
    register: null,
    pending: [],
    operator: null,
    operatorKeys: [],
    charWaiting: null,
    replaceWaiting: null,
    charSearch: null,
    prompt: null,
    searchQuery: null,
    searchScope: null,
    searchWholeWord: false,
    searchHighlight: true,
    searchForward: true,
    following: false,
    marks: options.marks ?? new Map(),
    markWaiting: null,
    jumps: [...(options.jumps ?? [])],
    jumpIndex: options.jumpIndex ?? -1,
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

/** True when NORMAL has no pending command, count, operator or argument. */
export function isIdle(state: State): boolean {
  return (
    state.mode === "normal" &&
    state.pending.length === 0 &&
    state.count === null &&
    state.operator === null &&
    state.operatorKeys.length === 0 &&
    state.charWaiting === null &&
    state.replaceWaiting === null &&
    state.markWaiting === null &&
    state.objectKeys.length === 0 &&
    state.prompt === null
  );
}

/** Whether a mode dispatches a selection rather than a single cursor. */
export function isVisualMode(mode: Mode): boolean {
  return mode === "visual" || mode === "visual-line" || mode === "visual-block";
}

/** Drop the operator and everything held for it. */
export function clearOperator(state: State): State {
  return {
    ...state,
    operator: null,
    operatorKeys: [],
    objectKeys: [],
    charWaiting: null,
    replaceWaiting: null,
    count: null,
  };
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
 * A click in the cells of the frame that took it: its column and its row, from
 * that frame's own top left.
 */
export interface Click {
  readonly x: number;
  readonly y: number;
}

/**
 * Put the cursor on the cell a click hit: the row drawn at the click's `y` and
 * the cell at column `x` of it. A row the chat drew (`styled`) starts `pad`
 * columns in, which the reader's text leaves out, so a click there drops them
 * first.
 *
 * @param state - Reader state, as the clicked frame was rendered from.
 * @param click - The click, from the left of the reader's rows and the top of the viewport.
 * @param styled - The chat's rendering per transcript row.
 */
export function clickAt(
  state: State,
  click: Click,
  styled: readonly string[],
): State {
  const row = clamp(state.top + click.y, 0, lastRow(state));
  const pad = styled[row] === undefined ? 0 : state.pad;
  const col = offsetAtColumn(state.lines[row] ?? "", click.x - pad);
  return move(state, { row, col: clampCol(state, row, col) });
}

/** Which end of a section a motion lands on. */
export type SectionEdge = "start" | "end";

/** Whether `row` opens a section: the first row of a message the user sent. */
function isSectionStart(state: State, row: number): boolean {
  const message = state.lineMeta[row];
  return (
    (row === 0 || message !== state.lineMeta[row - 1]) &&
    state.userMessages[message] === true
  );
}

/** Whether `row` closes a section: the buffer's last row, or one before the next section. */
function isSectionEnd(state: State, row: number): boolean {
  return row === lastRow(state) || isSectionStart(state, row + 1);
}

/**
 * The row the next (or previous) section starts or ends on. A section is a
 * message the user sent together with the assistant and tool messages that
 * answer it, so one starts where a user message does and ends just before the
 * next one does.
 *
 * A forward motion with no section ahead goes to the end of the buffer, as vim's
 * `]]` does; a backward one with none behind stays where it is.
 */
export function section(
  state: State,
  edge: SectionEdge,
  forward: boolean,
): Pos {
  const isEdge = edge === "start" ? isSectionStart : isSectionEnd;
  const here = Math.min(state.cursor.row, lastRow(state));
  if (forward) {
    for (let row = here + 1; row < state.lines.length; row++) {
      if (isEdge(state, row)) return { row, col: 0 };
    }
    return { row: lastRow(state), col: 0 };
  }
  for (let row = here - 1; row >= 0; row--) {
    if (isEdge(state, row)) return { row, col: 0 };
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
