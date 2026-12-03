/**
 * The system clipboard: what `y` copies and what `p` pastes.
 *
 * Both directions are pi's own: writes through `copyToClipboard`, reads through
 * the native clipboard, which some terminals do not have.
 */

import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";

/** Put a text on the system clipboard. */
export function writeClipboard(text: string): Promise<void> {
  return copyToClipboard(text);
}

/** What the system clipboard holds, or undefined where there is none to read. */
export async function readClipboard(): Promise<string | null | undefined> {
  return await getNativeClipboard()?.getText();
}
