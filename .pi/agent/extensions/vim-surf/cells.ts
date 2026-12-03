/**
 * Cells and escapes: the smallest pieces a row is made of.
 *
 * A row is a run of grapheme clusters, each drawn as one cell of a width and
 * measured in the UTF-16 units of its source. pi-tui lays cards out counting a
 * tab as 3 columns, so a tab is drawn that way here too. The escape patterns
 * split a row the chat drew into its SGR runs, OSC links and APC markers, which
 * the painter replays around its own marks.
 *
 * Exports are seams to `text.ts`, `state.ts` and `rows.ts`; nothing outside
 * `extensions/vim-surf/` imports them.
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

/** Split a rendered chat line into its escape sequences and its graphemes. */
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
