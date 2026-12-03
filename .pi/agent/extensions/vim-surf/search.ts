/**
 * Search: turning a query into match positions, and the `/` and `?` prompt that
 * applies one as it is typed.
 *
 * Matching is a pure function of the rows; the prompt is a mode of the reader,
 * so it takes a `State` and answers with a `HandleResult` like any other mode.
 */

import type { Keymap, PromptControl, PromptEdit } from "./config.ts";
import { typedChar } from "./config.ts";
import { leaveVisual, selectedText, selectionBounds } from "./selection.ts";
import type { Effect, HandleResult, SearchPrompt, State } from "./state.ts";
import { clusterStarts, jumped, jumpedFrom, move } from "./state.ts";
import type { Bounds, Pos, Range } from "./text.ts";
import {
  clamp,
  comparePos,
  isWordChar,
  selectionOnRow,
  wordAt,
} from "./text.ts";

/** A query with an uppercase character is case-sensitive, vim's smartcase. */
function isCaseSensitive(query: string): boolean {
  return query !== query.toLowerCase();
}

/** Compiled literal matcher for repeated line scans; case-sensitive needs no regex. */
type SearchMatcher =
  | { readonly literal: string }
  | { readonly pattern: RegExp };

/** Compile `query` once for a scan across many lines. */
export function compileSearch(query: string): SearchMatcher {
  if (isCaseSensitive(query)) return { literal: query };
  return { pattern: new RegExp(escapeRegExp(query), "giu") };
}

/** Find every occurrence of a precompiled `matcher` in `line`, left to right. */
export function findMatches(
  line: string,
  matcher: SearchMatcher,
  wholeWord: boolean,
): Range[] {
  const out: Range[] = [];
  if ("literal" in matcher) {
    const query = matcher.literal;
    const step = query.length;
    let from = 0;
    while (from <= line.length - step) {
      const start = line.indexOf(query, from);
      if (start < 0) break;
      const end = start + step;
      if (
        !wholeWord ||
        (!isWordChar(line[start - 1]) && !isWordChar(line[end]))
      ) {
        out.push({ start, end });
      }
      from = end;
    }
    return out;
  }
  const pattern = matcher.pattern;
  pattern.lastIndex = 0;
  for (
    let match = pattern.exec(line);
    match !== null;
    match = pattern.exec(line)
  ) {
    const start = match.index;
    const end = start + match[0].length;
    if (
      !wholeWord ||
      (!isWordChar(line[start - 1]) && !isWordChar(line[end]))
    ) {
      out.push({ start, end });
    }
  }
  return out;
}

/**
 * Every occurrence of `query` in `line`, left to right.
 *
 * @param wholeWord - Only count occurrences that stand as a word of their own,
 *   as `*` and `#` do.
 */
export function findInLine(
  line: string,
  query: string,
  wholeWord = false,
): Range[] {
  if (query === "") return [];
  return findMatches(line, compileSearch(query), wholeWord);
}

/** Binary search for `target` in a sorted list of positions, or -1 if absent. */
export function findPosIndex(positions: readonly Pos[], target: Pos): number {
  let low = 0;
  let high = positions.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const diff = comparePos(positions[mid], target);
    if (diff === 0) return mid;
    if (diff < 0) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

/**
 * How many matches `query` has in the buffer, and which one the cursor sits on
 * (1-based, or 0 when it sits on none).
 *
 * @param wholeWord - Count only whole-word matches, as `*` and `#` do.
 */
export function searchCount(
  lines: readonly string[],
  cursor: Pos,
  query: string,
  wholeWord = false,
): { readonly index: number; readonly count: number } {
  if (query === "") return { index: 0, count: 0 };
  const matcher = compileSearch(query);
  let count = 0;
  let index = 0;
  for (let row = 0; row < lines.length; row++) {
    for (const hit of findMatches(lines[row] ?? "", matcher, wholeWord)) {
      count++;
      if (row === cursor.row && hit.start === cursor.col) index = count;
    }
  }
  return { index, count };
}

/** A query is literal text, so its regex metacharacters must not act. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether `hit` lies inside `scope`: its row is one the scope covers and both
 * of its ends are in the selected columns of that row. A word running past the
 * selection's edge is not a match.
 */
export function scopeHolds(
  scope: Bounds,
  row: number,
  text: string,
  hit: Range,
): boolean {
  if (row < scope.start.row || row > scope.end.row) return false;
  const allowed = selectionOnRow(text, row, scope);
  return hit.start >= allowed.start && hit.end <= allowed.end;
}

/**
 * First match after (or before) the cursor, wrapping around the buffer or,
 * with a `scope`, the rows and columns it selects.
 *
 * @param scope - Selection a scoped search stays inside; null searches every row.
 */
function searchFrom(
  lines: readonly string[],
  cur: Pos,
  query: string,
  forward: boolean,
  wholeWord = false,
  scope: Bounds | null = null,
): Pos | null {
  if (query === "" || lines.length === 0) return null;
  const first = clamp(scope?.start.row ?? 0, 0, lines.length - 1);
  const last = clamp(scope?.end.row ?? lines.length - 1, 0, lines.length - 1);
  const rowCount = last - first + 1;
  // A cursor outside the scope has no column to start after, so the scan just
  // covers the scope's rows from its top.
  const from = cur.row >= first && cur.row <= last ? cur.row : null;
  const origin = from ?? first;
  const matcher = compileSearch(query);
  // One step past the last row revisits the origin row, where a match before
  // the cursor is found when nothing else follows the cursor.
  for (let step = 0; step <= rowCount; step++) {
    const offset = forward ? step : -step;
    const row =
      first + ((((origin - first + offset) % rowCount) + rowCount) % rowCount);
    const text = lines[row] ?? "";
    const hits = findMatches(text, matcher, wholeWord).filter((hit) => {
      if (scope !== null && !scopeHolds(scope, row, text, hit)) return false;
      if (step !== 0 || from === null) return true;
      return forward ? hit.start > cur.col : hit.start < cur.col;
    });
    const hit = forward ? hits[0] : hits[hits.length - 1];
    if (hit !== undefined) return { row, col: hit.start };
  }
  return null;
}

/**
 * Open the search prompt, remembering the mode to return to, the direction,
 * the rows it may match in, and the search it is about to replace.
 */
export function openSearch(
  state: State,
  forward: boolean,
  scope: Bounds | null = null,
): HandleResult {
  return {
    state: {
      ...state,
      mode: "search",
      searchInput: "",
      searchCursor: 0,
      searchForward: forward,
      searchReturn: state.mode,
      searchScope: scope,
      prompt: {
        anchor: state.cursor,
        previous: {
          query: state.searchQuery,
          wholeWord: state.searchWholeWord,
          highlight: state.searchHighlight,
          forward: state.searchForward,
          scope: state.searchScope,
        },
      },
    },
  };
}

/** Run one of vim's prompt keys: abort, finish, or step the preview a match. */
function runPromptControl(
  control: PromptControl,
  state: State,
  prompt: SearchPrompt,
): HandleResult {
  switch (control) {
    case "abort":
      return { state: cancelPrompt(state, prompt) };
    case "finish":
      return finishPrompt(state, prompt);
    case "searchPreviewNext":
      return stepMatch(state, true);
    case "searchPreviewPrev":
      return stepMatch(state, false);
  }
}

/**
 * Type into the search prompt. The query applies as it is typed, the way vim's
 * `incsearch` does, so matches light up and the cursor moves to the first one;
 * the key Pi submits input with keeps what the cursor reached, and Pi's cancel
 * key puts the cursor and the search it replaced back. Every other key steps
 * the preview, edits the query with Pi's input keys, or types its character.
 */
export function handleSearchKey(
  state: State,
  token: string,
  keymap: Keymap,
): HandleResult {
  const prompt = state.prompt;
  if (prompt === null) return { state: closePrompt(state) };
  const control = keymap.promptControls.get(token);
  if (control !== undefined) return runPromptControl(control, state, prompt);
  const edit = keymap.promptEdits.get(token);
  // Vim aborts the prompt when backspace runs off its start.
  if (edit === "deleteCharBackward" && state.searchInput === "") {
    return { state: cancelPrompt(state, prompt) };
  }
  const next =
    edit === undefined ? typeInto(state, token) : searchEdit(state, edit);
  if (next === null) return { state };
  const typed: State = {
    ...state,
    searchInput: next.text,
    searchCursor: clamp(next.cursor, 0, next.text.length),
    searchKill: next.kill ?? state.searchKill,
  };
  // Only text changes re-run the query; moving the cursor in the prompt must not
  // move the cursor in the transcript.
  return next.text === state.searchInput
    ? { state: typed }
    : { state: applyQuery(typed, prompt, typed.searchInput) };
}

/** What one editing key does to the query, as the prompt editor's keys do it. */
interface SearchEdit {
  readonly text: string;
  readonly cursor: number;
  /** Text a kill removed, for a following yank. */
  readonly kill?: string;
}

/**
 * The cursor `direction` words from `cursor`, over graphemes so a combining mark
 * or an emoji moves as one cell.
 */
function wordStep(text: string, cursor: number, direction: 1 | -1): number {
  const starts = clusterStarts(text);
  let index = starts.filter((start) => start < cursor).length;
  const grapheme = (slot: number): string =>
    text.slice(starts[slot], starts[slot + 1] ?? text.length);
  const inside = (slot: number): boolean => isWordChar(grapheme(slot));
  if (direction < 0) {
    while (index > 0 && !inside(index - 1)) index--;
    while (index > 0 && inside(index - 1)) index--;
  } else {
    while (index < starts.length && !inside(index)) index++;
    while (index < starts.length && inside(index)) index++;
  }
  return index < starts.length ? (starts[index] as number) : text.length;
}

/** The grapheme boundary before `at`, for an insertion cursor at `at`. */
function boundaryBefore(text: string, at: number): number {
  let before = 0;
  for (const start of clusterStarts(text)) {
    if (start >= at) break;
    before = start;
  }
  return before;
}

/** The grapheme boundary after `at`, which is `text.length` at the end. */
function boundaryAfter(text: string, at: number): number {
  for (const start of clusterStarts(text)) {
    if (start > at) return start;
  }
  return text.length;
}

/**
 * The query after one readline edit, or null when that edit has nothing to do
 * there: at either end for a delete, or with nothing killed for a yank. The
 * edit's keys are Pi's own `tui.editor.*` bindings, so a remap reaches here too.
 */
function searchEdit(state: State, edit: PromptEdit): SearchEdit | null {
  const text = state.searchInput;
  const cursor = state.searchCursor;
  const before = boundaryBefore(text, cursor);
  const after = boundaryAfter(text, cursor);
  const cut = (from: number, to: number): SearchEdit => ({
    text: text.slice(0, from) + text.slice(to),
    cursor: from,
    kill: text.slice(from, to),
  });
  switch (edit) {
    case "left":
      return { text, cursor: before };
    case "right":
      return { text, cursor: after };
    case "wordLeft":
      return { text, cursor: wordStep(text, cursor, -1) };
    case "wordRight":
      return { text, cursor: wordStep(text, cursor, 1) };
    case "lineStart":
      return { text, cursor: 0 };
    case "lineEnd":
      return { text, cursor: text.length };
    case "deleteCharBackward":
      return cursor === before
        ? null
        : { text: text.slice(0, before) + text.slice(cursor), cursor: before };
    case "deleteCharForward":
      return cursor === after
        ? null
        : { text: text.slice(0, cursor) + text.slice(after), cursor };
    case "deleteWordBackward": {
      const word = wordStep(text, cursor, -1);
      return word === cursor ? null : cut(word, cursor);
    }
    case "deleteWordForward": {
      const word = wordStep(text, cursor, 1);
      return word === cursor ? null : cut(cursor, word);
    }
    case "deleteToStart":
      return cursor === 0 ? null : cut(0, cursor);
    case "deleteToEnd":
      return cursor === text.length ? null : cut(cursor, text.length);
    case "yank": {
      const kill = state.searchKill;
      if (kill === "") return null;
      return {
        text: text.slice(0, cursor) + kill + text.slice(cursor),
        cursor: cursor + kill.length,
      };
    }
  }
}

/** The query with the character `token` types at the cursor; null for a key that types none. */
function typeInto(state: State, token: string): SearchEdit | null {
  const char = typedChar(token);
  if (char === null) return null;
  const at = state.searchCursor;
  const text = state.searchInput;
  return {
    text: text.slice(0, at) + char + text.slice(at),
    cursor: at + char.length,
  };
}

/**
 * Step the preview to the next or previous match of what has been typed,
 * wrapping around, while the prompt stays open. A pattern that is still empty
 * has no match to step through.
 */
function stepMatch(state: State, forward: boolean): HandleResult {
  const query = state.searchInput;
  if (query === "" || state.lines.length === 0) return { state };
  const hit = searchFrom(
    state.lines,
    state.cursor,
    query,
    forward,
    false,
    state.searchScope,
  );
  return hit === null ? { state } : { state: move(state, hit) };
}

/**
 * Apply the query as it stands: matches light up and the cursor goes to the
 * first one from where the prompt opened. A query that matches nothing leaves
 * the cursor there.
 */
function applyQuery(state: State, prompt: SearchPrompt, input: string): State {
  const query = input === "" ? null : input;
  const applied: State = {
    ...state,
    searchQuery: query,
    searchWholeWord: false,
    searchHighlight: true,
  };
  const hit =
    query === null || state.lines.length === 0
      ? null
      : searchFrom(
          state.lines,
          prompt.anchor,
          query,
          state.searchForward,
          false,
          state.searchScope,
        );
  return move(applied, hit ?? prompt.anchor);
}

/** Enter: keep the query the typing applied, or repeat the last one when nothing was typed. */
function finishPrompt(state: State, prompt: SearchPrompt): HandleResult {
  const typed = state.searchInput !== "";
  if (!typed) {
    const query = state.searchQuery;
    if (query === null || query === "") return { state: closePrompt(state) };
    return runSearch(closePrompt(state), query, state.searchForward);
  }
  // The typed query is already applied; it only still owes a report when it
  // matched nothing at all.
  const hit = searchFrom(
    state.lines,
    prompt.anchor,
    state.searchInput,
    state.searchForward,
    false,
    state.searchScope,
  );
  if (hit === null) {
    return {
      state: closePrompt(state),
      effect: patternNotFound(state.searchInput),
    };
  }
  // The preview already moved the cursor; the place the prompt opened is what
  // `ctrl+o` comes back to.
  return { state: closePrompt(jumpedFrom(state, prompt.anchor, state.cursor)) };
}

/** Abort the prompt: close the box and put the cursor and the search it replaced back. */
function cancelPrompt(state: State, prompt: SearchPrompt): State {
  return move(
    {
      ...closePrompt(state),
      searchQuery: prompt.previous.query,
      searchWholeWord: prompt.previous.wholeWord,
      searchHighlight: prompt.previous.highlight,
      searchForward: prompt.previous.forward,
      searchScope: prompt.previous.scope,
    },
    prompt.anchor,
  );
}

/** Leave the prompt, keeping the query it applied and closing the box. */
function closePrompt(state: State): State {
  return {
    ...state,
    mode: state.searchReturn,
    searchInput: "",
    prompt: null,
  };
}

/** What a search with no match reports. */
const patternNotFound = (query: string): Effect => ({
  type: "notice",
  text: `Pattern not found: ${query}`,
});

/**
 * `*` and `#`: search the selected text, or else the word under the cursor.
 * Normal-mode searches match whole words only; a visual selection is literal.
 */
export function searchWord(state: State, forward: boolean): HandleResult {
  const selected = selectedText(state);
  const query = selected ?? wordAt(state.lines, state.cursor);
  if (query === null) return { state };
  const started: State = {
    ...leaveVisual(state),
    pending: [],
    searchQuery: query,
    searchScope: null,
    searchWholeWord: selected === null,
    searchHighlight: true,
    searchForward: forward,
  };
  return runSearch(started, query, forward);
}

/**
 * `alt+/` and `alt+?`: `/` and `?` that match only inside the selection. The
 * selection is left so the matches can be stepped with `n`/`N`; with none,
 * there is nothing to search within and the key does nothing.
 */
export function searchWithinSelection(
  state: State,
  forward: boolean,
): HandleResult {
  const scope = selectionBounds(state);
  if (scope === null) return { state };
  return openSearch(leaveVisual(state), forward, scope);
}

export function repeatSearch(state: State, same: boolean): HandleResult {
  const query = state.searchQuery;
  if (query === null) return { state };
  return runSearch(
    state,
    query,
    same ? state.searchForward : !state.searchForward,
  );
}

function runSearch(
  state: State,
  query: string,
  forward: boolean,
): HandleResult {
  const hit =
    state.lines.length > 0
      ? searchFrom(
          state.lines,
          state.cursor,
          query,
          forward,
          state.searchWholeWord,
          state.searchScope,
        )
      : null;
  if (hit === null) return { state, effect: patternNotFound(query) };
  return { state: jumped({ ...state, searchHighlight: true }, hit) };
}
