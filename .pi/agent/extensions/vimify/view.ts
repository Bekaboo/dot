/**
 * The frame: the pi-tui component over the chat, feeding keys to the dispatcher
 * and painting the rows the reader shows.
 *
 * It owns the reader's `State` and its per-frame caches, and hands everything
 * that reaches outside -- the clipboard, an editor, Pi itself -- to `ReaderDeps`.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type {
  Component,
  KeybindingsManager,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { runAction } from "./actions.ts";
import { handleKey } from "./dispatch.ts";
import type { Action, Keymap, ModeOf } from "./keys.ts";
import { transcriptKeymap } from "./keys.ts";
import type { ReaderRecord } from "./marks.ts";
import { markPos, marksOf, recordChanged, recordOf } from "./marks.ts";
import { lastRegister, type Register, registerOf } from "./register.ts";
import type {
  ChatLike,
  ChatTranscript,
  FoldState,
  PaintStyle,
  TranscriptSnapshot,
} from "./rows.ts";
import {
  DEFAULT_STYLE,
  paintRows,
  readChatSnapshot,
  searchBox,
  visibleSlice,
  withCursorMarker,
} from "./rows.ts";
import type { SearchPrompt } from "./search.ts";
import {
  compileSearch,
  findPosIndex,
  searchPositions,
  typeSearchText,
} from "./search.ts";
import type {
  ActionEffects,
  Click,
  FoldAllMode,
  FoldMode,
  Leave,
  OpenTarget,
  PromptEntry,
  State,
} from "./state.ts";
import {
  clampCol,
  clickAt,
  createState,
  lastRow,
  maxTop,
  move,
  scrollBy,
  scrollMargin,
  setHeight,
  setLines,
} from "./state.ts";
import type { Bounds, Pos } from "./text.ts";
import { clamp } from "./text.ts";

interface ReaderDeps {
  /** Rows and columns of the region the overlay covers. */
  rows(): number;
  columns(): number;
  /** Runs at the start of every frame: the entry re-measures the chat region there. */
  beforeRender?(): void;
  /** Pi's chat container, or undefined when its layout is unknown. */
  chat(): ChatLike | undefined;
  /** Pi's `showHardwareCursor`: the terminal draws the cursor, not a painted cell. */
  showHardwareCursor(): boolean;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  scrolloff: number;
  /**
   * Scroll the chat's own view to the reader's viewport. The reader paints the
   * transcript itself, so without this the chat -- and anything reading its
   * scroll view, such as the footer's ruler -- would report where it was before
   * the reader opened.
   */
  sync(top: number, following: boolean): void;
  /** Where the chat is scrolled to now, and whether it follows its end. */
  position(): { readonly top: number; readonly following: boolean };
  /** Where the cursor was when the reader last closed, if it was opened before. */
  lastCursor(): Pos | undefined;
  /** The mark `/marks` chose, to open on; undefined opens where the reader left. */
  startMark?: string;
  /**
   * The transcript cell a click on the chat opened the reader from, in the
   * overlay's own cells; undefined opens where the reader left.
   */
  startClick?: Click;
  /**
   * Offer a click to the chat's own components, whose tool output and thinking
   * blocks fold on a left click as they do without the reader; whatever took
   * it is done with the click.
   *
   * @param event - The click as the screen reported it, in the terminal's cells.
   * @returns Pi's result, or undefined when nothing under the click wanted it.
   */
  offerClick?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  /** Marks and jumps from the session, which `/marks` and `ctrl+o` carry on with. */
  readonly record?: ReaderRecord;
  /**
   * Keep the marks and the jump list in the session.
   * The next `session_start` or `session_tree` reads them back, so they
   * outlive a reload and follow the branch the reader was on.
   */
  keep?(record: ReaderRecord): void;
  /** Columns Pi pads every transcript row with. */
  pad: number;
  /** Whether an uppercase character in the query makes a search case-sensitive. */
  smartcase: boolean;
  /** Keys the transcript dispatches, by mode. */
  keys: Readonly<Record<ModeOf<"transcript">, Keymap>>;
  normalize(data: string): string[];
  copy(text: string): Promise<void>;
  open(target: OpenTarget): Promise<void>;
  /** Fold the chat block the cursor is on, or null when it folds nothing. */
  fold(block: unknown, mode: FoldMode): FoldState | null;
  /**
   * Fold every block of the kind `cursor` folds, or null when it folds nothing.
   * `blocks` holds one block per transcript row, in document order.
   */
  foldAll(
    blocks: readonly unknown[],
    cursor: unknown,
    mode: FoldAllMode,
  ): FoldState | null;
  notify(text: string, level: "info" | "warning" | "error"): void;
  requestRender(): void;
  /** Leave the reader, leaving the prompt in `entry`. */
  close(entry: PromptEntry, cursor: Pos): void;
  /** Abort the running response and its tools, as Pi's `app.interrupt`. */
  interrupt(): void;
  /** Leave the reader and put `register` in the prompt, as `p` or `P` would. */
  paste(register: Register, after: boolean, count: number, cursor: Pos): void;
  /**
   * The system clipboard's text, whole rows marked with a final newline; null
   * when it holds none, and undefined where there is no clipboard to read, as
   * on a headless or remote host. `p` then puts the reader's own last yank,
   * which the `paste` effect carries.
   */
  readClipboard(): Promise<string | null | undefined>;
  /**
   * `ZZ`, `ZQ` and `ZR`: record what Pi should do once the reader has closed.
   * False when a running response blocks it and the request is not forced.
   */
  leave(request: Leave): boolean;
  style?: PaintStyle;
}

/** One open of the reader: Pi's overlay slot, the TUI it draws on, and its end. */
export interface OverlayMount {
  readonly ctx: ExtensionContext;
  readonly tui: TUI;
  readonly theme: Theme;
  /** Pi's keybindings, which the search prompt edits by. */
  readonly keybindings: KeybindingsManager;
  /** Pi's overlay options, shrunk to the chat region in place every frame. */
  readonly options: Record<string, unknown>;
  /** Unsubscribers to run when the reader closes. */
  readonly stops: Array<() => void>;
  readonly done: (result: undefined) => void;
  /** Where to open, when `/marks` chose a mark; undefined opens where the reader left. */
  readonly startMark?: string;
  /** The screen cell a click on the chat opened the reader from, if one did. */
  readonly startClick?: Click;
}

/** The overlay component: the reader state, the chat it reads and the effects it runs. */
export class ReaderView implements Component {
  focused = false;

  /** A capturing overlay above the reader owns the cursor until it closes. */
  cursorMode(): State["mode"] | undefined {
    return this.focused ? this.state.mode : undefined;
  }

  /** Wheel events come here instead of scrolling the chat underneath. */
  readonly capturesViewportInput = true;
  private state: State;
  /** Last read transcript snapshot, reused across unchanged frames. */
  private snapshot: TranscriptSnapshot | null = null;
  /** Cached match positions for the live search box's `index/count` label. */
  private searchHits: {
    readonly lines: readonly string[];
    readonly breaks: readonly string[];
    readonly query: string;
    readonly scope: Bounds | null;
    readonly positions: readonly Pos[];
  } | null = null;
  /** The block each transcript row belongs to, from the last read. */
  private block: readonly unknown[] = [];
  /** The chat's own rendering per transcript row, from the last read. */
  private styled: readonly string[] = [];
  /** The viewport last handed to the chat's scroll view. */
  private synced: { readonly top: number; readonly following: boolean } | null =
    null;
  /** Where in its block the cursor sits, to put it back after the next read. */
  private keep: {
    readonly block: unknown;
    readonly offset: number;
    readonly col: number;
  } | null = null;
  /** The last clipboard write, awaited before a put reads it back. */
  private clipboardWrite: Promise<void> = Promise.resolve();
  private readonly deps: ReaderDeps;
  private readonly style: PaintStyle;

  constructor(deps: ReaderDeps) {
    this.deps = deps;
    this.style = deps.style ?? DEFAULT_STYLE;
    this.state = this.read(deps.columns(), this.height(), undefined);
    this.sync();
  }

  /**
   * What the actions ask of the host: the overlay, the clipboard, opens, folds
   * and Pi's own lifecycle. The view is the only layer that can do any of it.
   */
  private readonly effects: ActionEffects = {
    close: (entry, cursor) => this.deps.close(entry, cursor),
    interrupt: () => this.deps.interrupt(),
    leave: (request) => this.deps.leave(request),
    notify: (text) => this.deps.notify(text, "warning"),
    copy: (text) => {
      this.clipboardWrite = this.clipboardWrite
        .then(() => this.deps.copy(text))
        .catch((error: unknown) => this.fail("Copy failed", error));
    },
    paste: (register, after, count) =>
      void this.put(register, after, count).catch((error: unknown) =>
        this.fail("Paste failed", error),
      ),
    open: (target) =>
      void this.deps
        .open(target)
        .catch((error: unknown) => this.fail("Open failed", error)),
    fold: (mode) => this.fold(mode),
    foldAll: (mode) => this.foldAll(mode),
  };

  handleInput(data: string): void {
    const tokens = this.deps.normalize(data);
    for (const token of tokens) {
      this.dispatch(
        handleKey(
          this.state,
          this.effects,
          token,
          transcriptKeymap(this.deps.keys, this.state.mode),
          this.styled,
        ),
      );
    }
    // A chunk that names no key is still text: an IME commit or a paste
    // arrives whole, and only the search prompt types it.
    if (tokens.length === 0 && this.state.mode === "search") {
      this.dispatch(typeSearchText(this.state, data));
    }
    this.deps.requestRender();
  }

  /**
   * Run one action, as if its key had been pressed.
   *
   * @param action - Action id from the keymap.
   * @param count - Digits a key would have carried, as in `5j`; undefined when none.
   */
  perform(action: Action, count?: number): void {
    this.dispatch(
      runAction(
        { ...this.state, count: null },
        action,
        this.effects,
        count,
        this.styled,
      ),
    );
    this.deps.requestRender();
  }

  /**
   * Where the reader's cursor stands, which a click that leaves it keeps as the
   * place the next opening returns to.
   */
  cursor(): Pos {
    return this.state.cursor;
  }

  private dispatch(next: State): void {
    const previous = this.state;
    this.state = next;
    this.sync();
    if (recordChanged(previous, this.state)) {
      this.deps.keep?.(recordOf(this.state));
    }
  }

  /** Tell the chat where the reader is, once per actual move. */
  private sync(): void {
    const top = this.state.top;
    const following = this.state.following;
    if (this.synced?.top === top && this.synced.following === following) return;
    this.synced = { top, following };
    this.deps.sync(top, following);
  }

  /** The wheel scrolls; a left click folds the block under it or moves the cursor. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      this.state = scrollBy(this.state, event.wheelDelta ?? 0);
    } else if (event.type === "click" && event.button === "left") {
      // A block under the click keeps the meaning it has without the reader;
      // a cell nothing takes holds the cursor, as a click in the reader does.
      if (this.deps.offerClick?.(event) === undefined) {
        this.state = clickAt(
          this.state,
          { x: event.x, y: event.y },
          this.styled,
        );
      } else {
        // The block changed the rows: keep the cursor in the one it was in.
        this.keepIn(this.block[this.state.cursor.row], this.state.cursor.row);
      }
    } else {
      return undefined;
    }
    this.sync();
    this.deps.requestRender();
    return { handled: true };
  }

  render(width: number): string[] {
    // Pi's region moves with the terminal and with its own layout, so it is
    // re-measured before the frame reads the chat it frames.
    this.deps.beforeRender?.();
    this.state = this.read(width, this.height(), this.state);
    const slice = visibleSlice(this.state);
    for (const row of slice.rows) row.styled = this.styled[row.row];
    // The terminal cursor goes to the frame's lowest marked row, so while the
    // search box is up the marker belongs to the query, not to the transcript.
    const prompt = this.state.prompt;
    const cursorStyle = this.deps.showHardwareCursor()
      ? withCursorMarker(this.style)
      : this.style;
    const rows = paintRows(
      slice,
      width,
      this.state.height,
      prompt === null ? cursorStyle : this.style,
    );
    this.sync();
    if (prompt === null) {
      this.searchHits = null;
      return rows;
    }
    const line = `${this.state.searchForward ? "/" : "?"}${prompt.input}`;
    return searchBox(
      rows,
      width,
      line,
      1 + prompt.cursor,
      cursorStyle,
      this.result(prompt),
    );
  }

  invalidate(): void {}

  /** What the query typed so far matches, for the faint count in the box. */
  private result(prompt: SearchPrompt): string {
    const query = prompt.input;
    if (query === "") return "";
    const positions = this.liveMatches(query);
    if (positions.length === 0) return "No matches";
    const index = findPosIndex(positions, this.state.cursor);
    return index < 0 ? "" : `${index + 1}/${positions.length}`;
  }

  /** Match start positions for the live search prompt, cached per `(lines, breaks, query, scope)`. */
  private liveMatches(query: string): readonly Pos[] {
    const scope = this.state.searchScope;
    if (
      this.searchHits !== null &&
      this.searchHits.lines === this.state.lines &&
      this.searchHits.breaks === this.state.breaks &&
      this.searchHits.query === query &&
      this.searchHits.scope === scope
    ) {
      return this.searchHits.positions;
    }
    const positions = searchPositions(
      this.state.lines,
      this.state.breaks,
      compileSearch(query, this.state.smartcase),
      false,
      scope,
    );
    this.searchHits = {
      lines: this.state.lines,
      breaks: this.state.breaks,
      query,
      scope,
      positions,
    };
    return positions;
  }

  private height(): number {
    return Math.max(1, this.deps.rows());
  }

  /**
   * Re-read the chat and fold it into the reader state.
   *
   * @param width - Width the chat renders at.
   * @param height - Rows the reader may use.
   * @param current - State to carry over; undefined builds the first one.
   */
  private read(
    width: number,
    height: number,
    current: State | undefined,
  ): State {
    const chat = this.deps.chat();
    const snapshot =
      chat === undefined
        ? null
        : readChatSnapshot(chat, width, this.deps.pad, this.snapshot);
    if (current !== undefined) {
      const reused =
        snapshot !== null && snapshot === this.snapshot && this.keep === null;
      // Pi's TUI drops its layout while it restarts, as it does around an
      // external editor: its chat is unknown until it draws again. Keep the
      // transcript already read, and the snapshot behind it for the next read,
      // rather than replacing both with the placeholder.
      const lost = snapshot === null && this.snapshot !== null;
      if (reused || lost)
        return current.height === height ? current : setHeight(current, height);
    }
    this.snapshot = snapshot;
    const transcript = snapshot?.transcript ?? null;
    this.block = transcript?.block ?? [];
    this.styled = transcript?.styled ?? [];
    const lines = transcript?.lines ?? [
      "(Pi's chat layout is unknown to vimify)",
    ];
    let next = current
      ? setLines(
          current,
          lines,
          transcript?.meta ?? [],
          transcript?.user ?? [],
          transcript?.anchors ?? [],
          transcript?.part ?? [],
          transcript?.breaks ?? [],
        )
      : this.open(lines, transcript, height);
    // A toggled block keeps the cursor where it was in that block, as far as the
    // block still reaches: folding a row under the cursor does not move it.
    if (this.keep !== null) {
      const { block, offset, col } = this.keep;
      this.keep = null;
      const start = this.block.indexOf(block);
      if (start >= 0) {
        const row = start + Math.min(offset, this.blockLength(start) - 1);
        next = move(next, { row, col: clampCol(next, row, col) });
      }
    }
    return setHeight(next, height);
  }

  /**
   * The reader's first state. It opens where the chat is scrolled to, so opening
   * the reader neither moves the transcript nor loses the place it was read at,
   * and follows the end only when the chat itself was following.
   */
  private open(
    lines: readonly string[],
    transcript: ChatTranscript | null,
    height: number,
  ): State {
    const at = this.deps.position();
    const state = createState(lines, {
      breaks: transcript?.breaks,
      lineMeta: transcript?.meta,
      userMessages: transcript?.user,
      lineAnchors: transcript?.anchors,
      lineParts: transcript?.part,
      height,
      scrolloff: this.deps.scrolloff,
      pad: this.deps.pad,
      smartcase: this.deps.smartcase,
      follow: at.following,
      marks: marksOf(this.deps.record),
      jumps: this.deps.record?.jumps,
      jumpIndex: this.deps.record?.jumpIndex,
    });
    const click = this.deps.startClick;
    if (click !== undefined) {
      // A click on the transcript opened the reader: the cursor goes where it
      // landed, in the rows the chat is showing.
      return clickAt(
        { ...state, top: clamp(at.top, 0, maxTop(state)) },
        click,
        this.styled,
      );
    }
    const target =
      this.deps.startMark === undefined
        ? undefined
        : state.marks.get(this.deps.startMark);
    if (target !== undefined) {
      // `/marks` named the mark: put the cursor on it and scroll to it.
      return move(state, markPos(state, target));
    }
    if (at.following) return state;
    // The chat keeps its viewport; only the cursor moves, as vim does when you
    // come back to a window: where it was if that is on screen, the first or the
    // last row that keeps `scrolloff` clear of the edge if it is not, and the end
    // of the view on a first visit.
    const top = clamp(at.top, 0, maxTop(state));
    const bottom = Math.min(top + state.height - 1, lastRow(state));
    const keep = scrollMargin(state);
    const last = this.deps.lastCursor();
    const wanted =
      last === undefined
        ? bottom - keep
        : last.row < top
          ? top + keep
          : last.row > bottom
            ? bottom - keep
            : last.row;
    const row = clamp(wanted, top, bottom);
    return {
      ...state,
      top,
      cursor: { row, col: clampCol(state, row, last?.col ?? 0) },
      wantCol: null,
      following: false,
    };
  }

  /**
   * `p` and `P`: put the system clipboard in the prompt, after the caret's
   * character or before it, and leave the reader.
   *
   * Where there is no clipboard to read at all -- a headless or remote host --
   * the last yank takes its place. An empty one is not that case: it has nothing
   * to put, so the reader stays open and says so.
   *
   * @param register - The reader's last yank; null before the first one.
   * @param after - True for `p`, which puts below the rows or after the character.
   * @param count - How many times the put repeats, as `3p` asks.
   */
  private async put(
    register: Register | null,
    after: boolean,
    count: number,
  ): Promise<void> {
    // The read is asynchronous, so the put lands where the cursor was, not
    // wherever a key pressed in the meantime left it. The write before it is
    // awaited too: a clipboard read racing its own yank would find it empty.
    const cursor = this.state.cursor;
    await this.clipboardWrite;
    const clipboard = await this.deps.readClipboard();
    const kept = register ?? lastRegister();
    const text = clipboard === undefined ? (kept?.text ?? null) : clipboard;
    if (text === null || text === "") {
      this.deps.notify("Nothing to paste", "warning");
      return;
    }
    this.deps.paste(registerOf(text, kept), after, count, cursor);
  }

  /** `za`, `zo` and `zc`: fold what the block under the cursor offers. */
  private fold(mode: FoldMode): void {
    const row = this.state.cursor.row;
    const block = this.block[row];
    const result = this.deps.fold(block, mode);
    if (result === null) return;
    this.keepIn(block, row);
    this.deps.notify(result, "info");
    this.deps.requestRender();
  }

  /** `zR` and `zM`: fold every block of the kind the cursor's own block folds. */
  private foldAll(mode: FoldAllMode): void {
    const row = this.state.cursor.row;
    const block = this.block[row];
    const result = this.deps.foldAll(this.block, block, mode);
    if (result === null) return;
    this.keepIn(block, row);
    this.deps.notify(result, "info");
    this.deps.requestRender();
  }

  /** Remember where the cursor is in `block` of row `row`, to put it back after the next read. */
  private keepIn(block: unknown, row: number): void {
    const start = this.block.indexOf(block);
    this.keep = {
      block,
      offset: start >= 0 ? row - start : 0,
      col: this.state.cursor.col,
    };
  }

  /** How many rows the block starting at `start` covers in the last read. */
  private blockLength(start: number): number {
    const block = this.block[start];
    let end = start;
    while (end + 1 < this.block.length && this.block[end + 1] === block) end++;
    return end - start + 1;
  }

  private fail(prefix: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.deps.notify(`${prefix}: ${reason}`, "error");
  }
}
