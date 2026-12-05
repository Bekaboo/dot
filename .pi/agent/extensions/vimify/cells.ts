/**
 * Cells and escapes: the smallest pieces of a row.
 *
 * A row is grapheme cells, each with its width and source length, plus the
 * escape sequences the chat drew, which the painter replays around its own
 * marks.
 */

import { visibleWidth } from "@earendil-works/pi-tui";

/** pi-tui lays cards out counting a tab as 3 columns, so the reader draws it that way. */
export const TAB = "   ";

/** Grapheme clusters: one cell per character the user sees, combining marks included. */
export const GRAPHEMES = new Intl.Segmenter();

/** One grapheme of a row: what it draws, its source length in code units and its columns. */
interface Cell {
  text: string;
  units: number;
  width: number;
}

/** Printable ASCII runs need neither grapheme segmentation nor width lookup. */
export const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** ESC as a string, so the patterns below carry no control character in a literal. */
export const ESC = String.fromCharCode(27);

/** Every attribute off; the chat's own colors are replayed after it. */
export const RESET = `${ESC}[0m`;

/** CSI, OSC, APC/PM/SOS and the two-character escapes. */
export const ESCAPE = new RegExp(
  `${ESC}(?:\\[[0-9:;<=>?]*[ -/]*[@-~]|[\\]_][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)|[PX^][^${ESC}]*${ESC}\\\\|.)`,
  "g",
);

/** APC markers (`\x1b_...`), positional and stripped from painted rows. */
export const APC_ESCAPE = new RegExp(
  `${ESC}_[^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)`,
  "g",
);

export const SGR = new RegExp(`^${ESC}\\[([0-9;:]*)m$`);
export const SGR_RESET = new RegExp(`^${ESC}\\[(0|)m$`);

/** An escape sequence, or a grapheme of the plain text with its offset in it. */
type Item =
  | { esc: string }
  | { text: string; units: number; offset: number; width: number };

/**
 * The cells of one row: what each grapheme draws, its length in UTF-16 units
 * and its width in columns. Printable ASCII takes the fast path; anything else
 * is segmented so a combining mark stays one cell.
 *
 * @param line - Row text, with the chat's escapes already stripped.
 * @returns One cell per grapheme, in order.
 */
export function cells(line: string): Cell[] {
  const out: Cell[] = [];
  if (PRINTABLE_ASCII.test(line)) {
    for (let index = 0; index < line.length; index++) {
      out.push({ text: line[index], units: 1, width: 1 });
    }
    return out;
  }
  for (const { segment } of GRAPHEMES.segment(line)) {
    const text = segment === "\t" ? TAB : segment;
    out.push({ text, units: segment.length, width: visibleWidth(text) });
  }
  return out;
}

/**
 * Split a rendered chat line into its escape sequences and its graphemes.
 *
 * SGR runs and OSC links are kept in order; APC markers are dropped because
 * they are positional and the painter re-emits its own.
 *
 * @param line - Row as the chat drew it, escapes included.
 * @returns Escapes and cells in drawing order, each cell carrying the offset
 *   of its text in `line`.
 */
export function items(line: string): Item[] {
  const out: Item[] = [];
  let offset = 0;
  let last = 0;
  const pushText = (text: string): void => {
    if (PRINTABLE_ASCII.test(text)) {
      for (let index = 0; index < text.length; index++) {
        out.push({ text: text[index], units: 1, offset, width: 1 });
        offset += 1;
      }
      return;
    }
    for (const { segment } of GRAPHEMES.segment(text)) {
      const drawn = segment === "\t" ? TAB : segment;
      out.push({
        text: drawn,
        units: segment.length,
        offset,
        width: visibleWidth(drawn),
      });
      offset += segment.length;
    }
  };
  for (const match of line.matchAll(ESCAPE)) {
    if (match.index > last) pushText(line.slice(last, match.index));
    // APC (pi-tui's cursor marker, kitty images) is positional: drop it.
    if (!match[0].startsWith("\x1b_")) out.push({ esc: match[0] });
    last = match.index + match[0].length;
  }
  if (last < line.length) pushText(line.slice(last));
  return out;
}
