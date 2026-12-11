/**
 * Single-line prompts submit normally. Multiline prompts end with two blank lines:
 * The submit action inserts a newline unless the cursor is on the last of those lines.
 */

import {
  CustomEditor,
  type ExtensionAPI,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const TRAILING_BLANK_LINES_TO_SUBMIT = 2;

/** Require trailing blank lines for multiline submission, preserving other input behavior. */
function requireBlankLinesToSubmit(
  editor: CustomEditor,
  keybindings: KeybindingsManager,
): CustomEditor {
  const handleInput = editor.handleInput.bind(editor);
  let pasting = false;

  editor.handleInput = (data: string): void => {
    if (data.includes(BRACKETED_PASTE_START)) pasting = true;
    const inPaste = pasting;
    if (data.includes(BRACKETED_PASTE_END)) pasting = false;

    if (
      inPaste ||
      !keybindings.matches(data, "tui.input.submit") ||
      editor.isShowingAutocomplete() ||
      !editor.getExpandedText().includes("\n")
    ) {
      handleInput(data);
      return;
    }

    const lines = editor.getText().split("\n");
    const cursor = editor.getCursor();
    if (
      cursor.line === lines.length - 1 &&
      lines.length >= TRAILING_BLANK_LINES_TO_SUBMIT &&
      lines
        .slice(-TRAILING_BLANK_LINES_TO_SUBMIT)
        .every((line) => line.trim() === "")
    ) {
      handleInput(data);
      return;
    }

    editor.insertTextAtCursor("\n");
  };
  return editor;
}

/** Register multiline submission handling for the active prompt editor. */
export default function stanza(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const previous = ctx.ui.getEditorComponent();

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      // Pi's editors expose cursor and autocomplete APIs beyond EditorComponent.
      const editor = (previous?.(tui, theme, keybindings) ??
        new CustomEditor(tui, theme, keybindings, {
          embedWorkingStatus: true,
        })) as CustomEditor;
      return requireBlankLinesToSubmit(editor, keybindings);
    });
  });
}
