/**
 * What a key does once it is resolved: the action table, and the motions,
 * scrolls and character searches that its cases run.
 *
 * Every case takes a `State` and answers with a `HandleResult`; Pi's side of a
 * key is an `Effect`, which the caller applies once the state is updated.
 */

import type { Action } from "./config.ts";
import {
  openSearch,
  repeatSearch,
  searchWithinSelection,
  searchWord,
} from "./search.ts";
import {
  blockText,
  leaveVisual,
  nothingToYank,
  reselect,
  SELECT_MODES,
  select,
  selectedContent,
  swapEnds,
  yanked,
  yankSelection,
} from "./selection.ts";
import type { HandleResult, State } from "./state.ts";
import {
  clampCol,
  clampTop,
  clusterStep,
  FOLD_ALL_MODES,
  FOLD_MODES,
  firstNonBlank,
  jumped,
  jumpTo,
  lastCluster,
  lastRow,
  maxTop,
  messageStart,
  move,
  scrollBy,
  scrollMargin,
  walkJumps,
} from "./state.ts";
import type {
  CharHit,
  CharMotion,
  ClassAt,
  MotionTarget,
  Pos,
} from "./text.ts";
import {
  bigClassAt,
  bracketAhead,
  charMotionTarget,
  clamp,
  classAt,
  FORWARD_CHAR_MOTIONS,
  fileAt,
  linkAt,
  MAX_COL,
  matchingBracket,
  nextPos,
  OPPOSITE_CHAR_MOTION,
  paragraphBackward,
  paragraphForward,
  parseFileRef,
  searchStart,
  targetOf,
  uriAt,
  wordBackward,
  wordEnd,
  wordEndBackward,
  wordForward,
} from "./text.ts";

/** The target under the cursor: the link the chat drew, else the text the row shows. */
function uriUnder(state: State, styled: readonly string[]): string | null {
  const row = state.cursor.row;
  const linked = linkAt(styled[row] ?? "", state.pad, state.cursor.col);
  return (
    (linked === null ? null : targetOf(linked)) ??
    uriAt(state.lines[row] ?? "", state.cursor.col)
  );
}

/**
 * Run a character search and remember it, so `;` and `,` repeat it from the
 * character it found; a search that found nothing is remembered too, as vim
 * does.
 */
export function runCharSearch(
  state: State,
  kind: CharMotion,
  char: string,
  count: number,
  from: Pos,
  remembered: CharMotion = kind,
): { state: State; hit: CharHit | null } {
  const hit = charMotionTarget(state.lines, from, kind, char, count);
  return {
    state: {
      ...state,
      charSearch: { kind: remembered, char, at: hit?.at ?? from },
    },
    hit,
  };
}

/** Repeat a motion `count` times, each step from where the last one ended. */
function repeatMotion(state: State, action: Action, count: number): State {
  const target = motionTarget(state, action, count);
  return target === null ? state : move(state, target.pos);
}

/**
 * Where `count` repetitions of a motion from the cursor end, carrying the wanted
 * column as a repeated motion does; null when the first one finds nothing.
 */
export function motionTarget(
  state: State,
  action: Action,
  count: number,
): MotionTarget | null {
  let pos: Pos & { want?: number } = state.cursor;
  let want = state.wantCol;
  let ranOut = false;
  const classOf = action === "bigWordNext" ? bigClassAt : classAt;
  for (let step = 0; step < Math.max(1, count); step++) {
    const next = motion({ ...state, cursor: pos, wantCol: want }, action);
    if (next === null) return step === 0 ? null : { pos, ranOut };
    if (action === "wordNext" || action === "bigWordNext") {
      ranOut = !hasWordAfter(state.lines, pos, classOf);
    }
    pos = next;
    want = next.want ?? null;
  }
  return { pos, ranOut };
}

/** Whether the buffer holds a word after the run `from` sits in. */
function hasWordAfter(
  lines: readonly string[],
  from: Pos,
  classOf: ClassAt,
): boolean {
  const cls = classOf(lines, from);
  let pos = nextPos(lines, from);
  while (pos !== null && cls !== 0 && classOf(lines, pos) === cls) {
    pos = nextPos(lines, pos);
  }
  for (; pos !== null; pos = nextPos(lines, pos)) {
    if (classOf(lines, pos) !== 0) return true;
  }
  return false;
}

/** The motions and jumps that a count simply repeats or scales. */
export function counted(
  state: State,
  action: Action,
  count: number,
): HandleResult | undefined {
  switch (action) {
    case "down":
    case "up":
    case "left":
    case "right":
    case "wordNext":
    case "wordPrev":
    case "wordEnd":
    case "bigWordNext":
    case "bigWordPrev":
    case "bigWordEnd":
    case "wordEndBack":
    case "bigWordEndBack":
    case "lineStart":
    case "lineEnd":
      return { state: repeatMotion(state, action, count) };
    case "paragraphNext":
    case "paragraphPrev": {
      // A counted paragraph motion still lands once, so it is one entry in the
      // jump list rather than one per paragraph crossed.
      const target = motionTarget(state, action, count);
      return { state: target === null ? state : jumped(state, target.pos) };
    }
    case "halfPageDown":
      return { state: scrollHalf(state, 1, count) };
    case "halfPageUp":
      return { state: scrollHalf(state, -1, count) };
    case "pageDown":
      return { state: scrollPage(state, 1, count) };
    case "pageUp":
      return { state: scrollPage(state, -1, count) };
    case "scrollDown":
      return { state: scrollBy(state, count) };
    case "scrollUp":
      return { state: scrollBy(state, -count) };
    case "userMessageNext":
    case "userMessagePrev": {
      const forward = action === "userMessageNext";
      let at = state;
      for (let step = 0; step < count; step++) {
        at = { ...at, cursor: messageStart(at, forward) };
      }
      return { state: jumped(state, at.cursor) };
    }
    case "searchNext":
    case "searchPrev": {
      const same = action === "searchNext";
      let result: HandleResult = { state };
      for (let step = 0; step < count; step++) {
        result = repeatSearch(result.state, same);
        if (result.state === state && step === 0) return result;
      }
      return result;
    }
    case "yankLine": {
      const row = state.cursor.row;
      return yanked(
        state,
        state.lines.slice(row, row + count).join("\n"),
        true,
      );
    }
  }
  return undefined;
}

/**
 * Run one action against the reader state.
 *
 * @param state - Current reader state.
 * @param action - Action to run, as the keymap names it.
 * @param count - Digits typed before the key; undefined when none.
 * @param styled - The chat's own rendering per transcript row, which the
 * `openUri` action reads a link's target from; empty when it is unknown.
 * @returns The next state and the side effect expected, if any.
 */
export function runAction(
  state: State,
  action: Action,
  count?: number,
  styled: readonly string[] = [],
): HandleResult {
  const times = count ?? 1;
  if (times > 1) {
    const repeated = counted(state, action, times);
    if (repeated !== undefined) return repeated;
  }
  switch (action) {
    case "close":
      return { state, effect: { type: "close", insert: false } };
    case "closeInsert":
      return { state, effect: { type: "close", insert: true } };
    case "quit":
    case "quitForce":
      return { state, effect: { type: "quit", force: action === "quitForce" } };
    case "restart":
      // A count is vim's `:restart!`, which restores no session; 9 is
      // `:restart! +qall!`, which leaves a running response unfinished.
      return {
        state,
        effect: {
          type: "restart",
          fresh: count !== undefined,
          force: count === 9,
        },
      };
    case "cancel":
      // The cancel keys leave a visual selection; outside one they close the reader.
      if (state.mode !== "normal") return { state: leaveVisual(state) };
      return { state, effect: { type: "close", insert: false } };
    case "select":
    case "selectLine":
    case "selectBlock":
      return select(state, SELECT_MODES[action]);
    case "reselect":
      return reselect(state);
    case "yank":
      return yankSelection(state);
    case "yankLine":
      return yanked(state, state.lines[state.cursor.row] ?? "", true);
    case "putAfter":
    case "putBefore":
      return {
        state,
        effect: {
          type: "paste",
          register: state.register,
          after: action === "putAfter",
        },
      };
    case "yankToEnd":
      // `Y` copies to the end of the row, except in a selection, where vim
      // copies the lines it covers.
      if (state.mode !== "normal") return yankSelection(state, true);
      return yanked(
        state,
        (state.lines[state.cursor.row] ?? "").slice(state.cursor.col),
        false,
      );
    case "swapEnds":
      return swapEnds(state);
    case "swapSides":
      return swapEnds(state, true);
    case "yankCode": {
      const text = blockText(state);
      // `y.` copies a whole chat block or code block, which puts as rows.
      return text === null ? nothingToYank(state) : yanked(state, text, true);
    }
    case "openUri": {
      const selection = selectedContent(state);
      const uri =
        selection === null ? uriUnder(state, styled) : targetOf(selection);
      if (uri === null) {
        const text =
          selection === null ? "No URI under cursor" : "No URI in selection";
        return { state, effect: { type: "notice", text } };
      }
      return {
        state: selection === null ? state : leaveVisual(state),
        effect: { type: "open-uri", uri },
      };
    }
    case "openFold":
    case "toggleFold":
    case "closeFold":
      // Folding moves rows under the selection, so it only acts outside one.
      return state.mode === "normal"
        ? { state, effect: { type: "fold", mode: FOLD_MODES[action] } }
        : { state };
    case "openAllFolds":
    case "closeAllFolds":
      return state.mode === "normal"
        ? { state, effect: { type: "foldAll", mode: FOLD_ALL_MODES[action] } }
        : { state };
    case "openFile": {
      const selection = selectedContent(state);
      const ref =
        selection === null
          ? fileAt(state.lines[state.cursor.row] ?? "", state.cursor.col)
          : parseFileRef(selection);
      if (ref === null) {
        const text =
          selection === null ? "No file under cursor" : "No file in selection";
        return { state, effect: { type: "notice", text } };
      }
      return {
        state: selection === null ? state : leaveVisual(state),
        effect: { type: "open-file", ...ref },
      };
    }
    case "halfPageDown":
      return { state: scrollHalf(state, 1) };
    case "halfPageUp":
      return { state: scrollHalf(state, -1) };
    case "pageDown":
      return { state: scrollPage(state, 1) };
    case "pageUp":
      return { state: scrollPage(state, -1) };
    case "scrollDown":
      return { state: scrollBy(state, 1) };
    case "scrollUp":
      return { state: scrollBy(state, -1) };
    case "topLine":
      return { state: viewportTop(state, 0) };
    case "centerLine":
      return { state: viewportTop(state, Math.floor(state.height / 2)) };
    case "bottomLine":
      return { state: viewportTop(state, state.height - 1) };
    case "userMessageNext":
      return { state: jumped(state, messageStart(state, true)) };
    case "userMessagePrev":
      return { state: jumped(state, messageStart(state, false)) };
    case "searchForward":
    case "searchBackward":
      return openSearch(state, action === "searchForward");
    case "searchForwardWithinSelection":
    case "searchBackwardWithinSelection":
      return searchWithinSelection(
        state,
        action === "searchForwardWithinSelection",
      );
    case "searchNext":
      return repeatSearch(state, true);
    case "searchPrev":
      return repeatSearch(state, false);
    case "percentJump":
      return { state: percentJump(state, times) };
    case "searchWordForward":
      return searchWord(state, true);
    case "searchWordBackward":
      return searchWord(state, false);
    case "clearSearch":
      // The pattern stays, as with `:nohlsearch`; the next search lights it up.
      return { state: { ...state, searchHighlight: false } };
    case "jumpBackward":
      return { state: walkJumps(state, -1) };
    case "jumpForward":
      return { state: walkJumps(state, 1) };
    case "setMark":
      return { state: { ...state, markWaiting: "set" } };
    case "jumpMark":
      return { state: { ...state, markWaiting: "exact" } };
    case "jumpMarkKeepJumps":
      return { state: { ...state, markWaiting: "exactKeepJumps" } };
    case "jumpMarkLine":
      return { state: { ...state, markWaiting: "line" } };
    case "jumpMarkLineKeepJumps":
      return { state: { ...state, markWaiting: "lineKeepJumps" } };
    case "fileStart":
    case "fileEnd": {
      // `3gg` and `5G` go to that line, as vim's do; without a count they go to
      // the end of the buffer the action names.
      const line = count ?? (action === "fileStart" ? 1 : lastRow(state) + 1);
      return { state: jumpTo(state, line - 1) };
    }
    case "paragraphNext":
    case "paragraphPrev":
    case "matchBracket": {
      // Vim's jump motions: each one is a place `ctrl+o` comes back to.
      const pos = motion(state, action);
      return pos === null ? { state } : { state: jumped(state, pos) };
    }
    case "charNext":
      return waitForChar(state, "f", times);
    case "charPrev":
      return waitForChar(state, "F", times);
    case "tillNext":
      return waitForChar(state, "t", times);
    case "tillPrev":
      return waitForChar(state, "T", times);
    case "charNextRepeat":
    case "charPrevRepeat":
      return repeatCharSearch(state, action, times);
  }
  const pos = motion(state, action);
  return pos === null ? { state } : { state: move(state, pos) };
}

/** Hold a character motion until its character arrives. */
function waitForChar(
  state: State,
  kind: CharMotion,
  count: number,
): HandleResult {
  return {
    state: { ...state, charWaiting: { kind, count: Math.max(1, count) } },
  };
}

/** `;` and `,`: run the last character search again, the second one the other way. */
function repeatCharSearch(
  state: State,
  action: Action,
  count: number,
): HandleResult {
  const search = state.charSearch;
  if (search === null) return { state };
  const kind =
    action === "charNextRepeat"
      ? search.kind
      : OPPOSITE_CHAR_MOTION[search.kind];
  const run = runCharSearch(
    state,
    kind,
    search.char,
    count,
    searchStart(state.cursor, search.at, FORWARD_CHAR_MOTIONS.has(kind)),
    search.kind,
  );
  return run.hit === null
    ? { state: run.state }
    : { state: move(run.state, run.hit.pos) };
}

/**
 * Row `count` percent into the transcript, by vim's `{count}%` formula
 * `(count * rows + 99) / 100`, in whole rows and clipped to the buffer.
 */
export function percentRow(state: Pick<State, "lines">, count: number): number {
  const rows = state.lines.length;
  const line = Math.floor((count * rows + 99) / 100);
  return clamp(line - 1, 0, Math.max(0, rows - 1));
}

/** Vim's `{count}%`: the first non-blank of the row `count` percent down. */
export function percentJump(state: State, count: number): State {
  const row = percentRow(state, count);
  return jumped(state, firstNonBlank(state, row));
}

export function motion(
  state: State,
  action: Action,
): (Pos & { want?: number }) | null {
  const lines = state.lines.length > 0 ? state.lines : [""];
  const { row, col } = state.cursor;
  const line = lines[row] ?? "";
  const vertical = (target: number): Pos & { want: number } => {
    const want = state.wantCol ?? col;
    const targetRow = clamp(target, 0, lines.length - 1);
    return { row: targetRow, col: clampCol(state, targetRow, want), want };
  };
  switch (action) {
    case "left":
      return { row, col: clusterStep(line, col, -1) };
    case "right":
      return { row, col: clusterStep(line, col, 1) };
    case "down":
      return vertical(row + 1);
    case "up":
      return vertical(row - 1);
    case "lineStart":
      return { row, col: 0 };
    case "lineEnd":
      return { row, col: lastCluster(line), want: MAX_COL };
    case "wordNext":
      return wordForward(lines, state.cursor);
    case "wordPrev":
      return wordBackward(lines, state.cursor);
    case "wordEnd":
      return wordEnd(lines, state.cursor);
    case "bigWordNext":
      return wordForward(lines, state.cursor, bigClassAt);
    case "bigWordPrev":
      return wordBackward(lines, state.cursor, bigClassAt);
    case "bigWordEnd":
      return wordEnd(lines, state.cursor, bigClassAt);
    case "wordEndBack":
      return wordEndBackward(lines, state.cursor);
    case "bigWordEndBack":
      return wordEndBackward(lines, state.cursor, bigClassAt);
    case "paragraphNext":
      return paragraphForward(lines, state.cursor);
    case "paragraphPrev":
      return paragraphBackward(lines, state.cursor);
    case "matchBracket": {
      const at = bracketAhead(lines, state.cursor);
      return at === null ? null : matchingBracket(lines, at);
    }
    case "userMessageNext":
      return messageStart(state, true);
    case "userMessagePrev":
      return messageStart(state, false);
    case "fileEnd":
      return { row: lines.length - 1, col: 0 };
    case "fileStart":
      return { row: 0, col: 0 };
  }
  return null;
}

/** ctrl+d / ctrl+u: move the viewport and the cursor by half a page. */
function scrollHalf(state: State, direction: 1 | -1, times = 1): State {
  return scrollLines(state, direction, Math.floor(state.height / 2) * times);
}

/** ctrl+f / ctrl+b: a page less two rows, so a few lines stay in view. */
function scrollPage(state: State, direction: 1 | -1, times = 1): State {
  return scrollLines(state, direction, (state.height - 2) * times);
}

/** Move the viewport and the cursor together by `lines` rows. */
function scrollLines(state: State, direction: 1 | -1, lines: number): State {
  const step = Math.max(1, lines);
  const top = clamp(state.top + direction * step, 0, maxTop(state));
  const row = clamp(state.cursor.row + direction * step, 0, lastRow(state));
  const want = state.wantCol ?? state.cursor.col;
  return move(
    { ...state, top },
    { row, col: clampCol(state, row, want), want },
  );
}

/**
 * Put the cursor's row `offset` rows below the top of the viewport, `scrolloff`
 * aside: `zt` and `zb` stop a margin short of the edge, as vim's do, and the
 * margin gives way only where the buffer itself does.
 */
function viewportTop(state: State, offset: number): State {
  const keep = scrollMargin(state);
  const top = clamp(
    state.cursor.row - offset,
    state.cursor.row - state.height + 1 + keep,
    state.cursor.row - keep,
  );
  return clampTop({ ...state, top });
}
