/**
 * The last yank, shared by the transcript reader and the prompt editor so a
 * put in either zone can fall back to what the other yanked.
 */

import { FINAL_NEWLINE } from "./text.ts";

/** How a register's text goes back into a buffer, as vim's register types do. */
export type RegisterShape = "char" | "line" | "block";

/** What a yank or a delete left to put back: its text and the shape it takes. */
export interface Register {
  readonly text: string;
  readonly shape: RegisterShape;
}

let register: Register | null = null;

/** The last text a yank or a delete copied, with the shape it puts back in. */
export function lastRegister(): Register | null {
  return register;
}

/** Keep `text` as the last yank, in the shape it puts back in. */
export function keepRegister(text: string, shape: RegisterShape): void {
  register = { text, shape };
}

/**
 * The register a put of `text` reads. `kept` keeps the shape its yank gave it
 * when it holds `text`, so a clipboard read back after a blockwise yank still
 * puts a block; any other text is linewise when it ends with a newline and
 * characterwise otherwise, as the clipboard's own text is.
 *
 * @param text - The text the put found, from the clipboard or from a register.
 * @param kept - The register the put falls back on, or null before the first yank.
 * @returns The text with the shape to put it in.
 */
export function registerOf(text: string, kept: Register | null): Register {
  if (kept !== null && kept.text === text) return kept;
  return { text, shape: FINAL_NEWLINE.test(text) ? "line" : "char" };
}
