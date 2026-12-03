/**
 * Pi's prompt editor: vim's INSERT and NORMAL modes for the prompt bar, the
 * cursor it hides while the reader is open, and put/paste.
 *
 * The wrapper edits the factory Pi's editor slot builds. In INSERT it forwards
 * every key to Pi; in NORMAL and Visual it runs the reader's keymap through the
 * shared dispatcher, with the prompt's own editing table and operator.
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";

import { runAction } from "./actions.ts";
import { ESC } from "./cells.ts";
import { readClipboard, writeClipboard } from "./clipboard.ts";
import type { Action, Keymap } from "./config.ts";
import {
  compileEditorKeys,
  KEY_OPTIONS,
  normalizeKey,
  typedChar,
} from "./config.ts";
import { handleKey } from "./dispatch.ts";
import { keepRegister, lastRegister } from "./register.ts";
import {
  copyRange,
  copyRows,
  leaveVisual,
  rangeText,
  rowsText,
  selectionBounds,
} from "./selection.ts";
import type {
  ActionEffects,
  ActionRunner,
  OpenTarget,
  OperatorRange,
  State,
} from "./state.ts";
import {
  clampCol,
  clearOperator,
  createState,
  firstNonBlank,
  lastRow,
  move,
} from "./state.ts";
import type { Bounds, Pos } from "./text.ts";
import { clamp, comparePos, FINAL_NEWLINE } from "./text.ts";

/** Where a decorated prompt editor publishes its vim status. */
const VIM_EDITOR = Symbol.for("pi-vim-editor");

/** Marks an editor factory as already wrapped by this extension. */
const OURS = Symbol.for("vim-surf.editor");

/** A key that carries no character: Pi keeps Enter, Tab and its own shortcuts. */
const isSpecial = (token: string): boolean => typedChar(token) === null;

/** The raw data a token came from, when a chunk held only that token. */
const dataFor = (
  tokens: readonly string[],
  data: string,
  token: string,
): string => (tokens.length === 1 ? data : token);

/** The system clipboard, or the register when there is none to read. */
type ClipboardReader = () => Promise<string | null | undefined>;

/** How the prompt editor reaches the world outside its text. */
export interface PromptOptions {
  /** Keys the prompt dispatches; the reader's, plus the editing keys. */
  readonly keys?: Keymap;
  readonly readClipboard?: ClipboardReader;
  readonly copy?: (text: string) => Promise<void>;
  readonly notify?: (
    text: string,
    level?: "info" | "warning" | "error",
  ) => void;
  readonly open?: (target: OpenTarget, tui: unknown) => Promise<void>;
}

/** Where a caret sits in a prompt: the row, and the cell within that row. */
interface PromptCursor {
  readonly line: number;
  readonly col: number;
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
  /** Pi's own editor state and the operations the prompt's edits share. */
  state?: { lines: string[]; cursorLine: number; cursorCol: number };
  setCursorCol?(col: number): void;
  pushUndoSnapshot?(): void;
  undo?(): void;
  isShowingAutocomplete?(): boolean;
  cancelAutocomplete?(): void;
  onChange?: (text: string) => void;
  renderedVisibleLineCount?: number;
  tui?: { terminal?: { rows?: number } };
}

interface EditorUi {
  getEditorComponent?(): unknown;
  setEditorComponent?(factory: unknown): void;
}

/** A snapshot for the prompt's redo stack, which Pi itself does not keep. */
interface Snapshot {
  readonly lines: readonly string[];
  readonly cursor: PromptCursor;
}

/** The prompt editor the wrapper below last built, when it built one. */
let promptEditor: PromptSession | undefined;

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
  promptEditor?.enterInsert();
}

/**
 * The prompt's vim session: one wrapped editor, its mode, and its history.
 */
class PromptSession {
  private readonly editor: EditorLike;
  private readonly forwardKey: (data: string) => void;
  private readonly options: Required<PromptOptions>;
  private readonly runner: ReturnType<typeof promptRunner>;
  private state: State;
  private redoStack: Snapshot[] = [];
  private redoing = false;
  private replaceOriginal: readonly string[] = [];
  /** Raw keys typed since the last complete command, for `.`. */
  private pendingRecord: string[] = [];
  /** The keys of the change being typed, from its command through its text. */
  private insertRecord: string[] | null = null;
  /** The last change, as the keys that made it, so `.` can replay it. */
  private lastChange: string[] | null = null;
  private replaying = false;
  private suppressRecord = false;
  private blockInsert: {
    readonly targets: ReadonlyArray<{
      readonly row: number;
      readonly col: number;
    }>;
    readonly original: readonly string[];
  } | null = null;
  /** Where INSERT last stopped, which `gi` returns to. */
  private lastInsertPos: Pos | null = null;
  /** The cells a change was made at, oldest first, and the one last reached. */
  private changes: Pos[] = [];
  private changeIndex = -1;

  constructor(
    editor: EditorLike,
    options: PromptOptions,
    forwardKey: (data: string) => void,
  ) {
    this.editor = editor;
    this.forwardKey = forwardKey;
    this.options = {
      keys: options.keys ?? compileEditorKeys(),
      readClipboard: options.readClipboard ?? readClipboard,
      copy: options.copy ?? writeClipboard,
      notify: options.notify ?? (() => {}),
      open: options.open ?? (async () => {}),
    };
    this.state = this.readState("insert");
    const hooks: PromptHooks = {
      undo: () => this.undo(),
      redo: () => this.redo(),
      repeat: (_state, count) => this.replay(count),
      insertBlock: (state, left) => this.beginBlockInsert(state, left),
      lastInsert: () => this.lastInsertPos,
      changeJump: (state, step, count) => this.changeJump(state, step, count),
    };
    this.runner = promptRunner(hooks);
  }

  /** What the editor shows: mode and the half-typed command, for `entersReader`. */
  status(): { mode: string; pending: string; label: string } {
    const mode = this.state.mode;
    return {
      mode,
      pending: this.state.pending.join(""),
      label: mode.toUpperCase(),
    };
  }

  /** Whether this key leaves the prompt for the reader. */
  entersReader(data: string, key: string): boolean {
    if (!matchesKey(data, key as KeyId)) return false;
    if (this.editor.jumpMode !== undefined && this.editor.jumpMode !== null) {
      return false;
    }
    if (this.editor.isShowingAutocomplete?.()) return false;
    const state = this.state;
    return (
      state.mode === "normal" &&
      state.pending.length === 0 &&
      state.count === null &&
      state.operator === null &&
      state.charWaiting === null &&
      state.markWaiting === null
    );
  }

  /** Put the prompt in INSERT without moving its caret. */
  enterInsert(): void {
    if (this.state.mode === "insert") return;
    this.state = this.readState("insert");
    this.replaceOriginal = [];
    this.insertRecord = this.replaying ? null : ["i"];
    this.writeCursor(this.state.cursor);
  }

  handleInput(data: string): void {
    if (this.state.mode === "insert" || this.state.mode === "replace") {
      this.inputInsert(data);
      return;
    }
    this.inputNormal(data);
  }

  /** Insert mode is Pi's; REPLACE overtypes the text it covers. */
  private inputInsert(data: string): void {
    const tokens = normalizeKey(data, KEY_OPTIONS);
    if (tokens.includes("escape") || tokens.includes("ctrl+[")) {
      if (this.editor.isShowingAutocomplete?.()) {
        this.forward(data);
        return;
      }
      this.finishInsert();
      return;
    }
    if (this.state.mode === "replace") {
      this.replaceKey(data, tokens);
      return;
    }
    this.recordInsert(data);
    this.forward(data);
  }

  /** Keep a key the change being typed inserts, for `.`. */
  private recordInsert(data: string): void {
    if (!this.replaying && this.insertRecord !== null) {
      this.insertRecord.push(data);
    }
  }

  /** Forward a key to Pi's editor, as INSERT does. */
  private forward(data: string): void {
    this.forwardKey(data);
  }

  /** Leave INSERT or REPLACE, moving the cursor onto the character before it. */
  private finishInsert(): void {
    if (!this.replaying && this.insertRecord !== null) {
      this.lastChange = this.insertRecord;
    }
    this.insertRecord = null;
    const state = this.readState("normal");
    const finished = this.blockInsert
      ? applyBlockInsert(state, this.blockInsert)
      : state;
    this.blockInsert = null;
    if (!this.replaying) {
      this.lastInsertPos = finished.cursor;
      this.recordChange(finished.cursor);
    }
    const line = finished.lines[finished.cursor.row] ?? "";
    const col = finished.cursor.col > 0 ? finished.cursor.col - 1 : 0;
    this.state = move(finished, {
      row: finished.cursor.row,
      col: clampCol(
        finished,
        finished.cursor.row,
        Math.min(col, Math.max(0, line.length - 1)),
      ),
    });
    this.replaceOriginal = [];
    this.writeState(this.state);
  }

  /** `R`: overwrite the grapheme under the cursor and move past it. */
  private replaceKey(data: string, tokens: readonly string[]): void {
    const token = tokens[0];
    if (token === "backspace") {
      this.replaceBackspace();
      return;
    }
    const char = token === undefined ? null : typedChar(token);
    if (char === null) {
      this.forward(data);
      return;
    }
    this.recordInsert(data);
    this.overtype(char);
  }

  private overtype(char: string): void {
    const store = this.editor.state;
    if (store === undefined) return;
    const lines = [...store.lines];
    const row = store.cursorLine;
    const col = store.cursorCol;
    const line = lines[row] ?? "";
    if (col < line.length) {
      const end = this.graphemeEnd(line, col);
      lines[row] = line.slice(0, col) + char + line.slice(end);
      this.replaceLines(lines);
      this.editor.setCursorCol?.(col + char.length);
    } else {
      lines[row] = line + char;
      this.replaceLines(lines);
      this.editor.setCursorCol?.(line.length + char.length);
    }
    this.state = this.readState("replace");
  }

  /** REPLACE's Backspace puts the original character back. */
  private replaceBackspace(): void {
    this.recordInsert("\x7f");
    const state = this.editor.state;
    if (state === undefined || state.cursorCol === 0) return;
    const lines = [...state.lines];
    const row = state.cursorLine;
    const col = state.cursorCol - 1;
    const original = this.replaceOriginal[row] ?? "";
    const line = lines[row] ?? "";
    if (col < line.length && col < original.length) {
      const end = this.graphemeEnd(line, col);
      lines[row] =
        line.slice(0, col) + original.slice(col, end) + line.slice(end);
    }
    this.replaceLines(lines);
    this.editor.setCursorCol?.(col);
    this.state = this.readState("replace");
  }

  /** The end of the grapheme that starts at `col`. */
  private graphemeEnd(line: string, col: number): number {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
    for (const { segment, index } of segmenter.segment(line)) {
      if (index === col) return index + segment.length;
    }
    return Math.min(line.length, col + 1);
  }

  /** NORMAL, Visual and the search prompt run the shared dispatcher. */
  private inputNormal(data: string): void {
    const tokens = normalizeKey(data, KEY_OPTIONS);
    for (const token of tokens) {
      if (!this.replaying)
        this.pendingRecord.push(dataFor(tokens, data, token));
      if (this.state.replaceWaiting !== null) {
        const before = this.editor.getText();
        this.replaceChars(token);
        this.noteChange(before);
        continue;
      }
      if (this.state.mode === "insert" || this.state.mode === "replace") {
        this.inputInsert(token);
        continue;
      }
      // A key the prompt knows nothing about belongs to Pi in NORMAL: Enter
      // submits, Tab completes, and Ctrl shortcuts keep their meaning.
      if (this.unhandled(token)) {
        if (isSpecial(token)) this.forward(data);
        break;
      }
      const before = this.editor.getText();
      const next = handleKey(
        this.state,
        this.effects,
        token,
        this.options.keys,
        [],
        { run: this.runner, operate: promptOperator },
      );
      if (next.mode === "insert" || next.mode === "replace") {
        this.beginInsert(next);
        continue;
      }
      this.state = next;
      this.writeState(next);
      this.noteChange(before);
    }
    this.redoing = false;
  }

  /** Keep the keys that made a change, or drop the ones a motion left. */
  private noteChange(before: string): void {
    if (this.replaying) return;
    if (this.suppressRecord) {
      this.suppressRecord = false;
      this.pendingRecord = [];
      return;
    }
    if (this.editor.getText() !== before) {
      this.lastChange = this.pendingRecord;
      this.pendingRecord = [];
      this.recordChange(this.state.cursor);
      return;
    }
    const state = this.state;
    const complete =
      state.pending.length === 0 &&
      state.count === null &&
      state.operator === null &&
      state.operatorKeys.length === 0 &&
      state.charWaiting === null &&
      state.replaceWaiting === null &&
      state.markWaiting === null &&
      state.visualObject === null &&
      state.mode !== "visual" &&
      state.mode !== "visual-line" &&
      state.mode !== "visual-block" &&
      state.mode !== "search";
    if (complete) this.pendingRecord = [];
  }

  /** Replay the last change at the cursor, count times, as `.` does. */
  private replay(count: number): State {
    const record = this.lastChange;
    if (record === null) return this.state;
    this.replaying = true;
    for (let step = 0; step < count; step++) {
      for (const chunk of record) this.handleInput(chunk);
      if (this.state.mode === "insert" || this.state.mode === "replace") {
        this.handleInput("\x1b");
      }
    }
    this.replaying = false;
    this.lastChange = record;
    this.suppressRecord = true;
    return this.state;
  }

  /** Whether a normal-mode token would fall through the keymap untouched. */
  private unhandled(token: string): boolean {
    const state = this.state;
    if (
      state.operator !== null ||
      state.charWaiting !== null ||
      state.markWaiting !== null ||
      state.pending.length > 0 ||
      state.count !== null
    ) {
      return false;
    }
    if (/^[0-9]$/.test(token)) return false;
    return !(
      this.options.keys.actions.has(token) ||
      this.options.keys.prefixes.has(token) ||
      this.options.keys.promptControls.has(token) ||
      this.options.keys.promptEdits.has(token)
    );
  }

  /** `r<char>`: replace the character under the cursor, count times. */
  private replaceChars(token: string): void {
    const char = typedChar(token);
    const count = this.state.replaceWaiting ?? 1;
    const clean = { ...this.state, replaceWaiting: null };
    if (char === null) {
      this.state = clean;
      return;
    }
    if (isVisual(clean)) {
      const next = replaceSelectedChars(clean, char);
      this.state = next;
      this.writeState(next);
      return;
    }
    const row = clean.cursor.row;
    const line = clean.lines[row] ?? "";
    let col = clean.cursor.col;
    let text = line;
    for (let step = 0; step < count; step++) {
      if (col >= text.length) break;
      const end = this.graphemeEnd(text, col);
      text = text.slice(0, col) + char + text.slice(end);
      col += char.length;
    }
    const lines = [...clean.lines];
    lines[row] = text;
    this.state = move(
      { ...clean, lines },
      { row, col: Math.max(0, Math.min(col - 1, text.length - 1)) },
    );
    this.writeState(this.state);
  }

  /** Write an edit's lines and put the editor's cursor where the state has it. */
  private writeState(state: State): void {
    const text = state.lines.join("\n");
    if (this.editor.getText() !== text) {
      this.pushUndo();
      this.replaceLines(state.lines);
    }
    this.writeCursor(state.cursor);
  }

  /** Put `lines` in the editor without letting Pi reset the cursor. */
  private replaceLines(lines: readonly string[]): void {
    const store = this.editor.state;
    if (store === undefined) return;
    store.lines = [...(lines.length === 0 ? [""] : lines)];
    this.editor.onChange?.(store.lines.join("\n"));
  }

  /** Push the editor's undo snapshot before an edit. */
  private pushUndo(): void {
    this.editor.pushUndoSnapshot?.();
    if (!this.redoing) this.redoStack = [];
  }

  private writeCursor(at: Pos): void {
    const store = this.editor.state;
    if (store === undefined) return;
    store.cursorLine = clamp(at.row, 0, Math.max(0, store.lines.length - 1));
    this.editor.setCursorCol?.(
      clamp(at.col, 0, (store.lines[store.cursorLine] ?? "").length),
    );
  }

  /** `I` or `A` over a block: type once, and the text goes on every row. */
  private beginBlockInsert(state: State, left: boolean): State {
    const bounds = selectionBounds(state);
    if (bounds === null) return leaveVisual(state);
    const targets: Array<{ row: number; col: number }> = [];
    for (let row = bounds.start.row; row <= bounds.end.row; row++) {
      const length = state.lines[row]?.length ?? 0;
      targets.push({
        row,
        col: left
          ? Math.min(bounds.start.col, length)
          : Math.min(bounds.end.col + 1, length),
      });
    }
    this.blockInsert = { targets, original: [...state.lines] };
    const first = targets[0];
    return {
      ...leaveVisual(state),
      mode: "insert",
      cursor: { row: first.row, col: first.col },
    };
  }

  /** Start an insert command: write the text it changed, then type where it says. */
  private beginInsert(state: State): void {
    if (!this.replaying) {
      this.insertRecord = this.pendingRecord;
      this.pendingRecord = [];
    }
    this.writeState({ ...state, mode: "normal" });
    this.state = state;
    this.replaceOriginal =
      state.mode === "replace"
        ? [...(this.editor.state?.lines ?? state.lines)]
        : [];
  }

  /** Build the vim state from what the editor holds now, keeping the session's marks. */
  private readState(mode: "normal" | "insert" | "replace" = "normal"): State {
    const lines = this.editor.getText().split("\n");
    const cursor = this.editor.getCursor();
    const at = {
      row: clamp(cursor.line, 0, Math.max(0, lines.length - 1)),
      col: clamp(cursor.col, 0, (lines[cursor.line] ?? "").length),
    };
    const height = this.height();
    if (this.state === undefined) {
      const base = createState(lines, { height, follow: false });
      return { ...base, cursor: at, mode, breaks: [], pad: 0 };
    }
    return {
      ...this.state,
      lines,
      breaks: [],
      cursor: at,
      mode,
      wantCol: null,
      count: null,
      pending: [],
      operator: null,
      operatorKeys: [],
      charWaiting: null,
      replaceWaiting: null,
      markWaiting: null,
      visualObject: null,
      height,
      top: 0,
      following: false,
    };
  }

  /** Rows Pi's prompt shows, so `ctrl+d` and `H`/`M`/`L` move by a screen. */
  private height(): number {
    const shown = this.editor.renderedVisibleLineCount ?? 0;
    if (shown > 0) return shown;
    const rows = this.editor.tui?.terminal?.rows ?? 0;
    return Math.max(1, Math.floor(rows * 0.3));
  }

  /** Keep the cell a change was made at, dropping any newer ones. */
  private recordChange(at: Pos): void {
    if (this.replaying) return;
    const current = this.changes[this.changeIndex];
    if (
      current !== undefined &&
      current.row === at.row &&
      current.col === at.col
    ) {
      return;
    }
    this.changes.splice(this.changeIndex + 1);
    this.changes.push(at);
    if (this.changes.length > 100) this.changes.shift();
    this.changeIndex = this.changes.length - 1;
  }

  /** `g;` and `g,`: step the change list older or newer, `count` times. */
  private changeJump(state: State, step: 1 | -1, count: number): State {
    if (this.changes.length === 0) {
      this.options.notify("Change list is empty", "warning");
      return state;
    }
    let index = this.changeIndex;
    for (let done = 0; done < count; done++) {
      const next = index + step;
      if (next < 0 || next >= this.changes.length) {
        this.options.notify(
          step < 0 ? "At start of change list" : "At end of change list",
          "warning",
        );
        break;
      }
      index = next;
    }
    this.changeIndex = index;
    const at = this.changes[index];
    const row = clamp(at.row, 0, lastRow(state));
    const col = clampCol(state, row, at.col);
    return move(state, { row, col });
  }

  /** Take back the last change, keeping it for redo. */
  private undo(): State {
    this.redoStack.push({
      lines: [...this.state.lines],
      cursor: { line: this.state.cursor.row, col: this.state.cursor.col },
    });
    this.editor.undo?.();
    this.state = this.readState("normal");
    this.writeCursor(this.state.cursor);
    this.suppressRecord = true;
    return this.state;
  }

  /** Put back the change the last undo took away. */
  private redo(): State {
    const snapshot = this.redoStack.pop();
    if (snapshot === undefined) return this.state;
    const state = this.readState("normal");
    this.redoing = true;
    const restored: State = {
      ...state,
      lines: [...snapshot.lines],
      cursor: {
        row: clamp(
          snapshot.cursor.line,
          0,
          Math.max(0, snapshot.lines.length - 1),
        ),
        col: 0,
      },
    };
    this.writeState(restored);
    this.state = restored;
    this.redoing = false;
    this.suppressRecord = true;
    return restored;
  }

  /** Where an asynchronous put puts its text, and how it gets there. */
  private async put(
    register: string | null,
    after: boolean,
    at: Pos,
  ): Promise<void> {
    const clipboard = await this.options.readClipboard();
    const text =
      clipboard === undefined ? (lastRegister() ?? register) : clipboard;
    if (text === null || text === "") {
      this.options.notify("Nothing to paste", "warning");
      return;
    }
    this.putTextAt(text, after, at);
  }

  /** Put `text` at `at`, replacing the selection when a Visual mode is on. */
  private putTextAt(text: string, after: boolean, at: Pos): void {
    const state = this.state;
    const base = state.mode.startsWith("visual")
      ? { ...state, cursor: at, anchor: state.anchor }
      : { ...state, cursor: at };
    const bounds = selectionBounds(base);
    let next: State;
    if (bounds === null) {
      next = putText(base, text, after);
    } else {
      const removed = selectedRegister(base, bounds);
      const left = leaveVisual(base);
      const cleared = bounds.linewise
        ? deleteRows(left, bounds.start.row, bounds.end.row)
        : deleteChars(left, bounds.start, bounds.end);
      next = putText(cleared, text, false);
      // Vim's Visual `p` leaves the text it replaced in the unnamed register,
      // so a later put can reach it; Visual `P` leaves the register alone.
      if (after) {
        keepRegister(removed);
        next = { ...next, register: removed };
      }
    }
    this.state = next;
    this.writeState(next);
    if (!this.replaying) this.recordChange(next.cursor);
  }

  /** A paste from the transcript lands where this prompt's cursor stands. */
  paste(text: string, after: boolean): void {
    const at = { row: this.state.cursor.row, col: this.state.cursor.col };
    this.putTextAt(text, after, at);
  }

  /** Keep the put's keys the moment it asks for the clipboard. */
  private captureChange(): void {
    if (this.replaying) return;
    this.lastChange = this.pendingRecord;
    this.pendingRecord = [];
  }

  private readonly effects: ActionEffects = {
    close: () => {},
    leave: () => false,
    notify: (text) => this.options.notify(text, "warning"),
    copy: (text) => {
      keepRegister(text);
      this.state = { ...this.state, register: text };
      void this.options.copy(text).catch(() => {
        this.options.notify("Copy failed", "warning");
      });
    },
    paste: (register, after) => {
      this.captureChange();
      const at = { row: this.state.cursor.row, col: this.state.cursor.col };
      void this.put(register, after, at).catch(() => {
        this.options.notify("Paste failed", "warning");
      });
    },
    open: (target) => {
      void this.options.open(target, this.editor.tui).catch(() => {
        this.options.notify("Open failed", "warning");
      });
    },
    fold: () => {},
    foldAll: () => {},
  };
}

/* The prompt's editing table. It shares the reader's state, motions, objects
 * and search; only the edits are new. */
/** Columns one indent step adds. */
const INDENT = "  ";

/** What the prompt's own history needs from the editor it edits. */
interface PromptHooks {
  /** Take the editor back one change. */
  undo(): State;
  /** Put back the change the last undo took away. */
  redo(): State;
  /** Replay the last change at the cursor. */
  repeat(state: State, count: number): State;
  /** Start a Visual-block insert, left of the block or right of it. */
  insertBlock(state: State, left: boolean): State;
  /** Where INSERT last stopped, or null before the first one. */
  lastInsert(): Pos | null;
  /** Go `count` entries older or newer in the change list. */
  changeJump(state: State, step: 1 | -1, count: number): State;
}

/** Put the range on the prompt's register, as a delete or change does. */
function keepRange(state: State, range: OperatorRange): State {
  if ("code" in range) return state;
  const text = range.linewise
    ? `${rowsText(state, range.start.row, range.end.row).replace(FINAL_NEWLINE, "")}\n`
    : rangeText(state.lines, state.breaks, range.start, range.end);
  keepRegister(text);
  return { ...state, register: text };
}

/** The prompt's action runner: editing actions, then everything the reader runs. */
function promptRunner(hooks: PromptHooks): ActionRunner {
  return (state, action, effects, count, styled = []) => {
    const edited = runEdit(state, action, effects, count ?? 1, styled, hooks);
    return edited ?? runAction(state, action, effects, count, styled);
  };
}

/** The prompt's operator: yank, delete or change the range it found. */
function promptOperator(
  state: State,
  effects: ActionEffects,
  action: Action,
  range: OperatorRange | null,
): State {
  if (range === null) {
    effects.notify(action === "yank" ? "Nothing to yank" : "Nothing to change");
    return clearOperator(state);
  }
  if ("code" in range) return runAction(state, "yankCode", effects);
  if (action === "yank") {
    return range.linewise
      ? copyRows(state, effects, range.start.row, range.end.row)
      : copyRange(state, effects, range.start, range.end);
  }
  if (action === "delete" || action === "change") {
    const kept = keepRange(state, range);
    if (action === "delete") {
      return range.linewise
        ? deleteRows(kept, range.start.row, range.end.row)
        : deleteChars(kept, range.start, range.end);
    }
    return range.linewise
      ? changeRows(kept, range.start.row, range.end.row)
      : changeChars(kept, range.start, range.end);
  }
  if (action === "lowerCase" || action === "upperCase") {
    return transformRange(state, range, action === "lowerCase");
  }
  if (action === "reflow" || action === "reflowKeep") {
    return reflowRange(state, range);
  }
  return clearOperator(state);
}

/**
 * Run an editing action the reader has no case for.
 *
 * @returns The next state, or undefined when the action belongs to the reader.
 */
function runEdit(
  state: State,
  action: Action,
  effects: ActionEffects,
  count: number,
  _styled: readonly string[],
  hooks: PromptHooks,
): State | undefined {
  switch (action) {
    case "insertBefore":
      return insertAt(state, state.cursor, "insert");
    case "insertAfter":
      return insertAt(state, afterCursor(state), "insert");
    case "insertLineStart":
      return state.mode === "visual-block"
        ? hooks.insertBlock(state, true)
        : insertAt(state, firstNonBlank(state, state.cursor.row), "insert");
    case "insertLineBeginning":
      return insertAt(state, { row: state.cursor.row, col: 0 }, "insert");
    case "insertLast": {
      const last = hooks.lastInsert();
      if (last === null) return insertAt(state, state.cursor, "insert");
      const row = clamp(last.row, 0, lastRow(state));
      return insertAt(
        state,
        { row, col: clamp(last.col, 0, lineLength(state, row)) },
        "insert",
      );
    }
    case "insertLineEnd":
      return state.mode === "visual-block"
        ? hooks.insertBlock(state, false)
        : insertAt(
            state,
            { row: state.cursor.row, col: lineLength(state, state.cursor.row) },
            "insert",
          );
    case "openBelow":
      if (isVisual(state)) return runAction(state, "swapEnds", effects);
      return openLine(state, state.cursor.row + 1);
    case "openAbove":
      if (isVisual(state)) return runAction(state, "swapSides", effects);
      return openLine(state, state.cursor.row);
    case "replaceMode":
      return { ...state, mode: "replace", cursor: state.cursor };
    case "delete":
      return isVisual(state) ? deleteSelection(state) : clearOperator(state);
    case "change":
      return isVisual(state) ? changeSelection(state) : clearOperator(state);
    case "deleteChar":
      return isVisual(state)
        ? deleteSelection(state)
        : deleteChars(state, state.cursor, targetAfter(state, count - 1));
    case "deleteCharBackward": {
      let at = state.cursor;
      for (let step = 0; step < Math.max(1, count); step++) {
        if (at.col === 0) break;
        at = previousPos(state, at) ?? at;
      }
      return at.col === state.cursor.col && at.row === state.cursor.row
        ? state
        : deleteChars(state, at, state.cursor);
    }
    case "substitute":
      return isVisual(state)
        ? changeSelection(state)
        : changeChars(state, state.cursor, targetAfter(state, count - 1));
    case "substituteLine":
      return changeRows(
        state,
        state.cursor.row,
        state.cursor.row + Math.max(1, count) - 1,
      );
    case "changeToEnd":
      return changeChars(state, state.cursor, {
        row: state.cursor.row,
        col: lineLength(state, state.cursor.row),
      });
    case "deleteToEnd":
      return deleteChars(state, state.cursor, {
        row: state.cursor.row,
        col: lineLength(state, state.cursor.row),
      });
    case "replaceChar":
      return { ...state, replaceWaiting: Math.max(1, count) };
    case "toggleCase":
      return isVisual(state)
        ? toggleSelection(state)
        : toggleChar(state, count);
    case "join":
      return isVisual(state) ? joinSelection(state) : joinLines(state, count);
    case "indentLine":
      return isVisual(state)
        ? indentSelection(state, 1)
        : indentRange(state, state.cursor.row, state.cursor.row + count - 1, 1);
    case "outdentLine":
      return isVisual(state)
        ? indentSelection(state, -1)
        : indentRange(
            state,
            state.cursor.row,
            state.cursor.row + count - 1,
            -1,
          );
    case "lowerCase":
      return isVisual(state)
        ? caseSelection(state, true)
        : startCaseOperator(state, "lowerCase", count);
    case "upperCase":
      return isVisual(state)
        ? caseSelection(state, false)
        : startCaseOperator(state, "upperCase", count);
    case "reflow":
    case "reflowKeep":
      return isVisual(state)
        ? reflowSelection(state, effects)
        : startReflowOperator(state, action, count);
    case "undo":
      return isVisual(state) ? caseSelection(state, true) : hooks.undo();
    case "redo":
      return hooks.redo();
    case "repeatChange":
      return hooks.repeat(state, Math.max(1, count));
    case "changeOlder":
      return hooks.changeJump(state, -1, Math.max(1, count));
    case "changeNewer":
      return hooks.changeJump(state, 1, Math.max(1, count));
    case "cancel":
      return isVisual(state)
        ? leaveVisual(state)
        : { ...state, pending: [], count: null };
    default:
      return undefined;
  }
}

const isVisual = (state: State): boolean =>
  state.mode === "visual" ||
  state.mode === "visual-line" ||
  state.mode === "visual-block";

const lineLength = (state: State, row: number): number =>
  state.lines[row]?.length ?? 0;

/** The position after the cursor's character, or the line end. */
function afterCursor(state: State): Pos {
  const length = lineLength(state, state.cursor.row);
  return {
    row: state.cursor.row,
    col: Math.min(state.cursor.col + 1, length),
  };
}

/** The character `steps` to the right of the cursor, stopping at the line end. */
function targetAfter(state: State, steps: number): Pos {
  const length = lineLength(state, state.cursor.row);
  return {
    row: state.cursor.row,
    col: Math.min(
      state.cursor.col + Math.max(0, steps),
      Math.max(0, length - 1),
    ),
  };
}

/** The character before `pos`, crossing a line break into the row above. */
function previousPos(state: State, pos: Pos): Pos | null {
  if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
  if (pos.row === 0) return null;
  const row = pos.row - 1;
  return { row, col: Math.max(0, lineLength(state, row) - 1) };
}

/** Put the prompt in a mode that types at `at`, after writing any lines it changed. */
function insertAt(state: State, at: Pos, mode: "insert" | "replace"): State {
  return { ...state, mode, cursor: at, wantCol: null };
}

/** Open a new empty row at `row` and type on it. */
function openLine(state: State, row: number): State {
  const at = insertAt(state, { row, col: 0 }, "insert");
  const lines = [...state.lines];
  lines.splice(row, 0, "");
  return { ...at, lines, cursor: { row, col: 0 } };
}

/** Remove `start` through `end` as characters, keeping the rows around them. */
function deleteChars(state: State, start: Pos, end: Pos): State {
  const [from, to] = ordered(start, end);
  const lines = [...state.lines];
  const startLine = lines[from.row] ?? "";
  const endLine = lines[to.row] ?? "";
  if (from.row === to.row) {
    lines[from.row] = startLine.slice(0, from.col) + endLine.slice(to.col + 1);
  } else {
    lines.splice(
      from.row,
      to.row - from.row + 1,
      startLine.slice(0, from.col) + endLine.slice(to.col + 1),
    );
  }
  return place(state, lines, from, false);
}

/** Delete the characters and start typing where they were. */
function changeChars(state: State, start: Pos, end: Pos): State {
  const [from] = ordered(start, end);
  const state2 = deleteChars(state, start, end);
  return { ...state2, mode: "insert", cursor: from, wantCol: null };
}

/** Remove whole rows, leaving one empty row when every row goes. */
function deleteRows(state: State, start: number, end: number): State {
  const [from, to] = orderedRows(state, start, end);
  const lines = [...state.lines];
  lines.splice(from, to - from + 1);
  if (lines.length === 0) lines.push("");
  const row = clamp(from, 0, lines.length - 1);
  return place(state, lines, firstNonBlank({ ...state, lines }, row), false);
}

/** Clear whole rows into one empty row and start typing on it. */
function changeRows(state: State, start: number, end: number): State {
  const [from, to] = orderedRows(state, start, end);
  const lines = [...state.lines];
  lines.splice(from, to - from + 1, "");
  return {
    ...state,
    lines,
    mode: "insert",
    cursor: { row: from, col: 0 },
    wantCol: null,
  };
}

/** Delete the current selection; blockwise selections lose their rectangle. */
function deleteSelection(state: State): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  const left = leaveVisual(state);
  if (bounds.linewise)
    return deleteRows(left, bounds.start.row, bounds.end.row);
  return deleteChars(left, bounds.start, bounds.end);
}

/** Delete the selection and start typing where it was. */
function changeSelection(state: State): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  const left = leaveVisual(state);
  if (bounds.linewise)
    return changeRows(left, bounds.start.row, bounds.end.row);
  return changeChars(left, bounds.start, bounds.end);
}

/** Toggle the character under the cursor and step right, as `~` does. */
function toggleChar(state: State, count: number): State {
  const lines = [...state.lines];
  let { row, col } = state.cursor;
  for (let step = 0; step < Math.max(1, count); step++) {
    const line = lines[row] ?? "";
    if (col >= line.length) break;
    lines[row] = line.slice(0, col) + toggle(line[col]) + line.slice(col + 1);
    if (col + 1 < line.length) col += 1;
  }
  return place(state, lines, { row, col }, false);
}

const toggle = (char: string): string => {
  const upper = char.toUpperCase();
  return char === upper ? char.toLowerCase() : upper;
};

/** Toggle every character of the selection. */
function toggleSelection(state: State): State {
  return caseSelection(state, null);
}

/** Lowercase, uppercase or toggle the selection. */
function caseSelection(state: State, lower: boolean | null): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  const lines = transformLines(state.lines, bounds, (text) =>
    text
      .split("")
      .map((char) =>
        lower === null
          ? toggle(char)
          : lower
            ? char.toLowerCase()
            : char.toUpperCase(),
      )
      .join(""),
  );
  return place(leaveVisual(state), lines, bounds.start, false);
}

/** Start a case operator when `gu` or `gU` is typed outside a selection. */
function startCaseOperator(
  state: State,
  action: "lowerCase" | "upperCase",
  count: number,
): State {
  return {
    ...state,
    operator: {
      count,
      key: "g",
      action,
      object: null,
    },
    count: null,
    pending: [],
  };
}

/** Apply a case change over an operator's range. */
function transformRange(
  state: State,
  range: OperatorRange,
  lower: boolean,
): State {
  if ("code" in range) return clearOperator(state);
  if (range.linewise) {
    const bounds: Bounds = {
      start: { row: range.start.row, col: 0 },
      end: {
        row: range.end.row,
        col: Math.max(0, lineLength(state, range.end.row) - 1),
      },
      linewise: true,
      block: false,
      toLineEnd: false,
    };
    return place(
      clearOperator(state),
      transformLines(state.lines, bounds, (text) =>
        lower ? text.toLowerCase() : text.toUpperCase(),
      ),
      range.start,
      false,
    );
  }
  const bounds: Bounds = {
    start: range.start,
    end: range.end,
    linewise: false,
    block: false,
    toLineEnd: false,
  };
  return place(
    clearOperator(state),
    transformLines(state.lines, bounds, (text) =>
      lower ? text.toLowerCase() : text.toUpperCase(),
    ),
    range.start,
    false,
  );
}

/** Transform the selected cells of each row. */
function transformLines(
  lines: readonly string[],
  bounds: Bounds,
  transform: (text: string) => string,
): string[] {
  const out = [...lines];
  for (let row = bounds.start.row; row <= bounds.end.row; row++) {
    const line = out[row] ?? "";
    const start = row === bounds.start.row ? bounds.start.col : 0;
    const end =
      row === bounds.end.row
        ? Math.min(line.length, bounds.end.col + 1)
        : line.length;
    out[row] =
      line.slice(0, start) +
      transform(line.slice(start, end)) +
      line.slice(end);
  }
  return out;
}

/** `J`: join the cursor's row and the next, with one space where vim puts one. */
function joinLines(state: State, count: number): State {
  let at = state;
  for (let step = 0; step < Math.max(1, count); step++) {
    if (at.cursor.row >= lastRow(at)) break;
    at = joinTwo(at, at.cursor.row);
  }
  return at;
}

/** `J` in a selection: join every selected row. */
function joinSelection(state: State): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  let at = leaveVisual(state);
  for (let row = bounds.start.row; row < bounds.end.row; row++) {
    at = joinTwo(at, bounds.start.row);
  }
  return at;
}

/** Join `row` with the row below it. */
function joinTwo(state: State, row: number): State {
  const lines = [...state.lines];
  const first = lines[row] ?? "";
  const next = lines[row + 1] ?? "";
  const joined =
    first === "" || /\s$/.test(first)
      ? first + next.trimStart()
      : `${first} ${next.trimStart()}`;
  lines.splice(row, 2, joined);
  const col =
    first.trimEnd().length === first.length && first !== ""
      ? first.length
      : first.length;
  return place(
    state,
    lines,
    { row, col: clamp(col, 0, Math.max(0, joined.length - 1)) },
    false,
  );
}

/** `>>` and `<<`: add or remove one indent step on each row. */
function indentRange(
  state: State,
  start: number,
  end: number,
  direction: 1 | -1,
): State {
  const [from, to] = orderedRows(state, start, end);
  const lines = [...state.lines];
  for (let row = from; row <= to; row++) {
    lines[row] = indentLine(lines[row] ?? "", direction);
  }
  return place(state, lines, state.cursor, false);
}

/** Indent or outdent every selected row. */
function indentSelection(state: State, direction: 1 | -1): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  const left = leaveVisual(state);
  return indentRange(left, bounds.start.row, bounds.end.row, direction);
}

function indentLine(line: string, direction: 1 | -1): string {
  if (direction > 0) return INDENT + line;
  const removed = line.startsWith(INDENT)
    ? INDENT.length
    : line.startsWith(" ")
      ? 1
      : 0;
  return line.slice(removed);
}

/** Start `gq` or `gw` when no selection is active; the next key names its range. */
function startReflowOperator(
  state: State,
  action: "reflow" | "reflowKeep",
  count: number,
): State {
  return {
    ...state,
    operator: { count, key: "g", action, object: null },
    count: null,
    pending: [],
  };
}

/** Reflow the rows a Visual selection touches and leave the selection. */
function reflowSelection(state: State, effects: ActionEffects): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  return reflowRows(
    leaveVisual(state),
    bounds.start.row,
    bounds.end.row,
    effects,
  );
}

/** Reflow the rows an operator range touches. */
function reflowRange(state: State, range: OperatorRange): State {
  if ("code" in range) return clearOperator(state);
  const low = Math.min(range.start.row, range.end.row);
  const high = Math.max(range.start.row, range.end.row);
  return reflowRows(clearOperator(state), low, high, undefined);
}

/** Prose width `gq` and `gw` wrap to, in display columns. */
const REFLOW_WIDTH = 79;

/**
 * Wrap the non-blank paragraphs in rows `start` through `end`; a row that
 * holds a pasted block is left alone, as its marker is one unit.
 */
function reflowRows(
  state: State,
  start: number,
  end: number,
  effects: ActionEffects | undefined,
): State {
  const [from, to] = orderedRows(state, start, end);
  const lines = [...state.lines];
  if (lines.slice(from, to + 1).some((line) => /\[paste #\d+/.test(line))) {
    effects?.notify("Cannot reflow a pasted block");
    return state;
  }
  const wrapped: string[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length === 0) return;
    wrapped.push(...wrapProse(paragraph, REFLOW_WIDTH));
    paragraph = [];
  };
  for (let row = from; row <= to; row++) {
    const line = lines[row] ?? "";
    if (line.trim() === "") {
      flush();
      wrapped.push(line);
    } else {
      paragraph.push(line);
    }
  }
  flush();
  lines.splice(from, to - from + 1, ...wrapped);
  return place(state, lines, { row: from, col: 0 }, false);
}

/** Wrap a run of prose lines at `width`, keeping the first line's indent. */
function wrapProse(paragraph: readonly string[], width: number): string[] {
  const indent = /^\s*/.exec(paragraph[0] ?? "")?.[0] ?? "";
  const words = paragraph.join(" ").trim().split(/\s+/);
  const out: string[] = [];
  let line = indent;
  for (const word of words) {
    const candidate = line === indent ? indent + word : `${line} ${word}`;
    if (candidate.length <= width || line === indent) {
      line = candidate;
    } else {
      out.push(line);
      line = indent + word;
    }
  }
  out.push(line);
  return out;
}

/** Replace every character of a Visual selection with `char`. */
function replaceSelectedChars(state: State, char: string): State {
  const bounds = selectionBounds(state);
  if (bounds === null) return leaveVisual(state);
  const lines = transformLines(state.lines, bounds, (text) =>
    Array.from(text, () => char).join(""),
  );
  return place(leaveVisual(state), lines, bounds.start, false);
}

/** Put text from `p` or `P` at the cursor, linewise when it ends with a newline. */
function putText(state: State, text: string, after: boolean): State {
  const rows = FINAL_NEWLINE.test(text);
  const body = text.replace(FINAL_NEWLINE, "");
  if (rows) return putRows(state, body, after);
  return putChars(state, body, after);
}

function putRows(state: State, body: string, after: boolean): State {
  const lines = [...state.lines];
  const row = state.cursor.row + (after ? 1 : 0);
  const added = body.split("\n");
  lines.splice(row, 0, ...added);
  return place(state, lines, { row, col: 0 }, false);
}

function putChars(state: State, body: string, after: boolean): State {
  const line = state.lines[state.cursor.row] ?? "";
  const at = Math.min(
    line.length,
    after ? state.cursor.col + 1 : state.cursor.col,
  );
  const inserted = body.split("\n");
  const lines = [...state.lines];
  if (inserted.length === 1) {
    const next = line.slice(0, at) + body + line.slice(at);
    lines[state.cursor.row] = next;
    const col = Math.min(next.length - 1, at + body.length - 1);
    return place(state, lines, { row: state.cursor.row, col }, false);
  }
  const first = line.slice(0, at) + inserted[0];
  const last = inserted[inserted.length - 1] + line.slice(at);
  const added = [...inserted];
  added[0] = first;
  added[added.length - 1] = last;
  lines.splice(state.cursor.row, 1, ...added);
  const row = state.cursor.row + added.length - 1;
  return place(state, lines, { row, col: Math.max(0, last.length - 1) }, false);
}

/** Replace the buffer, put the cursor on `at`, and keep it a character position. */
function place(
  state: State,
  lines: readonly string[],
  at: Pos,
  allowPastEnd: boolean,
): State {
  const nextLines = lines.length === 0 ? [""] : [...lines];
  const row = clamp(at.row, 0, nextLines.length - 1);
  const length = nextLines[row]?.length ?? 0;
  const col = allowPastEnd
    ? clamp(at.col, 0, length)
    : clampCol({ lines: nextLines }, row, at.col);
  return {
    ...state,
    lines: nextLines,
    cursor: { row, col },
    wantCol: null,
    mode: state.mode === "search" ? "normal" : state.mode,
  };
}

/** Order two positions top-left first. */
function ordered(a: Pos, b: Pos): [Pos, Pos] {
  return comparePos(a, b) <= 0 ? [a, b] : [b, a];
}

/** Order two row numbers. */
function orderedRows(state: State, a: number, b: number): [number, number] {
  const low = clamp(Math.min(a, b), 0, lastRow(state));
  const high = clamp(Math.max(a, b), 0, lastRow(state));
  return [low, high];
}

/** Put the text typed on a block's first row on every other row it covers. */
function applyBlockInsert(
  state: State,
  block: {
    readonly targets: ReadonlyArray<{
      readonly row: number;
      readonly col: number;
    }>;
    readonly original: readonly string[];
  },
): State {
  const first = block.targets[0];
  const before = block.original[first.row] ?? "";
  const after = state.lines[first.row] ?? "";
  const prefix = before.slice(0, first.col);
  const suffix = before.slice(first.col);
  if (!after.startsWith(prefix) || !after.endsWith(suffix)) return state;
  const inserted = after.slice(first.col, after.length - suffix.length);
  if (inserted === "") return state;
  const lines = [...state.lines];
  for (const target of block.targets.slice(1)) {
    const line = lines[target.row] ?? "";
    const at = Math.min(target.col, line.length);
    lines[target.row] = line.slice(0, at) + inserted + line.slice(at);
  }
  return { ...state, lines };
}

/** The text a Visual operation replaced, in a register's linewise shape. */
function selectedRegister(state: State, bounds: Bounds): string {
  if (bounds.linewise) {
    return `${rowsText(state, bounds.start.row, bounds.end.row).replace(FINAL_NEWLINE, "")}\n`;
  }
  return rangeText(state.lines, state.breaks, bounds.start, bounds.end);
}

/** The vim status of a decorated editor, or undefined when it is not one. */
function vimStatus(
  editor: object,
): { mode: string; pending: string } | undefined {
  const capability = (
    editor as {
      [VIM_EDITOR]?: { status?(): { mode: string; pending: string } };
    }
  )[VIM_EDITOR];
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
 * Put the system clipboard into the prompt where vim's `p` or `P` would, and
 * leave the prompt in the mode it had while the reader had the keyboard.
 *
 * @param text - The clipboard's text, whose final newline marks whole rows.
 * @param after - True for `p`, which puts below the rows or after the character.
 */
export function pasteIntoPrompt(text: string, after: boolean): void {
  promptEditor?.paste(text, after);
}

/**
 * Wrap the prompt editor so one key enters the reader from vim's NORMAL mode.
 *
 * The wrapper edits the instance the current factory builds, so it sees keys
 * before Pi's editor does and forwards everything it does not take. Overlays
 * never reach it: Pi gives them the keyboard while the prompt editor waits.
 *
 * @param ui - Pi's editor slot.
 * @param key - Key id that enters the reader.
 * @param enter - Opens the reader.
 * @param options - The prompt's keymap and the host it reaches.
 */
export function installPromptEntry(
  ui: EditorUi,
  key: string | null,
  enter: () => void,
  options: PromptOptions = {},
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
    if (
      editor.state === undefined ||
      typeof editor.setCursorCol !== "function"
    ) {
      // Without Pi's editor internals there is no NORMAL mode to keep; the
      // prompt keeps its plain editing and only loses the reader's cursor.
      promptEditor = undefined;
      return hideCursor(editor);
    }
    const handle = editor.handleInput.bind(editor);
    const session = new PromptSession(editor, options, handle);
    promptEditor = session;
    Object.defineProperty(editor, VIM_EDITOR, {
      value: { version: 1, status: () => session.status() },
    });
    editor.handleInput = (data: string): void => {
      if (key !== null && session.entersReader(data, key)) {
        enter();
        return;
      }
      session.handleInput(data);
    };
    return hideCursor(editor, handle);
  };
  Object.defineProperty(factory, OURS, { value: true });
  setEditorComponent.call(ui, factory);
}

/** Hide the prompt's cursor while the reader is open, keeping the key handler. */
function hideCursor(
  editor: EditorLike,
  _handle?: (data: string) => void,
): EditorLike {
  const render = editor.render?.bind(editor);
  if (render === undefined) return editor;
  // While surfing, the marker that positions the hardware cursor and the fake
  // cursor cell both go: the reader shows the only cursor.
  editor.render = (width: number): string[] => {
    const lines = render(width);
    return surfing ? lines.map((line) => line.replace(PI_MARKER, "")) : lines;
  };
  return editor;
}
