/**
 * The buffer's text: positions, character classes, vim motions and text
 * objects, and the code blocks, files and URIs a row names.
 *
 * Everything works on rows as plain strings and knows no reader, so it is
 * tested against arrays. `clamp` and `MAX_COL` are here because every layer
 * needs them and this is the bottom one.
 */

import { ESC, items } from "./cells.ts";

export const clamp = (n: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, n));

export interface Pos {
  row: number;
  col: number;
}

export interface Range {
  start: number;
  end: number;
}

/**
 * What joins each row to the next in the text a block was rendered from: `\n`
 * for a line the message itself broke, `" "` for a wrap that dropped a space,
 * and `""` for a wrap inside one word. A row past the end of the list is a
 * hard break, so a buffer without them reads as vim's own lines.
 */
export type Breaks = readonly string[];

/** The break nothing joins softly: vim's own line end. */
export const HARD_BREAK = "\n";

/**
 * One line of a block: the rows it wrapped onto, and its text with those wraps
 * joined back into the breaks the message held.
 */
export interface Line {
  /** First row of the line. */
  readonly start: number;
  /** Last row of the line, inclusive. */
  readonly end: number;
  /** The rows' text with each break between them. */
  readonly text: string;
  /** Offset in `text` each row starts at, by row from `start`. */
  readonly starts: readonly number[];
}

/** Whether rows `row` and `row + 1` are two rows of one line. */
export const softBreak = (breaks: Breaks, row: number): boolean =>
  row < breaks.length && breaks[row] !== HARD_BREAK;

/**
 * The line `row` belongs to: the run of rows joined to it by soft breaks.
 *
 * @param lines - Rows of the buffer.
 * @param breaks - What joins each row to the next.
 * @param row - Any row of the line.
 */
export function lineAt(
  lines: readonly string[],
  breaks: Breaks,
  row: number,
): Line {
  let start = row;
  while (start > 0 && softBreak(breaks, start - 1)) start--;
  let end = row;
  while (end + 1 < lines.length && softBreak(breaks, end)) end++;
  const starts: number[] = [];
  let text = "";
  for (let at = start; at <= end; at++) {
    starts.push(text.length);
    text += lines[at] ?? "";
    if (at < end) text += breaks[at] ?? HARD_BREAK;
  }
  return { start, end, text, starts };
}

/** Where `pos` falls in the text of its line. */
export function lineOffset(line: Line, pos: Pos): number {
  return (line.starts[pos.row - line.start] ?? 0) + pos.col;
}

/**
 * The position of character `offset` of a line's text, clipped to a character
 * of the row it falls on: an offset inside a dropped space lands on the last
 * character before it.
 */
export function linePos(
  lines: readonly string[],
  line: Line,
  offset: number,
): Pos {
  const at = clamp(offset, 0, Math.max(0, line.text.length - 1));
  let index = line.starts.length - 1;
  while (index > 0 && (line.starts[index] ?? 0) > at) index--;
  const row = line.start + index;
  const col = at - (line.starts[index] ?? 0);
  return {
    row,
    col: Math.min(col, Math.max(0, (lines[row]?.length ?? 0) - 1)),
  };
}

/** Class of the character at a position, for small words or for WORDS. */
export type ClassAt = (lines: readonly string[], pos: Pos) => number;

const BRACKET_PAIRS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  ")": "(",
  "]": "[",
  "}": "{",
};

const OPENING_BRACKETS = new Set(["(", "[", "{"]);

/** Vim's character motions: `f`, `F`, `t` and `T`. */
export type CharMotion = "f" | "F" | "t" | "T";

/**
 * `f` and `t` look ahead and keep the character they land on, both when they
 * move the cursor and in an operator's range; `F` and `T` mirror them.
 */
export const FORWARD_CHAR_MOTIONS: ReadonlySet<CharMotion> =
  new Set<CharMotion>(["f", "t"]);

/** What `,` repeats: the same search the other way. */
export const OPPOSITE_CHAR_MOTION: Readonly<Record<CharMotion, CharMotion>> = {
  f: "F",
  F: "f",
  t: "T",
  T: "t",
};

/** Where a character motion landed, and the character it found. */
export interface CharHit {
  /** Where the motion puts the cursor. */
  readonly pos: Pos;
  /** Where the character itself is; `;` and `,` search on from there. */
  readonly at: Pos;
}

/** A text object's characters, end included, and whether it takes whole rows. */
interface TextObject {
  readonly start: Pos;
  readonly end: Pos;
  readonly linewise: boolean;
}

const BRACKET_CLOSERS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
};

const QUOTES: ReadonlySet<string> = new Set(['"', "'", "`"]);

const FENCE = /^\s*(```|~~~)/;

/**
 * The newline a text that covers whole rows ends with, as a linewise yank's
 * does, and as `p` and `P` read whole rows back, from the clipboard or from the
 * reader's own yank.
 */
export const FINAL_NEWLINE = /\n$/;

/** A URI's scheme, as RFC 3986 writes it. */
const SCHEME = "[a-z][a-z0-9+.-]*";

/** Schemes that need no `//` behind them and still name something a desktop opens. */
const SCHEMES_WITHOUT_AUTHORITY: ReadonlySet<string> = new Set([
  "mailto",
  "tel",
  "sms",
  "geo",
  "magnet",
]);

/** A URI's scheme and its colon, where a text opens with one. */
const URI_HEAD = new RegExp(`^(${SCHEME}):`, "i");

/**
 * Any URI, from its scheme to the first whitespace, quote or bracket. A scheme
 * only counts at a token's start, so the `main.ts` of `src/main.ts:42` stays
 * part of a path instead of naming a URI of its own.
 */
const URI_PATTERN = new RegExp(`(?<![\\w/.@])${SCHEME}:[^\\s<>"'\`]+`, "gi");

/** A URI that is a whole text, as a selection or a link of the chat names one. */
const WHOLE_URI = new RegExp(`^(?:${URI_PATTERN.source})$`, "i");

/** A URI's authority in the middle of a text, as a stray dash leaves `-https://x/y`. */
const AUTHORITY = new RegExp(`${SCHEME}:\\/\\/`, "i");

/**
 * Whether `text` names a URI the system handler can take: one with an
 * authority, as `https://...` has, or one of the schemes that need none, as
 * `mailto:` does. A colon alone does not make one, so prose's `key:value` and a
 * filename's `notes:2024.txt` stay what they are.
 */
export function isUri(text: string): boolean {
  const match = URI_HEAD.exec(text);
  if (match === null) return false;
  return (
    text.startsWith("//", match[0].length) ||
    SCHEMES_WITHOUT_AUTHORITY.has(match[1].toLowerCase())
  );
}

const TRAILING_PUNCTUATION = /[.,;:!?'"]$/;

const CLOSING_BRACKETS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
  ">": "<",
};

interface FileRef {
  path: string;
  line?: number;
}

/**
 * A character a path can hold: a letter in any script, a digit, or the
 * punctuation paths use. A path ends at whitespace and at the brackets, quotes
 * and punctuation that prose wraps it in.
 */
const PATH_CHAR = "[\\p{L}\\p{N}\\p{M}._\\-~@+/$:]";

/** One character of a path. */
const IN_PATH = new RegExp(PATH_CHAR, "u");

/** A text that is nothing but a path. */
const IS_PATH_TEXT = new RegExp(`^${PATH_CHAR}+$`, "u");

/** A path and the `:line` after it; a `:column` after that one is dropped, as editors ignore it. */
const PATH_LINE = /^(.+?)(?::(\d+))?(?::\d+)?:?$/;
const FILE_EXTENSION = /\.[A-Za-z0-9]+$/;

/** `.`, `..` and the like, which name a directory rather than a file. */
const DOT_PATH = /^\.+$/;

/** Where a motion ended, and whether its last step ran out of words to land on. */
export interface MotionTarget {
  readonly pos: Pos & { want?: number };
  readonly ranOut: boolean;
}

/** Wider than any row, so `$` and `j` from `$` land on the last character. */
export const MAX_COL = Number.MAX_SAFE_INTEGER;

export interface Bounds {
  /** Top-left end of the selection. */
  start: Pos;
  /** Bottom-right end of the selection. */
  end: Pos;
  linewise: boolean;
  /** A rectangle between the two ends, not a run of characters. Its columns
   * are character offsets, so a row of wide characters is selected narrower
   * than the same rectangle over narrow ones. */
  block: boolean;
  /** A block whose right edge is each row's own end, as blockwise `$` leaves it. */
  toLineEnd: boolean;
}

/** 0 = whitespace or end of row, 1 = punctuation, 2 = word character ([A-Za-z0-9_]). */
function charClass(ch: string | undefined): number {
  if (ch === undefined || /\s/.test(ch)) return 0;
  return /[\p{L}\p{N}_]/u.test(ch) ? 2 : 1;
}

/** Every row has a virtual newline after its last character. */
export function nextPos(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col < (lines[pos.row]?.length ?? 0)) {
    return { row: pos.row, col: pos.col + 1 };
  }
  if (pos.row + 1 < lines.length) return { row: pos.row + 1, col: 0 };
  return null;
}

/**
 * The position before `pos`, which steps to the row above when `pos` starts a
 * row.
 *
 * @param lines - Rows the position lives in.
 * @param pos - Position to step back from.
 * @returns The previous position, or null at the start of the buffer.
 */
export function prevPos(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
  if (pos.row > 0)
    return { row: pos.row - 1, col: lines[pos.row - 1]?.length ?? 0 };
  return null;
}

/** The last character of the buffer, or its start when there are no rows. */
function lastPos(lines: readonly string[]): Pos {
  const row = Math.max(0, lines.length - 1);
  return { row, col: Math.max(0, (lines[row]?.length ?? 0) - 1) };
}

/** Class of a character for vim's WORDS: any run of non-blanks is one big word. */
function bigCharClass(ch: string | undefined): number {
  return ch === undefined || /\s/.test(ch) ? 0 : 1;
}

/** Class of the character at `pos`; the row's end and anything past it read as whitespace. */
export const classAt: ClassAt = (lines, pos) =>
  charClass(lines[pos.row]?.[pos.col]);

/**
 * Class of the character at `pos` as the word motions read it: a wrap inside
 * one word is no separator, so the word carries on at the next row's first
 * character, while any other break or the buffer's end reads as whitespace.
 */
function wrappedClassAt(
  classOf: ClassAt,
  lines: readonly string[],
  breaks: Breaks,
  pos: Pos,
): number {
  let at = pos;
  while (at.col >= (lines[at.row]?.length ?? 0)) {
    if (breaks[at.row] !== "" || at.row + 1 >= lines.length) return 0;
    at = { row: at.row + 1, col: 0 };
  }
  return classOf(lines, at);
}

/** Class of the character at `pos` for WORDS, where only blanks separate. */
export const bigClassAt: ClassAt = (lines, pos) =>
  bigCharClass(lines[pos.row]?.[pos.col]);

/** Whether the row holds no characters at all. */
const isEmptyRow = (lines: readonly string[], row: number): boolean =>
  (lines[row] ?? "").length === 0;

/** Whether the row holds nothing but whitespace; paragraph motions and block copies stop here. */
export const isBlankRow = (lines: readonly string[], row: number): boolean =>
  (lines[row] ?? "").trim() === "";

/**
 * Start of the next word. Empty rows are stops of their own, like vim's; from
 * one the cursor moves on to the next word instead of staying put.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `W`.
 * @param breaks - What joins each row to the next.
 */
export function wordForward(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
  breaks: Breaks = [],
): Pos {
  let pos: Pos | null = cur;
  const cls = wrappedClassAt(classOf, lines, breaks, cur);
  if (cls !== 0) {
    while (pos !== null && wrappedClassAt(classOf, lines, breaks, pos) === cls)
      pos = nextPos(lines, pos);
  } else if (isEmptyRow(lines, cur.row)) {
    pos = nextPos(lines, cur);
  }
  for (;;) {
    if (pos === null) return lastPos(lines);
    if (
      isEmptyRow(lines, pos.row) ||
      wrappedClassAt(classOf, lines, breaks, pos) !== 0
    )
      return pos;
    pos = nextPos(lines, pos);
  }
}

/**
 * Last character of the next word: the current word when the cursor sits inside
 * it.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `E`.
 * @param breaks - What joins each row to the next.
 */
export function wordEnd(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
  breaks: Breaks = [],
): Pos {
  let pos = nextPos(lines, cur);
  if (pos === null) return cur;
  while (pos !== null && wrappedClassAt(classOf, lines, breaks, pos) === 0)
    pos = nextPos(lines, pos);
  if (pos === null) return lastPos(lines);
  const cls = wrappedClassAt(classOf, lines, breaks, pos);
  for (;;) {
    const next = nextPos(lines, pos);
    if (
      next === null ||
      (next.row !== pos.row && !softBreak(breaks, pos.row)) ||
      wrappedClassAt(classOf, lines, breaks, next) !== cls
    ) {
      return pos;
    }
    pos = next;
  }
}

/** The buffer's first character, or null when the cursor already sits on it. */
function firstCharacter(cur: Pos): Pos | null {
  const start: Pos = { row: 0, col: 0 };
  return comparePos(cur, start) <= 0 ? null : start;
}

/**
 * Start of the word before the cursor, skipping the whitespace in between.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `B`.
 * @param breaks - What joins each row to the next.
 */
export function wordBackward(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
  breaks: Breaks = [],
): Pos {
  let pos = prevPos(lines, cur);
  while (
    pos !== null &&
    wrappedClassAt(classOf, lines, breaks, pos) === 0 &&
    !isEmptyRow(lines, pos.row)
  ) {
    pos = prevPos(lines, pos);
  }
  if (pos === null) return { row: 0, col: 0 };
  if (isEmptyRow(lines, pos.row)) return { row: pos.row, col: 0 };
  const cls = wrappedClassAt(classOf, lines, breaks, pos);
  for (;;) {
    const prev = prevPos(lines, pos);
    if (
      prev === null ||
      (prev.row !== pos.row && !softBreak(breaks, prev.row)) ||
      wrappedClassAt(classOf, lines, breaks, prev) !== cls
    ) {
      return pos;
    }
    pos = prev;
  }
}

/**
 * Last character of the word before the cursor, which is vim's `ge`: the run the
 * cursor sits in is skipped first, so the motion always goes backward.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `gE`.
 * @param breaks - What joins each row to the next.
 * @returns The first character of the buffer when there is no word before the
 *   cursor, and null when the cursor already sits there, where vim fails.
 */
export function wordEndBackward(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
  breaks: Breaks = [],
): Pos | null {
  let pos = prevPos(lines, cur);
  const cls = wrappedClassAt(classOf, lines, breaks, cur);
  while (
    pos !== null &&
    cls !== 0 &&
    wrappedClassAt(classOf, lines, breaks, pos) === cls
  ) {
    pos = prevPos(lines, pos);
  }
  while (pos !== null && wrappedClassAt(classOf, lines, breaks, pos) === 0)
    pos = prevPos(lines, pos);
  if (pos === null) return firstCharacter(cur);
  if (isEmptyRow(lines, pos.row)) return { row: pos.row, col: 0 };
  const target = wrappedClassAt(classOf, lines, breaks, pos);
  for (;;) {
    const next = nextPos(lines, pos);
    if (
      next === null ||
      (next.row !== pos.row && !softBreak(breaks, pos.row)) ||
      wrappedClassAt(classOf, lines, breaks, next) !== target
    )
      return pos;
    pos = next;
  }
}

/** `}`: the next blank row, which is what separates blocks in the chat; the last row when there is none. */
export function paragraphForward(lines: readonly string[], cur: Pos): Pos {
  for (let row = cur.row + 1; row < lines.length; row++) {
    if (isBlankRow(lines, row)) return { row, col: 0 };
  }
  return { row: Math.max(0, lines.length - 1), col: 0 };
}

/** `{`: the previous blank row, or the first row. */
export function paragraphBackward(lines: readonly string[], cur: Pos): Pos {
  for (let row = cur.row - 1; row >= 0; row--) {
    if (isBlankRow(lines, row)) return { row, col: 0 };
  }
  return { row: 0, col: 0 };
}

/** Punctuation that ends a sentence, as vim's `(` and `)` see it. */
const SENTENCE_ENDS: ReadonlySet<string> = new Set([".", "!", "?"]);

/** Characters that may close a sentence after its punctuation. */
const SENTENCE_CLOSERS: ReadonlySet<string> = new Set([")", "]", '"', "'"]);

/** Whether `char` is one of the marks that end or close a sentence. */
const isSentenceMark = (char: string): boolean =>
  SENTENCE_ENDS.has(char) || SENTENCE_CLOSERS.has(char);

/** Whether `char` is the blank a sentence's mark must be followed by. */
const isSentenceBlank = (char: string): boolean =>
  char === " " || char === "\t";

/**
 * The character at `pos`; a row's newline and an empty row both read as "".
 * A row end followed by a wrap inside one word reads as the next row's first
 * character, so a sentence runs over it as it does over that word.
 */
function charAt(lines: readonly string[], breaks: Breaks, pos: Pos): string {
  let row = pos.row;
  let col = pos.col;
  for (;;) {
    const line = lines[row] ?? "";
    if (col < line.length) return line[col] ?? "";
    if (breaks[row] !== "" || row + 1 >= lines.length) return "";
    row++;
    col = 0;
  }
}

/** Whether `pos` is a row's newline, one past its last character. */
const atNewline = (lines: readonly string[], pos: Pos): boolean =>
  pos.col > 0 && pos.col >= (lines[pos.row]?.length ?? 0);

/**
 * `nextPos` as vim's `incl` steps: past a newline to the next row's first
 * character, or onto the row's newline when the buffer ends there. Vim's step
 * moves the cursor before it reports the buffer's end, which is how a search
 * that runs out of text stops on that newline.
 *
 * @returns The position stepped to; null only when it is a newline at the
 *   buffer's very end and so cannot step at all.
 */
function inclPos(lines: readonly string[], pos: Pos): Pos | null {
  const length = lines[pos.row]?.length ?? 0;
  if (pos.col < length) {
    if (pos.col + 1 < length) return { row: pos.row, col: pos.col + 1 };
    return pos.row + 1 < lines.length
      ? { row: pos.row + 1, col: 0 }
      : { row: pos.row, col: length };
  }
  return pos.row + 1 < lines.length ? { row: pos.row + 1, col: 0 } : null;
}

/** `prevPos` past the newline it lands on, as vim's `decl` steps. */
function declPos(lines: readonly string[], pos: Pos): Pos | null {
  const prev = prevPos(lines, pos);
  if (prev === null) return null;
  return atNewline(lines, prev) ? prevPos(lines, prev) : prev;
}

/** The position after the sentence mark at `pos` and the closers that follow it. */
function afterSentenceMarks(
  lines: readonly string[],
  breaks: Breaks,
  pos: Pos,
): Pos {
  let at = pos;
  for (;;) {
    const next = nextPos(lines, at);
    if (next === null) return at;
    at = next;
    if (!SENTENCE_CLOSERS.has(charAt(lines, breaks, at))) return at;
  }
}

/**
 * Vim's `findsent` over the buffer's rows: the first character of the next
 * sentence when `forward`, else of the sentence the cursor is in or the one
 * before it.
 *
 * A sentence ends at `.`, `!` or `?`, any `)`, `]`, `"` or `'` after it, and
 * then a blank or the row's end; an empty row is a sentence boundary of its
 * own. A row that holds only blanks is whitespace and nothing more, as vim
 * reads it.
 *
 * @param forward - `)` when true, `(` when false.
 * @returns The sentence's first character, which may be a row's newline; null
 *   when the search reaches the buffer's edge, or when there are no rows.
 */
function findSentence(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  forward: boolean,
): Pos | null {
  if (lines.length === 0) return null;
  const step = forward ? inclPos : declPos;
  let pos = cur;
  let remaining = 1;
  let noskip = false;
  while (remaining > 0) {
    remaining--;
    const start = pos;
    let atSentence = false;
    if (charAt(lines, breaks, pos) === "") {
      // On a newline or an empty row: the first real character beyond it.
      for (;;) {
        const next = step(lines, pos);
        if (next === null) break;
        pos = next;
        if (charAt(lines, breaks, pos) !== "") break;
      }
      atSentence = forward;
    } else if (!forward) {
      pos = declPos(lines, pos) ?? pos;
    }
    if (!atSentence) {
      // Back to the previous character that is neither blank nor a mark.
      let seenEnd = false;
      for (;;) {
        const char = charAt(lines, breaks, pos);
        if (!isSentenceBlank(char) && !isSentenceMark(char)) break;
        const prev = declPos(lines, pos);
        if (prev === null || (forward && isEmptyRow(lines, prev.row))) break;
        if (seenEnd) break;
        if (SENTENCE_ENDS.has(char)) seenEnd = true;
        if (
          SENTENCE_CLOSERS.has(char) &&
          !isSentenceMark(charAt(lines, breaks, prev))
        )
          break;
        pos = prev;
      }
      // Find the end of the sentence this position sits in.
      const startRow = pos.row;
      for (;;) {
        const char = charAt(lines, breaks, pos);
        if (char === "") {
          if (!forward && pos.row !== startRow) {
            pos = { row: pos.row + 1, col: pos.col };
          }
          break;
        }
        if (SENTENCE_ENDS.has(char)) {
          const end = afterSentenceMarks(lines, breaks, pos);
          const tail = charAt(lines, breaks, end);
          if (tail === "" || isSentenceBlank(tail)) {
            pos = end;
            if (tail === "") pos = nextPos(lines, pos) ?? pos;
            break;
          }
        }
        const next = step(lines, pos);
        if (next === null) {
          if (remaining > 0) return null;
          noskip = true;
          break;
        }
        pos = next;
      }
    }
    if (!noskip) {
      for (;;) {
        if (!isSentenceBlank(charAt(lines, breaks, pos))) break;
        const next = inclPos(lines, pos);
        if (next === null) break;
        pos = next;
      }
    }
    // A search that did not move steps once and tries again.
    if (comparePos(start, pos) === 0) {
      const next = step(lines, pos);
      if (next === null) {
        if (remaining > 0) return null;
        break;
      }
      pos = next;
      remaining++;
    }
  }
  return pos;
}

/**
 * Vim's `)`: the first character of the next sentence. With none left the
 * cursor still goes to the buffer's last character, as vim's clamped cursor
 * does, and `ranOut` says the search found only the buffer's end.
 */
export function sentenceForward(
  lines: readonly string[],
  cur: Pos,
  breaks: Breaks = [],
): MotionTarget {
  const pos = findSentence(lines, breaks, cur, true);
  return pos === null || atNewline(lines, pos)
    ? { pos: lastPos(lines), ranOut: true }
    : { pos, ranOut: false };
}

/**
 * Vim's `(`: the first character of the sentence the cursor is in, or of the
 * one before it when the cursor already sits at its start; null when there are
 * no rows at all or the search stops on a row's newline.
 */
export function sentenceBackward(
  lines: readonly string[],
  cur: Pos,
  breaks: Breaks = [],
): Pos | null {
  const pos = findSentence(lines, breaks, cur, false);
  return pos === null || atNewline(lines, pos) ? null : pos;
}

const isBracket = (char: string | undefined): char is string =>
  char !== undefined && Object.hasOwn(BRACKET_PAIRS, char);

/**
 * Position of the bracket that matches the one under the cursor, counting
 * nesting across the whole buffer; null when the cursor is not on a bracket or
 * the bracket is unclosed.
 */
export function matchingBracket(
  lines: readonly string[],
  cur: Pos,
): Pos | null {
  const char = lines[cur.row]?.[cur.col];
  if (!isBracket(char)) return null;
  const partner = BRACKET_PAIRS[char];
  const step = OPENING_BRACKETS.has(char) ? nextPos : prevPos;
  let depth = 0;
  for (let pos = step(lines, cur); pos !== null; pos = step(lines, pos)) {
    const current = lines[pos.row]?.[pos.col];
    if (current === char) depth++;
    else if (current === partner) {
      if (depth === 0) return pos;
      depth--;
    }
  }
  return null;
}

/** The first bracket on the row at or after `cur`; `%` uses it when the cursor is not on one. */
export function bracketAhead(
  lines: readonly string[],
  cur: Pos,
  breaks: Breaks = [],
): Pos | null {
  const line = lineAt(lines, breaks, cur.row);
  for (let at = lineOffset(line, cur); at < line.text.length; at++) {
    if (isBracket(line.text[at])) return linePos(lines, line, at);
  }
  return null;
}

/**
 * The word on the cursor's line that `*` and `#` search for: the run of word
 * characters (letters, digits and underscore) the cursor sits in, or the first
 * such run after it when the cursor sits on a non-word character. Null when
 * the line has no word at or after the cursor.
 */
export function wordAt(
  lines: readonly string[],
  cur: Pos,
  breaks: Breaks = [],
): string | null {
  const line = lineAt(lines, breaks, cur.row);
  const text = line.text;
  let start = lineOffset(line, cur);
  while (start < text.length && !isWordChar(text[start])) start++;
  if (start >= text.length) return null;
  while (start > 0 && isWordChar(text[start - 1])) start--;
  let end = start;
  while (end < text.length && isWordChar(text[end])) end++;
  return text.slice(start, end);
}

export const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}_]/u.test(char);

export const comparePos = (a: Pos, b: Pos): number =>
  a.row - b.row || a.col - b.col;

/**
 * Where a character motion lands, or null when the character is not on the
 * cursor's line. Character motions stay on their line, as vim's do, which a
 * soft wrap carries across rows.
 *
 * @param from - Position to search from; the search starts next to it.
 * @param char - The character to look for.
 * @param count - Occurrences to pass, at least one.
 * @param breaks - What joins each row to the next.
 */
export function charMotionTarget(
  lines: readonly string[],
  from: Pos,
  kind: CharMotion,
  char: string,
  count = 1,
  breaks: Breaks = [],
): CharHit | null {
  const line = lineAt(lines, breaks, from.row);
  const text = line.text;
  const forward = kind === "f" || kind === "t";
  const last = text.length - 1;
  const cursor = lineOffset(line, from);
  let found = -1;
  for (let step = 0; step < Math.max(1, count); step++) {
    // The first search starts next to `from`, later ones past the last hit.
    const start =
      step === 0
        ? forward
          ? cursor + 1
          : cursor - 1
        : forward
          ? found + 1
          : found - 1;
    if (start < 0 || start > last) return null;
    found = forward ? text.indexOf(char, start) : text.lastIndexOf(char, start);
    if (found < 0) return null;
  }
  const col = kind === "t" ? found - 1 : kind === "T" ? found + 1 : found;
  return {
    pos: linePos(lines, line, clamp(col, 0, last)),
    at: linePos(lines, line, found),
  };
}

/** The cursor or the character last found, whichever a repeated search starts from. */
export const searchStart = (cursor: Pos, at: Pos, forward: boolean): Pos =>
  (forward ? comparePos(at, cursor) > 0 : comparePos(at, cursor) < 0)
    ? at
    : cursor;

/** The bracket a text object names; `b`, `B` and the closing characters are aliases. */
function objectBracket(key: string): string | undefined {
  switch (key) {
    case "(":
    case ")":
    case "b":
      return "(";
    case "[":
    case "]":
      return "[";
    case "{":
    case "}":
    case "B":
      return "{";
    case "<":
    case ">":
      return "<";
  }
  return undefined;
}

/** Whether a token is the `i` or `a` that prefixes a text object. */
export const isObjectPrefix = (token: string): token is "i" | "a" =>
  token === "i" || token === "a";

/**
 * The text `i` or `a` plus `key` selects around `cur`, repeated `count` times
 * forward as `2aw` does, except for tag blocks and sentences, whose counts vim
 * applies itself: tags step out to enclosing blocks, sentences walk whole
 * sentences and the blanks between them; null when the key names no object or
 * none surrounds the cursor.
 *
 * @param prefix - `i` for the inside of the object, `a` to include its delimiters.
 * @param key - The character typed after the prefix.
 * @param breaks - What joins each row to the next.
 */
export function textObject(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  prefix: "i" | "a",
  key: string,
  count = 1,
): TextObject | null {
  const around = prefix === "a";
  if (key === "t") return tagObject(lines, cur, around, count);
  if (key === "s") return sentenceObject(lines, breaks, cur, around, count);
  let object = objectAt(lines, breaks, cur, around, key);
  if (object === null) return null;
  for (let step = 1; step < Math.max(1, count); step++) {
    // The next object starts at the character after this one, which is the
    // next row's first when a wrap or a line break ends the row.
    const after = object.linewise
      ? { row: object.end.row + 1, col: 0 }
      : charAfter(lines, object.end);
    if (after === null || after.row >= lines.length) break;
    const next = objectAt(lines, breaks, after, around, key);
    if (next === null || next.linewise !== object.linewise) break;
    object = { start: object.start, end: next.end, linewise: object.linewise };
  }
  return object;
}

/** One text object, without the count a repeated `2aw` adds. */
function objectAt(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  around: boolean,
  key: string,
): TextObject | null {
  if (key === "w") return wordObject(lines, breaks, cur, false, around);
  if (key === "W") return wordObject(lines, breaks, cur, true, around);
  if (key === "p") return paragraphObject(lines, cur, around);
  if (key === "f") return bufferObject(lines);
  const open = objectBracket(key);
  if (open !== undefined) return bracketObject(lines, cur, open, around);
  if (QUOTES.has(key)) return quoteObject(lines, cur, key, around);
  return null;
}

/** One tag block: where its open tag and its close tag start and end. */
interface TagBlock {
  /** The `<` of the open tag. */
  readonly open: Pos;
  /** The `>` of the open tag. */
  readonly openEnd: Pos;
  /** The `<` of the close tag. */
  readonly close: Pos;
  /** The `>` of the close tag. */
  readonly closeEnd: Pos;
}

/**
 * A tag, its name, and whether it closes; attribute values may hold `>`, and a
 * comment or a stray `<` matches nothing, as neither names a tag.
 */
const TAG_TOKEN = /<(\/?)([A-Za-z][\w.:-]*)(?:"[^"]*"|'[^']*'|[^>"'])*>/g;

/**
 * The tag blocks around the cursor, `count` steps out to enclosing blocks, as
 * vim's `it` and `at` do; null when no block encloses the cursor, when `count`
 * names none, or for the empty inside of an adjacent pair.
 *
 * @param around - Whether the tags themselves are part of the block.
 */
function tagObject(
  lines: readonly string[],
  cur: Pos,
  around: boolean,
  count: number,
): TextObject | null {
  const enclosing = tagBlocks(lines).filter(
    (block) =>
      comparePos(block.open, cur) <= 0 && comparePos(cur, block.closeEnd) <= 0,
  );
  enclosing.sort((a, b) => comparePos(b.open, a.open));
  const chosen = enclosing[Math.max(1, count) - 1];
  if (chosen === undefined) return null;
  if (around)
    return { start: chosen.open, end: chosen.closeEnd, linewise: false };
  const start = charAfter(lines, chosen.openEnd);
  const end = charBefore(lines, chosen.close);
  if (start === null || end === null || comparePos(end, start) < 0) return null;
  return { start, end, linewise: false };
}

/**
 * The character right after `pos`, which is the next row's first when `pos`
 * ends its row; null when the buffer ends there.
 */
function charAfter(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col + 1 < (lines[pos.row]?.length ?? 0))
    return { row: pos.row, col: pos.col + 1 };
  if (pos.row + 1 < lines.length) return { row: pos.row + 1, col: 0 };
  return null;
}

/**
 * The character right before `pos`, which is the previous row's last when
 * `pos` starts its row; null when no character precedes it.
 */
function charBefore(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
  const row = pos.row - 1;
  const length = lines[row]?.length ?? 0;
  return row < 0 || length === 0 ? null : { row, col: length - 1 };
}

/**
 * Every tag block in the buffer. Names are matched case-insensitively and a
 * close tag pairs with the nearest open one of its name, so a stray close tag
 * and a tag with no close of its own (`<br>`, `<a/>`) form no block and stay
 * text inside their parent, as vim's tolerance does.
 */
function tagBlocks(lines: readonly string[]): TagBlock[] {
  const rowStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    rowStarts.push(offset);
    offset += line.length + 1;
  }
  const text = lines.join("\n");
  const posAt = (index: number): Pos => {
    let row = rowStarts.length - 1;
    while (row > 0 && rowStarts[row] > index) row--;
    return { row, col: index - rowStarts[row] };
  };
  const blocks: TagBlock[] = [];
  const opened = new Map<string, Array<{ at: Pos; end: Pos }>>();
  for (const token of text.matchAll(TAG_TOKEN)) {
    const name = (token[2] ?? "").toLowerCase();
    const start = token.index;
    const last = start + token[0].length - 1;
    const selfClosing = token[0].slice(0, -1).trimEnd().endsWith("/");
    if (token[1] === "") {
      if (selfClosing) continue;
      const stack = opened.get(name) ?? [];
      stack.push({ at: posAt(start), end: posAt(last) });
      opened.set(name, stack);
      continue;
    }
    const open = opened.get(name)?.pop();
    if (open === undefined) continue;
    blocks.push({
      open: open.at,
      openEnd: open.end,
      close: posAt(start),
      closeEnd: posAt(last),
    });
  }
  return blocks;
}

/**
 * The word or WORD around the cursor, which a soft wrap extends across rows.
 * With `around` the blanks after it are included, or the blanks before it when
 * the word ends its line.
 */
function wordObject(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  big: boolean,
  around: boolean,
): TextObject | null {
  const line = lineAt(lines, breaks, cur.row);
  const text = line.text;
  if (text === "") return null;
  const classOf = big ? bigCharClass : charClass;
  const col = Math.min(lineOffset(line, cur), text.length - 1);
  const own = classOf(text[col]);
  let start = col;
  while (start > 0 && classOf(text[start - 1]) === own) start--;
  let end = col;
  while (end + 1 < text.length && classOf(text[end + 1]) === own) end++;
  const range = (first: number, last: number): TextObject => ({
    start: linePos(lines, line, first),
    end: linePos(lines, line, last),
    linewise: false,
  });
  if (!around) return range(start, end);
  if (own === 0) {
    // On blanks, `aw` takes the word after them, as vim's does.
    if (end + 1 >= text.length) return range(start, end);
    const word = classOf(text[end + 1]);
    let last = end + 1;
    while (last + 1 < text.length && classOf(text[last + 1]) === word) last++;
    return range(start, last);
  }
  let after = end + 1;
  while (after < text.length && classOf(text[after]) === 0) after++;
  if (after > end + 1) return range(start, after - 1);
  let before = start;
  while (before > 0 && classOf(text[before - 1]) === 0) before--;
  return range(before, end);
}

/**
 * The paragraph around the cursor. With `around` the blank rows after it are
 * included, or the blank rows before it when no blank row follows.
 */
function paragraphObject(
  lines: readonly string[],
  cur: Pos,
  around: boolean,
): TextObject | null {
  if (lines.length === 0) return null;
  const blank = isBlankRow(lines, cur.row);
  let start = cur.row;
  let end = cur.row;
  while (start > 0 && isBlankRow(lines, start - 1) === blank) start--;
  while (end + 1 < lines.length && isBlankRow(lines, end + 1) === blank) end++;
  if (around && !blank) {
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
 * Vim's `find_first_blank`: back over the blanks before `from` and then one
 * character forward. From a sentence's first character that lands on the
 * blanks after the sentence before it.
 */
function findFirstBlank(
  lines: readonly string[],
  breaks: Breaks,
  from: Pos,
): Pos {
  let at = from;
  for (;;) {
    const prev = declPos(lines, at);
    if (prev === null) return at;
    at = prev;
    if (!isSentenceBlank(charAt(lines, breaks, at)))
      return inclPos(lines, at) ?? at;
  }
}

/**
 * Vim's `findsent_forward`: walk `count` steps through sentences and the blanks
 * after them, so that an odd count ends on a sentence's last character and an
 * even one in the blanks before the next sentence.
 */
function findSentencesForward(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  count: number,
): Pos {
  let at = cur;
  let atStart = true;
  for (let left = count; left > 0; left--) {
    at = findSentence(lines, breaks, at, true) ?? at;
    if (atStart) at = findFirstBlank(lines, breaks, at);
    if (left === 1 || atStart) at = declPos(lines, at) ?? at;
    atStart = !atStart;
  }
  return at;
}

/**
 * The sentence or sentences around the cursor, as vim's `is` and `as` see
 * them. The cursor's own sentence comes first, found by the same walk as `(`;
 * a cursor in the blanks before a sentence takes them as the sentence's own,
 * and `around` widens the run to the blanks that follow it.
 *
 * Vim counts a sentence and the blanks after it as separate steps, so `2is`
 * takes one sentence with its trailing blanks and `3is` two sentences, as its
 * own tests expect.
 *
 * @param around - `as` when true, `is` when false.
 */
function sentenceObject(
  lines: readonly string[],
  breaks: Breaks,
  cur: Pos,
  around: boolean,
  count: number,
): TextObject | null {
  if (lines.length === 0) return null;
  // Vim tells a cursor inside a sentence from one in the blanks before a
  // sentence by skipping those blanks in a copy of the original cursor: the
  // copy is the start of the following sentence only in the second case.
  let at = cur;
  let cursor = findSentence(lines, breaks, cur, true) ?? cur;
  for (;;) {
    if (!isSentenceBlank(charAt(lines, breaks, at))) break;
    const next = inclPos(lines, at);
    if (next === null) break;
    at = next;
  }
  let start: Pos;
  let startBlank: boolean;
  if (comparePos(at, cursor) === 0) {
    startBlank = true;
    start = findFirstBlank(lines, breaks, cur);
  } else {
    startBlank = false;
    cursor = findSentence(lines, breaks, cursor, false) ?? cursor;
    start = cursor;
  }
  const steps = around ? count * 2 : count - (startBlank ? 1 : 0);
  cursor =
    steps > 0
      ? findSentencesForward(lines, breaks, cursor, steps)
      : (declPos(lines, cursor) ?? cursor);
  if (around) {
    if (startBlank) {
      const blank = findFirstBlank(lines, breaks, cursor);
      cursor = isSentenceBlank(charAt(lines, breaks, blank))
        ? (declPos(lines, blank) ?? blank)
        : blank;
    } else if (!isSentenceBlank(charAt(lines, breaks, cursor))) {
      start = findFirstBlank(lines, breaks, start);
    }
  }
  // Vim's `incl` decides whether the sentence extends past its last character
  // by stepping the cursor, and the motion ends where that step left it. A row's
  // newline is not a character our range can hold, so an end on one shrinks to
  // the character before it.
  const stepped = inclPos(lines, cursor);
  const inclusive = stepped === null || atNewline(lines, stepped);
  let end: Pos | null = stepped ?? cursor;
  if (inclusive) {
    if (atNewline(lines, end)) end = prevPos(lines, end);
  } else {
    end = declPos(lines, end);
  }
  if (end === null || comparePos(end, start) < 0) return null;
  return { start, end, linewise: false };
}

/**
 * The whole buffer, which `af` and `if` name alike: nothing lies outside the
 * buffer to leave out of the inside, so the two select the same rows.
 */
function bufferObject(lines: readonly string[]): TextObject | null {
  if (lines.length === 0) return null;
  const last = lines.length - 1;
  return {
    start: { row: 0, col: 0 },
    end: { row: last, col: Math.max(0, (lines[last]?.length ?? 0) - 1) },
    linewise: true,
  };
}

/** Every pair of `open` and `close` in the buffer, innermost last. */
function bracketPairs(
  lines: readonly string[],
  open: string,
  close: string,
): Array<{ open: Pos; close: Pos }> {
  const pairs: Array<{ open: Pos; close: Pos }> = [];
  const stack: Pos[] = [];
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row] ?? "";
    for (let col = 0; col < line.length; col++) {
      if (line[col] === open) stack.push({ row, col });
      else if (line[col] === close) {
        const at = stack.pop();
        if (at !== undefined) pairs.push({ open: at, close: { row, col } });
      }
    }
  }
  return pairs;
}

/**
 * The bracket block around the cursor. When no pair surrounds it, the first
 * pair after the cursor on its row is taken, as vim does.
 */
function bracketObject(
  lines: readonly string[],
  cur: Pos,
  open: string,
  around: boolean,
): TextObject | null {
  const pairs = bracketPairs(lines, open, BRACKET_CLOSERS[open] ?? open);
  let chosen: { open: Pos; close: Pos } | undefined;
  for (const pair of pairs) {
    if (comparePos(pair.open, cur) > 0 || comparePos(cur, pair.close) > 0)
      continue;
    if (chosen === undefined || comparePos(pair.open, chosen.open) > 0)
      chosen = pair;
  }
  chosen ??= pairs.find(
    (pair) => pair.open.row === cur.row && pair.open.col >= cur.col,
  );
  if (chosen === undefined) return null;
  if (around) return { start: chosen.open, end: chosen.close, linewise: false };
  const start = nextPos(lines, chosen.open);
  const end = prevPos(lines, chosen.close);
  if (start === null || end === null || comparePos(end, start) < 0) return null;
  return { start, end, linewise: false };
}

/**
 * The quoted string around the cursor, on its row. When the cursor is not
 * inside quotes, the first string after it on the row is taken.
 */
function quoteObject(
  lines: readonly string[],
  cur: Pos,
  quote: string,
  around: boolean,
): TextObject | null {
  const line = lines[cur.row] ?? "";
  const pairs: Array<{ open: number; close: number }> = [];
  let open = -1;
  for (let col = 0; col < line.length; col++) {
    if (line[col] !== quote || isEscaped(line, col)) continue;
    if (open < 0) {
      open = col;
    } else {
      pairs.push({ open, close: col });
      open = -1;
    }
  }
  const chosen =
    pairs.find((pair) => pair.open <= cur.col && cur.col <= pair.close) ??
    pairs.find((pair) => pair.open >= cur.col);
  if (chosen === undefined) return null;
  const start = around ? chosen.open : chosen.open + 1;
  const end = around ? chosen.close : chosen.close - 1;
  if (end < start) return null;
  return {
    start: { row: cur.row, col: start },
    end: { row: cur.row, col: end },
    linewise: false,
  };
}

/** Whether the character at `col` hides behind an odd number of backslashes. */
function isEscaped(line: string, col: number): boolean {
  let slashes = 0;
  for (let at = col - 1; at >= 0 && line[at] === "\\"; at--) slashes++;
  return slashes % 2 === 1;
}

/**
 * The fenced code block that contains `row`, without its fences or the fence's
 * indentation; null when the row is outside one. Fences come from the text
 * itself, so a block Pi's Markdown renderer already drew (indented, fences
 * dropped) is not found.
 */
export function codeBlockAt(
  lines: readonly string[],
  row: number,
  breaks: Breaks = [],
): string | null {
  let open = -1;
  let marker = "";
  let indent = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const match = FENCE.exec(line);
    if (match === null) continue;
    if (open < 0) {
      open = index;
      marker = match[1];
      indent = /^\s*/.exec(line)?.[0] ?? "";
      continue;
    }
    if (match[1] !== marker) continue;
    if (row >= open && row <= index)
      return fenceBody(lines, breaks, open, index, indent);
    open = -1;
  }
  // An unterminated block runs to the end of the buffer.
  return open >= 0 && row >= open
    ? fenceBody(lines, breaks, open, lines.length, indent)
    : null;
}

/** The rows between two fences without the fence's own indentation, so pasted code keeps its columns. */
function fenceBody(
  lines: readonly string[],
  breaks: Breaks,
  open: number,
  close: number,
  indent: string,
): string {
  let text = "";
  for (let row = open + 1; row < close; row++) {
    if (row > open + 1) text += breaks[row - 1] ?? HARD_BREAK;
    const line = lines[row] ?? "";
    text += line.startsWith(indent) ? line.slice(indent.length) : line;
  }
  return text;
}

/** How many times `char` occurs in `text`. */
function count(text: string, char: string): number {
  let total = 0;
  for (const current of text) if (current === char) total++;
  return total;
}

/** A URI or path without the punctuation that follows it, and without a bracket it does not close. */
function trimUri(uri: string): string {
  let text = uri;
  for (;;) {
    if (TRAILING_PUNCTUATION.test(text)) {
      text = text.slice(0, -1);
      continue;
    }
    const last = text[text.length - 1];
    const open = last === undefined ? undefined : CLOSING_BRACKETS[last];
    if (open === undefined || count(text, last) <= count(text, open))
      return text;
    text = text.slice(0, -1);
  }
}

/** A path with an optional `:line`; null for text a path cannot hold, a URI among it. */
export function parseFileRef(text: string): FileRef | null {
  // A path holds no URI: `mailto:me@x.com` and `-https://x/y` both end here.
  if (isUri(text) || AUTHORITY.test(text)) return null;
  // Prose's sentence period sticks to the path once the chat renders its
  // markdown, as `to /tmp/note.md.` does, so clean the run before its `:line`.
  const parts = PATH_LINE.exec(trimUri(text));
  if (parts === null) return null;
  const path = parts[1];
  if (!IS_PATH_TEXT.test(path) || DOT_PATH.test(path)) return null;
  return parts[2] === undefined ? { path } : { path, line: Number(parts[2]) };
}

/**
 * A path, when `text` is one; a bare word is prose unless it has a slash or a
 * file extension.
 */
function pathOf(text: string): FileRef | null {
  const ref = parseFileRef(text);
  if (ref === null) return null;
  return ref.path.includes("/") || FILE_EXTENSION.test(ref.path) ? ref : null;
}

/** The run of path characters around `col`, with its `:line` and `:column`; empty off a path. */
function pathRun(line: string, col: number): string {
  if (col < 0 || col >= line.length || !IN_PATH.test(line[col])) return "";
  let start = col;
  while (start > 0 && IN_PATH.test(line[start - 1])) start--;
  let end = col + 1;
  while (end < line.length && IN_PATH.test(line[end])) end++;
  return line.slice(start, end);
}

/** The file path (with an optional `:line`) under `col`; null for URIs, plain words and spaces. */
export function fileAt(line: string, col: number): FileRef | null {
  const run = pathRun(line, col);
  return run === "" ? null : pathOf(run);
}

/** The URI or file path whose own cells cover `col`; null when no target holds it. */
function uriRun(line: string, col: number): string | null {
  for (const match of line.matchAll(URI_PATTERN)) {
    const start = match.index;
    const uri = trimUri(match[0]);
    if (!isUri(uri)) continue;
    if (col >= start && col < start + uri.length) return uri;
  }
  return fileAt(line, col)?.path ?? null;
}

/** Whether the cell at `col` could be part of a target of its own. */
const pathCell = (line: string, col: number): boolean =>
  col >= 0 && col < line.length && IN_PATH.test(line[col]);

/** The URI or file path under `col`, without its `:line`; null for a plain word. */
export function uriAt(line: string, col: number): string | null {
  const own = uriRun(line, col);
  if (own !== null || pathCell(line, col)) return own;
  // A wrapper character -- `(`, `<`, a quote or a backtick -- belongs to the
  // target it opens, as vim's own `<cfile>` takes it.
  return uriRun(line, col + 1);
}

/** An OSC 8 hyperlink, whose second field is the URL it opens and empty to close one. */
const HYPERLINK = new RegExp(
  `^${ESC}\\]8;[^;]*;([^\\x07${ESC}]*)(?:\\x07|${ESC}\\\\)$`,
);

/**
 * The link target covering `col` of a chat row; null where the row draws no
 * link. Pi puts a markdown link's URL in an OSC 8 escape around its label, so
 * the URL is nowhere in the row's text that a cursor can reach.
 *
 * @param styled - The chat's own rendering of the row, escapes and Pi's pad included.
 * @param pad - Columns Pi pads the row's text with, which the reader's text leaves out.
 * @param col - Column of the target, counted in the reader's own text.
 */
export function linkAt(
  styled: string,
  pad: number,
  col: number,
): string | null {
  let url = "";
  let used = 0;
  for (const item of items(styled)) {
    if ("esc" in item) {
      const match = HYPERLINK.exec(item.esc);
      if (match !== null) url = match[1];
      continue;
    }
    const start = used - pad;
    if (url !== "" && col >= start && col < start + item.width) return url;
    used += item.width;
  }
  return null;
}

/** The one URI or file path `text` names, without its `:line`; null when it holds more. */
export function targetOf(text: string): string | null {
  if (WHOLE_URI.test(text) && isUri(text)) return text;
  return pathOf(text)?.path ?? null;
}

/** The selected columns of one row, end exclusive; the paint and the copy share it. */
export function selectionOnRow(
  text: string,
  row: number,
  bounds: Bounds,
): Range {
  if (bounds.block) {
    return {
      start: Math.min(bounds.start.col, text.length),
      end: bounds.toLineEnd
        ? text.length
        : Math.min(bounds.end.col + 1, text.length),
    };
  }
  if (bounds.linewise) return { start: 0, end: Math.max(1, text.length) };
  const start = row === bounds.start.row ? bounds.start.col : 0;
  const end = row === bounds.end.row ? bounds.end.col + 1 : text.length;
  return {
    start: Math.min(start, text.length),
    end: Math.min(end, text.length),
  };
}
