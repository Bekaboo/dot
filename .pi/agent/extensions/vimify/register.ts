/**
 * The last yank, shared by the transcript reader and the prompt editor so a
 * put in either zone can fall back to what the other yanked.
 */

let register: string | null = null;

/** The last text a yank or a delete copied, in the clipboard's shape. */
export function lastRegister(): string | null {
  return register;
}

/** Keep `text` as the last yank, in the clipboard's shape. */
export function keepRegister(text: string): void {
  register = text;
}
