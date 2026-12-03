/**
 * Vim-style reader over the conversation.
 *
 * Pi has no read-only way to move through the whole conversation with vim keys,
 * so this extension opens an overlay over the chat's own rendered content,
 * colors included, and leaves the prompt and the status line in place. Nothing
 * in the transcript is ever edited.
 *
 * Esc in the prompt's vim NORMAL mode enters the reader too (`vimSurf.fromPrompt`);
 * overlays keep their own Esc, because the prompt editor never sees their keys.
 *
 * Default keys, all replaceable in `vimSurf.keys`, count are supported, e.g.
 * `5j`, `3gg`, `2ctrl+d`, `5yy`:
 *
 * - Entering and exit the transcript zone:
 *   - `vimSurf.open` (`ctrl+q`) to enter transcript and start surfing
 *   - `q` returns to the prompt
 *   - `i` returns and keeps typing (INSERT)
 *   - `esc` or `ctrl+c` closes or leaves a selection
 * - Move:
 *   - `w`, `b`, `e`, the WORDS `W`, `B`, `E`, and `ge`/`gE` back
 *   - `0` and `$` within one, `gg`/`G` to the ends of the buffer or, given a
 *     count, to that line, `{`/`}` between paragraphs
 *   - `f`/`F`/`t`/`T` and then a character; `;` and `,` repeat that search,
 *     the second one the other way
 *   - `%` to the matching bracket
 *   - `[count]%` that far down the transcript, the `percentJump` action
 *   - `[[`/`]]` to go to the previous/next user message
 * - Scrolling:
 *   - `ctrl+d`/`ctrl+u` half of one, `ctrl+f`/`ctrl+b` a whole one
 *   - `ctrl+e`/`ctrl+y` a single one
 *   - `zt`, `zz` and `zb` put the cursor row at the top/middle/bottom
 * - Text selection and copying:
 *   - `v`/`V`/`ctrl+v` enters visual mode
 *   - `gv` reselects the last selection, its mode and ends kept
 *   - `viw`, `vip`, `vi(`, `va"` and the rest of the objects select text
 *   - `y` in visual mode copies the selected text
 *   - `o`/`O` swap ends in visual mode
 *   - `yiw`/`yaw` and `yiW`/`yaW`, paragraphs: `yip`/`yap`
 *   - `yi(`, `ya(`, `ib`, `aB` and the `[`, `{` and `<` pairs
 *   - `yi"`/`ya"`, and the same with `'` and `` ` ``
 *   - `yit`/`yat`: the tag block around the cursor, its count stepping out to
 *     the enclosing ones
 *   - `Y` copies to the end of the row
 *   - `y.` copies the code block under the cursor, else the chat block it is
 *     in: a user message, a tool block, a thinking block or a response
 *   - `p` puts the system clipboard in the prompt after the cursor, and `P`
 *     before it, so anything copied elsewhere pastes too; with no clipboard to
 *     read, the last yank
 * - Search:
 *   - `/` and `?` with `n`/`N`
 *   - `alt+/`/`alt+?` the same, but only inside the selection
 *   - `ctrl+g`/`ctrl+t` step the preview to the next and previous match
 *   - `*`/`#` for the word or selection under the cursor
 *   - `ctrl+l` clears the highlights but keeps the pattern for `n`/`N`
 * - Jumps and marks:
 *   - `ctrl+o`/`ctrl+i` walk the jump list back and forward
 *   - `m<char>` sets a mark, `` ` `` jumps to it, `'` to start of its line
 *   - `` g` `` and `g'` go to the same two places without changing the jump list
 *   - `/marks` picks a mark in a fuzzy finder
 * - Folds:
 *   - `za`, `zo` and `zc` toggle, open and close the tool output or the
 *     thinking of the block under the cursor
 *   - `zR` and `zM` open or close every block of the kind the cursor's own
 *     block folds
 * - Links and files:
 *   - `gx` opens the URI or path under the cursor with the system's own
 *     handler: a browser for `https:` and the like, the default app for a path,
 *     and a link's own target where the chat drew one behind its label
 *   - `gf`/`]f` open a file at its line in `$VISUAL`/`$EDITOR`
 * - Leaving Pi:
 *   - `ZZ` quits Pi, refusing while the model is still answering
 *   - `ZQ` quits Pi at once, aborting the response
 *   - `ZR` reloads Pi; `[count]ZR` starts an empty session instead, and a
 *     count of 9 does so even while the model is still answering
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
  getNativeClipboard,
  type KeyId,
  matchesKey,
  type TUI,
} from "@earendil-works/pi-tui";
import { ESC } from "./cells.ts";
import type { Config } from "./config.ts";
import {
  compilePromptKeys,
  KEY_OPTIONS,
  loadConfig,
  normalizeKey,
} from "./config.ts";
import {
  applyMargin,
  chatRegion,
  findChat,
  foldAllBlocks,
  foldBlock,
  fullScreen,
  themed,
  transcriptScroll,
} from "./rows.ts";
import type { Leave, OpenTarget, ReaderRecord } from "./state.ts";
import { marksOf, READER_ENTRY, readReaderRecord } from "./state.ts";
import type { Pos } from "./text.ts";
import { FINAL_NEWLINE, isUri } from "./text.ts";
import type { OverlayMount } from "./view.ts";
import { MarksFinder, SurfView } from "./view.ts";

// The test surface: the modules whose exports `tests/vim-surf.test.mjs` names,
// re-exported so the entry stays the one import path for the tests.
export * from "./actions.ts";
export * from "./config.ts";
export * from "./dispatch.ts";
export * from "./rows.ts";
export * from "./search.ts";
export * from "./selection.ts";
export * from "./state.ts";
export * from "./text.ts";
export * from "./view.ts";

/** Starting overlay box; the chat's own region replaces it once the TUI is known. */
const OVERLAY: Record<string, unknown> = {
  width: "100%",
  maxHeight: "100%",
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
  anchor: "top-left",
};

interface OpenDeps {
  cwd: string;
  home: string;
  tui: TUI;
}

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

/** Detached desktop opener; resolves once the process has started. */
function launch(command: string, args: string[]): Promise<void> {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", failed);
    child.once("spawn", () => {
      child.unref();
      done();
    });
  });
}

function opener(platform: string): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [] };
  if (platform === "win32")
    return { command: "cmd", args: ["/c", "start", ""] };
  return { command: "xdg-open", args: [] };
}

/**
 * Hand `uri` to the platform's own handler, detached: a browser for a URL, the
 * default app for a file or a directory.
 */
async function openWithSystem(uri: string): Promise<void> {
  const app = opener(process.platform);
  await launch(app.command, [...app.args, uri]);
}

/** A `$VAR` or `${VAR}` in a path, which expands from the environment. */
const ENV_VAR = /\$(?:\{(\w+)\}|(\w+))/g;

/**
 * `~`, `$VAR` and `${VAR}` expanded: the first from `home`, the rest from the
 * environment. A variable the environment does not have stays as it is, so the
 * reader's "File not found" names what the transcript actually said.
 */
function expandTarget(path: string, home: string): string {
  const atHome = path === "~" || path.startsWith("~/");
  const rest = atHome ? path.replace(/^~\/?/, "") : path;
  const expanded = rest.replace(
    ENV_VAR,
    (text, braced, plain) => process.env[braced ?? plain] ?? text,
  );
  return atHome ? join(home, expanded) : expanded;
}

/** `~` and `$VARS` expand from the home directory and the environment; other paths resolve against Pi's cwd. */
export function resolveTarget(path: string, cwd: string, home: string): string {
  const expanded = expandTarget(path, home);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Run the editor in the foreground with the TUI stopped, then resume the reader. */
function runEditor(tui: TUI, command: string, args: string[]): void {
  tui.stop();
  try {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const reason =
        result.signal === null
          ? `exit ${result.status}`
          : `signal ${result.signal}`;
      throw new Error(reason);
    }
  } finally {
    tui.start();
    tui.requestRender(true);
  }
}

/**
 * Open what `gx` found, or the file `gf` found; throws with a message the reader shows.
 *
 * A URI is the system handler's own to read, so it goes as it stands: a browser
 * takes `https:`, `mailto:` and the rest, the desktop takes `file:`. A path
 * expands from `~` or Pi's cwd first and must exist, then the handler opens it
 * in its default app, as nvim's `gx` does.
 *
 * `gf`'s file goes to `$VISUAL`/`$EDITOR` when one is set, split on whitespace,
 * with the line as `+line`: the vi family's syntax. Editors that take
 * `path:line` instead are reached through a wrapper script in the variable.
 */
async function openTarget(target: OpenTarget, deps: OpenDeps): Promise<void> {
  if (target.type === "open-uri") {
    if (isUri(target.uri)) {
      await openWithSystem(target.uri);
      return;
    }
    const path = resolveTarget(target.uri, deps.cwd, deps.home);
    if (!existsSync(path)) throw new Error(`File not found: ${target.uri}`);
    await openWithSystem(path);
    return;
  }
  const path = resolveTarget(target.path, deps.cwd, deps.home);
  if (!existsSync(path)) throw new Error(`File not found: ${target.path}`);
  const editor = (process.env.VISUAL || process.env.EDITOR || "").trim();
  if (editor !== "") {
    const [command, ...args] = editor.split(/\s+/);
    const at = target.line === undefined ? [] : [`+${target.line}`];
    runEditor(deps.tui, command, [...args, ...at, path]);
    return;
  }
  await openWithSystem(path);
}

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
 * The system clipboard's text: null when it holds none, undefined where there
 * is no clipboard to read.
 */
async function clipboardText(): Promise<string | null | undefined> {
  return await getNativeClipboard()?.getText();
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

const readIfExists = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;

/** The reader across sessions: Pi's API, the settings, and the session to reopen on. */
class Surf {
  private readonly pi: ExtensionAPI;
  readonly config: Config;
  /** Where the cursor was when the reader last closed, so reopening returns there. */
  private cursor: Pos | undefined;
  /** What the open reader asked Pi to do; read once its overlay has closed. */
  private pendingLeave: Leave | null = null;
  /**
   * Marks and jump list of this branch, as the last record in the session
   * states them. Every change appends a record, so a reload -- which tears the
   * reader down without closing it -- keeps what the reader held.
   */
  private record: ReaderRecord = { marks: [], jumps: [], jumpIndex: -1 };

  constructor(pi: ExtensionAPI, config: Config) {
    this.pi = pi;
    this.config = config;
  }

  /** Keep the session the prompt entry needs, and take over the prompt's Esc key. */
  remember(ctx: ExtensionContext): void {
    this.record = readReaderRecord(ctx.sessionManager.getBranch());
    if (ctx.mode !== "tui") return;
    // Other extensions decorate the editor in their own handler; take the
    // installed one, after them, and leave the slot as they left it.
    setTimeout(() => {
      installPromptEntry(ctx.ui, this.config.fromPrompt, () =>
        this.requestOpen(),
      );
    }, 0);
  }

  /** Follow a branch switch: the reader keeps the marks and jumps of where it lands. */
  followBranch(ctx: ExtensionContext): void {
    this.record = readReaderRecord(ctx.sessionManager.getBranch());
  }

  /**
   * Store the reader's marks and jump list: kept here for the next open, and
   * appended to the session so a later start reads them from its branch.
   */
  private keep(record: ReaderRecord): void {
    this.record = record;
    this.pi.appendEntry(READER_ENTRY, record);
  }

  /** Where the reader last left the cursor; the next opening puts it back there. */
  lastCursor(): Pos | undefined {
    return this.cursor;
  }

  /**
   * `ZZ`, `ZQ` and `ZR`: record what Pi should do once the reader has closed.
   *
   * `ZZ` and a plain `ZR` refuse while a response runs: vim's checked quit and
   * restart fail on pending work instead of waiting for it.
   *
   * @param request - The leaving action, as the key named it.
   * @returns False when a running response blocks the request.
   */
  leave(ctx: ExtensionContext, request: Leave): boolean {
    if (!request.force && !ctx.isIdle()) {
      const action = request.type === "quit" ? "quitting" : "restarting";
      ctx.ui.notify(`Wait for Pi to finish before ${action}`, "warning");
      return false;
    }
    this.pendingLeave = request;
    return true;
  }

  /** Open the reader through its command, which owns the context leaving needs. */
  requestOpen(): void {
    this.pi.sendUserMessage("/surf", { expandPromptTemplates: true });
  }

  /**
   * Open the reader over the chat, then do what it asked for once it closed.
   *
   * @param ctx - Command context, the only one that can quit or reload Pi.
   * @param startMark - Mark `/marks` chose, to open on.
   */
  async read(ctx: ExtensionCommandContext, startMark?: string): Promise<void> {
    const leave = await this.open(ctx, startMark);
    if (leave === null) return;
    if (leave.type === "quit") {
      if (leave.force) ctx.abort();
      ctx.shutdown();
      return;
    }
    if (leave.force) ctx.abort();
    await ctx.waitForIdle();
    if (leave.fresh) await ctx.newSession();
    else await ctx.reload();
  }

  /** Open the reader over the chat and return what it asked Pi to do. */
  private async open(
    ctx: ExtensionContext,
    startMark?: string,
  ): Promise<Leave | null> {
    if (ctx.mode !== "tui") return null;
    this.pendingLeave = null;
    const stops: Array<() => void> = [];
    // pi-tui keeps this object by reference and re-resolves it every frame, so
    // the factory can shrink it to the chat region in place.
    const options: Record<string, unknown> = { ...OVERLAY };
    setPromptCursor(true);
    try {
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) =>
          this.view({
            ctx,
            tui,
            theme,
            keybindings,
            options,
            stops,
            done,
            startMark,
          }),
        { overlay: true, overlayOptions: options },
      );
    } finally {
      setPromptCursor(false);
      for (const stop of stops.splice(0)) stop();
    }
    const leave = this.pendingLeave;
    this.pendingLeave = null;
    return leave;
  }

  /**
   * `/marks`: pick one of the reader's marks in a fuzzy finder and open the
   * reader on it, or say there are none yet.
   */
  async showMarks(ctx: ExtensionCommandContext): Promise<void> {
    if (this.record.marks.length === 0) {
      ctx.ui.notify("No marks: press m<char> while surfing", "warning");
      return;
    }
    if (ctx.mode !== "tui") return;
    const marks = marksOf(this.record);
    const chosen = await ctx.ui.custom<string | undefined>(
      (_tui, theme, keybindings, done) =>
        new MarksFinder(theme, keybindings, marks, done),
    );
    if (chosen === undefined) return;
    await this.read(ctx, chosen);
  }

  /** The overlay component: the chat it reads, the keys it takes and the effects it runs. */
  private view({
    ctx,
    tui,
    theme,
    keybindings,
    options,
    stops,
    done,
    startMark,
  }: OverlayMount): SurfView {
    stops.push(this.pi.on("message_end", () => tui.requestRender()));
    // Cover only the chat: the prompt, the status line and the side panels stay
    // on screen, exactly where Pi drew them.
    let region = chatRegion(tui) ?? fullScreen(tui.terminal);
    applyMargin(options, region);
    return new SurfView({
      rows: () => region.rows,
      columns: () => region.columns,
      beforeRender: () => {
        // Pi's layout is unknown for the frame its TUI restarts in, as around
        // an external editor; the chat's region is still the one measured last.
        const measured = chatRegion(tui);
        if (measured === undefined) return;
        region = measured;
        if (applyMargin(options, region)) tui.requestRender();
      },
      chat: () => findChat(tui),
      showHardwareCursor: () => tui.getShowHardwareCursor(),
      scrolloff: this.config.scrolloff,
      pad: this.config.pad,
      sync: (top, following) =>
        transcriptScroll(tui)?.scrollTo(top, { disableFollow: !following }),
      position: () => {
        const view = transcriptScroll(tui);
        return {
          top: view?.scrollTop ?? 0,
          following: view?.isFollowingEnd ?? true,
        };
      },
      lastCursor: () => this.lastCursor(),
      startMark,
      record: this.record,
      keymap: {
        ...this.config.keys,
        ...compilePromptKeys(this.config.keys.single, keybindings),
      },
      normalize: (data) => normalizeKey(data, KEY_OPTIONS),
      copy: (text) => copyToClipboard(text),
      readClipboard: clipboardText,
      open: (target) =>
        openTarget(target, { cwd: ctx.cwd, home: homedir(), tui }),
      fold: (block, mode) => foldBlock(block, mode, this.config.thinkingHidden),
      foldAll: (blocks, cursor, mode) =>
        foldAllBlocks(blocks, cursor, mode, this.config.thinkingHidden),
      notify: (text, level) => ctx.ui.notify(text, level),
      style: themed(theme),
      requestRender: () => tui.requestRender(),
      keep: (record) => this.keep(record),
      leave: (request) => this.leave(ctx, request),
      close: (insert, cursor) => {
        this.returnToPrompt(tui, done, cursor);
        if (insert) enterInsert();
      },
      paste: (text, after, cursor) => {
        this.returnToPrompt(tui, done, cursor);
        pasteIntoPrompt(text, after);
      },
    });
  }

  /**
   * Take the overlay down and give the keyboard back to the prompt, on the cell
   * the reader last stood on.
   *
   * @param tui - The TUI the overlay drew on.
   * @param done - Ends the overlay.
   * @param cursor - Where the reader left the cursor.
   */
  private returnToPrompt(
    tui: TUI,
    done: (result: undefined) => void,
    cursor: Pos,
  ): void {
    this.cursor = cursor;
    // The prompt's own cursor comes back before the frame is painted.
    setPromptCursor(false);
    done(undefined);
    // Force a full repaint so the overlay's last frame leaves no stale cells.
    tui.requestRender(true);
  }
}

/**
 * Register the reader with Pi.
 *
 * @param pi - Extension API used to register the shortcut and the command.
 */
export default function vimSurf(pi: ExtensionAPI): void {
  const surf = new Surf(pi, loadConfig(getAgentDir(), readIfExists));

  pi.on("session_start", (_event, ctx) => surf.remember(ctx));
  pi.on("session_tree", (_event, ctx) => surf.followBranch(ctx));

  for (const key of surf.config.open) {
    pi.registerShortcut(key as KeyId, {
      description: "Read the conversation with vim keys",
      handler: () => surf.requestOpen(),
    });
  }

  pi.registerCommand("surf", {
    description: "Read the conversation with vim keys",
    handler: (_args, ctx) => surf.read(ctx),
  });

  pi.registerCommand("marks", {
    description: "Pick a mark set while surfing and jump to it",
    handler: (_args, ctx) => surf.showMarks(ctx),
  });
}
