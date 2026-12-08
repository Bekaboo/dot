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
  runCharSearch,
  SCREEN_EDGES,
  screenRow,
} from "./actions.ts";
import type { Action, Keymap, Resolution } from "./config.ts";
import { resolveKeys, typedChar } from "./config.ts";
import { jumped } from "./jumplist.ts";
import { markChar, markPos, setMark } from "./marks.ts";
import { handleSearchKey } from "./search.ts";
import { charRange, copyRange, copyRows, linewiseRows } from "./selection.ts";
import type {
  ActionEffects,
  MarkWaiting,
  Operator,
  OperatorApplier,
  OperatorRange,
  State,
} from "./state.ts";
import { clearOperator, firstNonBlank, isVisualMode, move } from "./state.ts";
import type { CharMotion, MotionTarget, ObjectDefinition } from "./text.ts";
import {
  bigClassAt,
  classAt,
  FORWARD_CHAR_MOTIONS,
  lineAt,
  OPPOSITE_CHAR_MOTION,
  searchStart,
} from "./text.ts";

/** Motions an operator takes as its range; any other action drops the operator. */
const MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "down",
  "up",
  "downOrNextPrompt",
  "upOrPrevPrompt",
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
  "sectionNext",
  "sectionPrev",
  "sectionEndNext",
  "sectionEndPrev",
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
  "downOrNextPrompt",
  "upOrPrevPrompt",
  "displayDown",
  "displayUp",
  "fileStart",
  "fileEnd",
  "paragraphNext",
  "paragraphPrev",
  "sectionNext",
  "sectionPrev",
  "sectionEndNext",
  "sectionEndPrev",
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
 * Actions that open an operator and wait for its motion or object. The shifts
 * are operators too: `>` and `<` take any motion or object and always cover
 * whole rows, so their keymap entry is also their double-key form (`>>`).
 */
const OPERATOR_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  "yank",
  "delete",
  "change",
  "indentLine",
  "outdentLine",
]);

/** Whether an action opens an operator, waiting for the motion it covers. */
export function opensOperator(name: string): boolean {
  return OPERATOR_ACTIONS.has(name as Action);
}

/** A zone's own runner: the prompt editor's editing keys. */
export type ZoneRunner = (
  state: State,
  action: Action,
  effects: ActionEffects,
  count?: number,
  styled?: readonly string[],
) => State | undefined;

/** What runs the actions a keymap resolves; the prompt editor runs its own first. */
export interface Dispatch {
  readonly run?: ZoneRunner;
  readonly operate?: OperatorApplier;
}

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
  dispatch: Dispatch = {},
): State {
  const run = dispatch.run;
  const operate = dispatch.operate ?? yankOperator;
  if (state.mode === "search") {
    return handleSearchKey(state, effects, token, keymap);
  }
  if (state.charWaiting !== null)
    return takeCharArgument(state, effects, token, operate);
  if (state.markWaiting !== null) {
    return takeMarkKey(state, effects, token, state.markWaiting);
  }
  if (state.operator !== null) {
    return handleOperatorKey(
      state,
      effects,
      state.operator,
      token,
      keymap,
      operate,
    );
  }
  // INSERT types: a digit there is text, not a count.
  const typing = state.mode === "insert" || state.mode === "replace";
  const visual = isVisualMode(state.mode);
  const held = state.pending.length > 0;
  // In a selection an object's keys name what it selects, as vim's visual mode
  // does; a key that names none ends the keys held for one.
  if (visual && !held) {
    if (state.objectKeys.length > 0 && isCountDigit(token, state.count)) {
      return { ...state, count: extendCount(state.count, token) };
    }
    const object = resolveObjectKeys(keymap, state.objectKeys, token);
    if (object.action !== undefined) return selectObject(state, object.action);
    if (object.pending.length > 0) {
      return { ...state, objectKeys: object.pending };
    }
    if (state.objectKeys.length > 0) {
      return { ...state, objectKeys: [], count: null };
    }
  }
  // An operator opens before the keymap sees it: `y` is also the start of
  // `yy`, so the keymap alone would only ever hold it.
  const opens = keymap.single.get(token)?.name;
  if (!(visual || held) && opens !== undefined && opensOperator(opens)) {
    return startOperator(state, token, opens as Action);
  }
  // Digits in front of a key repeat it; `0` without a count is the line start.
  // INSERT has no counts: a digit there is text unless its keymap takes it.
  if (!held && !typing && isCountDigit(token, state.count)) {
    return { ...state, count: extendCount(state.count, token) };
  }
  const resolution = resolveKeys(keymap, state.pending, token, visual);
  const definition = resolution.action;
  if (definition === undefined) {
    return { ...state, pending: resolution.pending };
  }
  // Esc drops keys held for a sequence or a count instead of closing the reader.
  if ((held || state.count !== null) && definition.name === "cancel") {
    return { ...state, pending: [], count: null };
  }
  const action = countedAction(definition.name, state.count !== null) as Action;
  const next = { ...state, pending: [], count: null };
  return (
    run?.(next, action, effects, state.count ?? undefined, styled) ??
    definition.run(next, action, effects, state.count ?? undefined, styled)
  );
}

/** An operator holds until its motion, object or second key arrives. */
function startOperator(state: State, key: string, action: Action): State {
  return {
    ...state,
    operator: {
      count: state.count ?? 1,
      key,
      action,
      force: false,
    },
    operatorKeys: [],
    count: null,
    pending: [],
  };
}

/**
 * A key after an operator: a count, a character motion's character, a text
 * object, or the motion the operator covers. Anything else drops it.
 */
function handleOperatorKey(
  state: State,
  effects: ActionEffects,
  operator: Operator,
  token: string,
  keymap: Keymap,
  operate: OperatorApplier,
): State {
  if (token === "escape") return clearOperator(state);
  if (isCountDigit(token, state.count)) {
    return { ...state, count: extendCount(state.count, token) };
  }
  // A text object's keys name the operator's range; a key that names none ends
  // the keys held for one, as vim drops an operator it cannot complete.
  if (state.operatorKeys.length === 0) {
    const resolution = resolveObjectKeys(keymap, state.objectKeys, token);
    if (resolution.action !== undefined) {
      return operateObject(
        state,
        effects,
        operator,
        resolution.action,
        operate,
      );
    }
    if (resolution.pending.length > 0) {
      return { ...state, objectKeys: resolution.pending };
    }
    if (state.objectKeys.length > 0) return clearOperator(state);
  }
  const times = operator.count * (state.count ?? 1);
  // The operator's own key is still a prefix, so `yy` resolves as the sequence
  // the settings bind; a key that starts no sequence resolves alone.
  const held =
    state.operatorKeys.length > 0
      ? state.operatorKeys
      : operator.force
        ? []
        : [operator.key];
  const resolution = resolveKeys(keymap, held, token, false);
  if (resolution.action === undefined) {
    // A key that starts no sequence drops the operator, as vim does; a prefix
    // is held until the sequence completes.
    return resolution.pending.length === 0
      ? clearOperator(state)
      : { ...state, operatorKeys: resolution.pending };
  }
  const action = countedAction(
    resolution.action.name,
    state.count !== null || operator.count > 1,
  ) as Action;
  // `v` after an operator forces its motion characterwise and inclusive.
  if (action === "select" && !operator.force) {
    return { ...state, operator: { ...operator, force: true } };
  }
  const moved: State = {
    ...state,
    operator,
    operatorKeys: [],
    count: null,
  };
  const kind = CHAR_MOTIONS.get(action);
  if (kind !== undefined) {
    return { ...moved, charWaiting: { kind, count: times } };
  }
  if (action === "charNextRepeat" || action === "charPrevRepeat") {
    return repeatOperatorCharSearch(moved, effects, action, times, operate);
  }
  // A second operator key, or its linewise sequence, covers whole rows.
  if (action === operator.action || action === "yankLine") {
    return operate(
      clearOperator(moved),
      effects,
      operator.action,
      rowsRange(state.cursor.row, state.cursor.row + times - 1),
    );
  }
  // The percent jump is absolute, so a repeated motion would not scale it.
  if (action === "percentJump") {
    return operate(
      clearOperator(moved),
      effects,
      operator.action,
      rowsRange(state.cursor.row, percentRow(moved, times)),
    );
  }
  // The screen motions measure from the viewport, so a count steps in from
  // their edge rather than repeating the motion; they cover whole rows.
  if (isScreenAction(action)) {
    const pos = screenRow(moved, SCREEN_EDGES[action], times);
    return operate(
      clearOperator(moved),
      effects,
      operator.action,
      rowsRange(state.cursor.row, pos.row),
    );
  }
  if (!MOTIONS.has(action)) return clearOperator(moved);
  const motion = changeWordMotion(moved, action, operator);
  const target = motionTarget(moved, motion, times);
  if (target === null) {
    return operate(clearOperator(moved), effects, operator.action, null);
  }
  if (LINEWISE_MOTIONS.has(action) && !operator.force) {
    const [start, end] = linewiseRows(
      moved.lines,
      action,
      state.cursor.row,
      target.pos.row,
    );
    return operate(
      clearOperator(moved),
      effects,
      operator.action,
      rowsRange(start, end),
    );
  }
  return operate(
    clearOperator(moved),
    effects,
    operator.action,
    charOperatorRange(
      moved,
      target,
      operator.force || !EXCLUSIVE_MOTIONS.has(motion) || target.ranOut,
      FORWARD_MOTIONS.has(motion),
    ),
  );
}

/** A whole-row range for an operator. */
function rowsRange(start: number, end: number): OperatorRange {
  return {
    start: { row: start, col: 0 },
    end: { row: end, col: 0 },
    linewise: true,
  };
}

/** `cw` changes to the word's end, while `dw` takes the space past it. */
function changeWordMotion(
  state: State,
  action: Action,
  operator: Operator,
): Action {
  if (operator.action !== "change") return action;
  if (action === "wordNext") {
    return classAt(state.lines, state.cursor) === 0 ? action : "wordEnd";
  }
  if (action === "bigWordNext") {
    return bigClassAt(state.lines, state.cursor) === 0 ? action : "bigWordEnd";
  }
  return action;
}

/** The characters a motion covers under an operator, or null when it covers none. */
function charOperatorRange(
  state: State,
  target: MotionTarget,
  inclusive: boolean,
  forward: boolean,
): OperatorRange | null {
  const range = charRange(
    state.lines,
    state.cursor,
    target.pos,
    inclusive,
    forward,
  );
  return range === null ? null : { ...range, linewise: false };
}

/** The reader's only operator: a yank, through the clipboard and the register. */
function yankOperator(
  state: State,
  effects: ActionEffects,
  _action: Action,
  range: OperatorRange | null,
): State {
  if (range === null) {
    effects.notify("Nothing to yank");
    return clearOperator(state);
  }
  return range.linewise
    ? copyRows(state, effects, range.start.row, range.end.row)
    : copyRange(state, effects, range.start, range.end);
}

/**
 * The character after `f`, `F`, `t` or `T`: run the motion, or drop it when the
 * key is not a character.
 */
function takeCharArgument(
  state: State,
  effects: ActionEffects,
  token: string,
  operate: OperatorApplier,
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
    return operator === null
      ? run.state
      : operate(run.state, effects, operator.action, null);
  }
  if (operator === null) return move(run.state, run.hit.pos);
  const forward = FORWARD_CHAR_MOTIONS.has(waiting.kind);
  return operate(
    run.state,
    effects,
    operator.action,
    charOperatorRange(
      run.state,
      { pos: run.hit.pos, ranOut: false },
      operator.force || forward,
      forward,
    ),
  );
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

/** `;` and `,` under an operator: cover through the character the last search found. */
function repeatOperatorCharSearch(
  state: State,
  effects: ActionEffects,
  action: Action,
  count: number,
  operate: OperatorApplier,
): State {
  const search = state.charSearch;
  if (search === null) return clearOperator(state);
  const operator = state.operator;
  if (operator === null) return state;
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
  if (run.hit === null) {
    return operate(run.state, effects, operator.action, null);
  }
  return operate(
    run.state,
    effects,
    operator.action,
    charOperatorRange(
      run.state,
      { pos: run.hit.pos, ranOut: false },
      operator.force || forward,
      forward,
    ),
  );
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
function countedAction(action: string, counted: boolean): string {
  return counted && action === "matchBracket" ? "percentJump" : action;
}

/**
 * One key fed to the object table: the object whose sequence it completes, the
 * keys of a longer sequence it starts, or neither.
 *
 * @param pending - The object's keys typed so far.
 */
function resolveObjectKeys(
  keymap: Keymap,
  pending: readonly string[],
  token: string,
): Resolution<ObjectDefinition> {
  return resolveKeys(keymap.objects, pending, token);
}

/** Run an operator on a text object that has just been named. */
function operateObject(
  state: State,
  effects: ActionEffects,
  operator: Operator,
  object: ObjectDefinition,
  operate: OperatorApplier,
): State {
  const spec = object.select(state, operator.count * (state.count ?? 1));
  if (spec === null) return clearOperator(state);
  return operate(clearOperator(state), effects, operator.action, {
    start: spec.start,
    end: spec.end,
    linewise: spec.linewise && !operator.force,
  });
}

/**
 * A completed object in a selection becomes the selection, in the kind the
 * object has -- a paragraph is linewise, the rest charwise -- whatever the
 * selection was before, as vim does.
 */
function selectObject(state: State, definition: ObjectDefinition): State {
  const object = definition.select(state, state.count ?? 1);
  const picked: State = { ...state, objectKeys: [], count: null };
  // An object that surrounds nothing leaves the selection as it was.
  if (object === null) return picked;
  return {
    ...picked,
    mode: object.linewise ? "visual-line" : "visual",
    anchor: object.start,
    cursor: object.end,
    following: false,
  };
}
