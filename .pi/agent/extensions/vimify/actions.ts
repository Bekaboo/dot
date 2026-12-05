/**
 * What a key does once it is resolved: the action table, the motions, scrolls
 * and character searches its cases run, and opening what `gx`/`gf` found.
 *
 * Every case takes a `State` and answers with the next one, asking Pi and the
 * host through `ActionEffects`.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { TUI } from "@earendil-works/pi-tui";

import type { Action } from "./config.ts";
import { jumped, jumpTo, walkJumps } from "./jumplist.ts";
import {
  openSearch,
  repeatSearch,
  searchWithinSelection,
  searchWord,
} from "./search.ts";
import {
  leaveVisual,
  reselect,
  rowsText,
  SELECT_MODES,
  select,
  selectedContent,
  swapEnds,
  toLineEnd,
  yanked,
  yankSelection,
} from "./selection.ts";
import type { ActionEffects, OpenTarget, State } from "./state.ts";
import {
  clampCol,
  clampTop,
  clusterStep,
  FOLD_ALL_MODES,
  FOLD_MODES,
  firstNonBlank,
  lastCluster,
  lastRow,
  maxTop,
  move,
  type SectionEdge,
  scrollBy,
  scrollMargin,
  section,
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
  isUri,
  lineAt,
  lineOffset,
  linePos,
  linkAt,
  MAX_COL,
  matchingBracket,
  nextPos,
  OPPOSITE_CHAR_MOTION,
  paragraphBackward,
  paragraphForward,
  parseFileRef,
  searchStart,
  sentenceBackward,
  sentenceForward,
  softBreak,
  targetOf,
  uriAt,
  wordBackward,
  wordEnd,
  wordEndBackward,
  wordForward,
} from "./text.ts";

/** Where a keymap may dispatch an action. */
export type Zone = "reader" | "prompt";

/**
 * What an action does, its keys aside.
 *
 * @param action - The name the key resolved to, which a count may refine, as
 *   `%` refines to `percentJump`.
 * @param count - Digits typed before the key, undefined when none: `5G` goes to
 *   line five, `G` to the end of the buffer.
 */
export type ActionRun = (
  state: State,
  action: string,
  effects: ActionEffects,
  count: number | undefined,
  styled: readonly string[],
) => State;

/** One registered action: its name, where it runs, and what it does. */
export interface ActionDefinition {
  readonly name: string;
  readonly zones: readonly Zone[];
  readonly run: ActionRun;
}

const registered = new Map<string, ActionDefinition>();

/**
 * Register one action.
 *
 * @throws Error when the name is taken or no zone is given: both are bugs in
 *   the registering module, not settings errors.
 */
export function registerAction(definition: ActionDefinition): void {
  if (registered.has(definition.name))
    throw new Error(`action ${definition.name}: already registered`);
  if (definition.zones.length === 0)
    throw new Error(`action ${definition.name}: not in any zone`);
  registered.set(definition.name, definition);
}

/** Every registered action, in registration order. */
export function actionDefinitions(): readonly ActionDefinition[] {
  return [...registered.values()];
}

/** The end of a section each motion lands on, and which way it goes. */
const SECTION_MOTIONS: Record<
  "sectionNext" | "sectionPrev" | "sectionEndNext" | "sectionEndPrev",
  readonly [SectionEdge, boolean]
> = {
  sectionNext: ["start", true],
  sectionPrev: ["start", false],
  sectionEndNext: ["end", true],
  sectionEndPrev: ["end", false],
};

/** The target under the cursor: the link the chat drew, else the text of its line. */
function uriUnder(state: State, styled: readonly string[]): string | null {
  const row = state.cursor.row;
  const linked = linkAt(styled[row] ?? "", state.pad, state.cursor.col);
  if (linked !== null) return targetOf(linked);
  const line = lineAt(state.lines, state.breaks, row);
  return uriAt(line.text, lineOffset(line, state.cursor));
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
  const hit = charMotionTarget(
    state.lines,
    from,
    kind,
    char,
    count,
    state.breaks,
  );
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
    // `)` answers with the target itself, which also says whether it ran out.
    if (action === "sentenceNext") {
      const target = sentenceForward(state.lines, pos, state.breaks);
      pos = target.pos;
      ranOut = target.ranOut;
      continue;
    }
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
function counted(
  state: State,
  action: Action,
  effects: ActionEffects,
  count: number,
): State | undefined {
  switch (action) {
    case "down":
    case "up":
    case "downOrNextPrompt":
    case "upOrPrevPrompt":
    case "displayDown":
    case "displayUp":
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
    case "displayLineStart":
    case "displayLineEnd":
      return repeatMotion(state, action, count);
    case "paragraphNext":
    case "paragraphPrev":
    case "sentenceNext":
    case "sentencePrev": {
      // A counted paragraph or sentence motion still lands once, so it is one
      // entry in the jump list rather than one per block or sentence crossed.
      const target = motionTarget(state, action, count);
      return target === null ? state : jumped(state, target.pos);
    }
    case "halfPageDown":
      return scrollHalf(state, 1, count);
    case "halfPageUp":
      return scrollHalf(state, -1, count);
    case "pageDown":
      return scrollPage(state, 1, count);
    case "pageUp":
      return scrollPage(state, -1, count);
    case "scrollDown":
      return scrollBy(state, count);
    case "scrollUp":
      return scrollBy(state, -count);
    case "sectionNext":
    case "sectionPrev":
    case "sectionEndNext":
    case "sectionEndPrev": {
      const [edge, forward] = SECTION_MOTIONS[action];
      let at = state;
      for (let step = 0; step < count; step++) {
        at = { ...at, cursor: section(at, edge, forward) };
      }
      return jumped(state, at.cursor);
    }
    case "searchNext":
    case "searchPrev": {
      const same = action === "searchNext";
      let result: State = state;
      for (let step = 0; step < count; step++) {
        result = repeatSearch(result, effects, same);
        if (result === state && step === 0) return result;
      }
      return result;
    }
    case "yankLine": {
      const row = state.cursor.row;
      return yanked(
        state,
        effects,
        rowsText(state, row, row + count - 1),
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
  effects: ActionEffects,
  count?: number,
  styled: readonly string[] = [],
): State {
  const times = count ?? 1;
  if (times > 1) {
    const repeated = counted(state, action, effects, times);
    if (repeated !== undefined) return repeated;
  }
  switch (action) {
    case "close":
      effects.close(false, state.cursor);
      return state;
    case "closeInsert":
      effects.close(true, state.cursor);
      return state;
    case "quit":
    case "quitForce":
      if (effects.leave({ type: "quit", force: action === "quitForce" })) {
        effects.close(false, state.cursor);
      }
      return state;
    case "restart": {
      // A count is vim's `:restart!`, which restores no session; 9 is
      // `:restart! +qall!`, which leaves a running response unfinished.
      const restart = {
        type: "restart" as const,
        fresh: count !== undefined,
        force: count === 9,
      };
      if (effects.leave(restart)) effects.close(false, state.cursor);
      return state;
    }
    case "cancel":
      // The cancel keys leave a visual selection; outside one they close the reader.
      if (state.mode !== "normal") return leaveVisual(state);
      effects.close(false, state.cursor);
      return state;
    case "select":
    case "selectLine":
    case "selectBlock":
      return select(state, SELECT_MODES[action]);
    case "reselect":
      return reselect(state);
    case "yank":
      return yankSelection(state, effects);
    case "yankLine":
      return yanked(
        state,
        effects,
        rowsText(state, state.cursor.row, state.cursor.row),
        true,
      );
    case "putAfter":
    case "putBefore":
      effects.paste(state.register, action === "putAfter", times);
      return state;
    case "yankToEnd":
      // `Y` copies to the end of the line, except in a selection, where vim
      // copies the lines it covers.
      if (state.mode !== "normal") return yankSelection(state, effects, true);
      return yanked(state, effects, toLineEnd(state), false);
    case "swapEnds":
      return swapEnds(state);
    case "swapSides":
      return swapEnds(state, true);
    case "openUri": {
      const selection = selectedContent(state);
      const uri =
        selection === null ? uriUnder(state, styled) : targetOf(selection);
      if (uri === null) {
        const text =
          selection === null ? "No URI under cursor" : "No URI in selection";
        effects.notify(text);
        return state;
      }
      effects.open({ type: "open-uri", uri });
      return selection === null ? state : leaveVisual(state);
    }
    case "openFold":
    case "toggleFold":
    case "closeFold":
      // Folding moves rows under the selection, so it only acts outside one.
      if (state.mode === "normal") effects.fold(FOLD_MODES[action]);
      return state;
    case "openAllFolds":
    case "closeAllFolds":
      if (state.mode === "normal") effects.foldAll(FOLD_ALL_MODES[action]);
      return state;
    case "openFile": {
      const selection = selectedContent(state);
      const line = lineAt(state.lines, state.breaks, state.cursor.row);
      const ref =
        selection === null
          ? fileAt(line.text, lineOffset(line, state.cursor))
          : parseFileRef(selection);
      if (ref === null) {
        const text =
          selection === null ? "No file under cursor" : "No file in selection";
        effects.notify(text);
        return state;
      }
      effects.open({ type: "open-file", ...ref });
      return selection === null ? state : leaveVisual(state);
    }
    case "halfPageDown":
      return scrollHalf(state, 1);
    case "halfPageUp":
      return scrollHalf(state, -1);
    case "pageDown":
      return scrollPage(state, 1);
    case "pageUp":
      return scrollPage(state, -1);
    case "scrollDown":
      return scrollBy(state, 1);
    case "scrollUp":
      return scrollBy(state, -1);
    case "topLine":
      return viewportTop(state, 0);
    case "centerLine":
      return viewportTop(state, Math.floor(state.height / 2));
    case "bottomLine":
      return viewportTop(state, state.height - 1);
    case "screenTop":
    case "screenMiddle":
    case "screenBottom":
      return move(state, screenRow(state, SCREEN_EDGES[action], times));
    case "sectionNext":
    case "sectionPrev":
    case "sectionEndNext":
    case "sectionEndPrev": {
      const [edge, forward] = SECTION_MOTIONS[action];
      return jumped(state, section(state, edge, forward));
    }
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
      return repeatSearch(state, effects, true);
    case "searchPrev":
      return repeatSearch(state, effects, false);
    case "percentJump":
      return percentJump(state, times);
    case "searchWordForward":
      return searchWord(state, effects, true);
    case "searchWordBackward":
      return searchWord(state, effects, false);
    case "clearSearch":
      // The pattern stays, as with `:nohlsearch`; the next search lights it up.
      return { ...state, searchHighlight: false };
    case "jumpBackward":
      return walkJumps(state, -1);
    case "jumpForward":
      return walkJumps(state, 1);
    case "setMark":
      return { ...state, markWaiting: "set" };
    case "jumpMark":
      return { ...state, markWaiting: "exact" };
    case "jumpMarkKeepJumps":
      return { ...state, markWaiting: "exactKeepJumps" };
    case "jumpMarkLine":
      return { ...state, markWaiting: "line" };
    case "jumpMarkLineKeepJumps":
      return { ...state, markWaiting: "lineKeepJumps" };
    case "fileStart":
    case "fileEnd": {
      // `3gg` and `5G` go to that line, as vim's do; without a count they go to
      // the end of the buffer the action names.
      const line = count ?? (action === "fileStart" ? 1 : lastRow(state) + 1);
      return jumpTo(state, line - 1);
    }
    case "paragraphNext":
    case "paragraphPrev":
    case "sentenceNext":
    case "sentencePrev":
    case "matchBracket": {
      // Vim's jump motions: each one is a place `ctrl+o` comes back to.
      const pos = motion(state, action);
      return pos === null ? state : jumped(state, pos);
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
  return pos === null ? state : move(state, pos);
}

/** Hold a character motion until its character arrives. */
function waitForChar(state: State, kind: CharMotion, count: number): State {
  return { ...state, charWaiting: { kind, count: Math.max(1, count) } };
}

/** `;` and `,`: run the last character search again, the second one the other way. */
function repeatCharSearch(state: State, action: Action, count: number): State {
  const search = state.charSearch;
  if (search === null) return state;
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
  return run.hit === null ? run.state : move(run.state, run.hit.pos);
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
function percentJump(state: State, count: number): State {
  const row = percentRow(state, count);
  return jumped(state, firstNonBlank(state, row));
}

function motion(
  state: State,
  action: Action,
): (Pos & { want?: number }) | null {
  const lines = state.lines.length > 0 ? state.lines : [""];
  const { row, col } = state.cursor;
  const line = lines[row] ?? "";
  const here = lineAt(lines, state.breaks, row);
  const vertical = (target: number): (Pos & { want: number }) | null => {
    const want = state.wantCol ?? col;
    if (target < 0 || target >= lines.length) return null;
    return { row: target, col: clampCol(state, target, want), want };
  };
  // A line motion aims for the wanted column on the line next to this one, so
  // it lands on the row of that line which holds it.
  const lineStep = (target: number): (Pos & { want: number }) | null => {
    const want = state.wantCol ?? col;
    if (target < 0 || target >= lines.length) return null;
    const next = lineAt(lines, state.breaks, target);
    const at = Math.min(want, Math.max(0, next.text.length - 1));
    return { ...linePos(lines, next, at), want };
  };
  // `h` and `l` step a character of the line, which a soft wrap carries onto
  // the next row and a line break ends.
  const sideways = (step: 1 | -1): Pos => {
    const at = clusterStep(line, col, step);
    if (at !== col) return { row, col: at };
    if (step > 0 && softBreak(state.breaks, row) && row + 1 < lines.length) {
      return { row: row + 1, col: 0 };
    }
    if (step < 0 && row > 0 && softBreak(state.breaks, row - 1)) {
      return { row: row - 1, col: lastCluster(lines[row - 1] ?? "") };
    }
    return { row, col: at };
  };
  switch (action) {
    case "left":
      return sideways(-1);
    case "right":
      return sideways(1);
    case "down":
    case "downOrNextPrompt":
      return lineStep(here.end + 1);
    case "up":
    case "upOrPrevPrompt":
      return lineStep(here.start - 1);
    case "lineStart":
      return { row: here.start, col: 0 };
    case "lineEnd":
      return {
        row: here.end,
        col: lastCluster(lines[here.end] ?? ""),
        want: MAX_COL,
      };
    case "displayDown":
      return vertical(row + 1);
    case "displayUp":
      return vertical(row - 1);
    case "displayLineStart":
      return { row, col: 0 };
    case "displayLineEnd":
      return { row, col: lastCluster(line), want: MAX_COL };
    case "wordNext":
      return wordForward(lines, state.cursor, classAt, state.breaks);
    case "wordPrev":
      return wordBackward(lines, state.cursor, classAt, state.breaks);
    case "wordEnd":
      return wordEnd(lines, state.cursor, classAt, state.breaks);
    case "bigWordNext":
      return wordForward(lines, state.cursor, bigClassAt, state.breaks);
    case "bigWordPrev":
      return wordBackward(lines, state.cursor, bigClassAt, state.breaks);
    case "bigWordEnd":
      return wordEnd(lines, state.cursor, bigClassAt, state.breaks);
    case "wordEndBack":
      return wordEndBackward(lines, state.cursor, classAt, state.breaks);
    case "bigWordEndBack":
      return wordEndBackward(lines, state.cursor, bigClassAt, state.breaks);
    case "paragraphNext":
      return paragraphForward(lines, state.cursor);
    case "paragraphPrev":
      return paragraphBackward(lines, state.cursor);
    case "sentenceNext":
      return sentenceForward(lines, state.cursor, state.breaks).pos;
    case "sentencePrev":
      return sentenceBackward(lines, state.cursor, state.breaks);
    case "matchBracket": {
      const at = bracketAhead(lines, state.cursor, state.breaks);
      return at === null ? null : matchingBracket(lines, at);
    }
    case "sectionNext":
    case "sectionPrev":
    case "sectionEndNext":
    case "sectionEndPrev": {
      const [edge, forward] = SECTION_MOTIONS[action];
      return section(state, edge, forward);
    }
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

/** The viewport edge a screen motion aims for. */
export type ScreenEdge = "top" | "middle" | "bottom";

/** The screen motions: vim's `H`, `M` and `L`. */
export type ScreenAction = "screenTop" | "screenMiddle" | "screenBottom";

export const SCREEN_EDGES: Record<ScreenAction, ScreenEdge> = {
  screenTop: "top",
  screenMiddle: "middle",
  screenBottom: "bottom",
};

export const isScreenAction = (action: Action): action is ScreenAction =>
  action in SCREEN_EDGES;

/**
 * Where `H`, `M` and `L` put the cursor: the viewport's first, middle or last
 * row, `scrolloff` aside, on the row's first non-blank. `count` steps further
 * in from its edge for `H` and `L`; `M` ignores it, as vim's does.
 *
 * A margin gives way only where the buffer does -- nothing keeps the cursor
 * from the first row with the buffer's top in view, nor from the last with its
 * end in view -- which is what vim's `cursor_correct()` does.
 */
export function screenRow(state: State, edge: ScreenEdge, count = 1): Pos {
  const keep = scrollMargin(state);
  const top = state.top;
  const last = lastRow(state);
  const bottom = Math.min(top + state.height - 1, last);
  const first = top + (top === 0 ? 0 : keep);
  const band = bottom - (bottom === last ? 0 : keep);
  const base =
    edge === "top"
      ? top + count - 1
      : edge === "middle"
        ? top + Math.floor((bottom - top) / 2)
        : bottom - (count - 1);
  return firstNonBlank(state, clamp(base, first, band));
}

interface OpenDeps {
  cwd: string;
  home: string;
  tui: TUI;
}

/** Detached desktop opener; resolves once the process has started. */
function launch(command: string, args: string[]): Promise<void> {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", failed);
    child.once("spawn", () => {
      child.unref();
      done();
    });
  });
}

/** The command that hands a target to the platform's own handler. */
function opener(): { command: string; args: string[] } {
  // Termux opens targets with `termux-open` and has no `xdg-open`, and its
  // Node build reports Android as a platform of its own, so the env marker is
  // what names it.
  if (process.env.TERMUX_VERSION) return { command: "termux-open", args: [] };
  switch (process.platform) {
    case "darwin":
      return { command: "open", args: [] };
    case "win32":
      // `cmd /c start` re-parses its target as shell text, so a URI a
      // transcript can put under the cursor would reach cmd.exe as `&`, `|`
      // or `^`; the protocol handler hands the target over instead, as
      // pi opens Windows targets itself.
      return { command: "rundll32", args: ["url.dll,FileProtocolHandler"] };
    default:
      return { command: "xdg-open", args: [] };
  }
}

/**
 * Hand `uri` to the platform's own handler, detached: a browser for a URL, the
 * default app for a file or a directory.
 */
async function openWithSystem(uri: string): Promise<void> {
  const app = opener();
  await launch(app.command, [...app.args, uri]);
}

/** A `$VAR` or `${VAR}` in a path, which expands from the environment. */
const ENV_VAR = /\$(?:\{(\w+)\}|(\w+))/g;

/**
 * `~`, `$VAR` and `${VAR}` expanded: the first from `home`, the rest from the
 * environment. A variable the environment does not have stays as it is, so the
 * reader's "File not found" names what the transcript actually said.
 */
function expandTarget(path: string, home: string): string {
  const atHome = path === "~" || path.startsWith("~/");
  const rest = atHome ? path.replace(/^~\/?/, "") : path;
  const expanded = rest.replace(
    ENV_VAR,
    (text, braced, plain) => process.env[braced ?? plain] ?? text,
  );
  return atHome ? join(home, expanded) : expanded;
}

/** `~` and `$VARS` expand from the home directory and the environment; other paths resolve against Pi's cwd. */
export function resolveTarget(path: string, cwd: string, home: string): string {
  const expanded = expandTarget(path, home);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Run the editor in the foreground with the TUI stopped, then resume the reader. */
function runEditor(tui: TUI, command: string, args: string[]): void {
  tui.stop();
  try {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const reason =
        result.signal === null
          ? `exit ${result.status}`
          : `signal ${result.signal}`;
      throw new Error(reason);
    }
  } finally {
    tui.start();
    tui.requestRender(true);
  }
}

/**
 * Open what `gx` found, or the file `gf` found; throws with a message the reader shows.
 *
 * A URI is the system handler's own to read, so it goes as it stands: a browser
 * takes `https:`, `mailto:` and the rest, the desktop takes `file:`. A path
 * expands from `~` or Pi's cwd first and must exist, then the handler opens it
 * in its default app, as nvim's `gx` does.
 *
 * `gf`'s file goes to `$VISUAL`/`$EDITOR` when one is set, split on whitespace,
 * with the line as `+line`: the vi family's syntax. Editors that take
 * `path:line` instead are reached through a wrapper script in the variable.
 */
export async function openTarget(
  target: OpenTarget,
  deps: OpenDeps,
): Promise<void> {
  if (target.type === "open-uri") {
    if (isUri(target.uri)) {
      await openWithSystem(target.uri);
      return;
    }
    const path = resolveTarget(target.uri, deps.cwd, deps.home);
    if (!existsSync(path)) throw new Error(`File not found: ${target.uri}`);
    await openWithSystem(path);
    return;
  }
  const path = resolveTarget(target.path, deps.cwd, deps.home);
  if (!existsSync(path)) throw new Error(`File not found: ${target.path}`);
  const editor = (process.env.VISUAL || process.env.EDITOR || "").trim();
  if (editor !== "") {
    const [command, ...args] = editor.split(/\s+/);
    const at = target.line === undefined ? [] : [`+${target.line}`];
    runEditor(deps.tui, command, [...args, ...at, path]);
    return;
  }
  await openWithSystem(path);
}
