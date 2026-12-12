/**
 * Vim transcript reader and modal prompt editor.
 *
 * Pi has no read-only way to move through the whole conversation with vim keys,
 * so this extension opens an overlay over the chat's own rendered content,
 * colors included, and leaves the prompt and the status line in place. Nothing
 * in the transcript is ever edited.
 *
 * Esc in the prompt's vim NORMAL mode enters the reader too, as do the keys
 * `vimify.keys.prompt` puts on `toTranscript`; overlays keep their own Esc,
 * because the prompt editor never sees their keys.
 *
 * Default keys, all replaceable in `vimify.keys`, count are supported, e.g.
 * `5j`, `3gg`, `2ctrl+d`, `5yy`.
 *
 * - Entering and exit the transcript zone:
 *   - `esc` in the prompt's NORMAL mode enters the transcript
 *     (`vimify.keys.prompt.n.toTranscript`); INSERT and the visual modes start
 *     with no entry key, so bind one there to enter from them
 *   - `i` returns to the prompt and keeps typing (INSERT)
 *   - `esc` or `ctrl+c` leaves INSERT for NORMAL, `esc` leaves a selection or
 *     closes the reader; `ctrl+c` leaves a selection and interrupts the running
 *     response in NORMAL; `close` has no default key, so bind `q` to it to
 *     leave the prompt in NORMAL
 *   - A left click on the prompt or the transcript moves the cursor there
 * - Interrupt the running response:
 *   - `ctrl+c` in NORMAL aborts it, as Pi's `app.interrupt` does; INSERT leaves
 *     for NORMAL on `esc` or `ctrl+c`, so `ctrl+c` twice interrupts from
 *     anywhere
 * - Move:
 *   - `j`/`k` by a line of the message, `gj`/`gk` (also `g<down>`/`g<up>`)
 *     by a row of the screen
 *   - `w`, `b`, `e`, the WORDS `W`, `B`, `E`, and `ge`/`gE` back
 *   - `0` and `$` within one line, `g0` and `g$` within one row; `gg`/`G` to
 *     the ends of the buffer or, given a count, to that line, `{`/`}` between
 *     paragraphs, `(`/`)` between sentences
 *   - `H`, `M` and `L` to the top, middle and bottom of the view, `scrolloff`
 *     aside; a count steps in from that edge
 *   - `f`/`F`/`t`/`T` and then a character; `;` and `,` repeat that search,
 *     the second one the other way
 *   - `%` to the matching bracket
 *   - `[count]%` that far down the transcript, the `percentJump` action
 *   - `[[`/`]]` to go to the start of the previous/next section and `[]`/`][`
 *     to the end of the previous/next one; a section is a message the user
 *     sent together with the replies it got
 * - Edit (the prompt's NORMAL mode, and INSERT for the keys its table binds):
 *   - `i`/`a`/`I`/`A` insert, `o`/`O` open a line, `R` overtypes
 *   - `d`/`c` with motions and text objects, `dd`/`cc` whole lines
 *   - `v` after `d`/`c`/`y` forces a character-wise, inclusive motion
 *   - `x`/`X`, `s`/`S`, `r<char>`, `~`, `D`/`C`, `J`
 *   - `>`/`<` and `>>`/`<<` shift rows; like `d`, `>` takes any motion or
 *     text object and always covers whole rows: `>ip`, `<ap`, `>j`. One step
 *     is `vimify.opts.shiftwidth` columns
 *   - `gu`/`gU` case operators, `gq`/`gw` reflow to `vimify.opts.textwidth`
 *   - `u`/`ctrl+r` undo and redo, `.` repeats the last change, `g;`/`g,` walk
 *     the change list
 *   - `gi` resumes at the last insert, `gI` inserts before the line's indent
 *   - `j`/`k` at the last or first line bring Pi's next or previous prompt
 *     into the bar, as its own arrows do in INSERT
 * - Scrolling:
 *   - `ctrl+d`/`ctrl+u` half of one, `ctrl+f`/`ctrl+b` a whole one
 *   - `ctrl+e`/`ctrl+y` a single one
 *   - `zt`, `zz` and `zb` put the cursor row at the top/middle/bottom
 * - Text selection and copying:
 *   - `v`/`V`/`ctrl+v` enters visual mode
 *   - `gv` reselects the last selection, its mode and ends kept
 *   - `viw`, `vip`, `vi(`, `va"` and the rest of the objects select text
 *   - `y` in visual mode copies the selected text, as the message wrote it:
 *     a row the chat wrapped joins the one after it, a line it broke starts a
 *     new one
 *   - `o`/`O` swap ends in visual mode
 *   - `yiw`/`yaw` and `yiW`/`yaW`, paragraphs: `yip`/`yap`, sentences:
 *     `yis`/`yas`
 *   - `y(`/`y)` copy from the cursor to the previous/next sentence
 *   - `yi(`, `ya(`, `ib`, `aB` and the `[`, `{` and `<` pairs
 *   - `yi"`/`ya"`, and the same with `'` and `` ` ``
 *   - `yit`/`yat`: the tag block around the cursor, its count stepping out to
 *     the enclosing ones
 *   - `yif`/`yaf`: every row of the buffer, both spelling the same object
 *   - `yi.`/`ya.`: the chat block around the cursor -- an assistant message's
 *     thinking or its response, one user message, one tool block -- with `a.`
 *     keeping the blank rows that separate it from the next block; a count
 *     steps out to the whole message
 *   - `Y` copies to the end of the line
 *   - `p` puts the system clipboard in the prompt after the cursor, and `P`
 *     before it, so anything copied elsewhere pastes too; with no clipboard to
 *     read, the last yank
 * - Search:
 *   - `/` and `?` with `n`/`N`, in the prompt as well as the transcript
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
 *   - `za`, `zo` and `zc` toggle, open and close what the block under the
 *     cursor folds: tool output, an extension's custom message, or thinking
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

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type {
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { openTarget } from "./actions.ts";
import { readClipboard, writeClipboard } from "./clipboard.ts";
import type { Config, Settings } from "./config.ts";
import { compileConfig, loadSettings } from "./config.ts";
import { cursorWidget } from "./cursor.ts";
import { compileSearchKeys, KEY_OPTIONS, normalizeKey } from "./keys.ts";
import type { ReaderRecord } from "./marks.ts";
import {
  MarksFinder,
  marksOf,
  READER_ENTRY,
  readReaderRecord,
} from "./marks.ts";
import {
  borderPaint,
  enterInsert,
  enterInsertAfter,
  installPromptEntry,
  pasteIntoPrompt,
  promptCursorMode,
  setPromptCursor,
} from "./prompt-editor.ts";
import {
  applyMargin,
  chatRegion,
  findChat,
  foldAllBlocks,
  foldBlock,
  fullScreen,
  hostRect,
  themed,
  transcriptScroll,
} from "./rows.ts";
import type { Click, Leave, PromptEntry } from "./state.ts";
import type { Pos } from "./text.ts";
import type { OverlayMount } from "./view.ts";
import { ReaderView } from "./view.ts";

/** Starting overlay box; the chat's own region replaces it once the TUI is known. */
const OVERLAY: Record<string, unknown> = {
  width: "100%",
  maxHeight: "100%",
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
  anchor: "top-left",
};

/** How a closing reader leaves the prompt: NORMAL, or INSERT as `i` or `a` would. */
const PROMPT_ENTRY: Record<PromptEntry, () => void> = {
  normal: () => {},
  insert: enterInsert,
  append: enterInsertAfter,
};

/** The reader across sessions: Pi's API, the settings, and the session to reopen on. */
class Vimify {
  private readonly pi: ExtensionAPI;
  private readonly settings: Settings;
  /** The bindings, compiled once on first use. */
  private compiled: Config | undefined;
  private reader: ReaderView | undefined;
  /** Where the cursor was when the reader last closed, so reopening returns there. */
  private cursor: Pos | undefined;
  /** The screen cell a click on the transcript landed on; null when none did. */
  private click: Click | null = null;
  /** Takes the reader down and hands the keyboard back to the prompt; unset while it is closed. */
  private leaveReader: (() => void) | undefined;
  /** What the open reader asked Pi to do; read once its overlay has closed. */
  private pendingLeave: Leave | null = null;
  /**
   * Marks and jump list of this branch, as the last record in the session
   * states them. Every change appends a record, so a reload -- which tears the
   * reader down without closing it -- keeps what the reader held.
   */
  private record: ReaderRecord = { marks: [], jumps: [], jumpIndex: -1 };
  /** The prompt bar's text, which a quit would throw away; unset without one. */
  private promptText: (() => string) | undefined;

  constructor(pi: ExtensionAPI, settings: Settings) {
    this.pi = pi;
    this.settings = settings;
  }

  /** The compiled settings. */
  private get config(): Config {
    this.compiled ??= compileConfig(this.settings);
    return this.compiled;
  }

  /** Keep the session the prompt entry needs, and take over the prompt's Esc key. */
  remember(ctx: ExtensionContext): void {
    this.record = readReaderRecord(ctx.sessionManager.getBranch());
    if (ctx.mode !== "tui") return;
    const shapes = this.config.cursor;
    if (shapes) {
      ctx.ui.setWidget("vimify:cursor", (tui) =>
        cursorWidget(
          tui,
          shapes,
          () => this.reader?.cursorMode() ?? promptCursorMode() ?? "insert",
        ),
      );
    }
    const theme = ctx.ui.theme;
    // Resolve the colours now, so a token the theme does not know is reported
    // as a session error rather than thrown from the deferred install.
    const borderTop = borderPaint(theme, "top", this.config.insertBorder.top);
    const borderBottom = borderPaint(
      theme,
      "bottom",
      this.config.insertBorder.bottom,
    );
    // Other extensions decorate the editor in their own handler; take the
    // installed one, after them, and leave the slot as they left it.
    setTimeout(() => {
      this.promptText = installPromptEntry(
        ctx.ui,
        (at) => this.requestOpen(at),
        {
          keys: this.config.keys.prompt,
          shiftwidth: this.config.shiftwidth,
          textwidth: this.config.textwidth,
          autowrap: this.config.autowrap,
          smartindent: this.config.smartindent,
          smartcase: this.config.smartcase,
          readClipboard,
          copy: writeClipboard,
          notify: (text, level) => ctx.ui.notify(text, level),
          interrupt: () => ctx.abort(),
          leave: (request) => this.leaveFromPrompt(ctx, request),
          toPrompt: () => this.leaveReader?.(),
          style: themed(theme),
          borderTop,
          borderBottom,
          open: (target, tui) =>
            openTarget(target, {
              cwd: ctx.cwd,
              home: homedir(),
              tui: tui as TUI,
            }),
        },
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
   * `ZZ`, `ZQ` and `ZR`: record what Pi should do once the asker has let go.
   *
   * A checked `ZZ` refuses while a response runs, a queued message waits, or
   * the prompt holds a draft: vim's quit fails on pending work, and the text
   * would go with it. A restart only needs Pi to be idle, since it reads the
   * session again. The forced keys skip every check.
   *
   * @param request - The leaving action, as the key named it.
   * @returns False when the request has to wait.
   */
  leave(ctx: ExtensionContext, request: Leave): boolean {
    if (request.force) {
      this.pendingLeave = request;
      return true;
    }
    const block = this.leaveBlocker(ctx, request);
    if (block !== null) {
      ctx.ui.notify(block, "warning");
      return false;
    }
    this.pendingLeave = request;
    return true;
  }

  /** Why a checked `ZZ` or `ZR` has to wait, or null when it can run. */
  private leaveBlocker(ctx: ExtensionContext, request: Leave): string | null {
    if (!ctx.isIdle()) {
      const action = request.type === "quit" ? "quitting" : "restarting";
      return `Wait for Pi to finish before ${action}`;
    }
    // Only a quit loses what Pi holds for later: a restart reads the session
    // again.
    if (request.type === "restart") return null;
    if (ctx.hasPendingMessages()) {
      return "Wait for Pi to run the queued messages before quitting";
    }
    if ((this.promptText?.() ?? "") !== "") {
      return "Clear the prompt before quitting";
    }
    return null;
  }

  /**
   * The prompt's `ZZ`, `ZQ` and `ZR`: the same request, carried out by the
   * command that opens the reader, because only a command context can quit or
   * reload Pi.
   *
   * @param ctx - The session context, whose idle state and queued messages the
   *   checks read.
   * @param request - The leaving action, as the key named it.
   * @returns False when the request has to wait.
   */
  leaveFromPrompt(ctx: ExtensionContext, request: Leave): boolean {
    if (!this.leave(ctx, request)) return false;
    this.runCommand();
    return true;
  }

  /**
   * Have Pi run the extension's command, whose handler owns the context that
   * opening the reader and leaving Pi both need.
   */
  private runCommand(): void {
    this.pi.sendUserMessage("/vimify", { expandPromptTemplates: true });
  }

  /** Open the reader through that command, on the cell a click landed on. */
  requestOpen(at?: Click): void {
    this.click = at ?? null;
    this.runCommand();
  }

  /**
   * Do what `ZZ`, `ZQ` or `ZR` asked, or read the chat.
   *
   * @param ctx - Command context, the only one that can quit or reload Pi.
   * @param startMark - Mark `/marks` chose, to open on.
   */
  async read(ctx: ExtensionCommandContext, startMark?: string): Promise<void> {
    const asked = this.pendingLeave;
    const clicked = this.click;
    this.pendingLeave = null;
    this.click = null;
    if (asked !== null) {
      await this.performLeave(ctx, asked);
      return;
    }
    const leave = await this.open(ctx, startMark, clicked ?? undefined);
    if (leave !== null) await this.performLeave(ctx, leave);
  }

  /** Quit or restart Pi, as the leaving action asked. */
  private async performLeave(
    ctx: ExtensionCommandContext,
    leave: Leave,
  ): Promise<void> {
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
    click?: Click,
  ): Promise<Leave | null> {
    if (ctx.mode !== "tui") return null;
    this.pendingLeave = null;
    this.click = null;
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
            startClick: click,
          }),
        { overlay: true, overlayOptions: options },
      );
    } finally {
      this.leaveReader = undefined;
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
      ctx.ui.notify("No marks: press m<char> while reading", "warning");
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
    startClick,
  }: OverlayMount): ReaderView {
    stops.push(this.pi.on("message_end", () => tui.requestRender()));
    // Cover only the chat: the prompt, the status line and the side panels stay
    // on screen, exactly where Pi drew them.
    let region = chatRegion(tui) ?? fullScreen(tui.terminal);
    applyMargin(options, region);
    const reader = new ReaderView({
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
      smartcase: this.config.smartcase,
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
      offerClick: (event) => this.offerClick(tui, event),
      // The click's cells are the terminal's; the reader counts from its own
      // top left, which is the chat's.
      startClick:
        startClick === undefined
          ? undefined
          : {
              x: startClick.x - region.left,
              y: startClick.y - region.top,
            },
      record: this.record,
      keys: {
        n: {
          ...this.config.keys.transcript.n,
          ...compileSearchKeys(
            this.config.keys.transcript.n.single,
            keybindings,
          ),
        },
        x: {
          ...this.config.keys.transcript.x,
          ...compileSearchKeys(
            this.config.keys.transcript.x.single,
            keybindings,
          ),
        },
      },
      normalize: (data) => normalizeKey(data, KEY_OPTIONS),
      copy: writeClipboard,
      readClipboard,
      open: (target) =>
        openTarget(target, { cwd: ctx.cwd, home: homedir(), tui }),
      fold: (block, mode) => foldBlock(block, mode, this.config.thinkingHidden),
      foldAll: (blocks, cursor, mode) =>
        foldAllBlocks(blocks, cursor, mode, this.config.thinkingHidden),
      notify: (text, level) => ctx.ui.notify(text, level),
      interrupt: () => ctx.abort(),
      style: themed(theme),
      requestRender: () => tui.requestRender(),
      keep: (record) => this.keep(record),
      leave: (request) => this.leave(ctx, request),
      close: (entry, cursor) => {
        this.returnToPrompt(tui, done, cursor);
        PROMPT_ENTRY[entry]();
      },
      paste: (register, after, count, cursor) => {
        this.returnToPrompt(tui, done, cursor);
        pasteIntoPrompt(register, after, count);
      },
    });
    // A click on the prompt bar leaves the reader in whatever mode the bar was
    // in: only the keyboard moves back, not the mode.
    this.leaveReader = () => this.returnToPrompt(tui, done, reader.cursor());
    this.reader = reader;
    stops.push(() => {
      this.reader = undefined;
    });
    return reader;
  }

  /**
   * Offer a click to the chat's own components, so the block under it keeps the
   * meaning it has without the reader. The click arrives at the overlay in
   * screen cells; Pi's blocks count from the chat's own box, as Pi's fullscreen
   * renderer retargets them when the reader is closed.
   *
   * @param tui - The TUI the overlay drew on, whose layout holds the chat.
   * @param event - The click, as the screen reported it.
   * @returns Pi's result, or undefined when nothing under the click wanted it.
   */
  private offerClick(
    tui: TUI,
    event: TuiMouseEvent,
  ): TuiMouseEventResult | undefined {
    const chat = findChat(tui);
    const rect = chat === undefined ? undefined : hostRect(tui, chat);
    if (chat === undefined || rect === undefined) return undefined;
    return chat.handleMouse?.({
      ...event,
      x: event.screenX - rect.x,
      y: event.screenY - rect.y,
      width: rect.width,
      height: rect.height,
    });
  }

  /**
   * Take the overlay down and give the keyboard back to the prompt, on the cell
   * the reader last stood on.
   *
   * @param tui - The TUI the overlay drew on.
   * @param done - Ends the overlay.
   * @param cursor - Where the reader left the cursor.
   */ private returnToPrompt(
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
 * @param pi - Extension API used to register the commands.
 */
export default function vimify(pi: ExtensionAPI): void {
  const settings = loadSettings(getAgentDir(), (path) =>
    existsSync(path) ? readFileSync(path, "utf8") : undefined,
  );
  const vim = new Vimify(pi, settings);

  pi.on("session_start", (_event, ctx) => vim.remember(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    if (settings.opts.cursor && ctx.mode === "tui")
      ctx.ui.setWidget("vimify:cursor", undefined);
  });
  pi.on("session_tree", (_event, ctx) => vim.followBranch(ctx));

  pi.registerCommand("vimify", {
    description: "Read the conversation with vim keys",
    handler: (_args, ctx) => vim.read(ctx),
  });

  pi.registerCommand("marks", {
    description: "Pick a mark set while reading and jump to it",
    handler: (_args, ctx) => vim.showMarks(ctx),
  });
}
