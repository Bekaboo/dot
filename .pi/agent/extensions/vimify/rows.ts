/**
 * The rows of the frame: pi's chat rendered as text, the rows the viewport
 * shows with their marks, and those rows painted to ANSI.
 *
 * Reading and painting are pure; folding mutates pi's chat components, which is
 * why it lives here beside the tree code. The view hands it a `State` and takes
 * back strings to draw.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  compositeTuiLine,
  sliceByColumn,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import {
  APC_ESCAPE,
  cells,
  ESC,
  ESCAPE,
  items,
  RESET,
  SGR,
  SGR_RESET,
  TAB,
} from "./cells.ts";
import { compileSearch, matchesOnRow, scopeHolds } from "./search.ts";
import { selectionBounds } from "./selection.ts";
import type { FoldAllMode, FoldMode, State } from "./state.ts";
import type { Range } from "./text.ts";
import { clamp, HARD_BREAK, isBlankRow, selectionOnRow } from "./text.ts";

interface SliceRow {
  row: number;
  text: string;
  /** The chat's own rendering of this row, when the view has it. */
  styled?: string;
  /** Column of the cursor on this row (UTF-16 offset). */
  cursorCol?: number;
  /** Selected columns, end exclusive. */
  selection?: Range;
  /** Occurrences of the current search query. */
  matches: Range[];
}

interface Slice {
  top: number;
  total: number;
  /** Columns of Pi's left padding that the rows' text leaves out. */
  pad: number;
  rows: SliceRow[];
}

export interface ChatTranscript {
  /** Text of each row, trimmed: motions, search and copies work on it. */
  lines: string[];
  /**
   * What joins each row to the next: `"\n"` for a line the message itself
   * broke, and the whitespace a soft wrap dropped otherwise, `""` inside one
   * word. A row past the end of the list is a line break.
   */
  breaks: string[];
  /** Each row as the chat drew it, colors and all; the reader paints over it. */
  styled: string[];
  /** Message index per row; a change between two rows marks a new message. */
  meta: number[];
  /** Per message index: true when the user sent it. */
  user: boolean[];
  /** The block a fold key acts on for the row, when it belongs to one. */
  block: unknown[];
  /**
   * The visible part of its message each row came from, when the message stacks
   * several: an assistant message draws its thinking apart from its answer, so
   * `i.` copies one of them rather than both.
   */
  part: unknown[];
  /** Session entry id the row's message came from, per row; null when unnamed. */
  anchors: (string | null)[];
}

export interface ChatLike {
  children: unknown[];
  /**
   * Pi's own click handler, which the transcript's click wraps; absent on a
   * container that draws nothing but its children.
   */
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

/** Containers already seen to draw nothing but their children, by identity. */
const stacked = new WeakSet<object>();

/** Cached plain lines for one rendered chat leaf at a given width and pad. */
interface BlockCache {
  readonly width: number;
  readonly pad: number;
  /** Snapshot of the styled rows the block last rendered. */
  readonly rows: readonly string[];
  /** Corresponding plain, dedented lines. */
  readonly lines: readonly string[];
  /** What joins each row to the next; every break is hard when it is unknown. */
  readonly breaks: readonly string[];
  /** Whether any row in the block has non-whitespace content. */
  readonly nonBlank: boolean;
  /** The part of the block each row came from; empty when the block is one part. */
  readonly parts: readonly unknown[];
}

/** Per-block plain-text cache, keyed by chat child identity so GC reclaims dropped messages. */
const blockCache = new WeakMap<object, BlockCache>();

/** One rendered leaf block in document order. */
interface LeafEntry {
  readonly owner: object;
  readonly block: BlockCache;
}

/** A read transcript together with the leaf blocks that produced it. */
export interface TranscriptSnapshot {
  readonly chat: ChatLike;
  readonly width: number;
  readonly pad: number;
  readonly leaves: readonly LeafEntry[];
  readonly transcript: ChatTranscript;
}

/** One axis of Pi's transcript scroll view, as far as the reader drives it. */
interface ChatScroll {
  readonly scrollTop: number;
  readonly isFollowingEnd: boolean;
  scrollTo(top: number, options?: { disableFollow?: boolean }): void;
}

/** What one chat block folds: tool output, custom message content, or thinking. */
type FoldKind = "block" | "thinking";

/** Status text a fold reports. */
export type FoldState =
  | "Expanded block"
  | "Collapsed block"
  | "Expanded blocks"
  | "Collapsed blocks"
  | "Thinking shown"
  | "Thinking hidden";

/** Status text folding every block of one kind reports. */
const FOLD_ALL_STATES: Record<FoldKind, Record<FoldAllMode, FoldState>> = {
  block: { open: "Expanded blocks", close: "Collapsed blocks" },
  thinking: { open: "Thinking shown", close: "Thinking hidden" },
};

/** Assistant messages whose thinking this reader folded, with the state it set. */
const thinkingFolds = new WeakMap<object, boolean>();

/**
 * How the reader colors a cursor cell, a selection and a search match. A paint
 * must keep the visible width of its text: the layouts count columns before
 * styling.
 */
export interface PaintStyle {
  cursor(text: string): string;
  selection(text: string): string;
  match(text: string): string;
  /** The match the cursor sits in, painted apart from the others. */
  matchCurrent(text: string): string;
  /** Faint text, for the match count beside the search query. */
  dim(text: string): string;
}

/** Fallback colours when no theme is at hand: reverse video, underline. */
export const DEFAULT_STYLE: PaintStyle = {
  cursor: (text) => `\x1b[7m${text}\x1b[27m`,
  selection: (text) => `\x1b[48;5;236m${text}\x1b[49m`,
  match: (text) => `\x1b[4m${text}\x1b[24m`,
  matchCurrent: (text) => `\x1b[1m\x1b[7m${text}\x1b[27m\x1b[22m`,
  dim: (text) => `\x1b[2m${text}\x1b[22m`,
};

/**
 * The reader's paint with its cursor cell left to the terminal: a zero-width
 * marker moves Pi's hardware cursor onto the cell, and the cell keeps the
 * chat's own colours, as Pi's editor does when `showHardwareCursor` is on.
 */
export function withCursorMarker(style: PaintStyle): PaintStyle {
  return { ...style, cursor: (text) => `${CURSOR_MARKER}${text}` };
}

type Kind = "plain" | "cursor" | "selection" | "match" | "matchCurrent";

/** The share of the width the search box wants, and its floor. */
const SEARCH_BOX_SHARE = 0.4;

const SEARCH_BOX_MIN_WIDTH = 32;

/** Columns and rows the box keeps clear of the chat's edges, as Pi's search does. */
const SEARCH_BOX_MARGIN = 1;

/** A box in the terminal's own coordinates. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Region {
  top: number;
  left: number;
  right: number;
  bottom: number;
  rows: number;
  columns: number;
}

// Stage 1: pi's chat rendered as plain rows.

/** The text of a rendered line without escapes and without pi-tui's right padding. */
export function plain(line: string): string {
  if (!line.includes(ESC)) return line.trimEnd();
  return line.replace(ESCAPE, "").trimEnd();
}

const isComponent = (
  value: unknown,
): value is { render(width: number): string[] } =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { render?: unknown }).render === "function";

const isContainer = (value: unknown): value is ChatLike =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { children?: unknown }).children);

/**
 * The transcript container of Pi's chat.
 *
 * `getPrimaryScrollView()` is the same private anchor Pi's own footer uses for
 * the scroll position; its `child` is exactly the content the chat scrolls, so
 * the header block, the messages and the tail are all here.
 */
export function findChat(tui: unknown): ChatLike | undefined {
  const scrollView = (
    tui as { getPrimaryScrollView?(): unknown } | undefined
  )?.getPrimaryScrollView?.();
  const child = (scrollView as { child?: unknown } | undefined)?.child;
  return isContainer(child) ? child : undefined;
}

/**
 * Any component Pi can expand and collapse, which is the test Pi itself uses to
 * find the children a tool-output toggle reaches.
 */
function isExpandable(
  child: unknown,
): child is { setExpanded(expanded: boolean): void } {
  return (
    typeof (child as { setExpanded?: unknown } | null | undefined)
      ?.setExpanded === "function"
  );
}

/**
 * Whether `block` is expanded.
 *
 * Pi's tool outputs and summaries keep the state in a public `expanded` field;
 * the custom message and custom entry components an extension renders into keep
 * it in the private `_expanded` field they are compiled with, so that is read
 * too. A block that keeps it somewhere else starts collapsed, as Pi's own do.
 */
function isExpanded(block: object): boolean {
  const value = block as { expanded?: unknown; _expanded?: unknown };
  return typeof value.expanded === "boolean"
    ? value.expanded
    : value._expanded === true;
}

/** The fold a chat block offers, or null when it folds nothing, as `foldBlock` does. */
function foldKind(child: unknown): FoldKind | null {
  if (isExpandable(child)) return "block";
  const value = child as { setHideThinkingBlock?: unknown } | null | undefined;
  return typeof value?.setHideThinkingBlock === "function" ? "thinking" : null;
}

/** Whether Pi draws this node as a message of its own rather than a wrapper. */
function isMessageBlock(child: unknown): boolean {
  return isUserMessage(child) || foldKind(child) !== null;
}

/**
 * Whether `child` draws exactly its children's rows, which is how Pi's document,
 * header and chat containers work. A container that stacks its children always
 * does, so the check is kept per container instead of per frame.
 */
function stacksChildren(
  child: ChatLike,
  width: number,
  height: number,
): boolean {
  if (stacked.has(child)) return true;
  let total = 0;
  for (const nested of child.children) {
    if (isComponent(nested)) total += nested.render(width).length;
  }
  if (total !== height) return false;
  stacked.add(child);
  return true;
}

/** `line` without up to `padding` of its leading spaces. */
function dedent(line: string, padding: number): string {
  let at = 0;
  while (at < padding && line[at] === " ") at++;
  return line.slice(at);
}

/** The scroll view the chat lives in; `getPrimaryScrollView` is private in Pi's typings. */
export function transcriptScroll(tui: unknown): ChatScroll | undefined {
  const runtime = tui as { getPrimaryScrollView?(): ChatScroll | undefined };
  return runtime.getPrimaryScrollView?.();
}

/** Pi's user-message component, recognized by shape because Pi's bundle renames the classes. */
function isUserMessage(child: unknown): boolean {
  const value = child as Record<string, unknown>;
  return (
    typeof value?.text === "string" &&
    "markdownTheme" in value &&
    !("contentContainer" in value) &&
    !("message" in value) &&
    !("skillBlock" in value) &&
    !("command" in value)
  );
}

/** Whether two rendered row lists hold the exact same lines. */
function sameRows(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * The visible part of a message each rendered row came from, so `i.` can
 * select one of them. An assistant message stacks its thinking and its answer as
 * separate children; every other block is one part of its own, so this is empty.
 *
 * @param rows - Rows the message itself rendered, which the parts must add up to.
 * @returns One part per row, or an empty list when the parts do not line up.
 */
function readParts(child: object, width: number, rows: number): unknown[] {
  if (foldKind(child) !== "thinking") return [];
  const stack = (child as { children?: readonly unknown[] }).children;
  const content = stack?.length === 1 ? stack[0] : undefined;
  if (!isContainer(content)) return [];
  const parts: Array<unknown | null> = [];
  for (const part of content.children) {
    if (!isComponent(part)) return [];
    for (const row of part.render(width)) {
      parts.push(plain(row).trim() === "" ? null : part);
    }
  }
  if (parts.length !== rows) return [];
  // A blank spacer belongs with the part before it, or with the first part
  // after it when it opens the message, so `i.` on a blank row finds a block.
  let before: unknown = null;
  for (let at = 0; at < parts.length; at++) {
    if (parts[at] === null) parts[at] = before;
    else before = parts[at];
  }
  let after: unknown = null;
  for (let at = parts.length - 1; at >= 0; at--) {
    if (parts[at] === null) parts[at] = after;
    else after = parts[at];
  }
  return parts;
}

/**
 * Plain, dedented lines for one rendered chat leaf, cached on the child object.
 *
 * `rows` is copied on miss so a component mutating its returned array in place
 * still invalidates the cache on the next frame.
 */
function readBlock(
  child: object,
  rows: readonly string[],
  width: number,
  pad: number,
): BlockCache {
  const cached = blockCache.get(child);
  if (
    cached !== undefined &&
    cached.width === width &&
    cached.pad === pad &&
    sameRows(cached.rows, rows)
  ) {
    return cached;
  }
  const lines = new Array<string>(rows.length);
  let nonBlank = false;
  for (let index = 0; index < rows.length; index++) {
    const stripped = plain(rows[index]);
    if (!nonBlank && stripped.trim() !== "") nonBlank = true;
    lines[index] = pad > 0 ? dedent(stripped, pad) : stripped;
  }
  const entry: BlockCache = {
    width,
    pad,
    rows: [...rows],
    lines,
    breaks: readBreaks(child, lines, width, pad),
    nonBlank,
    parts: readParts(child, width, rows.length),
  };
  blockCache.set(child, entry);
  return entry;
}

/** A leaf that renders its rows from one text, as pi's `Markdown` and `Text` do. */
interface TextLeaf {
  readonly text: string;
  readonly paddingX: number;
  render(width: number): string[];
}

/** Whether `owner` is a leaf that wraps one text, whose soft wraps are knowable. */
function isTextLeaf(owner: object): owner is TextLeaf {
  const value = owner as { text?: unknown; paddingX?: unknown };
  return typeof value.text === "string" && typeof value.paddingX === "number";
}

/**
 * The text leaf `owner` draws, following the wrappers that only forward
 * rendering, as pi's `MouseRegion` does around a thinking block.
 */
function textLeafOf(owner: object): TextLeaf | undefined {
  let at: unknown = owner;
  while (typeof at === "object" && at !== null) {
    if (isTextLeaf(at)) return at;
    at = (at as { child?: unknown }).child;
  }
  return undefined;
}

/**
 * Room a wide render leaves ahead of a line for the indentation a nested list,
 * a quote border or a code block adds to it.
 */
const WIDE_INDENT = 16;

/**
 * Read the breaks of `narrow` into `breaks` from `offset`, one wrapped `wide`
 * row at a time.
 *
 * @returns How many `wide` rows the rows came from, or 0, with `breaks`
 *   untouched, when the two do not line up.
 */
function wrappedBreaks(
  breaks: string[],
  offset: number,
  narrow: readonly string[],
  wide: readonly string[],
  contentWidth: number,
): number {
  const found: string[] = [];
  let at = 0;
  let used = 0;
  for (const row of wide) {
    // The segments the chat drew for this row, and the whitespace between them
    // that its wrap dropped: that whitespace is what joins them back up.
    const segments = wrapTextWithAnsi(row, contentWidth);
    const gaps: string[] = [];
    let end = 0;
    for (let index = 0; index < segments.length; index++) {
      // A segment after the first one lost the whitespace its wrap dropped;
      // the first starts the row, indentation and all.
      let start = end;
      if (index > 0) {
        while (start < row.length && /\s/.test(row[start] ?? "")) start++;
      }
      const segment = segments[index] ?? "";
      if (!row.startsWith(segment, start)) return 0;
      gaps.push(row.slice(end, start));
      end = start + segment.length;
    }
    if (row.slice(end).trim() !== "") return 0;
    if (at + segments.length > narrow.length) return 0;
    for (let index = 0; index < segments.length; index++) {
      if (narrow[at + index] !== segments[index]) return 0;
      if (index > 0) found[at + index - 1] = gaps[index] ?? HARD_BREAK;
    }
    at += segments.length;
    used++;
    if (at === narrow.length) break;
  }
  if (at !== narrow.length) return 0;
  for (let index = 0; index < found.length; index++) {
    const join = found[index];
    if (join !== undefined) breaks[offset + index] = join;
  }
  return used;
}

/**
 * What joins each pair of `lines`, the rows one leaf rendered and dedented.
 *
 * Pi wraps every line of a leaf's own text as many times as the width needs, so
 * the wraps are not visible in the rows. The leaf is rendered once more at a
 * width its longest source line fits in, where each source line is one row, and
 * each of those rows is wrapped again at the chat's content width: the rows that
 * come back are the rows the chat shows, and the whitespace the wrap dropped is
 * what joins them.
 *
 * The rows are checked between the blank rows that separate them, so a table
 * laid out by width, or a list whose wrapped rows carry its continuation
 * indent, keeps only its own run of rows hard. A leaf that does not wrap one
 * text at all, or whose rows do not come back, keeps every break hard, which
 * reads exactly as it did before the reader knew about wraps.
 *
 * @param owner - The leaf that rendered `lines`.
 * @param lines - Its rows, dedented by `pad`.
 * @param width - Width the chat renders at.
 * @param pad - Columns of Pi's padding `lines` leaves out.
 */
function readBreaks(
  owner: object,
  lines: readonly string[],
  width: number,
  pad: number,
): readonly string[] {
  const breaks = new Array<string>(lines.length).fill(HARD_BREAK);
  const leaf = textLeafOf(owner);
  if (leaf === undefined || leaf.text.trim() === "") return breaks;
  const margin = Math.max(0, Math.floor(leaf.paddingX));
  const contentWidth = Math.max(1, width - margin * 2);
  const source = leaf.text.replace(/\t/g, "   ");
  const longest = Math.max(0, ...source.split("\n").map(visibleWidth));
  const wideWidth = Math.max(width, longest + margin * 2 + WIDE_INDENT);
  const wide = leaf.render(wideWidth).map((row) => dedent(plain(row), margin));
  // The chat's own rows come from a render at its width; put that render back
  // so the next frame reads it from the leaf's cache instead of wrapping twice.
  leaf.render(width);
  const narrow = lines.map((line) => dedent(line, Math.max(0, margin - pad)));
  let wideAt = 0;
  let row = 0;
  while (row < narrow.length) {
    if (isBlankRow(narrow, row)) {
      row++;
      continue;
    }
    while (wideAt < wide.length && isBlankRow(wide, wideAt)) wideAt++;
    let end = row;
    while (end + 1 < narrow.length && !isBlankRow(narrow, end + 1)) end++;
    const used = wrappedBreaks(
      breaks,
      row,
      narrow.slice(row, end + 1),
      wide.slice(wideAt),
      contentWidth,
    );
    // A run of rows that does not come back has no counterpart to stay in step
    // with; the next blank row is where both renders agree again.
    wideAt = used > 0 ? wideAt + used : nextBlank(wide, wideAt);
    row = end + 1;
  }
  return breaks;
}

/** The first blank row at or after `from`, or the end of the list. */
function nextBlank(rows: readonly string[], from: number): number {
  let at = from;
  while (at < rows.length && !isBlankRow(rows, at)) at++;
  return at;
}

/**
 * The session entry id a rendered message came from, when Pi's component keeps
 * one; tool output and spacers carry none and stay with the message before them.
 */
function messageEntry(owner: unknown): string | null {
  const id = (owner as { messageId?: unknown }).messageId;
  return typeof id === "string" ? id : null;
}

/** Flatten cached leaf blocks into the row-indexed transcript arrays. */
function assembleTranscript(leaves: readonly LeafEntry[]): ChatTranscript {
  let total = 0;
  for (const leaf of leaves) total += leaf.block.lines.length;
  const lines = new Array<string>(total);
  const breaks = new Array<string>(total);
  const styled = new Array<string>(total);
  const meta = new Array<number>(total);
  const block = new Array<unknown>(total);
  const part = new Array<unknown>(total);
  const anchors = new Array<string | null>(total);
  const user: boolean[] = [];
  let message = -1;
  let anchor: string | null = null;
  let activeBlock: unknown;
  let activePart: unknown;
  let at = 0;
  for (const leaf of leaves) {
    const { owner, block: cached } = leaf;
    // Spacers and blank blocks belong to the message before them.
    if (message < 0 || cached.nonBlank) {
      message++;
      user[message] = isUserMessage(owner);
      anchor = messageEntry(owner) ?? anchor;
      if (foldKind(owner) !== null) activeBlock = owner;
      activePart = message;
    }
    const count = cached.lines.length;
    for (let index = 0; index < count; index++) {
      styled[at] = cached.rows[index];
      lines[at] = cached.lines[index];
      breaks[at] = cached.breaks[index] ?? HARD_BREAK;
      meta[at] = message;
      block[at] = activeBlock;
      // A blank leaf keeps the part before it, so a separator row still names
      // the block it closes rather than the message's own index.
      activePart = cached.parts[index] ?? activePart;
      part[at] = activePart;
      anchors[at] = anchor;
      at++;
    }
  }
  return { lines, breaks, styled, meta, user, block, part, anchors };
}

/**
 * Walk `chat` at `width`, reusing `previous` verbatim when every leaf block
 * produced the same rendered rows.
 */
export function readChatSnapshot(
  chat: ChatLike,
  width: number,
  pad: number,
  previous: TranscriptSnapshot | null,
): TranscriptSnapshot | null {
  const reuse =
    previous !== null &&
    previous.chat === chat &&
    previous.width === width &&
    previous.pad === pad;
  const prevLeaves = reuse ? previous.leaves : undefined;
  let leaves: LeafEntry[] | null = reuse ? null : [];
  let leafIndex = 0;

  const visit = (child: unknown): void => {
    if (!isComponent(child)) return;
    if (!isMessageBlock(child) && isContainer(child) && stacked.has(child)) {
      for (const nested of child.children) visit(nested);
      return;
    }
    const rows = child.render(width);
    if (
      !isMessageBlock(child) &&
      isContainer(child) &&
      stacksChildren(child, width, rows.length)
    ) {
      for (const nested of child.children) visit(nested);
      return;
    }
    if (rows.length === 0) return;
    const block = readBlock(child, rows, width, pad);
    if (leaves === null) {
      const prev = prevLeaves?.[leafIndex];
      if (prev !== undefined && prev.owner === child && prev.block === block) {
        leafIndex++;
        return;
      }
      leaves = prevLeaves ? prevLeaves.slice(0, leafIndex) : [];
    }
    leaves.push({ owner: child, block });
    leafIndex++;
  };

  for (const child of chat.children) visit(child);
  if (leafIndex === 0) return null;
  if (leaves === null) {
    if (prevLeaves !== undefined && leafIndex === prevLeaves.length) {
      return previous;
    }
    leaves = prevLeaves ? prevLeaves.slice(0, leafIndex) : [];
  }
  return {
    chat,
    width,
    pad,
    leaves,
    transcript: assembleTranscript(leaves),
  };
}

/**
 * Render every chat child at `width` as plain rows.
 *
 * Pi wraps messages in containers of its own -- the full-screen transcript
 * scrolls a document container that holds the header and the chat -- so a
 * container that only stacks its children is walked through. Every row keeps
 * the message that owns it, and the block a fold key would act on.
 *
 * @param pad - Columns Pi pads every row with; the text leaves them out so
 *   yanks and columns start at the first character, while `styled` keeps them
 *   and the chat still draws where it drew.
 */
export function readChat(
  chat: ChatLike,
  width: number,
  pad = 0,
): ChatTranscript {
  const snapshot = readChatSnapshot(chat, width, pad, null);
  return (
    snapshot?.transcript ?? {
      lines: [],
      breaks: [],
      styled: [],
      meta: [],
      user: [],
      block: [],
      part: [],
      anchors: [],
    }
  );
}

/** Whether the reader hid the thinking of `block`, falling back to Pi's setting. */
function thinkingHidden(block: object, fallback: boolean): boolean {
  return thinkingFolds.get(block) ?? fallback;
}

// Stage 2: the rows the viewport shows, with cursor, selection and matches.

/**
 * The rows on screen with their cursor, selection and match columns.
 *
 * @param state - Reader state.
 */
export function visibleSlice(state: State): Slice {
  const query = state.searchQuery ?? "";
  const matcher =
    state.searchHighlight && query !== ""
      ? compileSearch(query, state.smartcase)
      : null;
  const scope = state.searchScope;
  const bounds = selectionBounds(state);
  const rows: SliceRow[] = [];
  const end = Math.min(state.lines.length, state.top + state.height);
  for (let row = state.top; row < end; row++) {
    const text = state.lines[row] ?? "";
    const found =
      matcher === null
        ? []
        : matchesOnRow(
            state.lines,
            state.breaks,
            row,
            matcher,
            state.searchWholeWord,
          );
    const slice: SliceRow = {
      row,
      text,
      matches:
        scope === null
          ? found
          : found.filter((hit) => scopeHolds(scope, row, text, hit)),
    };
    if (row === state.cursor.row) slice.cursorCol = state.cursor.col;
    if (bounds !== null && row >= bounds.start.row && row <= bounds.end.row) {
      slice.selection = selectionOnRow(text, row, bounds);
    }
    rows.push(slice);
  }
  return { top: state.top, total: state.lines.length, pad: state.pad, rows };
}

// Folding: the one stage that mutates pi's components.

/**
 * Open, close or toggle what one chat block can fold: a tool output's body, a
 * custom message, or an assistant message's thinking.
 *
 * @param block - The chat child under the cursor.
 * @param mode - What the key asks for.
 * @param hidden - Whether thinking starts hidden, from Pi's settings.
 * @returns What happened, or null when the block folds nothing.
 */
export function foldBlock(
  block: unknown,
  mode: FoldMode,
  hidden: boolean,
): FoldState | null {
  const kind = foldKind(block);
  if (isExpandable(block)) {
    const next = mode === "toggle" ? !isExpanded(block) : mode === "open";
    block.setExpanded(next);
    return next ? "Expanded block" : "Collapsed block";
  }
  if (kind === "thinking") {
    const target = block as { setHideThinkingBlock(value: boolean): void };
    const next =
      mode === "toggle"
        ? !thinkingHidden(block as object, hidden)
        : mode === "close";
    target.setHideThinkingBlock(next);
    thinkingFolds.set(target, next);
    return next ? "Thinking hidden" : "Thinking shown";
  }
  return null;
}

/**
 * Open or close every block of the kind the cursor's block folds, as `zR` and
 * `zM` do.
 *
 * @param blocks - One block per transcript row, in document order with repeats.
 * @param cursor - The block on the cursor's row, which picks the kind.
 * @param mode - What the key asks for.
 * @param hidden - Whether thinking starts hidden, from Pi's settings.
 * @returns What happened, or null when the cursor's row folds nothing.
 */
export function foldAllBlocks(
  blocks: readonly unknown[],
  cursor: unknown,
  mode: FoldAllMode,
  hidden: boolean,
): FoldState | null {
  const kind = foldKind(cursor);
  if (kind === null) return null;
  for (const block of new Set(blocks)) {
    if (foldKind(block) === kind) foldBlock(block, mode, hidden);
  }
  return FOLD_ALL_STATES[kind][mode];
}

// Stage 3: marked rows to ANSI, and the search box drawn over them.

/**
 * The reader's colours from Pi's theme. The search marks match Pi's own
 * transcript search: every match underlined on `searchMatchBg`, and the one the
 * cursor is in reversed and bold on top of it.
 */
export function themed(theme: Theme): PaintStyle {
  const match = (text: string): string =>
    theme.bg("searchMatchBg", theme.fg("searchMatchText", text));
  return {
    cursor: (text) => theme.inverse(text),
    selection: (text) => theme.bg("selectedBg", text),
    match: (text) => theme.underline(match(text)),
    matchCurrent: (text) => theme.bold(theme.inverse(match(text))),
    dim: (text) => theme.fg("dim", text),
  };
}

function within(
  range: Range | undefined,
  offset: number,
  units: number,
): boolean {
  return (
    range !== undefined && offset < range.end && offset + units > range.start
  );
}

/**
 * What a cell belongs to; the cursor wins over the selection, which wins over a
 * match. The match the cursor is in is marked apart from the other matches.
 */
function kindAt(row: SliceRow, offset: number, units: number): Kind {
  const cursor = row.cursorCol;
  if (cursor !== undefined && cursor >= offset && cursor < offset + units) {
    return "cursor";
  }
  if (within(row.selection, offset, units)) return "selection";
  const hit = row.matches.find((match) => within(match, offset, units));
  if (hit === undefined) return "plain";
  const current =
    cursor !== undefined && cursor >= hit.start && cursor < hit.end;
  return current ? "matchCurrent" : "match";
}

/** One row of exactly `width` columns, with the cursor, selection and matches painted. */
function paintRow(row: SliceRow, width: number, style: PaintStyle): string {
  let out = "";
  let run = "";
  let kind: Kind = "plain";
  let used = 0;
  let offset = 0;
  const flush = (): void => {
    if (run !== "") out += kind === "plain" ? run : style[kind](run);
    run = "";
  };
  const put = (text: string, next: Kind): void => {
    if (next !== kind) {
      flush();
      kind = next;
    }
    run += text;
  };
  for (const cell of cells(row.text)) {
    if (used + cell.width > width) break;
    put(cell.text, kindAt(row, offset, cell.units));
    used += cell.width;
    offset += cell.units;
  }
  if (row.text === "" && row.selection !== undefined && used < width) {
    put(" ", "selection");
    used += 1;
  }
  // A cursor on the end of the row, or on an empty row, is an inverted space.
  if (row.cursorCol !== undefined && row.cursorCol >= offset && used < width) {
    put(" ", "cursor");
    used += 1;
  }
  flush();
  return out + " ".repeat(Math.max(0, width - used));
}

const isUnmarked = (row: SliceRow): boolean =>
  row.cursorCol === undefined &&
  row.selection === undefined &&
  row.matches.length === 0;

/**
 * Fast path for a styled row with no cursor, selection or search match: keeps
 * its escapes intact without per-grapheme segmentation.
 */
function paintUnmarkedStyledRow(line: string, width: number): string {
  const clean = line.includes(`${ESC}_`) ? line.replace(APC_ESCAPE, "") : line;
  const text = clean.includes("\t") ? clean.replaceAll("\t", TAB) : clean;
  const used = visibleWidth(text);
  if (used > width) {
    const sliced = sliceByColumn(text, 0, width, true);
    const slicedWidth = visibleWidth(sliced);
    return sliced + " ".repeat(Math.max(0, width - slicedWidth)) + RESET;
  }
  return text + " ".repeat(width - used) + RESET;
}

/**
 * Paint the reader's marks over the chat's own styled line.
 *
 * The chat's SGR codes are kept in place and replayed after each mark, so the
 * line keeps its colors and only the cursor, the selection and matches change.
 */
function paintStyledRow(
  line: string,
  row: SliceRow,
  width: number,
  style: PaintStyle,
  pad: number,
): string {
  if (isUnmarked(row)) return paintUnmarkedStyledRow(line, width);
  let out = "";
  let active = "";
  let run = "";
  let kind: Kind = "plain";
  let used = 0;
  let drawn = false;
  const flush = (): void => {
    if (run === "") return;
    out += kind === "plain" ? run : style[kind](run) + RESET + active;
    run = "";
  };
  const put = (text: string, next: Kind): void => {
    if (next !== kind) {
      flush();
      kind = next;
    }
    run += text;
  };
  for (const item of items(line)) {
    if ("esc" in item) {
      flush();
      out += item.esc;
      active = SGR.test(item.esc)
        ? SGR_RESET.test(item.esc)
          ? ""
          : active + item.esc
        : active;
      continue;
    }
    if (used + item.width > width) break;
    const next = kindAt(row, item.offset - pad, item.units);
    if (next === "cursor") drawn = true;
    put(item.text, next);
    used += item.width;
  }
  if (row.cursorCol !== undefined && !drawn && used < width) {
    put(" ", "cursor");
    used += 1;
  }
  flush();
  return out + " ".repeat(Math.max(0, width - used)) + RESET;
}

/**
 * One row of a search prompt, exactly `width` columns: the query with its
 * cursor, and what the query matches so far, faintly at the right.
 *
 * @param prompt - `/` or `?` followed by what has been typed.
 * @param cursor - Offset in `prompt` of the cell after the query's cursor.
 * @param style - Paint for the cursor cell, `withCursorMarker` when the
 *   terminal draws the cursor itself.
 * @param result - What the query matched so far, shown faintly at the right.
 */
export function searchLine(
  prompt: string,
  cursor: number,
  width: number,
  style: PaintStyle,
  result = "",
): string {
  // The count keeps its two spaces clear of the query, or goes when the row is
  // too narrow to hold both.
  const label =
    result === "" || visibleWidth(result) + 2 > width
      ? ""
      : style.dim(` ${result} `);
  const inputWidth = Math.max(0, width - visibleWidth(label));
  const total = visibleWidth(prompt);
  const at = visibleWidth(prompt.slice(0, cursor));
  // A query wider than its part of the row scrolls just enough to keep the
  // cursor in it, one column going to the cursor cell.
  const shown = Math.max(1, inputWidth - 1);
  const from = total > shown ? clamp(at - (shown - 1), 0, total - shown) : 0;
  const text = total > shown ? sliceByColumn(prompt, from, shown) : prompt;
  const input: SliceRow = {
    row: -1,
    text,
    cursorCol: sliceByColumn(prompt.slice(0, cursor), from, at - from).length,
    matches: [],
  };
  return paintRow(input, inputWidth, style) + label;
}

/** The search box's frame: the rows it draws and the columns it takes. */
export interface SearchBoxFrame {
  /** Top rule, query line and bottom rule, `width` columns each. */
  readonly rows: readonly string[];
  /** Columns the frame covers. */
  readonly width: number;
  /** Columns it keeps clear of the host's right edge. */
  readonly margin: number;
}

/**
 * The search box for a host `width` columns wide: its frame with the query
 * inside, as its own rows rather than composited over a block.
 *
 * @param width - Columns the host has.
 * @param prompt - `/` or `?` followed by what has been typed.
 * @param cursor - Offset in `prompt` of the cell after the query's cursor.
 * @param style - Cursor paint for the cell after the query.
 * @param result - What the query matched so far, shown faintly at the right.
 */
export function searchBoxFrame(
  width: number,
  prompt: string,
  cursor: number,
  style: PaintStyle,
  result: string,
): SearchBoxFrame {
  const boxWidth = Math.min(
    width - SEARCH_BOX_MARGIN,
    Math.max(SEARCH_BOX_MIN_WIDTH, Math.round(width * SEARCH_BOX_SHARE)),
  );
  const inner = Math.max(0, boxWidth - 2);
  return {
    rows: [
      `┌${"─".repeat(inner)}┐`,
      `│${searchLine(prompt, cursor, inner, style, result)}│`,
      `└${"─".repeat(inner)}┘`,
    ],
    width: boxWidth,
    margin: SEARCH_BOX_MARGIN,
  };
}

/** Where a box takes the rows it covers: one clear of the top, or the top rows. */
export type BoxPlacement = "inset" | "flush";

/**
 * Draw the search prompt in a box at the top-right corner, the way Pi's own
 * transcript search looks, rather than spending a row of the transcript on it.
 * The box is painted over the first rows, so the reader keeps its whole
 * viewport while the query is typed.
 *
 * @param rows - Painted rows, top first.
 * @param width - Columns each row has.
 * @param prompt - `/` or `?` followed by what has been typed.
 * @param cursor - Offset in `prompt` of the cell after the query's cursor.
 * @param style - Cursor paint for the cell after the query.
 * @param result - What the query matched so far, shown faintly at the right.
 * @param placement - One row clear of the block's top, the reader's placement,
 *   or flush with it, for a block that has no row to spare. A block too short
 *   for the box itself keeps its one query line, on its last row.
 * @returns The rows with the box composited in.
 */
export function searchBox(
  rows: string[],
  width: number,
  prompt: string,
  cursor: number,
  style: PaintStyle,
  result = "",
  placement: BoxPlacement = "inset",
): string[] {
  const box = searchBoxFrame(width, prompt, cursor, style, result);
  const fits = rows.length >= box.rows.length + box.margin;
  // A viewport too short for the box keeps its one line, on the last row.
  const top = placement === "flush" ? 0 : fits ? box.margin : rows.length - 1;
  const frame =
    placement === "flush" || fits ? box.rows : [box.rows[1] as string];
  const start = width - box.width - box.margin;
  return rows.map((row, index) => {
    const drawn = frame[index - top];
    return drawn === undefined
      ? row
      : compositeTuiLine(row, drawn, start, box.width, width);
  });
}

/** The visible rows, padded with blank rows to `height`. */
export function paintRows(
  slice: Slice,
  width: number,
  height: number,
  style: PaintStyle,
): string[] {
  const rows = slice.rows.map((row) =>
    row.styled === undefined
      ? paintRow(row, width, style)
      : paintStyledRow(row.styled, row, width, style, slice.pad),
  );
  while (rows.length < height) rows.push(" ".repeat(width));
  return rows;
}

// Regions: where pi drew the chat, and the margin the overlay covers.

/** The whole terminal. */
export function fullScreen(terminal: {
  rows: number;
  columns: number;
}): Region {
  return {
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    rows: terminal.rows,
    columns: terminal.columns,
  };
}

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

/**
 * Margins and size of `rect` inside the terminal; undefined when the rect is
 * missing or implausible, so that its caller keeps the region it already had.
 *
 * @param rect - The chat's box in the terminal.
 * @param terminal - Terminal size.
 */
export function regionFromRect(
  rect: Rect | undefined,
  terminal: { rows: number; columns: number },
): Region | undefined {
  if (
    rect === undefined ||
    ![rect.x, rect.y, rect.width, rect.height].every(isInt)
  ) {
    return undefined;
  }
  const right = terminal.columns - rect.x - rect.width;
  const bottom = terminal.rows - rect.y - rect.height;
  if (rect.x < 0 || rect.y < 0 || right < 0 || bottom < 0) return undefined;
  if (rect.width < 1 || rect.height < 1) return undefined;
  return {
    top: rect.y,
    left: rect.x,
    right,
    bottom,
    rows: rect.height,
    columns: rect.width,
  };
}

/** One box of pi-tui's layout tree: a component, its box and its children. */
interface LayoutBox {
  readonly component?: unknown;
  readonly scrollView?: unknown;
  readonly rect?: Rect;
  readonly children?: unknown[];
}

const isBox = (value: unknown): value is LayoutBox =>
  typeof value === "object" && value !== null;

/**
 * Box of the first component in pi-tui's layout tree that `found` accepts,
 * depth first.
 *
 * @param root - The layout frame's root box.
 * @param found - Whether a box is the one wanted, by the component or scroll
 *   view it holds.
 */
function findBoxRect(
  root: unknown,
  found: (box: LayoutBox) => boolean,
): Rect | undefined {
  const visit = (box: unknown): Rect | undefined => {
    if (!isBox(box)) return undefined;
    if (found(box)) return box.rect;
    if (!Array.isArray(box.children)) return undefined;
    for (const child of box.children) {
      const rect = visit(child);
      if (rect !== undefined) return rect;
    }
    return undefined;
  };
  return visit(root);
}

/** Box of `scrollView` in pi-tui's layout tree, by identity. */
export function findScrollRect(
  layout: unknown,
  scrollView: unknown,
): Rect | undefined {
  return findBoxRect(
    (layout as { root?: unknown } | undefined)?.root,
    (box) => box.scrollView === scrollView,
  );
}

/**
 * Whether `component` draws `child`, directly or inside containers of its own.
 * The editor sits in a container of Pi's, and other extensions may wrap it in
 * one more, so the box Pi lays the editor area out in belongs to a container
 * rather than to the editor.
 */
function drawsComponent(component: unknown, child: unknown): boolean {
  const children = (component as { children?: unknown[] } | undefined)
    ?.children;
  if (!Array.isArray(children)) return false;
  return children.some(
    (entry) => entry === child || drawsComponent(entry, child),
  );
}

/**
 * Box of the component that draws `child` in Pi's last layout frame, in the
 * terminal's own coordinates; undefined while Pi keeps no layout frame, as its
 * plain renderer does not.
 *
 * The closest box wins: a component with a layout node of its own is placed by
 * itself, and one without, as the editor and its container are, is placed as
 * part of the box that draws it.
 *
 * @param tui - Pi's TUI, whose `currentLayout` the fullscreen renderer fills in.
 * @param child - The component to place, by identity.
 */
export function hostRect(tui: unknown, child: unknown): Rect | undefined {
  const frame = (tui as { currentLayout?: { root?: unknown } }).currentLayout;
  const visit = (box: unknown): Rect | undefined => {
    if (!isBox(box)) return undefined;
    if (Array.isArray(box.children)) {
      for (const entry of box.children) {
        const deeper = visit(entry);
        if (deeper !== undefined) return deeper;
      }
    }
    return box.component === child || drawsComponent(box.component, child)
      ? box.rect
      : undefined;
  };
  return visit(frame?.root);
}

/**
 * Where the chat is on screen, so the reader covers it and leaves the prompt,
 * the status line and any side panels untouched.
 *
 * Pi has no public API for this; the chat's ScrollView is reachable, and Pi's
 * last layout frame carries its rect.
 *
 * @returns The region the chat covers, or undefined while Pi's layout does not
 *   place it, as for the frame after Pi restarts its TUI.
 */
export function chatRegion(tui: unknown): Region | undefined {
  const layout = (tui as { currentLayout?: { primaryScrollView?: unknown } })
    .currentLayout;
  const scrollView =
    (tui as { getPrimaryScrollView?(): unknown }).getPrimaryScrollView?.() ??
    layout?.primaryScrollView;
  if (scrollView === undefined || scrollView === null) return undefined;
  const rect = findScrollRect(layout, scrollView);
  if (rect === undefined) return undefined;
  const terminal = (tui as { terminal: { rows: number; columns: number } })
    .terminal;
  return regionFromRect(rect, terminal);
}

/** Write `region` into the overlay options in place; true when anything changed. */
export function applyMargin(
  options: Record<string, unknown>,
  region: Region,
): boolean {
  const margin = {
    top: region.top,
    right: region.right,
    bottom: region.bottom,
    left: region.left,
  };
  const current = options.margin as Record<string, number> | undefined;
  const same =
    options.anchor === "top-left" &&
    options.width === region.columns &&
    options.maxHeight === region.rows &&
    current !== undefined &&
    current.top === margin.top &&
    current.right === margin.right &&
    current.bottom === margin.bottom &&
    current.left === margin.left;
  if (same) return false;
  options.anchor = "top-left";
  options.width = region.columns;
  options.maxHeight = region.rows;
  options.margin = margin;
  return true;
}
