/**
 * Search: turning a query into match positions, and the `/` and `?` prompt that
 * applies one as it is typed.
 *
 * Matching is a pure function of the rows; the prompt is a mode of the reader,
 * so it takes a `State` and answers with the next one, like any other mode.
 */

import { ESC } from "./cells.ts";
import { DEFAULT_OPTS } from "./config.ts";
import { jumped, jumpedFrom } from "./jumplist.ts";
import type { Keymap, PromptControl, PromptEdit } from "./keys.ts";
import { typedChar } from "./keys.ts";
import { leaveVisual, selectedText, selectionBounds } from "./selection.ts";
import type { ActionEffects, Mode, State } from "./state.ts";
import { clusterStarts, move } from "./state.ts";
import type { Bounds, Pos, Range } from "./text.ts";
import {
  type Breaks,
  clamp,
  comparePos,
  isWordChar,
  type Line,
  lineAt,
  linePos,
  selectionOnRow,
  wordAt,
} from "./text.ts";

/** A terminal's bracketed paste: the text it wraps, up to the end marker or the chunk's end. */
const BRACKETED_PASTE = new RegExp(
  `${ESC}\\[200~(.*?)(?:${ESC}\\[201~|$)`,
  "s",
);

/** A query with an uppercase character is case-sensitive, vim's smartcase. */
function isCaseSensitive(query: string): boolean {
  return query !== query.toLowerCase();
}

/** Compiled literal matcher for repeated line scans; case-sensitive needs no regex. */
export type SearchMatcher =
  | { readonly literal: string }
  | { readonly pattern: RegExp };

/**
 * Compile `query` once for a scan across many lines.
 *
 * @param smartcase - Whether an uppercase character in the query makes it
 *   case-sensitive; false searches case-insensitively whatever the query holds.
 */
export function compileSearch(
  query: string,
  smartcase = DEFAULT_OPTS.smartcase,
): SearchMatcher {
  if (smartcase && isCaseSensitive(query)) return { literal: query };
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
 * @param smartcase - Whether an uppercase character in `query` makes it
 *   case-sensitive.
 */
export function findInLine(
  line: string,
  query: string,
  wholeWord = false,
  smartcase = DEFAULT_OPTS.smartcase,
): Range[] {
  if (query === "") return [];
  return findMatches(line, compileSearch(query, smartcase), wholeWord);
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
 * @param smartcase - Whether an uppercase character in `query` makes it
 *   case-sensitive.
 * @param breaks - What joins each row to the next.
 * @param scope - Selection a scoped search stays inside; null counts every row.
 */
export function searchCount(
  lines: readonly string[],
  cursor: Pos,
  query: string,
  wholeWord = false,
  smartcase = DEFAULT_OPTS.smartcase,
  breaks: Breaks = [],
  scope: Bounds | null = null,
): { readonly index: number; readonly count: number } {
  if (query === "") return { index: 0, count: 0 };
  const hits = searchPositions(
    lines,
    breaks,
    compileSearch(query, smartcase),
    wholeWord,
    scope,
  );
  const found = hits.findIndex(
    (hit) => hit.row === cursor.row && hit.col === cursor.col,
  );
  return { index: found < 0 ? 0 : found + 1, count: hits.length };
}

/**
 * The columns of each row a match of a line's text covers: a match that runs
 * across a soft wrap covers the end of one row and the start of the next.
 */
export function matchRows(
  lines: readonly string[],
  line: Line,
  hit: Range,
): Array<{ row: number; range: Range }> {
  const rows: Array<{ row: number; range: Range }> = [];
  for (let row = line.start; row <= line.end; row++) {
    const start = line.starts[row - line.start] ?? 0;
    const length = (lines[row] ?? "").length;
    const from = Math.max(hit.start, start);
    const to = Math.min(hit.end, start + length);
    if (to > from)
      rows.push({ row, range: { start: from - start, end: to - start } });
  }
  return rows;
}

/** Whether every row a match covers keeps its columns inside `scope`. */
function matchInScope(
  lines: readonly string[],
  line: Line,
  hit: Range,
  scope: Bounds,
): boolean {
  return matchRows(lines, line, hit).every(({ row, range }) => {
    const allowed = selectionOnRow(lines[row] ?? "", row, scope);
    return range.start >= allowed.start && range.end <= allowed.end;
  });
}

/**
 * Every match of `matcher` in the buffer or in `scope`, as the position its
 * text starts at, left to right.
 */
export function searchPositions(
  lines: readonly string[],
  breaks: Breaks,
  matcher: SearchMatcher,
  wholeWord = false,
  scope: Bounds | null = null,
): Pos[] {
  const first = clamp(scope?.start.row ?? 0, 0, lines.length - 1);
  const last = clamp(scope?.end.row ?? lines.length - 1, 0, lines.length - 1);
  const hits: Pos[] = [];
  for (let row = first; row <= last; ) {
    const line = lineAt(lines, breaks, row);
    for (const hit of findMatches(line.text, matcher, wholeWord)) {
      if (scope !== null && !matchInScope(lines, line, hit, scope)) continue;
      const start = linePos(lines, line, hit.start);
      if (start.row >= first && start.row <= last) hits.push(start);
    }
    row = line.end + 1;
  }
  return hits;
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
 * The columns of `row` that matches of `matcher` cover, left to right.
 *
 * @param wholeWord - Count only whole-word matches, as `*` and `#` do.
 */
export function matchesOnRow(
  lines: readonly string[],
  breaks: Breaks,
  row: number,
  matcher: SearchMatcher,
  wholeWord: boolean,
): Range[] {
  const line = lineAt(lines, breaks, row);
  const ranges: Range[] = [];
  for (const hit of findMatches(line.text, matcher, wholeWord)) {
    for (const piece of matchRows(lines, line, hit)) {
      if (piece.row === row) ranges.push(piece.range);
    }
  }
  return ranges;
}

/**
 * First match after (or before) the cursor, wrapping around the buffer or,
 * with a `scope`, the rows and columns it selects.
 *
 * @param smartcase - Whether an uppercase character in `query` makes it
 *   case-sensitive.
 * @param scope - Selection a scoped search stays inside; null searches every row.
 */
function searchFrom(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  query: string,
  forward: boolean,
  wholeWord = false,
  smartcase = DEFAULT_OPTS.smartcase,
  scope: Bounds | null = null,
): Pos | null {
  if (query === "" || lines.length === 0) return null;
  const hits = searchPositions(
    lines,
    breaks,
    compileSearch(query, smartcase),
    wholeWord,
    scope,
  );
  if (hits.length === 0) return null;
  if (forward) {
    return hits.find((hit) => comparePos(hit, cur) > 0) ?? (hits[0] as Pos);
  }
  const before = hits.filter((hit) => comparePos(hit, cur) < 0);
  return before[before.length - 1] ?? (hits[hits.length - 1] as Pos);
}

/**
 * The `/` or `?` prompt that is open: the query line, the cursor and kill ring
 * of that line, and what closing it returns to or puts back.
 */
export interface SearchPrompt {
  /** The query line as typed. */
  readonly input: string;
  /** Cursor offset in `input`, on a grapheme boundary. */
  readonly cursor: number;
  /** The text the last `ctrl+w`/`ctrl+u`/`ctrl+k` removed, which `ctrl+y` puts back. */
  readonly kill: string;
  /** Mode `/` and `?` return to when they finish. */
  readonly returnTo: Mode;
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

/**
 * Open the search prompt, remembering the mode to return to, the direction,
 * the rows it may match in, and the search it is about to replace.
 */
export function openSearch(
  state: State,
  forward: boolean,
  scope: Bounds | null = null,
): State {
  return {
    ...state,
    mode: "search",
    searchForward: forward,
    searchScope: scope,
    prompt: {
      input: "",
      cursor: 0,
      kill: "",
      returnTo: state.mode,
      anchor: state.cursor,
      previous: {
        query: state.searchQuery,
        wholeWord: state.searchWholeWord,
        highlight: state.searchHighlight,
        forward: state.searchForward,
        scope: state.searchScope,
      },
    },
  };
}

/** Run one of vim's prompt keys: abort, finish, or step the preview a match. */
function runPromptControl(
  control: PromptControl,
  state: State,
  effects: ActionEffects,
  prompt: SearchPrompt,
): State {
  switch (control) {
    case "abort":
      return cancelPrompt(state, prompt);
    case "finish":
      return finishPrompt(state, effects, prompt);
    case "searchPreviewNext":
      return stepMatch(state, prompt, true);
    case "searchPreviewPrev":
      return stepMatch(state, prompt, false);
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
  effects: ActionEffects,
  token: string,
  keymap: Keymap,
): State {
  const prompt = state.prompt;
  if (prompt === null) return state;
  const control = keymap.promptControls.get(token);
  if (control !== undefined)
    return runPromptControl(control, state, effects, prompt);
  const edit = keymap.promptEdits.get(token);
  // Vim aborts the prompt when backspace runs off its start.
  if (edit === "deleteCharBackward" && prompt.input === "") {
    return cancelPrompt(state, prompt);
  }
  const next =
    edit === undefined ? typeInto(prompt, token) : searchEdit(prompt, edit);
  return next === null ? state : edited(state, prompt, next);
}

/**
 * Type the text of one chunk of terminal input that names no key: an IME
 * commit or a paste arrives as several characters at once, which the keys of
 * the chunk would each type alone.
 *
 * @param state - Reader state, with the prompt open.
 * @param data - The chunk as the terminal sent it.
 */
export function typeSearchText(state: State, data: string): State {
  const prompt = state.prompt;
  const text = typedText(data);
  if (prompt === null || text === "") return state;
  return edited(state, prompt, insertAt(prompt, text));
}

/**
 * The text a chunk of input types, or an empty string when it types none: the
 * content of a bracketed paste, or a chunk that does not begin with a control
 * character, which is how an IME commit of several characters arrives. An
 * escape sequence stays a key, and a control character inside text is not part
 * of it.
 */
function typedText(data: string): string {
  const pasted = BRACKETED_PASTE.exec(data)?.[1];
  const text = pasted ?? (/^\p{Cc}/u.test(data) ? "" : data);
  return text.replace(/\p{Cc}/gu, "");
}

/** The prompt after one edit, with the query re-run when the text changed. */
function edited(state: State, prompt: SearchPrompt, edit: SearchEdit): State {
  const updated: SearchPrompt = {
    ...prompt,
    input: edit.text,
    cursor: clamp(edit.cursor, 0, edit.text.length),
    kill: edit.kill ?? prompt.kill,
  };
  const typed: State = { ...state, prompt: updated };
  // Only text changes re-run the query; moving the cursor in the prompt must not
  // move the cursor in the transcript.
  return edit.text === prompt.input ? typed : applyQuery(typed, updated);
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
function searchEdit(prompt: SearchPrompt, edit: PromptEdit): SearchEdit | null {
  const text = prompt.input;
  const cursor = prompt.cursor;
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
      const kill = prompt.kill;
      if (kill === "") return null;
      return {
        text: text.slice(0, cursor) + kill + text.slice(cursor),
        cursor: cursor + kill.length,
      };
    }
  }
}

/** The query with `text` typed at the cursor. */
function insertAt(prompt: SearchPrompt, text: string): SearchEdit {
  const at = prompt.cursor;
  return {
    text: prompt.input.slice(0, at) + text + prompt.input.slice(at),
    cursor: at + text.length,
  };
}

/** The query with the character `token` types at the cursor; null for a key that types none. */
function typeInto(prompt: SearchPrompt, token: string): SearchEdit | null {
  const char = typedChar(token);
  return char === null ? null : insertAt(prompt, char);
}

/**
 * Step the preview to the next or previous match of what has been typed,
 * wrapping around, while the prompt stays open. A pattern that is still empty
 * has no match to step through.
 */
function stepMatch(
  state: State,
  prompt: SearchPrompt,
  forward: boolean,
): State {
  const query = prompt.input;
  if (query === "" || state.lines.length === 0) return state;
  const hit = searchFrom(
    state.lines,
    state.breaks,
    state.cursor,
    query,
    forward,
    false,
    state.smartcase,
    state.searchScope,
  );
  return hit === null ? state : move(state, hit);
}

/**
 * Apply the query as it stands: matches light up and the cursor goes to the
 * first one from where the prompt opened. A query that matches nothing leaves
 * the cursor there.
 */
function applyQuery(state: State, prompt: SearchPrompt): State {
  const query = prompt.input === "" ? null : prompt.input;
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
          state.breaks,
          prompt.anchor,
          query,
          state.searchForward,
          false,
          state.smartcase,
          state.searchScope,
        );
  return move(applied, hit ?? prompt.anchor);
}

/** Enter: keep the query the typing applied, or repeat the last one when nothing was typed. */
function finishPrompt(
  state: State,
  effects: ActionEffects,
  prompt: SearchPrompt,
): State {
  const typed = prompt.input !== "";
  if (!typed) {
    const query = state.searchQuery;
    if (query === null || query === "") return closePrompt(state, prompt);
    return runSearch(
      closePrompt(state, prompt),
      effects,
      query,
      state.searchForward,
    );
  }
  // The typed query is already applied; it only still owes a report when it
  // matched nothing at all.
  const hit = searchFrom(
    state.lines,
    state.breaks,
    prompt.anchor,
    prompt.input,
    state.searchForward,
    false,
    state.smartcase,
    state.searchScope,
  );
  if (hit === null) {
    effects.notify(patternNotFound(prompt.input));
    return closePrompt(state, prompt);
  }
  // The preview already moved the cursor; the place the prompt opened is what
  // `ctrl+o` comes back to.
  return closePrompt(jumpedFrom(state, prompt.anchor, state.cursor), prompt);
}

/** Abort the prompt: close the box and put the cursor and the search it replaced back. */
function cancelPrompt(state: State, prompt: SearchPrompt): State {
  return move(
    {
      ...closePrompt(state, prompt),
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
function closePrompt(state: State, prompt: SearchPrompt): State {
  return {
    ...state,
    mode: prompt.returnTo,
    prompt: null,
  };
}

/** What a search with no match reports. */
const patternNotFound = (query: string): string =>
  `Pattern not found: ${query}`;

/**
 * `*` and `#`, and their `g*` and `g#` forms: search the selected text, or else
 * the word under the cursor. Normal-mode searches match whole words only unless
 * `partial` is set, as vim's `g*` allows; a visual selection is literal.
 */
export function searchWord(
  state: State,
  effects: ActionEffects,
  forward: boolean,
  partial = false,
): State {
  const selected = selectedText(state);
  const query = selected ?? wordAt(state.lines, state.cursor, state.breaks);
  if (query === null) return state;
  const started: State = {
    ...leaveVisual(state),
    pending: [],
    searchQuery: query,
    searchScope: null,
    searchWholeWord: selected === null && !partial,
    searchHighlight: true,
    searchForward: forward,
  };
  return runSearch(started, effects, query, forward);
}

/**
 * `alt+/` and `alt+?`: `/` and `?` that match only inside the selection. The
 * selection is left so the matches can be stepped with `n`/`N`; with none,
 * there is nothing to search within and the key does nothing.
 */
export function searchWithinSelection(state: State, forward: boolean): State {
  const scope = selectionBounds(state);
  if (scope === null) return state;
  return openSearch(leaveVisual(state), forward, scope);
}

export function repeatSearch(
  state: State,
  effects: ActionEffects,
  same: boolean,
): State {
  const query = state.searchQuery;
  if (query === null) return state;
  return runSearch(
    state,
    effects,
    query,
    same ? state.searchForward : !state.searchForward,
  );
}

function runSearch(
  state: State,
  effects: ActionEffects,
  query: string,
  forward: boolean,
): State {
  const hit =
    state.lines.length > 0
      ? searchFrom(
          state.lines,
          state.breaks,
          state.cursor,
          query,
          forward,
          state.searchWholeWord,
          state.smartcase,
          state.searchScope,
        )
      : null;
  if (hit === null) {
    effects.notify(patternNotFound(query));
    return state;
  }
  return jumped({ ...state, searchHighlight: true }, hit);
}
