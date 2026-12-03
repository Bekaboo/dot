/**
 * The frame: the pi-tui component over the chat, feeding keys to the dispatcher
 * and painting the rows the reader shows.
 *
 * It owns the reader's `State` and its per-frame caches, and hands everything
 * that reaches outside -- the clipboard, an editor, Pi itself -- to `SurfDeps`.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { keyHint, rawKeyHint } from "@earendil-works/pi-coding-agent";
import type {
  Component,
  KeybindingsManager,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fuzzyFilter, Input, truncateToWidth } from "@earendil-works/pi-tui";

import { listRow, padLeft } from "../utils/overlay.ts";
import { PAGE_PADDING_X, windowStart } from "../utils/page.ts";
import { runAction } from "./actions.ts";
import type { Action, Keymap } from "./config.ts";
import { handleKey } from "./dispatch.ts";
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
import {
  compileSearch,
  findMatches,
  findPosIndex,
  scopeHolds,
} from "./search.ts";
import type {
  Effect,
  FoldAllMode,
  FoldMode,
  HandleResult,
  Leave,
  Mark,
  OpenTarget,
  ReaderRecord,
  State,
} from "./state.ts";
import {
  clampCol,
  clickAt,
  createState,
  lastRow,
  markPos,
  maxTop,
  move,
  scrollBy,
  scrollMargin,
  setHeight,
  setLines,
} from "./state.ts";
import type { Bounds, Pos } from "./text.ts";
import { clamp } from "./text.ts";

interface SurfDeps {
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
  keymap: Keymap;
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
  /** Leave the reader; `insert` asks the prompt to continue in INSERT. */
  close(insert: boolean, cursor: Pos): void;
  /** Leave the reader and put `text` in the prompt, as `p` or `P` would. */
  paste(text: string, after: boolean, cursor: Pos): void;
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
}

/** The overlay component: the reader state, the chat it reads and the effects it runs. */
export class SurfView implements Component {
  /** Wheel events come here instead of scrolling the chat underneath. */
  readonly capturesViewportInput = true;
  private state: State;
  /** Last read transcript snapshot, reused across unchanged frames. */
  private snapshot: TranscriptSnapshot | null = null;
  /** Cached match positions for the live search box's `index/count` label. */
  private searchHits: {
    readonly lines: readonly string[];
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
  private readonly deps: SurfDeps;
  private readonly style: PaintStyle;

  constructor(deps: SurfDeps) {
    this.deps = deps;
    this.style = deps.style ?? DEFAULT_STYLE;
    this.state = this.read(deps.columns(), this.height(), undefined);
    this.sync();
  }

  handleInput(data: string): void {
    for (const token of this.deps.normalize(data)) {
      this.dispatch(
        handleKey(this.state, token, this.deps.keymap, this.styled),
      );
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
      runAction({ ...this.state, count: null }, action, count, this.styled),
    );
    this.deps.requestRender();
  }

  private dispatch(result: HandleResult): void {
    const previous = this.state;
    this.state = result.state;
    if (result.effect) this.apply(result.effect);
    this.sync();
    // Marks and the jump list are what the session keeps; nothing else is
    // recorded, so plain motions cost no session entry.
    if (
      this.state.marks !== previous.marks ||
      this.state.jumps !== previous.jumps ||
      this.state.jumpIndex !== previous.jumpIndex
    ) {
      this.deps.keep?.(this.record());
    }
  }

  /**
   * The marks and jump list as the session stores them: marks keep their
   * message and offset as well as the cell they had, so a later read of the
   * transcript can put them back.
   */
  private record(): ReaderRecord {
    return {
      marks: [...this.state.marks].map(([char, mark]) => ({
        char,
        entry: mark.entry,
        offset: mark.offset,
        row: mark.pos.row,
        col: mark.pos.col,
        text: mark.text,
      })),
      jumps: this.state.jumps,
      jumpIndex: this.state.jumpIndex,
    };
  }

  /** Tell the chat where the reader is, once per actual move. */
  private sync(): void {
    const top = this.state.top;
    const following = this.state.following;
    if (this.synced?.top === top && this.synced.following === following) return;
    this.synced = { top, following };
    this.deps.sync(top, following);
  }

  /** The wheel scrolls; a left click puts the cursor under the pointer. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      this.state = scrollBy(this.state, event.wheelDelta ?? 0);
    } else if (event.type === "click" && event.button === "left") {
      this.state = clickAt(this.state, event.x, event.y, this.styled);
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
    const searching = this.state.mode === "search";
    const cursorStyle = this.deps.showHardwareCursor()
      ? withCursorMarker(this.style)
      : this.style;
    const rows = paintRows(
      slice,
      width,
      this.state.height,
      searching ? this.style : cursorStyle,
    );
    this.sync();
    if (!searching) {
      this.searchHits = null;
      return rows;
    }
    const prompt = `${this.state.searchForward ? "/" : "?"}${this.state.searchInput}`;
    return searchBox(
      rows,
      width,
      prompt,
      1 + this.state.searchCursor,
      cursorStyle,
      this.result(),
    );
  }

  invalidate(): void {}

  /** What the query typed so far matches, for the faint count in the box. */
  private result(): string {
    const query = this.state.searchInput;
    if (query === "") return "";
    const positions = this.liveMatches(query);
    if (positions.length === 0) return "No matches";
    const index = findPosIndex(positions, this.state.cursor);
    return index < 0 ? "" : `${index + 1}/${positions.length}`;
  }

  /** Match start positions for the live search prompt, cached per `(lines, query, scope)`. */
  private liveMatches(query: string): readonly Pos[] {
    const scope = this.state.searchScope;
    if (
      this.searchHits !== null &&
      this.searchHits.lines === this.state.lines &&
      this.searchHits.query === query &&
      this.searchHits.scope === scope
    ) {
      return this.searchHits.positions;
    }
    const matcher = compileSearch(query);
    const positions: Pos[] = [];
    for (let row = 0; row < this.state.lines.length; row++) {
      const text = this.state.lines[row] ?? "";
      for (const hit of findMatches(text, matcher, false)) {
        if (scope === null || scopeHolds(scope, row, text, hit)) {
          positions.push({ row, col: hit.start });
        }
      }
    }
    this.searchHits = { lines: this.state.lines, query, scope, positions };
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
      "(Pi's chat layout is unknown to vim-surf)",
    ];
    let next = current
      ? setLines(
          current,
          lines,
          transcript?.meta ?? [],
          transcript?.user ?? [],
          transcript?.anchors ?? [],
          transcript?.part ?? [],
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
      lineMeta: transcript?.meta,
      userMessages: transcript?.user,
      lineAnchors: transcript?.anchors,
      lineParts: transcript?.part,
      height,
      scrolloff: this.deps.scrolloff,
      pad: this.deps.pad,
      follow: at.following,
      record: this.deps.record,
    });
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

  private apply(effect: Effect): void {
    switch (effect.type) {
      case "close":
        this.deps.close(effect.insert, this.state.cursor);
        return;
      case "quit":
      case "restart":
        if (!this.deps.leave(effect)) return;
        this.deps.close(false, this.state.cursor);
        return;
      case "notice":
        this.deps.notify(effect.text, "warning");
        return;
      case "fold":
        this.fold(effect.mode);
        return;
      case "foldAll":
        this.foldAll(effect.mode);
        return;
      case "copy":
        void this.deps
          .copy(effect.text)
          .catch((error: unknown) => this.fail("Copy failed", error));
        return;
      case "paste":
        void this.put(effect.register, effect.after).catch((error: unknown) =>
          this.fail("Paste failed", error),
        );
        return;
      case "open-uri":
      case "open-file":
        void this.deps
          .open(effect)
          .catch((error: unknown) => this.fail("Open failed", error));
        return;
    }
  }

  /**
   * `p` and `P`: put the system clipboard in the prompt, after the caret's
   * character or before it, and leave the reader.
   *
   * Where there is no clipboard to read at all -- a headless or remote host --
   * the last yank takes its place. An empty one is not that case: it has nothing
   * to put, so the reader stays open and says so.
   *
   * @param register - The reader's last yank, in the clipboard's shape; null
   *   before the first one.
   * @param after - True for `p`, which puts below the rows or after the character.
   */
  private async put(register: string | null, after: boolean): Promise<void> {
    // The read is asynchronous, so the put lands where the cursor was, not
    // wherever a key pressed in the meantime left it.
    const cursor = this.state.cursor;
    const clipboard = await this.deps.readClipboard();
    const text = clipboard === undefined ? register : clipboard;
    if (text === null || text === "") {
      this.deps.notify("Nothing to paste", "warning");
      return;
    }
    this.deps.paste(text, after, cursor);
  }

  /** `za`, `zo` and `zc`: fold the thinking or tool output the cursor is in. */
  private fold(mode: FoldMode): void {
    const row = this.state.cursor.row;
    const block = this.block[row];
    const result = this.deps.fold(block, mode);
    if (result === null) return;
    this.keepIn(block, row);
    this.deps.notify(result, "info");
    this.deps.requestRender();
  }

  /** `zR` and `zM`: fold every tool output, or every thinking block, the cursor's block folds. */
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

/**
 * One row of the `/marks` finder: the mark, its 1-based place and the marked
 * row's text, all computed once from the mark it names.
 */
interface MarkRow {
  readonly mark: string;
  /** `line:col`, 1-based as vim's own `:marks` lists them. */
  readonly place: string;
  readonly text: string;
}

/** Rows the `/marks` finder shows at once, the window `SelectList` and `/resume` use. */
const MARKS_MAX_VISIBLE = 10;

/**
 * Fuzzy finder the `/marks` command opens.
 *
 * The query is pi-tui's `Input`, so the readline keys, the kill ring, undo and
 * IME are the ones every other Pi finder has; typing narrows the marks with
 * pi-tui's `fuzzyFilter`. Pi's list keys move the selection, Enter returns the
 * chosen mark's character and Escape cancels. A row is nothing but its columns
 * -- the mark, its `line:col` and the marked row's text -- with no title and no
 * column header, the three starting in the same columns for every row.
 */
export class MarksFinder implements Component {
  /** Wheel events scroll the list instead of the chat behind it. */
  readonly capturesViewportInput = true;
  private readonly entries: MarkRow[];
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly finish: (mark: string | undefined) => void;
  /** The query line, with Pi's own editing keys and cursor. */
  private readonly query: Input;
  private rows: readonly MarkRow[];
  private selected = 0;

  /**
   * @param theme - Active theme.
   * @param keybindings - Pi's list keys, for moving and choosing.
   * @param marks - Marks the reader holds, by the character that names them.
   * @param finish - Called with the chosen mark, or undefined when cancelled.
   */
  constructor(
    theme: Theme,
    keybindings: KeybindingsManager,
    marks: ReadonlyMap<string, Mark>,
    finish: (mark: string | undefined) => void,
  ) {
    this.theme = theme;
    this.keybindings = keybindings;
    this.finish = finish;
    this.query = new Input({ prompt: theme.fg("accent", "> ") });
    this.query.focused = true;
    this.entries = [...marks]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([mark, markValue]) => ({
        mark,
        place: `${markValue.pos.row + 1}:${markValue.pos.col + 1}`,
        text: markValue.text.trim(),
      }));
    this.rows = this.entries;
  }

  render(width: number): string[] {
    const { theme } = this;
    const inner = Math.max(1, width - PAGE_PADDING_X * 2);
    const pad = " ".repeat(PAGE_PADDING_X);
    const row = (line: string): string => `${pad}${line}${pad}`;
    const frame = theme.fg("borderMuted", "─".repeat(width));
    const placeWidth = this.rows.reduce(
      (widest, entry) => Math.max(widest, entry.place.length),
      0,
    );
    const start = this.start();
    const body =
      this.rows.length === 0
        ? [theme.fg("dim", "(no matches)")]
        : this.rows
            .slice(start, start + MARKS_MAX_VISIBLE)
            .map((entry, offset) =>
              listRow(
                theme,
                entry.mark,
                [
                  theme.fg("muted", padLeft(entry.place, placeWidth)),
                  theme.fg("dim", entry.text),
                ],
                inner,
                start + offset === this.selected,
              ),
            );
    const hint =
      rawKeyHint("↑↓", "move") +
      "  " +
      keyHint("tui.select.confirm", "jump") +
      "  " +
      keyHint("tui.select.cancel", "cancel");
    return [
      frame,
      ...this.query.render(inner).map(row),
      ...body.map(row),
      "",
      row(truncateToWidth(hint, inner, "...", true)),
      frame,
    ];
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.moveSelection(-1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.moveSelection(1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm")) {
      this.choose();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.finish(undefined);
      return;
    }
    const before = this.query.getValue();
    this.query.handleInput(data);
    const query = this.query.getValue();
    if (query !== before) this.filter(query);
  }

  /** Index of the first row the window shows. */
  private start(): number {
    return windowStart(this.selected, this.rows.length, MARKS_MAX_VISIBLE);
  }

  /** Move the selection, wrapping to the other end as a finder does. */
  private moveSelection(step: number): void {
    const total = this.rows.length;
    if (total === 0) return;
    this.selected = (this.selected + step + total) % total;
  }

  /** Filter to `query`, starting the selection over at the best match. */
  private filter(query: string): void {
    this.rows = fuzzyFilter(
      this.entries,
      query,
      (entry) => `${entry.mark} ${entry.text}`,
    );
    this.selected = 0;
  }

  private choose(): void {
    const row = this.rows[this.selected];
    if (row !== undefined) this.finish(row.mark);
  }
}
