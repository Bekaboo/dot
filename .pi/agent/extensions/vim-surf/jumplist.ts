/**
 * The jump list: the cells `ctrl+o` walks back through and `ctrl+i` forward
 * through, and the jumps that put a cell on it.
 *
 * A jump records the cell it leaves and the cell it lands on, one entry per
 * row, as vim does.
 */

import type { State } from "./state.ts";
import { clampCol, lastRow, move } from "./state.ts";
import type { Pos } from "./text.ts";
import { clamp } from "./text.ts";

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

/**
 * Put the cursor on `row`, clamped to the buffer, as a jump. It lands on the
 * row's start, except in a Visual block, where it keeps the column the block
 * aims for so `ctrl+v G` grows the rectangle straight down.
 */
export function jumpTo(state: State, row: number): State {
  const target = clamp(Math.floor(row), 0, lastRow(state));
  if (state.mode !== "visual-block") {
    return jumped(state, { row: target, col: 0 });
  }
  const want = state.wantCol ?? state.cursor.col;
  return jumped(state, {
    row: target,
    col: clampCol(state, target, want),
    want,
  });
}
