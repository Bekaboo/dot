/**
 * Key dispatch: one token in, either a state that waits for the next token or
 * the action that token completes.
 *
 * Counts, pending sequences, and the operator, mark and character arguments are
 * decided here; nothing in this file moves the cursor or runs a motion.
 */

import {
  isScreenAction,
  motionTarget,
  percentRow,
  runAction,
  runCharSearch,
  SCREEN_EDGES,
  screenRow,
} from "./actions.ts";
import type { Action, Keymap } from "./config.ts";
import { resolveKeys, typedChar } from "./config.ts";
import { jumped } from "./jumplist.ts";
import { markChar, markPos, setMark } from "./marks.ts";
import { handleSearchKey } from "./search.ts";
import {
  copyRange,
  copyRows,
  copyTo,
  linewiseRows,
  nothingToYank,
} from "./selection.ts";
import type { ActionEffects, MarkWaiting, Operator, State } from "./state.ts";
import { clearOperator, firstNonBlank, move } from "./state.ts";
import type { CharMotion } from "./text.ts";
import {
  FORWARD_CHAR_MOTIONS,
  isObjectPrefix,
  lineAt,
  OPPOSITE_CHAR_MOTION,
  searchStart,
  textObject,
} from "./text.ts";

/** Motions an operator takes as its range; any other action drops the operator. */
const MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "down",
  "up",
  "displayDown",
  "displayUp",
  "left",
  "right",
  "wordNext",
  "wordPrev",
  "wordEnd",
  "bigWordNext",
  "bigWordPrev",
  "bigWordEnd",
  "wordEndBack",
  "bigWordEndBack",
  "lineStart",
  "lineEnd",
  "displayLineStart",
  "displayLineEnd",
  "paragraphNext",
  "paragraphPrev",
  "sentenceNext",
  "sentencePrev",
  "matchBracket",
  "fileStart",
  "fileEnd",
  "userMessageNext",
  "userMessagePrev",
  "charNext",
  "charPrev",
  "tillNext",
  "tillPrev",
  "charNextRepeat",
  "charPrevRepeat",
]);

/** Motions that copy whole rows when an operator takes them. */
const LINEWISE_MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "down",
  "up",
  "displayDown",
  "displayUp",
  "fileStart",
  "fileEnd",
  "paragraphNext",
  "paragraphPrev",
  "userMessageNext",
  "userMessagePrev",
]);

/** Motions that leave the character they land on out of the operator's range. */
const EXCLUSIVE_MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "left",
  "right",
  "lineStart",
  "displayLineStart",
  "wordNext",
  "bigWordNext",
  "wordPrev",
  "bigWordPrev",
  "sentenceNext",
  "sentencePrev",
  "charPrev",
  "tillPrev",
]);

/** Exclusive motions that look ahead: stuck, they still keep the cursor's character. */
const FORWARD_MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "right",
  "wordNext",
  "bigWordNext",
  "sentenceNext",
]);

/** The character motions, by the action their keys run. */
const CHAR_MOTIONS: ReadonlyMap<Action, CharMotion> = new Map<
  Action,
  CharMotion
>([
  ["charNext", "f"],
  ["charPrev", "F"],
  ["tillNext", "t"],
  ["tillPrev", "T"],
]);

/** Digits up to 9999, as vim counts are. */
const MAX_COUNT = 9999;

/**
 * Handle one key token: hold it for a sequence, type into the search prompt, or
 * run the action it completes.
 *
 * @param state - Reader state.
 * @param token - Key token, as `normalizeKey` produces it.
 * @param keymap - Compiled keys.
 * @param styled - The chat's own rendering per transcript row, as the reader
 * last read it; empty when it is unknown.
 */
export function handleKey(
  state: State,
  effects: ActionEffects,
  token: string,
  keymap: Keymap,
  styled: readonly string[] = [],
): State {
  if (state.mode === "search") {
    return handleSearchKey(state, effects, token, keymap);
  }
  if (state.charWaiting !== null)
    return takeCharArgument(state, effects, token);
  if (state.markWaiting !== null) {
    return takeMarkKey(state, effects, token, state.markWaiting);
  }
  if (state.operator !== null) {
    return handleOperatorKey(state, effects, state.operator, token, keymap);
  }
  if (state.visualObject !== null) {
    return selectObject(state, state.visualObject, token);
  }
  const visual = state.mode !== "normal";
  const held = state.pending.length > 0;
  // `y` opens its operator before the keymap sees it: `y` is also the start of
  // `yy` and `y.`, so the keymap alone would only ever hold it.
  if (!(visual || held) && keymap.single.get(token) === "yank") {
    return startOperator(state, token);
  }
  // In a selection `i` and `a` name a text object, as vim's visual mode does.
  if (visual && !held && isObjectPrefix(token)) {
    return { ...state, visualObject: token };
  }
  // Digits in front of a key repeat it; `0` without a count is the line start.
  if (!held && isCountDigit(token, state.count)) {
    return { ...state, count: extendCount(state.count, token) };
  }
  const resolution = resolveKeys(keymap, state.pending, token, visual);
  if (resolution.action === undefined) {
    return { ...state, pending: resolution.pending };
  }
  // Esc drops keys held for a sequence or a count instead of closing the reader.
  if ((held || state.count !== null) && resolution.action === "cancel") {
    return { ...state, pending: [], count: null };
  }
  return runAction(
    { ...state, pending: [], count: null },
    countedAction(resolution.action, state.count !== null),
    effects,
    state.count ?? undefined,
    styled,
  );
}

/** `y`: hold the operator until its motion, object or second key arrives. */
function startOperator(state: State, key: string): State {
  return {
    ...state,
    operator: { count: state.count ?? 1, key, object: null },
    operatorKeys: [],
    count: null,
    pending: [],
  };
}

/**
 * A key after `y`: a count, a character motion's character, a text object, or
 * the motion the yank covers. Anything else drops the operator.
 */
function handleOperatorKey(
  state: State,
  effects: ActionEffects,
  operator: Operator,
  token: string,
  keymap: Keymap,
): State {
  if (token === "escape") return clearOperator(state);
  if (operator.object !== null) {
    const object = textObject(
      state.lines,
      state.breaks,
      state.cursor,
      operator.object,
      token,
      operator.count * (state.count ?? 1),
    );
    if (object === null) return clearOperator(state);
    return object.linewise
      ? copyRows(state, effects, object.start.row, object.end.row)
      : copyRange(state, effects, object.start, object.end);
  }
  if (state.operatorKeys.length === 0 && isObjectPrefix(token)) {
    return { ...state, operator: { ...operator, object: token } };
  }
  if (isCountDigit(token, state.count)) {
    return { ...state, count: extendCount(state.count, token) };
  }
  const times = operator.count * (state.count ?? 1);
  // The operator's own key is still a prefix, so `yy` and `y.` resolve as the
  // sequences the settings bind; a key that starts no sequence resolves alone.
  const held =
    state.operatorKeys.length > 0 ? state.operatorKeys : [operator.key];
  const resolution = resolveKeys(keymap, held, token, false);
  if (resolution.action === undefined) {
    return { ...state, operatorKeys: resolution.pending };
  }
  const action = countedAction(
    resolution.action,
    state.count !== null || operator.count > 1,
  );
  const moved: State = { ...state, operatorKeys: [], count: null };
  const kind = CHAR_MOTIONS.get(action);
  if (kind !== undefined) {
    return { ...moved, charWaiting: { kind, count: times } };
  }
  if (action === "charNextRepeat" || action === "charPrevRepeat") {
    return repeatOperatorCharSearch(moved, effects, action, times);
  }
  if (action === "yankLine") {
    return copyRows(
      state,
      effects,
      state.cursor.row,
      state.cursor.row + times - 1,
    );
  }
  if (action === "yankCode") {
    return runAction(clearOperator(state), "yankCode", effects);
  }
  // The percent jump is absolute, so a repeated motion would not scale it.
  if (action === "percentJump") {
    return copyRows(moved, effects, state.cursor.row, percentRow(moved, times));
  }
  // The screen motions measure from the viewport, so a count steps in from
  // their edge rather than repeating the motion; they copy whole rows.
  if (isScreenAction(action)) {
    const pos = screenRow(moved, SCREEN_EDGES[action], times);
    return copyRows(moved, effects, state.cursor.row, pos.row);
  }
  if (!MOTIONS.has(action)) return clearOperator(moved);
  const target = motionTarget(moved, action, times);
  if (target === null) return nothingToYank(moved, effects);
  if (LINEWISE_MOTIONS.has(action)) {
    const [start, end] = linewiseRows(
      moved.lines,
      action,
      state.cursor.row,
      target.pos.row,
    );
    return copyRows(moved, effects, start, end);
  }
  return copyTo(
    moved,
    effects,
    target.pos,
    !EXCLUSIVE_MOTIONS.has(action) || target.ranOut,
    FORWARD_MOTIONS.has(action),
  );
}

/**
 * The character after `f`, `F`, `t` or `T`: run the motion, or drop it when the
 * key is not a character.
 */
function takeCharArgument(
  state: State,
  effects: ActionEffects,
  token: string,
): State {
  const waiting = state.charWaiting;
  if (waiting === null) return state;
  const operator = state.operator;
  const bare: State = clearOperator({ ...state, charWaiting: null });
  const char = typedChar(token);
  if (char === null) return bare;
  const run = runCharSearch(
    bare,
    waiting.kind,
    char,
    waiting.count,
    state.cursor,
  );
  if (run.hit === null) {
    return operator === null ? run.state : nothingToYank(run.state, effects);
  }
  if (operator === null) return move(run.state, run.hit.pos);
  const forward = FORWARD_CHAR_MOTIONS.has(waiting.kind);
  return copyTo(run.state, effects, run.hit.pos, forward, forward);
}

/**
 * The character after `m`, `` ` ``, `` g` ``, `'` or `g'`: set the mark it
 * names, or jump to the one already set.
 */
function takeMarkKey(
  state: State,
  effects: ActionEffects,
  token: string,
  waiting: MarkWaiting,
): State {
  // Esc drops the pending key, as it drops a count or a held sequence.
  const bare: State = { ...state, markWaiting: null, count: null };
  if (token === "escape") return bare;
  const mark = markChar(token);
  if (mark === null) return bare;
  if (waiting === "set") return setMark(bare, effects, mark);
  const found = bare.marks.get(mark);
  if (found === undefined) {
    effects.notify(`Mark not set: ${mark}`);
    return bare;
  }
  const at = markPos(bare, found);
  // A line jump reaches the first non-blank of the whole line, wherever on it
  // the mark was set; a soft wrap makes that line several rows.
  const start = lineAt(bare.lines, bare.breaks, at.row).start;
  const line = firstNonBlank(bare, start);
  // `` g` `` and `g'` land where `` ` `` and `'` do but leave the jump list
  // alone, as vim's `:keepjumps`.
  switch (waiting) {
    case "exact":
      return jumped(bare, at);
    case "exactKeepJumps":
      return move(bare, at);
    case "line":
      return jumped(bare, line);
    case "lineKeepJumps":
      return move(bare, line);
  }
}

/** `y;` and `y,`: copy through the character the last search found. */
function repeatOperatorCharSearch(
  state: State,
  effects: ActionEffects,
  action: Action,
  count: number,
): State {
  const search = state.charSearch;
  if (search === null) return clearOperator(state);
  const kind =
    action === "charNextRepeat"
      ? search.kind
      : OPPOSITE_CHAR_MOTION[search.kind];
  const forward = FORWARD_CHAR_MOTIONS.has(kind);
  const run = runCharSearch(
    state,
    kind,
    search.char,
    count,
    searchStart(state.cursor, search.at, forward),
    search.kind,
  );
  return run.hit === null
    ? nothingToYank(run.state, effects)
    : copyTo(run.state, effects, run.hit.pos, forward, forward);
}

/** Whether `token` is a digit of a count: `0` only extends one already typed. */
function isCountDigit(token: string, count: number | null): boolean {
  if (!/^[0-9]$/.test(token)) return false;
  return token !== "0" || count !== null;
}

function extendCount(count: number | null, digit: string): number {
  return Math.min(MAX_COUNT, (count ?? 0) * 10 + Number(digit));
}

/**
 * The action a key runs, given the count typed before it: `%` doubles as the
 * percent jump, and the two are separate actions here.
 *
 * @param counted - Whether a count was typed, which `runAction` can no longer
 *   tell apart from a count of one.
 */
function countedAction(action: Action, counted: boolean): Action {
  return counted && action === "matchBracket" ? "percentJump" : action;
}

/**
 * The key after `i` or `a` in a selection: the object it names becomes the
 * selection, in the kind the object has -- a paragraph is linewise, the rest
 * charwise -- whatever the selection was before, as vim does.
 *
 * @param prefix - `i` for the inside of the object, `a` to include its delimiters.
 * @param token - The key naming the object, or a digit of the count.
 */
function selectObject(state: State, prefix: "i" | "a", token: string): State {
  if (isCountDigit(token, state.count)) {
    return { ...state, count: extendCount(state.count, token) };
  }
  const object = textObject(
    state.lines,
    state.breaks,
    state.cursor,
    prefix,
    token,
    state.count ?? 1,
  );
  const picked: State = { ...state, visualObject: null, count: null };
  // A key that names no object leaves the selection as it was.
  if (object === null) return picked;
  return {
    ...picked,
    mode: object.linewise ? "visual-line" : "visual",
    anchor: object.start,
    cursor: object.end,
    following: false,
  };
}
