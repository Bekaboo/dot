/**
 * Markdown-aware reflow for `gq` and `gw`.
 *
 * The rows are wrapped to a column width, keeping the structure the text has as
 * Markdown: a list item hangs its continuation rows under the item's own text,
 * a blockquote repeats its marker on every row, and blocks whose rows carry
 * meaning -- a fence, a table, a heading -- are left as they are. Inline code,
 * links, images and paths are wrapped as one unit, spaces included, so a break
 * never lands inside them.
 *
 * `marked` finds the blocks and the inline spans, since a line-based guess gets
 * setext headings, indented code and nested fences wrong; the reflow itself is
 * line-based so a range of rows keeps its own boundaries.
 */

import { Lexer, type Token } from "marked";

/** Block tokens whose raw rows mean too much to rewrap. */
const VERBATIM: ReadonlySet<string> = new Set([
  "code",
  "def",
  "heading",
  "hr",
  "html",
  "table",
]);

/** Inline tokens that move to the next row as one unit. */
const ATOMIC: ReadonlySet<string> = new Set([
  "codespan",
  "html",
  "image",
  "link",
]);

/** A fence's opening: its character and the length it must be closed with. */
interface Fence {
  readonly char: string;
  readonly length: number;
}

/** A row's Markdown prefix: quote markers, and a list marker or plain indent. */
interface Prefix {
  /** Quote markers the block repeats on every row, as `> ` or `> > `. */
  readonly quote: string;
  /** A list item's marker and leading spaces, empty on other rows. */
  readonly marker: string;
  /** Leading spaces of a row that holds no list marker. */
  readonly indent: string;
  /** The row after its quote and indent, with a list marker still on it. */
  readonly rest: string;
}

/** A Markdown block being reflowed: its prefix and its unwrapped content. */
interface Block {
  readonly quote: string;
  readonly marker: string;
  readonly indent: string;
  readonly parts: string[];
}

/** A half-open range of a text, used for the spans a break must not enter. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** Up to three spaces then `>`, and the one space that follows it. */
const QUOTE = /^ {0,3}> ?/;

/** A bullet or an ordered-list marker, and the spaces after it. */
const LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)/;

/** A task-list checkbox after a bullet, with the spaces that follow it. */
const TASK = /^\[[ xX]\][ \t]+/;

/** Leading spaces of a row with no list marker. */
const INDENT = /^[ \t]*/;

/** A fenced code block's opening or closing run. */
const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

/**
 * Characters a path can hold: a letter in any script, a digit, or the
 * punctuation paths use.
 */
const PATH_CHAR = String.raw`\p{L}\p{N}\p{M}._~@+$:/\\-`;

/**
 * A path that holds spaces: it opens with a path separator, a home or drive
 * prefix, or a leading segment with a separator, and ends with a file
 * extension. At most four spaced segments keep loose prose from matching.
 */
const PATH_WITH_SPACES = new RegExp(
  `(?<![${PATH_CHAR}])` +
    String.raw`(?:\.{1,2}[\\/]|~[\\/]|[A-Za-z]:[\\/]|[\\/]|[\p{L}\p{N}\p{M}._~@+$-]+[\\/])` +
    String.raw`[${PATH_CHAR}]*(?:[ \t]+[${PATH_CHAR}]+){0,4}\.[A-Za-z0-9]+`,
  "gu",
);

/**
 * A Markdown link or image. `marked` parses a destination with spaces only in
 * its angle-bracket form, so this catches the plain one that it leaves as text.
 */
const LINK_OR_IMAGE = /!?\[[^\]]*\]\([^)]*\)/g;

/**
 * Reflow rows `start` through `end` to `width` columns, and return the rows
 * that replace them.
 *
 * @param lines - Every row of the text, so blocks around the range are recognized.
 * @param start - First row to replace.
 * @param end - Last row to replace, inclusive.
 * @param width - Columns a wrapped row may hold, `vimify.opts.textwidth`.
 */
export function reflowLines(
  lines: readonly string[],
  start: number,
  end: number,
  width: number,
): string[] {
  return format(lines, start, end, verbatimRows(lines), width);
}

/**
 * The rows `marked` reads as a block whose lines are not prose: code, tables,
 * setext and ATX headings, rules, HTML and link definitions.
 */
function verbatimRows(lines: readonly string[]): ReadonlySet<number> {
  const rows = new Set<number>();
  let row = 0;
  for (const token of Lexer.lex(lines.join("\n"))) {
    const first = row;
    const breaks = countNewlines(token.raw);
    row += breaks;
    if (!VERBATIM.has(token.type)) continue;
    const last = row + (token.raw.endsWith("\n") ? 0 : 1);
    for (let at = first; at < last; at++) rows.add(at);
  }
  return rows;
}

const countNewlines = (text: string): number => text.split("\n").length - 1;

/** Reflow the rows of one range, leaving verbatim blocks and fences as they are. */
function format(
  lines: readonly string[],
  start: number,
  end: number,
  verbatim: ReadonlySet<number>,
  width: number,
): string[] {
  const out: string[] = [];
  let block: Block | null = null;
  const flush = (): void => {
    if (block === null) return;
    out.push(...wrapBlock(block, width));
    block = null;
  };
  let row = start;
  while (row <= end) {
    const line = lines[row] ?? "";
    if (verbatim.has(row)) {
      flush();
      out.push(line);
      row++;
      continue;
    }
    const prefix = splitPrefix(line);
    const fence = fenceOpen(prefix);
    if (fence !== null) {
      flush();
      out.push(line);
      row++;
      while (row <= end) {
        const next = lines[row] ?? "";
        out.push(next);
        const closed = fenceClose(splitPrefix(next), fence);
        row++;
        if (closed) break;
      }
      continue;
    }
    const body = prefix.rest.trim();
    if (prefix.marker === "" && body === "") {
      flush();
      out.push(line);
      row++;
      continue;
    }
    if (prefix.marker !== "") {
      flush();
      block = {
        quote: prefix.quote,
        marker: prefix.marker,
        indent: "",
        parts: [body],
      };
      row++;
      continue;
    }
    if (block !== null && block.quote === prefix.quote) {
      block.parts.push(body);
      row++;
      continue;
    }
    flush();
    block = {
      quote: prefix.quote,
      marker: "",
      indent: prefix.indent,
      parts: [body],
    };
    row++;
  }
  flush();
  return out;
}

/** Split a row into its quote markers, list marker or indent, and content. */
function splitPrefix(line: string): Prefix {
  let quote = "";
  let rest = line;
  for (let match = QUOTE.exec(rest); match !== null; match = QUOTE.exec(rest)) {
    quote += match[0];
    rest = rest.slice(match[0].length);
  }
  const list = LIST.exec(rest);
  if (list === null) {
    const indent = INDENT.exec(rest)?.[0] ?? "";
    return { quote, marker: "", indent, rest: rest.slice(indent.length) };
  }
  let marker = list[0];
  let body = rest.slice(marker.length);
  const task = TASK.exec(body);
  if (task !== null && !/\d/.test(list[2])) {
    marker += task[0];
    body = body.slice(task[0].length);
  }
  return { quote, marker, indent: "", rest: body };
}

/** A fenced code block's opening, or null where the row opens none. */
function fenceOpen(prefix: Prefix): Fence | null {
  const match = FENCE.exec(prefix.rest);
  if (match === null) return null;
  // A backtick fence's info text cannot hold a backtick, as Markdown reads it.
  if (match[1][0] === "`" && match[2].includes("`")) return null;
  return { char: match[1][0], length: match[1].length };
}

/** Whether the row closes `fence`: the same character, long enough, nothing after it. */
function fenceClose(prefix: Prefix, fence: Fence): boolean {
  const match = FENCE.exec(prefix.rest);
  if (match === null) return false;
  return (
    match[1][0] === fence.char &&
    match[1].length >= fence.length &&
    match[2].trim() === ""
  );
}

/** Wrap one block's content, repeating its prefix and hanging the rest under it. */
function wrapBlock(block: Block, width: number): string[] {
  const first =
    block.marker === ""
      ? block.quote + block.indent
      : block.quote + block.marker;
  const hang =
    block.marker === "" ? first : block.quote + " ".repeat(block.marker.length);
  const body = block.parts.join(" ").trim();
  if (body === "") return [first.trimEnd()];
  const out: string[] = [];
  let line = first;
  let startsLine = true;
  for (const word of atoms(body)) {
    if (startsLine) {
      line += word;
      startsLine = false;
      continue;
    }
    if (line.length + 1 + word.length <= width) {
      line += ` ${word}`;
      continue;
    }
    out.push(line);
    line = hang + word;
  }
  out.push(line);
  return out;
}

/** The words of a text, with protected spans kept whole and their spaces intact. */
function atoms(text: string): string[] {
  const spans = allSpans(text);
  const out: string[] = [];
  let word = "";
  const flush = (): void => {
    if (word === "") return;
    out.push(word);
    word = "";
  };
  let next = 0;
  let at = 0;
  while (at < text.length) {
    while (next < spans.length && (spans[next]?.end ?? 0) <= at) next++;
    const span = spans[next];
    if (span !== undefined && span.start === at) {
      flush();
      out.push(text.slice(span.start, span.end));
      at = span.end;
      next++;
      continue;
    }
    const char = text[at];
    if (char !== undefined && /\s/u.test(char)) {
      flush();
      at++;
      continue;
    }
    word += char;
    at++;
  }
  flush();
  return out;
}

/** Every protected span of a text, outer spans first and overlaps dropped. */
function allSpans(text: string): Span[] {
  const spans = [
    ...inlineSpans(text),
    ...linkSpans(text),
    ...pathSpans(text),
  ].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Span[] = [];
  for (const span of spans) {
    const last = kept[kept.length - 1];
    if (last !== undefined && span.start < last.end) continue;
    kept.push(span);
  }
  return kept;
}

/** The inline code, links, images and inline HTML of a text, as source spans. */
function inlineSpans(text: string): Span[] {
  const spans: Span[] = [];
  const walk = (tokens: readonly Token[], base: number): void => {
    let cursor = base;
    for (const token of tokens) {
      const start = cursor;
      cursor += token.raw.length;
      if (ATOMIC.has(token.type)) {
        spans.push({ start, end: cursor });
        continue;
      }
      const children = "tokens" in token ? token.tokens : undefined;
      if (children === undefined) continue;
      // A container's children are raw source too; `indexOf` finds them after
      // the delimiters, which are all a container token adds around them.
      let found = start;
      for (const child of children) {
        const childStart = text.indexOf(child.raw, found);
        if (childStart === -1 || childStart >= cursor) continue;
        walk([child], childStart);
        found = childStart + child.raw.length;
      }
    }
  };
  walk(Lexer.lexInline(text), 0);
  return spans;
}

/** The Markdown links and images of a text, as source spans. */
function linkSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(LINK_OR_IMAGE)) {
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/** The paths in a text that hold spaces, as source spans. */
function pathSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(PATH_WITH_SPACES)) {
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}
