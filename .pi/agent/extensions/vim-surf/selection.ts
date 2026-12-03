/**
 * Visual selections and copying: the range the cursor has selected, the text
 * that range covers, and the yanks that put it on the clipboard.
 *
 * Everything here takes a `State` and answers with a `HandleResult`, so a copy
 * is an effect the view performs rather than something this module does.
 */

import type { Action } from "./config.ts";
import {
  clampCol,
  clearOperator,
  type HandleResult,
  lastRow,
  type Mode,
  move,
  type State,
} from "./state.ts";
import {
  type Bounds,
  clamp,
  codeBlockAt,
  comparePos,
  FINAL_NEWLINE,
  isBlankRow,
  MAX_COL,
  type Pos,
  prevPos,
  type Range,
  selectionOnRow,
} from "./text.ts";

export const SELECT_MODES: Record<
  "select" | "selectLine" | "selectBlock",
  Mode
> = {
  select: "visual",
  selectLine: "visual-line",
  selectBlock: "visual-block",
};

/**
 * The characters between two positions. An inclusive motion keeps both ends; an
 * exclusive one keeps the start and drops the far end, as vim does both ways. A
 * forward exclusive motion that cannot move still keeps the cursor's character,
 * which is how vim's `yl` behaves at the end of a row.
 */
function charRange(
  lines: readonly string[],
  from: Pos,
  to: Pos,
  inclusive: boolean,
  forward: boolean,
): { start: Pos; end: Pos } | null {
  const ahead = comparePos(to, from) >= 0;
  const low = ahead ? from : to;
  const high = ahead ? to : from;
  if (inclusive) return { start: low, end: high };
  const end = prevPos(lines, high);
  if (end !== null && comparePos(end, low) >= 0) return { start: low, end };
  return forward ? { start: low, end: low } : null;
}

/** The text of a range of characters, with newlines between the rows it spans. */
function rangeText(lines: readonly string[], start: Pos, end: Pos): string {
  const rows = lines.slice(start.row, end.row + 1);
  const first = (rows[0] ?? "").slice(start.col);
  if (rows.length === 1) return first.slice(0, end.col - start.col + 1);
  const last = (rows[rows.length - 1] ?? "").slice(0, end.col + 1);
  return [first, ...rows.slice(1, -1), last].join("\n");
}

/**
 * The rows a linewise motion covers. A section motion stops on the row that
 * opens the next block, so `}` leaves the blank row out and `]]` the message
 * row it lands on.
 */
export function linewiseRows(
  lines: readonly string[],
  action: Action,
  from: number,
  to: number,
): [number, number] {
  switch (action) {
    case "paragraphNext":
      return [from, Math.max(from, isBlankRow(lines, to) ? to - 1 : to)];
    case "paragraphPrev":
      return [isBlankRow(lines, to) ? Math.min(to + 1, from) : to, from];
    case "userMessageNext":
      return [from, Math.max(from, to - 1)];
    default:
      break;
  }
  return from > to ? [to, from] : [from, to];
}

/** Copy from the cursor to `target`, which an inclusive motion keeps. */
export function copyTo(
  state: State,
  target: Pos,
  inclusive: boolean,
  forward: boolean,
): HandleResult {
  const range = charRange(
    state.lines,
    state.cursor,
    target,
    inclusive,
    forward,
  );
  return range === null
    ? nothingToYank(state)
    : copyRange(state, range.start, range.end);
}

/**
 * A yank: `next` is the state it leaves, and the text it copied goes to the
 * system clipboard and stays as the reader's own register, which `p` and `P`
 * fall back to where there is no clipboard to read.
 *
 * A linewise yank carries its rows' final newline, as vim's registers do, which
 * is what tells a put of whole rows from a put of characters. A text whose last
 * row is empty already ends that way, so it gains nothing.
 */
export function yanked(
  next: State,
  text: string,
  linewise: boolean,
): HandleResult {
  const copied = linewise ? `${text.replace(FINAL_NEWLINE, "")}\n` : text;
  return {
    state: { ...next, register: copied },
    effect: { type: "copy", text: copied },
  };
}

/** Copy a character range and put the cursor on its first character. */
export function copyRange(state: State, start: Pos, end: Pos): HandleResult {
  return yanked(
    move(clearOperator(state), start),
    rangeText(state.lines, start, end),
    false,
  );
}

/** Copy whole rows and put the cursor on the first one. */
export function copyRows(
  state: State,
  start: number,
  end: number,
): HandleResult {
  const low = clamp(Math.min(start, end), 0, lastRow(state));
  const high = clamp(Math.max(start, end), 0, lastRow(state));
  return yanked(
    move(clearOperator(state), { row: low, col: 0 }),
    state.lines.slice(low, high + 1).join("\n"),
    true,
  );
}

/** An operator that found nothing says so instead of copying an empty string. */
export function nothingToYank(state: State): HandleResult {
  return {
    state: clearOperator(state),
    effect: { type: "notice", text: "Nothing to yank" },
  };
}

/**
 * What `y.` copies: the fenced code block under the cursor, else the chat block
 * it is in -- one user message, tool block, thinking block or response.
 *
 * @returns The block's text, or null when the block holds nothing at all.
 */
export function blockText(state: State): string | null {
  const code = codeBlockAt(state.lines, state.cursor.row);
  if (code !== null) return code;
  const range = blockRange(state);
  return range === null
    ? null
    : state.lines.slice(range.start, range.end + 1).join("\n");
}

/**
 * Rows of the chat block the cursor is in, blank rows at either end left out.
 * Rows of one message are a block; an assistant message splits its thinking
 * from its answer, which `lineParts` marks. Without chat metadata the block is
 * the run of rows around the cursor, as `yip` takes a paragraph.
 */
function blockRange(state: State): Range | null {
  const { lines, cursor, lineMeta, lineParts } = state;
  const keyed = lineParts.length > 0 || lineMeta.length > 0;
  const key = (row: number): unknown => lineParts[row] ?? lineMeta[row];
  let start = cursor.row;
  let end = cursor.row;
  if (keyed) {
    const own = key(cursor.row);
    while (start > 0 && key(start - 1) === own) start--;
    while (end + 1 < lines.length && key(end + 1) === own) end++;
  } else if (!isBlankRow(lines, cursor.row)) {
    while (start > 0 && !isBlankRow(lines, start - 1)) start--;
    while (end + 1 < lines.length && !isBlankRow(lines, end + 1)) end++;
  }
  while (start <= end && isBlankRow(lines, start)) start++;
  while (end >= start && isBlankRow(lines, end)) end--;
  return start <= end ? { start, end } : null;
}

/** Start a visual mode, or leave it when it is already on; the anchor stays put when switching between them. */
export function select(state: State, mode: Mode): HandleResult {
  if (state.mode === mode) return { state: leaveVisual(state) };
  const anchor = state.mode === "normal" ? state.cursor : state.anchor;
  // Output that keeps arriving must not drag the cursor and grow the selection.
  return { state: { ...state, mode, anchor, following: false } };
}

/**
 * `o` and `O`: put the cursor on the other end of the selection. `sideways`,
 * which `O` asks for in a block, keeps each end on its own row and trades only
 * the columns, so the cursor crosses to the other side of the rectangle. Either
 * way the column every row aims for starts over, which drops blockwise `$`'s
 * widened right edge down to the far corner's column, as vim does.
 *
 * @param sideways - Trade columns instead of corners.
 */
export function swapEnds(state: State, sideways = false): HandleResult {
  const anchor = state.anchor;
  if (anchor === null) return { state };
  const cursor = state.cursor;
  if (!sideways || state.mode !== "visual-block") {
    return {
      state: { ...state, cursor: anchor, anchor: cursor, wantCol: null },
    };
  }
  // Vim keeps a swapped column that sits past the shorter row's end; a
  // position here always names a character, so each one clips to its row.
  const anchorCol = clampCol(state, anchor.row, cursor.col);
  const cursorCol = clampCol(state, cursor.row, anchor.col);
  return {
    state: {
      ...state,
      cursor: { row: cursor.row, col: cursorCol },
      anchor: { row: anchor.row, col: anchorCol },
      wantCol: null,
    },
  };
}

/**
 * Leave the visual mode `state` is in, remembering the selection for `gv`.
 *
 * @returns The state in normal mode, its selection kept for `reselect`.
 */
export function leaveVisual(state: State): State {
  const mode = state.mode;
  const anchor = state.anchor;
  const left: State = {
    ...state,
    mode: "normal",
    anchor: null,
    visualObject: null,
  };
  if (mode === "normal" || mode === "search" || anchor === null) return left;
  return {
    ...left,
    lastVisual: { mode, anchor, cursor: state.cursor, wantCol: state.wantCol },
  };
}

/**
 * `gv`: put the last visual selection back, mode and ends included. With none,
 * vim starts a characterwise selection at the cursor, as `v` does.
 */
export function reselect(state: State): HandleResult {
  const last = state.lastVisual;
  if (last === null) return select(state, "visual");
  const row = clamp(last.cursor.row, 0, lastRow(state));
  const anchorRow = clamp(last.anchor.row, 0, lastRow(state));
  const placed = move(
    {
      ...state,
      mode: last.mode,
      anchor: {
        row: anchorRow,
        col: clampCol(state, anchorRow, last.anchor.col),
      },
    },
    { row, col: clampCol(state, row, last.cursor.col) },
  );
  // Output that keeps arriving must not drag the cursor and grow the selection.
  return { state: { ...placed, wantCol: last.wantCol, following: false } };
}

/** The selected range, ordered so `start` is the top-left end; null outside a visual mode. */
export function selectionBounds(state: State): Bounds | null {
  const mode = state.mode === "search" ? state.searchReturn : state.mode;
  if (mode === "normal" || mode === "search" || state.anchor === null)
    return null;
  const anchor = state.anchor;
  const cursor = state.cursor;
  if (mode === "visual-block") {
    return {
      start: {
        row: Math.min(anchor.row, cursor.row),
        col: Math.min(anchor.col, cursor.col),
      },
      end: {
        row: Math.max(anchor.row, cursor.row),
        col: Math.max(anchor.col, cursor.col),
      },
      linewise: false,
      block: true,
      // Blockwise `$` wants the widest column there is, which in a rectangle
      // means the end of every row it covers.
      toLineEnd: state.wantCol === MAX_COL,
    };
  }
  const anchorFirst =
    anchor.row < cursor.row ||
    (anchor.row === cursor.row && anchor.col <= cursor.col);
  return {
    start: anchorFirst ? anchor : cursor,
    end: anchorFirst ? cursor : anchor,
    linewise: mode === "visual-line",
    block: false,
    toLineEnd: false,
  };
}

/** The selection's characters, joined by newlines, one run per row it covers. */
function selectionText(state: State, bounds: Bounds): string {
  return state.lines
    .slice(bounds.start.row, bounds.end.row + 1)
    .map((line, index) => {
      const range = selectionOnRow(line, bounds.start.row + index, bounds);
      return line.slice(range.start, range.end);
    })
    .join("\n");
}

/** `y`: copy the selection, drop it and put the cursor on its first character. */
export function yankSelection(state: State, asLines?: boolean): HandleResult {
  const bounds = selectionBounds(state);
  const done: State = leaveVisual(state);
  if (bounds === null) return { state: done };
  const wholeLines = asLines ?? bounds.linewise;
  const text = wholeLines
    ? state.lines.slice(bounds.start.row, bounds.end.row + 1).join("\n")
    : selectionText(state, bounds);
  const cursor = wholeLines ? { row: bounds.start.row, col: 0 } : bounds.start;
  return yanked(move(done, cursor), text, wholeLines);
}

/** Text of a single-row selection, trimmed; null for no selection or a multi-row one. */
export function selectedText(state: State): string | null {
  const bounds = selectionBounds(state);
  if (bounds === null || bounds.start.row !== bounds.end.row) return null;
  const row = bounds.start.row;
  const line = state.lines[row] ?? "";
  const range = selectionOnRow(line, row, bounds);
  const text = line.slice(range.start, range.end).trim();
  return text === "" ? null : text;
}

/** The whole selection as one target, trimmed; null outside a visual mode. */
export function selectedContent(state: State): string | null {
  const bounds = selectionBounds(state);
  return bounds === null ? null : selectionText(state, bounds).trim();
}
