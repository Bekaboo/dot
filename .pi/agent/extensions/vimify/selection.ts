/**
 * Visual selections and copying: the range the cursor has selected, the text
 * that range covers, and the yanks that put it on the clipboard.
 *
 * Everything here takes a `State` and answers with the next one; a copy asks
 * the host through `ActionEffects`, which the view passes in.
 */

import type { Action } from "./keys.ts";
import { keepRegister, type RegisterShape } from "./register.ts";
import {
  type ActionEffects,
  clampCol,
  clearOperator,
  isVisualMode,
  lastRow,
  type Mode,
  move,
  type State,
} from "./state.ts";
import {
  type Bounds,
  clamp,
  comparePos,
  FINAL_NEWLINE,
  HARD_BREAK,
  isBlankRow,
  lineAt,
  MAX_COL,
  type Pos,
  prevPos,
  type Range,
  selectionOnRow,
  type TextObject,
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
export function charRange(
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

/**
 * The text between two positions, with the breaks the chat rendered it with: a
 * wrap inside a sentence adds the space it dropped, a line of the message adds
 * a newline.
 */
export function rangeText(
  lines: readonly string[],
  breaks: readonly string[],
  start: Pos,
  end: Pos,
): string {
  let text = "";
  for (let row = start.row; row <= end.row; row++) {
    if (row > start.row) text += breaks[row - 1] ?? HARD_BREAK;
    const line = lines[row] ?? "";
    const from = row === start.row ? start.col : 0;
    const to = row === end.row ? end.col + 1 : line.length;
    text += line.slice(from, to);
  }
  return text;
}

/**
 * The rows a linewise motion covers. A motion forward to the start of the next
 * block leaves that row out, so `}` drops the blank row and `]]` the message
 * row; the section end motions land on a section's own last row and keep it.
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
    case "sectionNext":
      return [from, Math.max(from, to - 1)];
    default:
      break;
  }
  return from > to ? [to, from] : [from, to];
}

/**
 * A yank: `next` is the state it leaves, and the text it copied goes to the
 * system clipboard and stays as the reader's own register, which `p` and `P`
 * fall back to where there is no clipboard to read.
 *
 * A linewise yank carries its rows' final newline, as vim's registers do, and a
 * blockwise one carries a row of its own for each row of the rectangle; the
 * register remembers which, so a put puts it back the way it was copied. A
 * linewise text whose last row is empty already ends that way, so it gains
 * nothing.
 */
export function yanked(
  next: State,
  effects: ActionEffects,
  text: string,
  shape: RegisterShape,
): State {
  const copied =
    shape === "line" ? `${text.replace(FINAL_NEWLINE, "")}\n` : text;
  effects.copy(copied);
  keepRegister(copied, shape);
  return { ...next, register: { text: copied, shape } };
}

/** Copy a character range and put the cursor on its first character. */
export function copyRange(
  state: State,
  effects: ActionEffects,
  start: Pos,
  end: Pos,
): State {
  return yanked(
    move(clearOperator(state), start),
    effects,
    rangeText(state.lines, state.breaks, start, end),
    "char",
  );
}

/**
 * The whole lines rows `start` through `end` belong to, with the breaks between
 * them: a linewise text covers every row a soft wrap carries it onto.
 */
export function rowsText(state: State, start: number, end: number): string {
  const low = lineAt(
    state.lines,
    state.breaks,
    clamp(Math.min(start, end), 0, lastRow(state)),
  ).start;
  const high = lineAt(
    state.lines,
    state.breaks,
    clamp(Math.max(start, end), 0, lastRow(state)),
  ).end;
  let text = "";
  for (let row = low; row <= high; row++) {
    if (row > low) text += state.breaks[row - 1] ?? HARD_BREAK;
    text += state.lines[row] ?? "";
  }
  return text;
}

/** From the cursor to the end of its line, as `Y` copies it. */
export function toLineEnd(state: State): string {
  const line = lineAt(state.lines, state.breaks, state.cursor.row);
  let text = (state.lines[state.cursor.row] ?? "").slice(state.cursor.col);
  for (let row = state.cursor.row + 1; row <= line.end; row++) {
    text += state.breaks[row - 1] ?? HARD_BREAK;
    text += state.lines[row] ?? "";
  }
  return text;
}

/** Copy whole lines and put the cursor on the first one. */
export function copyRows(
  state: State,
  effects: ActionEffects,
  start: number,
  end: number,
): State {
  const low = clamp(Math.min(start, end), 0, lastRow(state));
  const high = clamp(Math.max(start, end), 0, lastRow(state));
  return yanked(
    move(clearOperator(state), {
      row: lineAt(state.lines, state.breaks, low).start,
      col: 0,
    }),
    effects,
    rowsText(state, low, high),
    "line",
  );
}

/**
 * The chat block around the cursor: `i.` takes the rows of the block, blank
 * rows at either end left out, and `a.` the blank rows that separate it from
 * the next block, or the ones before it when none follows, as `ap` does.
 *
 * A block is the part of a message a row drew -- an assistant message's
 * thinking or its answer. A count of 2 steps out to the whole message: a user
 * message, a tool block or an assistant message. The chat names both, so a
 * cursor on the blank row between two blocks takes the block before it.
 * Without that metadata the block is the run of rows around the cursor, as `ip`
 * takes a paragraph.
 *
 * @param around - Whether the blank rows around the block are part of it.
 * @param count - How many blocks to step out, as `2it` steps out to the
 *   enclosing tag.
 * @returns The block's rows, or null when the cursor is on none.
 */
export function blockObject(
  state: State,
  around: boolean,
  count = 1,
): TextObject | null {
  const span = blockSpan(state, Math.max(1, count) - 1);
  if (span === null) return null;
  const { lines } = state;
  let start = span.start;
  let end = span.end;
  while (start <= end && isBlankRow(lines, start)) start++;
  while (end >= start && isBlankRow(lines, end)) end--;
  if (start > end) return null;
  if (around) {
    let after = end + 1;
    while (after < lines.length && isBlankRow(lines, after)) after++;
    if (after > end + 1) {
      end = after - 1;
    } else {
      let before = start - 1;
      while (before >= 0 && isBlankRow(lines, before)) before--;
      start = before + 1;
    }
  }
  return {
    start: { row: start, col: 0 },
    end: { row: end, col: Math.max(0, (lines[end]?.length ?? 0) - 1) },
    linewise: true,
  };
}

/**
 * The rows around the cursor that share one block key at nesting `level`, the
 * rows of the block left untrimmed; `level` 0 is a part of a message and 1 the
 * whole message, so a count steps from one to the other.
 */
function blockSpan(state: State, level: number): Range | null {
  const keys = blockKeys(state, level);
  const { lines, cursor } = state;
  if (keys === null) {
    if (level > 0 || isBlankRow(lines, cursor.row)) return null;
    let start = cursor.row;
    let end = cursor.row;
    while (start > 0 && !isBlankRow(lines, start - 1)) start--;
    while (end + 1 < lines.length && !isBlankRow(lines, end + 1)) end++;
    return { start, end };
  }
  const own = keys[cursor.row];
  let start = cursor.row;
  let end = cursor.row;
  while (start > 0 && keys[start - 1] === own) start--;
  while (end + 1 < lines.length && keys[end + 1] === own) end++;
  return { start, end };
}

/**
 * The row keys of the block at nesting `level`: 0 the part of a message, 1 the
 * whole message, and null past the outermost block or without chat metadata.
 */
function blockKeys(state: State, level: number): readonly unknown[] | null {
  switch (level) {
    case 0:
      if (state.lineParts.length > 0) return state.lineParts;
      return state.lineMeta.length > 0 ? state.lineMeta : null;
    case 1:
      return state.lineMeta.length > 0 ? state.lineMeta : null;
    default:
      return null;
  }
}

/** Start a visual mode, or leave it when it is already on; the anchor stays put when switching between them. */
export function select(state: State, mode: Mode): State {
  if (state.mode === mode) return leaveVisual(state);
  // A selection starts at the cursor from any mode that holds none: NORMAL, and
  // INSERT too, which can bind `v` and then extend with the selection's keys.
  const anchor = isVisualMode(state.mode) ? state.anchor : state.cursor;
  // Output that keeps arriving must not drag the cursor and grow the selection.
  return { ...state, mode, anchor, following: false };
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
export function swapEnds(state: State, sideways = false): State {
  const anchor = state.anchor;
  if (anchor === null) return state;
  const cursor = state.cursor;
  if (!sideways || state.mode !== "visual-block") {
    return { ...state, cursor: anchor, anchor: cursor, wantCol: null };
  }
  // Vim keeps a swapped column that sits past the shorter row's end; a
  // position here always names a character, so each one clips to its row.
  const anchorCol = clampCol(state, anchor.row, cursor.col);
  const cursorCol = clampCol(state, cursor.row, anchor.col);
  return {
    ...state,
    cursor: { row: cursor.row, col: cursorCol },
    anchor: { row: anchor.row, col: anchorCol },
    wantCol: null,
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
    objectKeys: [],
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
export function reselect(state: State): State {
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
  return { ...placed, wantCol: last.wantCol, following: false };
}

/** The selected range, ordered so `start` is the top-left end; null outside a visual mode. */
export function selectionBounds(state: State): Bounds | null {
  const mode = state.prompt?.returnTo ?? state.mode;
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
  const start = anchorFirst ? anchor : cursor;
  const end = anchorFirst ? cursor : anchor;
  if (mode === "visual-line") {
    // A line selection covers whole lines, so it reaches every row the lines of
    // its ends wrapped onto, wherever on them the cursor stands.
    return {
      start: {
        row: lineAt(state.lines, state.breaks, start.row).start,
        col: 0,
      },
      end: { row: lineAt(state.lines, state.breaks, end.row).end, col: 0 },
      linewise: true,
      block: false,
      toLineEnd: false,
    };
  }
  return {
    start,
    end,
    linewise: false,
    block: false,
    toLineEnd: false,
  };
}

/**
 * The selection's characters, one run per row it covers. A block's rows stand
 * on their own, as the rectangle's own rows; every other selection joins them
 * by the breaks the chat rendered.
 */
function selectionText(state: State, bounds: Bounds): string {
  let text = "";
  for (let row = bounds.start.row; row <= bounds.end.row; row++) {
    if (row > bounds.start.row) {
      text += bounds.block ? HARD_BREAK : (state.breaks[row - 1] ?? HARD_BREAK);
    }
    const line = state.lines[row] ?? "";
    const range = selectionOnRow(line, row, bounds);
    text += line.slice(range.start, range.end);
  }
  return text;
}

/** `y`: copy the selection, drop it and put the cursor on its first character. */
export function yankSelection(
  state: State,
  effects: ActionEffects,
  asLines?: boolean,
): State {
  const bounds = selectionBounds(state);
  const done: State = leaveVisual(state);
  if (bounds === null) return done;
  const wholeLines = asLines ?? bounds.linewise;
  const text = wholeLines
    ? rowsText(state, bounds.start.row, bounds.end.row)
    : selectionText(state, bounds);
  const cursor = wholeLines
    ? { row: lineAt(state.lines, state.breaks, bounds.start.row).start, col: 0 }
    : bounds.start;
  const shape = wholeLines ? "line" : bounds.block ? "block" : "char";
  return yanked(move(done, cursor), effects, text, shape);
}

/**
 * Text of a selection that stays on one row, or of a line selection, which a
 * wrap may carry onto several rows of the one line it covers; null otherwise.
 */
export function selectedText(state: State): string | null {
  const bounds = selectionBounds(state);
  if (bounds === null) return null;
  const oneRow = bounds.start.row === bounds.end.row;
  const oneLine = lineAt(state.lines, state.breaks, bounds.start.row).end;
  if (!oneRow && !(bounds.linewise && bounds.end.row <= oneLine)) return null;
  const text = selectionText(state, bounds).trim();
  return text === "" ? null : text;
}

/** The whole selection as one target, trimmed; null outside a visual mode. */
export function selectedContent(state: State): string | null {
  const bounds = selectionBounds(state);
  return bounds === null ? null : selectionText(state, bounds).trim();
}
