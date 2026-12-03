/**
 * Pi's prompt editor: the wrapper that enters the reader from vim's NORMAL
 * mode, the cursor it hides while the reader is open, and put/paste.
 *
 * The wrapper edits the factory Pi's editor slot builds, so it sees keys before
 * `pi-vim-editor` and forwards everything it does not take.
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";

import { ESC } from "./cells.ts";
import { FINAL_NEWLINE } from "./text.ts";

/** Where a decorated prompt editor publishes its vim status. */
const VIM_EDITOR = Symbol.for("pi-vim-editor");

/** Marks an editor factory as already wrapped by this extension. */
const OURS = Symbol.for("vim-surf.editor");

interface VimStatus {
  mode: string;
  pending: string;
}

/** Where a caret sits in a prompt: the row, and the cell within that row. */
interface PromptCursor {
  readonly line: number;
  readonly col: number;
}

/** What a put does to a prompt: the keys to move its caret, and the text to put. */
interface Put {
  readonly keys: readonly string[];
  readonly text: string;
}

interface EditorLike {
  handleInput(data: string): void;
  /** Put `text` in at the cursor, as one undo step, as a paste would. */
  insertTextAtCursor(text: string): void;
  getText(): string;
  getCursor(): PromptCursor;
  render?(width: number): string[];
  /** Pi's own `Ctrl-]` character jump waits for a character while this is set. */
  jumpMode?: unknown;
}

interface EditorUi {
  getEditorComponent?(): unknown;
  setEditorComponent?(factory: unknown): void;
}

/** The prompt editor the wrapper below last built, when it built one. */
let promptEditor: EditorLike | undefined;

/** True while the reader covers the chat: the prompt then draws no cursor. */
let surfing = false;

/** pi-tui's zero-width APC markers: the hardware cursor and the fake cursor. */
const PI_MARKER = new RegExp(
  `${ESC}_pi:[^${String.fromCharCode(7)}]*${String.fromCharCode(7)}`,
  "g",
);

/**
 * Hide the prompt's cursor while the reader is open, so only the transcript
 * cursor is on screen.
 *
 * @param hidden - Whether the reader has the keyboard.
 */
export function setPromptCursor(hidden: boolean): void {
  surfing = hidden;
}

/**
 * Put the prompt editor into INSERT, as its own `i` would.
 *
 * A plain editor is always typing already; a modal one is asked for INSERT only
 * when it is not there.
 */
export function enterInsert(): void {
  const editor = promptEditor;
  if (editor === undefined) return;
  const status = vimStatus(editor);
  if (status !== undefined && status.mode !== "insert") editor.handleInput("i");
}

/**
 * Where vim's `p` or `P` puts a text in a prompt: the NORMAL-mode keys that
 * move its caret there, and the text to put once they have.
 *
 * A vim caret stands on a character while Pi's editor keeps it between two, so
 * `after` names the gap just past the caret's character: `l` steps onto the next
 * character, and a line's last character is where `l` stops moving, so `A`
 * finishes the line instead. An empty prompt has no cell to put around, so both
 * keys simply fill it. A text that ends in a newline covers whole rows, as a
 * linewise yank's does, and goes below or above the caret's row.
 *
 * @param prompt - The prompt's text and where its caret stands in it.
 * @param text - The text to put, as the clipboard holds it.
 * @param after - True for `p`, which puts below the rows or after the character.
 */
export function putInPrompt(
  prompt: { readonly text: string; readonly cursor: PromptCursor },
  text: string,
  after: boolean,
): Put {
  const rows = FINAL_NEWLINE.test(text);
  const put = text.replace(FINAL_NEWLINE, "");
  if (prompt.text === "") return { keys: [], text: put };
  if (rows) {
    return after
      ? { keys: ["A"], text: `\n${put}` }
      : { keys: ["0"], text: `${put}\n` };
  }
  if (!after) return { keys: [], text: put };
  const line = prompt.text.split("\n")[prompt.cursor.line] ?? "";
  const col = prompt.cursor.col;
  // The caret is already past the last character when there is none to step onto.
  if (col >= line.length) return { keys: [], text: put };
  return { keys: col === line.length - 1 ? ["A"] : ["l"], text: put };
}

/**
 * Leave a modal prompt in NORMAL with nothing half-typed, as its motion keys
 * want it and as a put leaves it when it did not start out typing.
 *
 * Esc does one job per press -- close an open autocomplete, leave INSERT,
 * REPLACE or a selection, or drop a pending command -- so INSERT with an
 * autocomplete open takes two. NORMAL with nothing pending is the one state
 * that must not get one: the prompt would take it back and reopen the reader.
 *
 * @returns False for a plain prompt, which has no modes to move it with.
 */
function toNormal(editor: EditorLike): boolean {
  const ready = (): boolean => {
    const status = vimStatus(editor);
    return (
      status !== undefined && status.mode === "normal" && status.pending === ""
    );
  };
  if (vimStatus(editor) === undefined) return false;
  while (!ready()) editor.handleInput(ESC);
  return true;
}

/**
 * Put the system clipboard into the prompt where vim's `p` or `P` would, and
 * leave the prompt in the mode it had while the reader had the keyboard: a put
 * after INSERT leaves it typing, as `i` does, and any other mode leaves it in
 * NORMAL, as `q` does.
 *
 * A plain prompt has no NORMAL mode to move its caret with, so both keys put the
 * text at the caret, where `P` puts it, and it is always typing.
 *
 * @param text - The clipboard's text, whose final newline marks whole rows.
 * @param after - True for `p`, which puts below the rows or after the character.
 */
export function pasteIntoPrompt(text: string, after: boolean): void {
  const editor = promptEditor;
  if (editor === undefined) return;
  // The prompt's mode does not change while the reader reads, so the one read
  // here is the one to go back to.
  const typing = vimStatus(editor)?.mode === "insert";
  if (!toNormal(editor)) {
    // A plain prompt takes no keys, so the rows' newline has nowhere to go.
    editor.insertTextAtCursor(text.replace(FINAL_NEWLINE, ""));
    return;
  }
  const put = putInPrompt(
    { text: editor.getText(), cursor: editor.getCursor() },
    text,
    after,
  );
  for (const key of put.keys) editor.handleInput(key);
  editor.insertTextAtCursor(put.text);
  if (typing) enterInsert();
  else toNormal(editor);
}

/** The vim status of a decorated editor, or undefined when it is not one. */
function vimStatus(editor: object): VimStatus | undefined {
  const capability = (editor as { [VIM_EDITOR]?: { status?(): VimStatus } })[
    VIM_EDITOR
  ];
  return capability?.status?.();
}

/**
 * Whether this key leaves the prompt for the reader.
 *
 * Only from vim's NORMAL mode, with no command or search half-typed, and with
 * no character jump waiting for its character: every other Esc belongs to the
 * prompt, to `pi-vim-editor`, or to whatever overlay has the keyboard.
 */
export function entersReader(
  data: string,
  editor: EditorLike,
  key: string,
): boolean {
  if (!matchesKey(data, key as KeyId)) return false;
  if (editor.jumpMode !== undefined && editor.jumpMode !== null) return false;
  const status = vimStatus(editor);
  return status?.mode === "normal" && status.pending === "";
}

/**
 * Wrap the prompt editor so one key enters the reader from vim's NORMAL mode.
 *
 * The wrapper edits the instance the current factory builds, so it sees keys
 * before `pi-vim-editor` and forwards everything it does not take. Overlays
 * never reach it: Pi gives them the keyboard while the prompt editor waits.
 *
 * @param ui - Pi's editor slot.
 * @param key - Key id that enters the reader.
 * @param enter - Opens the reader.
 */
export function installPromptEntry(
  ui: EditorUi,
  key: string | null,
  enter: () => void,
): void {
  const { getEditorComponent, setEditorComponent } = ui;
  if (
    typeof getEditorComponent !== "function" ||
    typeof setEditorComponent !== "function"
  ) {
    return;
  }
  const previous = getEditorComponent.call(ui) as
    | ((...args: unknown[]) => EditorLike | undefined)
    | undefined;
  if (typeof previous !== "function" || OURS in previous) return;
  const factory = (...args: unknown[]): EditorLike | undefined => {
    const editor = previous(...args);
    if (editor === undefined || typeof editor.handleInput !== "function") {
      return editor;
    }
    promptEditor = editor;
    const handle = editor.handleInput.bind(editor);
    editor.handleInput = (data: string): void => {
      if (key !== null && entersReader(data, editor, key)) {
        enter();
        return;
      }
      handle(data);
    };
    const render = editor.render?.bind(editor);
    if (render !== undefined) {
      // While surfing, the marker that positions the hardware cursor and the
      // fake cursor cell both go: the reader shows the only cursor.
      editor.render = (width: number): string[] => {
        const lines = render(width);
        return surfing
          ? lines.map((line) => line.replace(PI_MARKER, ""))
          : lines;
      };
    }
    return editor;
  };
  Object.defineProperty(factory, OURS, { value: true });
  setEditorComponent.call(ui, factory);
}
