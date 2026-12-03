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
  keyHint,
  rawKeyHint,
  type SessionEntry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  CURSOR_MARKER,
  compositeTuiLine,
  decodeKittyPrintable,
  fuzzyFilter,
  getKeybindings,
  getNativeClipboard,
  Input,
  type Keybinding,
  type KeybindingsManager,
  type KeyId,
  matchesKey,
  parseKey,
  sliceByColumn,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

import { listRow, padLeft } from "../utils/overlay.ts";
import { PAGE_PADDING_X, windowStart } from "../utils/page.ts";

/** Starting overlay box; the chat's own region replaces it once the TUI is known. */
const OVERLAY: Record<string, unknown> = {
  width: "100%",
  maxHeight: "100%",
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
  anchor: "top-left",
};

/** Settings object that holds the reader's configuration. */
const SETTINGS_KEY = "vimSurf";

const SETTINGS_FILE = "settings.json";

/** Rows kept above and below the cursor when the viewport scrolls, vim's `scrolloff`. */
export const DEFAULT_SCROLLOFF = 0;

interface Pos {
  row: number;
  col: number;
}

interface Range {
  start: number;
  end: number;
}

/** Class of the character at a position, for small words or for WORDS. */
type ClassAt = (lines: readonly string[], pos: Pos) => number;

const BRACKET_PAIRS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  ")": "(",
  "]": "[",
  "}": "{",
};

const OPENING_BRACKETS = new Set(["(", "[", "{"]);

/** Vim's character motions: `f`, `F`, `t` and `T`. */
type CharMotion = "f" | "F" | "t" | "T";

/**
 * `f` and `t` look ahead and keep the character they land on, both when they
 * move the cursor and in an operator's range; `F` and `T` mirror them.
 */
const FORWARD_CHAR_MOTIONS: ReadonlySet<CharMotion> = new Set<CharMotion>([
  "f",
  "t",
]);

/** What `,` repeats: the same search the other way. */
const OPPOSITE_CHAR_MOTION: Readonly<Record<CharMotion, CharMotion>> = {
  f: "F",
  F: "f",
  t: "T",
  T: "t",
};

/** Where a character motion landed, and the character it found. */
interface CharHit {
  /** Where the motion puts the cursor. */
  readonly pos: Pos;
  /** Where the character itself is; `;` and `,` search on from there. */
  readonly at: Pos;
}

/** A text object's characters, end included, and whether it takes whole rows. */
interface TextObject {
  readonly start: Pos;
  readonly end: Pos;
  readonly linewise: boolean;
}

const BRACKET_CLOSERS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
};

const QUOTES: ReadonlySet<string> = new Set(['"', "'", "`"]);

const FENCE = /^\s*(```|~~~)/;

/**
 * The newline a text that covers whole rows ends with, as a linewise yank's
 * does, and as `p` and `P` read whole rows back, from the clipboard or from the
 * reader's own yank.
 */
const FINAL_NEWLINE = /\n$/;

/** A URI's scheme, as RFC 3986 writes it. */
const SCHEME = "[a-z][a-z0-9+.-]*";

/** Schemes that need no `//` behind them and still name something a desktop opens. */
const SCHEMES_WITHOUT_AUTHORITY: ReadonlySet<string> = new Set([
  "mailto",
  "tel",
  "sms",
  "geo",
  "magnet",
]);

/** A URI's scheme and its colon, where a text opens with one. */
const URI_HEAD = new RegExp(`^(${SCHEME}):`, "i");

/**
 * Any URI, from its scheme to the first whitespace, quote or bracket. A scheme
 * only counts at a token's start, so the `main.ts` of `src/main.ts:42` stays
 * part of a path instead of naming a URI of its own.
 */
const URI_PATTERN = new RegExp(`(?<![\\w/.@])${SCHEME}:[^\\s<>"'\`]+`, "gi");

/** A URI that is a whole text, as a selection or a link of the chat names one. */
const WHOLE_URI = new RegExp(`^(?:${URI_PATTERN.source})$`, "i");

/** A URI's authority in the middle of a text, as a stray dash leaves `-https://x/y`. */
const AUTHORITY = new RegExp(`${SCHEME}:\\/\\/`, "i");

/**
 * Whether `text` names a URI the system handler can take: one with an
 * authority, as `https://...` has, or one of the schemes that need none, as
 * `mailto:` does. A colon alone does not make one, so prose's `key:value` and a
 * filename's `notes:2024.txt` stay what they are.
 */
function isUri(text: string): boolean {
  const match = URI_HEAD.exec(text);
  if (match === null) return false;
  return (
    text.startsWith("//", match[0].length) ||
    SCHEMES_WITHOUT_AUTHORITY.has(match[1].toLowerCase())
  );
}

const TRAILING_PUNCTUATION = /[.,;:!?'"]$/;

const CLOSING_BRACKETS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
  ">": "<",
};

interface FileRef {
  path: string;
  line?: number;
}

/**
 * A character a path can hold: a letter in any script, a digit, or the
 * punctuation paths use. A path ends at whitespace and at the brackets, quotes
 * and punctuation that prose wraps it in.
 */
const PATH_CHAR = "[\\p{L}\\p{N}\\p{M}._\\-~@+/$:]";

/** One character of a path. */
const IN_PATH = new RegExp(PATH_CHAR, "u");

/** A text that is nothing but a path. */
const IS_PATH_TEXT = new RegExp(`^${PATH_CHAR}+$`, "u");

/** A path and the `:line` after it; a `:column` after that one is dropped, as editors ignore it. */
const PATH_LINE = /^(.+?)(?::(\d+))?(?::\d+)?:?$/;
const FILE_EXTENSION = /\.[A-Za-z0-9]+$/;

/** `.`, `..` and the like, which name a directory rather than a file. */
const DOT_PATH = /^\.+$/;

/**
 * Vim's keys, plus the terminal's own arrows, home/end and page keys. The ids in
 * `vimSurf.keys` are this object's keys.
 */
export const DEFAULT_KEYS = {
  down: ["j", "down"],
  up: ["k", "up"],
  left: ["h", "left"],
  right: ["l", "right"],
  wordNext: ["w"],
  wordPrev: ["b"],
  wordEnd: ["e"],
  bigWordNext: ["W"],
  bigWordPrev: ["B"],
  bigWordEnd: ["E"],
  wordEndBack: ["ge"],
  bigWordEndBack: ["gE"],
  charNext: ["f"],
  charPrev: ["F"],
  tillNext: ["t"],
  tillPrev: ["T"],
  charNextRepeat: [";"],
  charPrevRepeat: [","],
  lineStart: ["0", "home"],
  lineEnd: ["$", "end"],
  fileStart: ["gg"],
  fileEnd: ["G"],
  halfPageDown: ["ctrl+d"],
  halfPageUp: ["ctrl+u"],
  pageDown: ["ctrl+f", "pageDown"],
  pageUp: ["ctrl+b", "pageUp"],
  scrollDown: ["ctrl+e"],
  scrollUp: ["ctrl+y"],
  topLine: ["zt"],
  centerLine: ["zz"],
  bottomLine: ["zb"],
  paragraphNext: ["}"],
  paragraphPrev: ["{"],
  matchBracket: ["%"],
  percentJump: [],
  userMessageNext: ["]]"],
  userMessagePrev: ["[["],
  searchForward: ["/"],
  searchBackward: ["?"],
  searchNext: ["n"],
  searchPrev: ["N"],
  searchPreviewNext: ["ctrl+g"],
  searchPreviewPrev: ["ctrl+t"],
  searchWordForward: ["*"],
  searchWordBackward: ["#"],
  jumpBackward: ["ctrl+o"],
  jumpForward: ["ctrl+i", "tab"],
  setMark: ["m"],
  jumpMark: ["`"],
  jumpMarkKeepJumps: ["g`"],
  jumpMarkLine: ["'"],
  jumpMarkLineKeepJumps: ["g'"],
  searchForwardWithinSelection: ["alt+/"],
  searchBackwardWithinSelection: ["alt+?"],
  clearSearch: ["ctrl+l"],
  select: ["v"],
  selectLine: ["V"],
  selectBlock: ["ctrl+v"],
  reselect: ["gv"],
  yank: ["y"],
  yankLine: ["yy"],
  yankToEnd: ["Y"],
  swapEnds: ["o"],
  swapSides: ["O"],
  yankCode: ["y."],
  putAfter: ["p"],
  putBefore: ["P"],
  openUri: ["gx"],
  openFile: ["gf", "]f"],
  openFold: ["zo"],
  toggleFold: ["za"],
  closeFold: ["zc"],
  openAllFolds: ["zR"],
  closeAllFolds: ["zM"],
  close: ["q"],
  closeInsert: ["i"],
  quit: ["ZZ"],
  quitForce: ["ZQ"],
  restart: ["ZR"],
  cancel: ["escape", "ctrl+c"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Pi's own bindings, not the reader's: the shortcut that opens the reader, and
 * the key that leaves the prompt for it. They sit outside `DEFAULT_KEYS` because
 * the reader never dispatches them -- Pi takes one, the prompt editor the other.
 */
export const ENTRY_KEYS = {
  open: ["ctrl+q"],
  fromPrompt: ["escape"],
} as const satisfies Record<string, readonly string[]>;

/** Everything the reader can do, in settings order. */
export type Action = keyof typeof DEFAULT_KEYS;

const ACTIONS = Object.keys(DEFAULT_KEYS) as Action[];

/** Token sequences are joined with a separator no key can contain. */
const SEP = "\u0000";

interface Keymap {
  /** Whole key sequences, keyed by their joined tokens. */
  readonly actions: ReadonlyMap<string, Action>;
  /** Every proper prefix of a longer sequence. */
  readonly prefixes: ReadonlySet<string>;
  /** Single-key sequences: `y` starts its operator without waiting for `yy`. */
  readonly single: ReadonlyMap<string, Action>;
  /** Keys the search prompt runs itself, before its editing keys see them. */
  readonly promptControls: ReadonlyMap<string, PromptControl>;
  /** The search prompt's editing keys, from Pi's editor bindings rather than `vimSurf.keys`. */
  readonly promptEdits: ReadonlyMap<string, PromptEdit>;
}

/** What the prompt itself does with a key: vim's command-line keys. */
type PromptControl =
  | "abort"
  | "finish"
  | "searchPreviewNext"
  | "searchPreviewPrev";

/** A readline edit the search prompt performs, named by what it does, not by a key. */
type PromptEdit =
  | "left"
  | "right"
  | "wordLeft"
  | "wordRight"
  | "lineStart"
  | "lineEnd"
  | "deleteCharBackward"
  | "deleteCharForward"
  | "deleteWordBackward"
  | "deleteWordForward"
  | "deleteToStart"
  | "deleteToEnd"
  | "yank";

/**
 * The prompt edits, each with the Pi keybinding it follows, in the order Pi's
 * input tries them: a key two actions share keeps the first.
 */
const PROMPT_EDIT_ACTIONS: ReadonlyArray<readonly [PromptEdit, Keybinding]> = [
  ["deleteCharBackward", "tui.editor.deleteCharBackward"],
  ["deleteCharForward", "tui.editor.deleteCharForward"],
  ["deleteWordBackward", "tui.editor.deleteWordBackward"],
  ["deleteWordForward", "tui.editor.deleteWordForward"],
  ["deleteToStart", "tui.editor.deleteToLineStart"],
  ["deleteToEnd", "tui.editor.deleteToLineEnd"],
  ["yank", "tui.editor.yank"],
  ["left", "tui.editor.cursorLeft"],
  ["right", "tui.editor.cursorRight"],
  ["lineStart", "tui.editor.cursorLineStart"],
  ["lineEnd", "tui.editor.cursorLineEnd"],
  ["wordLeft", "tui.editor.cursorWordLeft"],
  ["wordRight", "tui.editor.cursorWordRight"],
];

/** The tokens Pi's keybindings give `action`, in the reader's spelling. */
function piKeys(
  keybindings: KeybindingsManager,
  action: Keybinding,
): readonly string[] {
  const tokens: string[] = [];
  for (const key of keybindings.getKeys(action)) {
    const token = canonicalKeyId(key);
    if (token !== undefined) tokens.push(token);
  }
  return tokens;
}

/**
 * The prompt's keys: Pi's cancel and submit, then the reader's preview steps,
 * then Pi's editing keys. They are claimed in that order, as Pi's own input
 * tries them, so a key two of them name does the first. A preview step needs a
 * single key: a sequence would be typed into the query one key at a time.
 */
function compilePromptKeys(
  single: ReadonlyMap<string, Action>,
  keybindings: KeybindingsManager,
): Pick<Keymap, "promptControls" | "promptEdits"> {
  const controls = new Map<string, PromptControl>();
  const claim = (tokens: readonly string[], control: PromptControl): void => {
    for (const token of tokens) {
      if (!controls.has(token)) controls.set(token, control);
    }
  };
  claim(piKeys(keybindings, "tui.select.cancel"), "abort");
  claim(piKeys(keybindings, "tui.input.submit"), "finish");
  for (const [token, action] of single) {
    if (action === "searchPreviewNext" || action === "searchPreviewPrev") {
      claim([token], action);
    }
  }
  const edits = new Map<string, PromptEdit>();
  for (const [edit, action] of PROMPT_EDIT_ACTIONS) {
    for (const token of piKeys(keybindings, action)) {
      if (!controls.has(token) && !edits.has(token)) edits.set(token, edit);
    }
  }
  return { promptControls: controls, promptEdits: edits };
}

interface Resolution {
  readonly action?: Action;
  /** Keys held back while a longer sequence is still possible. */
  readonly pending: readonly string[];
}

const MODIFIER_PREFIX = /^(ctrl|shift|alt|super)\+/i;

const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;

/** Named keys, keyed by lowercase spelling, valued by the token they produce. */
const NAMED_KEYS: ReadonlyMap<string, string> = new Map([
  ["escape", "escape"],
  ["esc", "escape"],
  ["enter", "enter"],
  ["return", "enter"],
  ["tab", "tab"],
  ["space", "space"],
  ["backspace", "backspace"],
  ["delete", "delete"],
  ["home", "home"],
  ["end", "end"],
  ["pageup", "pageUp"],
  ["pagedown", "pageDown"],
  ["up", "up"],
  ["down", "down"],
  ["left", "left"],
  ["right", "right"],
  ...Array.from(
    { length: 12 },
    (_, index) => [`f${index + 1}`, `f${index + 1}`] as const,
  ),
]);

interface KeyOptions {
  /** pi-tui `parseKey`: a key id such as "ctrl+d" or "escape". */
  parseKey?(data: string): string | undefined;
  /** pi-tui `decodeKittyPrintable`: the character of a Kitty CSI-u sequence. */
  decodePrintable?(data: string): string | undefined;
}

interface Config {
  /** Key ids registered with Pi to open the reader; empty leaves only `/surf`. */
  readonly open: readonly string[];
  /**
   * Key that leaves the prompt for the reader while the prompt editor is in vim
   * NORMAL mode; null turns the prompt entry off.
   */
  readonly fromPrompt: string | null;
  /** Whether Pi's `hideThinkingBlock` starts thinking folded. */
  readonly thinkingHidden: boolean;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  readonly scrolloff: number;
  /** Columns Pi pads every transcript row with, from its `outputPad` setting. */
  readonly pad: number;
  readonly keys: Keymap;
}

type Mode = "normal" | "search" | "visual" | "visual-line" | "visual-block";

/** A `/` or `?` in progress: where it started, and the search it replaced. */
interface SearchPrompt {
  /** Cursor position the prompt opened at; cancelling returns there. */
  readonly anchor: Pos;
  /** The search before this prompt, put back when it is cancelled. */
  readonly previous: {
    readonly query: string | null;
    readonly wholeWord: boolean;
    readonly highlight: boolean;
    readonly forward: boolean;
    readonly scope: Bounds | null;
  };
}

/** `y` waiting for the motion or the object it copies. */
interface Operator {
  /** Digits typed before the operator. */
  readonly count: number;
  /** The key that started it, so `yy` and `y.` can still be found as sequences. */
  readonly key: string;
  /** `i` or `a` typed: the object prefix, waiting for the object's key. */
  readonly object: "i" | "a" | null;
}

/** A character motion waiting for its character, as `f` does. */
interface CharWaiting {
  readonly kind: CharMotion;
  /** Occurrences to pass, already multiplied by the operator's count. */
  readonly count: number;
}

/** A place remembered with `m<char>`: the cell it named and the message it is in. */
interface Mark {
  readonly pos: Pos;
  /** The marked row's text when the mark was set, as a stand-in when the row is gone. */
  readonly text: string;
  /**
   * Session entry whose rows held the mark, when the chat named one: the mark
   * lives that many rows into the entry, so it survives a reload or a branch
   * switch that moved every row.
   */
  readonly entry: string | null;
  readonly offset: number;
}

/** A mark as the session stores it. */
interface MarkRecord {
  readonly char: string;
  readonly entry: string | null;
  readonly offset: number;
  readonly row: number;
  readonly col: number;
  readonly text: string;
}

/**
 * What the reader keeps in the session: its marks and its jump list. Custom
 * entries are branch-scoped, so a branch switch brings back the marks and
 * jumps of the branch it lands on, not the ones left behind.
 */
interface ReaderRecord {
  readonly marks: readonly MarkRecord[];
  readonly jumps: readonly Pos[];
  readonly jumpIndex: number;
}

/** Session entry type that holds the reader's marks and jump list. */
const READER_ENTRY = "vim-surf-reader";

/**
 * Characters of a marked row the reader keeps. A mark is rewritten whenever the
 * jump list moves, so a whole row of minified output would be paid for again
 * on every jump; the start of the row is enough to name it in `/marks`.
 */
const MARK_TEXT_LIMIT = 200;

/** What a key after `m`, `` ` ``, `` g` ``, `'` or `g'` is for. */
type MarkWaiting =
  | "set"
  | "exact"
  | "exactKeepJumps"
  | "line"
  | "lineKeepJumps";

/** A visual selection that was left, so `gv` can put it back. */
interface VisualSelection {
  readonly mode: Mode;
  /** Both ends the selection had; `cursor` is where the cursor was left. */
  readonly anchor: Pos;
  readonly cursor: Pos;
  /** Last selection of a blockwise `$`; this is the column it asked for. */
  readonly wantCol: number | null;
}

type OpenTarget =
  /** `gx`: a URI with a scheme, or a path, for the system's own handler. */
  | { type: "open-uri"; uri: string }
  /** `gf`: a file at its line, for `$VISUAL`/`$EDITOR` when one is set. */
  | { type: "open-file"; path: string; line?: number };

/**
 * What the reader asks the command that opened it to do once it has closed:
 * quit Pi, or reload it. `force` skips a response still in flight, and `fresh`
 * restarts into an empty session, as vim's `:restart!` does.
 */
type Leave =
  | { type: "quit"; force: boolean }
  | { type: "restart"; fresh: boolean; force: boolean };

type Effect =
  | { type: "close"; insert: boolean }
  | Leave
  | { type: "copy"; text: string }
  | { type: "paste"; register: string | null; after: boolean }
  | { type: "notice"; text: string }
  | { type: "fold"; mode: FoldMode }
  | { type: "foldAll"; mode: FoldAllMode }
  | OpenTarget;

interface State {
  readonly lines: readonly string[];
  /** Message index per row; a change between two rows marks a new message. */
  readonly lineMeta: readonly number[];
  /** Per message index: true when the user sent it. */
  readonly userMessages: readonly boolean[];
  /**
   * Session entry id the row's message came from, per row; null before the
   * chat named one. Marks use it to find their row again after a reload or on
   * another branch, where row numbers have moved.
   */
  readonly lineAnchors: readonly (string | null)[];
  /** The visible part of its message each row came from; `y.` copies one as a block. */
  readonly lineParts: readonly unknown[];
  readonly cursor: Pos;
  /** Column a vertical motion aims for; null means the cursor column. */
  readonly wantCol: number | null;
  readonly top: number;
  readonly height: number;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  readonly scrolloff: number;
  /** Columns of Pi's `outputPad` left out of `lines`; the chat still draws them. */
  readonly pad: number;
  /** Digits typed before a key, or null when none are waiting. */
  readonly count: number | null;
  readonly mode: Mode;
  /** Other end of a visual selection. */
  readonly anchor: Pos | null;
  /** The last selection left behind, which `gv` reselects; null before one. */
  readonly lastVisual: VisualSelection | null;
  /** `i` or `a` typed in a selection, waiting for the object's key. */
  readonly visualObject: "i" | "a" | null;
  /**
   * The last yank, in the shape the clipboard takes: whole rows end with a
   * newline. `p` and `P` put it where there is no clipboard to read; null
   * before the first yank.
   */
  readonly register: string | null;
  /** Keys held back while a longer key sequence is still possible. */
  readonly pending: readonly string[];
  /** `y` waiting for the motion or the object it copies; null outside one. */
  readonly operator: Operator | null;
  /** Keys held back while a longer motion after the operator is still possible. */
  readonly operatorKeys: readonly string[];
  readonly charWaiting: CharWaiting | null;
  /**
   * The last `f`/`F`/`t`/`T` typed, which `;` and `,` repeat. Its `kind` is the
   * direction of that explicit motion: `;` repeats it and `,` reverses it, so
   * pressing `,` twice keeps going the same way, as vim's does.
   */
  readonly charSearch: {
    readonly kind: CharMotion;
    readonly char: string;
    /** Where the character was found, so a repeat skips it. */
    readonly at: Pos;
  } | null;
  readonly searchInput: string;
  /** Cursor offset in `searchInput`, on a grapheme boundary. */
  readonly searchCursor: number;
  /** The text the last `ctrl+w`/`ctrl+u`/`ctrl+k` removed, which `ctrl+y` puts back. */
  readonly searchKill: string;
  /** The `/` or `?` in progress; null outside one. */
  readonly prompt: SearchPrompt | null;
  readonly searchQuery: string | null;
  /** The selection a scoped search matches in; null matches the whole buffer. */
  readonly searchScope: Bounds | null;
  /** The query came from `*` / `#`, so it only matches whole words. */
  readonly searchWholeWord: boolean;
  /** Whether the query's matches are painted; `ctrl+l` turns that off. */
  readonly searchHighlight: boolean;
  readonly searchForward: boolean;
  /** Mode `/` and `?` return to when they finish. */
  readonly searchReturn: Mode;
  readonly following: boolean;
  /** Marks set with `m<char>`, by the character that names them. */
  readonly marks: ReadonlyMap<string, Mark>;
  /** `m`, `` ` `` or `'` typed, waiting for the mark's character. */
  readonly markWaiting: MarkWaiting | null;
  /**
   * Jump list, oldest first and holding one entry per row, with `jumpIndex` on
   * the entry the cursor stands on; `ctrl+o` steps back from it and `ctrl+i`
   * forward. The cursor can be off the list, on a row it reached without a
   * jump, and `ctrl+o` then records it before stepping back.
   */
  readonly jumps: readonly Pos[];
  readonly jumpIndex: number;
}

interface HandleResult {
  state: State;
  effect?: Effect;
}

interface CreateOptions {
  lineMeta?: readonly number[];
  userMessages?: readonly boolean[];
  /** Session entry id per row, which marks anchor to; empty without the chat. */
  lineAnchors?: readonly (string | null)[];
  /** The visible part of its message each row came from, for `y.`. */
  lineParts?: readonly unknown[];
  height?: number;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  scrolloff?: number;
  /** Columns of Pi's `outputPad` left out of `lines`. */
  pad?: number;
  /** Open on the last row following live output (default true). */
  follow?: boolean;
  /** Marks and jumps an earlier open recorded; empty on a first visit. */
  record?: ReaderRecord;
}

interface SliceRow {
  row: number;
  text: string;
  /** The chat's own rendering of this row, when the view has it. */
  styled?: string;
  /** Column of the cursor on this row (UTF-16 offset). */
  cursorCol?: number;
  /** Selected columns, end exclusive. */
  selection?: Range;
  /** Occurrences of the current search query. */
  matches: Range[];
}

interface Slice {
  top: number;
  total: number;
  /** Columns of Pi's left padding that the rows' text leaves out. */
  pad: number;
  rows: SliceRow[];
}

/** Motions an operator takes as its range; any other action drops the operator. */
const MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "down",
  "up",
  "left",
  "right",
  "wordNext",
  "wordPrev",
  "wordEnd",
  "bigWordNext",
  "bigWordPrev",
  "bigWordEnd",
  "wordEndBack",
  "bigWordEndBack",
  "lineStart",
  "lineEnd",
  "paragraphNext",
  "paragraphPrev",
  "matchBracket",
  "fileStart",
  "fileEnd",
  "userMessageNext",
  "userMessagePrev",
  "charNext",
  "charPrev",
  "tillNext",
  "tillPrev",
  "charNextRepeat",
  "charPrevRepeat",
]);

/** Motions that copy whole rows when an operator takes them. */
const LINEWISE_MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "down",
  "up",
  "fileStart",
  "fileEnd",
  "paragraphNext",
  "paragraphPrev",
  "userMessageNext",
  "userMessagePrev",
]);

/** Motions that leave the character they land on out of the operator's range. */
const EXCLUSIVE_MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "left",
  "right",
  "lineStart",
  "wordNext",
  "bigWordNext",
  "wordPrev",
  "bigWordPrev",
  "charPrev",
  "tillPrev",
]);

/** Exclusive motions that look ahead: stuck, they still keep the cursor's character. */
const FORWARD_MOTIONS: ReadonlySet<Action> = new Set<Action>([
  "right",
  "wordNext",
  "bigWordNext",
]);

/** The character motions, by the action their keys run. */
const CHAR_MOTIONS: ReadonlyMap<Action, CharMotion> = new Map<
  Action,
  CharMotion
>([
  ["charNext", "f"],
  ["charPrev", "F"],
  ["tillNext", "t"],
  ["tillPrev", "T"],
]);

/** Digits up to 9999, as vim counts are. */
const MAX_COUNT = 9999;

/** Where a motion ended, and whether its last step ran out of words to land on. */
interface MotionTarget {
  readonly pos: Pos & { want?: number };
  readonly ranOut: boolean;
}

/** Wider than any row, so `$` and `j` from `$` land on the last character. */
const MAX_COL = Number.MAX_SAFE_INTEGER;

interface Bounds {
  /** Top-left end of the selection. */
  start: Pos;
  /** Bottom-right end of the selection. */
  end: Pos;
  linewise: boolean;
  /** A rectangle between the two ends, not a run of characters. Its columns
   * are character offsets, so a row of wide characters is selected narrower
   * than the same rectangle over narrow ones. */
  block: boolean;
  /** A block whose right edge is each row's own end, as blockwise `$` leaves it. */
  toLineEnd: boolean;
}

const SELECT_MODES: Record<"select" | "selectLine" | "selectBlock", Mode> = {
  select: "visual",
  selectLine: "visual-line",
  selectBlock: "visual-block",
};

interface ChatTranscript {
  /** Text of each row, trimmed: motions, search and copies work on it. */
  lines: string[];
  /** Each row as the chat drew it, colors and all; the reader paints over it. */
  styled: string[];
  /** Message index per row; a change between two rows marks a new message. */
  meta: number[];
  /** Per message index: true when the user sent it. */
  user: boolean[];
  /** The block a fold key acts on for the row, when it belongs to one. */
  block: unknown[];
  /**
   * The visible part of its message each row came from, when the message stacks
   * several: an assistant message draws its thinking apart from its answer, so
   * `y.` copies one of them rather than both.
   */
  part: unknown[];
  /** Session entry id the row's message came from, per row; null when unnamed. */
  anchors: (string | null)[];
}

interface ChatLike {
  children: unknown[];
}

/** Containers already seen to draw nothing but their children, by identity. */
const stacked = new WeakSet<object>();

/** Cached plain lines for one rendered chat leaf at a given width and pad. */
interface BlockCache {
  readonly width: number;
  readonly pad: number;
  /** Snapshot of the styled rows the block last rendered. */
  readonly rows: readonly string[];
  /** Corresponding plain, dedented lines. */
  readonly lines: readonly string[];
  /** Whether any row in the block has non-whitespace content. */
  readonly nonBlank: boolean;
  /** The part of the block each row came from; empty when the block is one part. */
  readonly parts: readonly unknown[];
}

/** Per-block plain-text cache, keyed by chat child identity so GC reclaims dropped messages. */
const blockCache = new WeakMap<object, BlockCache>();

/** One rendered leaf block in document order. */
interface LeafEntry {
  readonly owner: object;
  readonly block: BlockCache;
}

/** A read transcript together with the leaf blocks that produced it. */
interface TranscriptSnapshot {
  readonly chat: ChatLike;
  readonly width: number;
  readonly pad: number;
  readonly leaves: readonly LeafEntry[];
  readonly transcript: ChatTranscript;
}

/** One axis of Pi's transcript scroll view, as far as the reader drives it. */
interface ChatScroll {
  readonly scrollTop: number;
  readonly isFollowingEnd: boolean;
  scrollTo(top: number, options?: { disableFollow?: boolean }): void;
}

/** What a fold key asks for. */
type FoldMode = "open" | "toggle" | "close";

const FOLD_MODES: Record<"openFold" | "toggleFold" | "closeFold", FoldMode> = {
  openFold: "open",
  toggleFold: "toggle",
  closeFold: "close",
};

/** What `zR` and `zM` ask for; every block goes one way, so no toggling. */
type FoldAllMode = Exclude<FoldMode, "toggle">;

const FOLD_ALL_MODES: Record<"openAllFolds" | "closeAllFolds", FoldAllMode> = {
  openAllFolds: "open",
  closeAllFolds: "close",
};

/** What one chat block folds: a tool output's body, or thinking. */
type FoldKind = "block" | "thinking";

/** Status text a fold reports. */
type FoldState =
  | "Expanded block"
  | "Collapsed block"
  | "Expanded blocks"
  | "Collapsed blocks"
  | "Thinking shown"
  | "Thinking hidden";

/** Status text folding every block of one kind reports. */
const FOLD_ALL_STATES: Record<FoldKind, Record<FoldAllMode, FoldState>> = {
  block: { open: "Expanded blocks", close: "Collapsed blocks" },
  thinking: { open: "Thinking shown", close: "Thinking hidden" },
};

/** Assistant messages whose thinking this reader folded, with the state it set. */
const thinkingFolds = new WeakMap<object, boolean>();

/**
 * How the reader colors a cursor cell, a selection and a search match. A paint
 * must keep the visible width of its text: the layouts count columns before
 * styling.
 */
interface PaintStyle {
  cursor(text: string): string;
  selection(text: string): string;
  match(text: string): string;
  /** The match the cursor sits in, painted apart from the others. */
  matchCurrent(text: string): string;
  /** Faint text, for the match count beside the search query. */
  dim(text: string): string;
}

/** Fallback colours when no theme is at hand: reverse video, underline. */
export const DEFAULT_STYLE: PaintStyle = {
  cursor: (text) => `\x1b[7m${text}\x1b[27m`,
  selection: (text) => `\x1b[48;5;236m${text}\x1b[49m`,
  match: (text) => `\x1b[4m${text}\x1b[24m`,
  matchCurrent: (text) => `\x1b[1m\x1b[7m${text}\x1b[27m\x1b[22m`,
  dim: (text) => `\x1b[2m${text}\x1b[22m`,
};

/**
 * The reader's paint with its cursor cell left to the terminal: a zero-width
 * marker moves Pi's hardware cursor onto the cell, and the cell keeps the
 * chat's own colours, as Pi's editor does when `showHardwareCursor` is on.
 */
function withCursorMarker(style: PaintStyle): PaintStyle {
  return { ...style, cursor: (text) => `${CURSOR_MARKER}${text}` };
}

/** pi-tui lays cards out counting a tab as 3 columns, so the reader draws it that way. */
const TAB = "   ";

/** Grapheme clusters: one cell per character the user sees, combining marks included. */
const GRAPHEMES = new Intl.Segmenter();

/** One grapheme of a row: what it draws, its source length in code units and its columns. */
interface Cell {
  text: string;
  units: number;
  width: number;
}

type Kind = "plain" | "cursor" | "selection" | "match" | "matchCurrent";

/** Printable ASCII runs need neither grapheme segmentation nor width lookup. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** ESC as a string, so the patterns below carry no control character in a literal. */
const ESC = String.fromCharCode(27);

/** Every attribute off; the chat's own colors are replayed after it. */
const RESET = `${ESC}[0m`;

/** CSI, OSC, APC/PM/SOS and the two-character escapes. */
const ESCAPE = new RegExp(
  `${ESC}(?:\\[[0-9:;<=>?]*[ -/]*[@-~]|[\\]_][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)|[PX^][^${ESC}]*${ESC}\\\\|.)`,
  "g",
);

/** APC markers (`\x1b_...`), positional and stripped from painted rows. */
const APC_ESCAPE = new RegExp(
  `${ESC}_[^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)`,
  "g",
);

const SGR = new RegExp(`^${ESC}\\[([0-9;:]*)m$`);

const SGR_RESET = new RegExp(`^${ESC}\\[(0|)m$`);

/** An escape sequence, or a grapheme of the plain text with its offset in it. */
type Item =
  | { esc: string }
  | { text: string; units: number; offset: number; width: number };

/** Rows the search box takes, the share of the width it wants, and its floor. */
const SEARCH_BOX_ROWS = 3;

const SEARCH_BOX_SHARE = 0.4;

const SEARCH_BOX_MIN_WIDTH = 32;

/** Columns and rows the box keeps clear of the chat's edges, as Pi's search does. */
const SEARCH_BOX_MARGIN = 1;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Region {
  top: number;
  left: number;
  right: number;
  bottom: number;
  rows: number;
  columns: number;
}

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

const KEY_OPTIONS: KeyOptions = {
  parseKey,
  decodePrintable: decodeKittyPrintable,
};

/** One open of the reader: Pi's overlay slot, the TUI it draws on, and its end. */
interface OverlayMount {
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

/** 0 = whitespace or end of row, 1 = punctuation, 2 = word character ([A-Za-z0-9_]). */
function charClass(ch: string | undefined): number {
  if (ch === undefined || /\s/.test(ch)) return 0;
  return /[\p{L}\p{N}_]/u.test(ch) ? 2 : 1;
}

/** Every row has a virtual newline after its last character. */
function nextPos(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col < (lines[pos.row]?.length ?? 0)) {
    return { row: pos.row, col: pos.col + 1 };
  }
  if (pos.row + 1 < lines.length) return { row: pos.row + 1, col: 0 };
  return null;
}

function prevPos(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
  if (pos.row > 0)
    return { row: pos.row - 1, col: lines[pos.row - 1]?.length ?? 0 };
  return null;
}

function lastPos(lines: readonly string[]): Pos {
  const row = Math.max(0, lines.length - 1);
  return { row, col: Math.max(0, (lines[row]?.length ?? 0) - 1) };
}

/** Class of a character for vim's WORDS: any run of non-blanks is one big word. */
function bigCharClass(ch: string | undefined): number {
  return ch === undefined || /\s/.test(ch) ? 0 : 1;
}

const classAt: ClassAt = (lines, pos) => charClass(lines[pos.row]?.[pos.col]);

const bigClassAt: ClassAt = (lines, pos) =>
  bigCharClass(lines[pos.row]?.[pos.col]);

const isEmptyRow = (lines: readonly string[], row: number): boolean =>
  (lines[row] ?? "").length === 0;

const isBlankRow = (lines: readonly string[], row: number): boolean =>
  (lines[row] ?? "").trim() === "";

/**
 * Start of the next word. Empty rows are stops of their own, like vim's; from
 * one the cursor moves on to the next word instead of staying put.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `W`.
 */
export function wordForward(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
): Pos {
  let pos: Pos | null = cur;
  const cls = classOf(lines, cur);
  if (cls !== 0) {
    while (pos !== null && classOf(lines, pos) === cls)
      pos = nextPos(lines, pos);
  } else if (isEmptyRow(lines, cur.row)) {
    pos = nextPos(lines, cur);
  }
  for (;;) {
    if (pos === null) return lastPos(lines);
    if (isEmptyRow(lines, pos.row) || classOf(lines, pos) !== 0) return pos;
    pos = nextPos(lines, pos);
  }
}

/**
 * Last character of the next word: the current word when the cursor sits inside
 * it.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `E`.
 */
export function wordEnd(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
): Pos {
  let pos = nextPos(lines, cur);
  if (pos === null) return cur;
  while (pos !== null && classOf(lines, pos) === 0) pos = nextPos(lines, pos);
  if (pos === null) return lastPos(lines);
  const cls = classOf(lines, pos);
  for (;;) {
    const next = nextPos(lines, pos);
    if (next === null || next.row !== pos.row || classOf(lines, next) !== cls) {
      return pos;
    }
    pos = next;
  }
}

/** The buffer's first character, or null when the cursor already sits on it. */
function firstCharacter(cur: Pos): Pos | null {
  const start: Pos = { row: 0, col: 0 };
  return comparePos(cur, start) <= 0 ? null : start;
}

/**
 * Start of the word before the cursor, skipping the whitespace in between.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `B`.
 */
export function wordBackward(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
): Pos {
  let pos = prevPos(lines, cur);
  while (
    pos !== null &&
    classOf(lines, pos) === 0 &&
    !isEmptyRow(lines, pos.row)
  ) {
    pos = prevPos(lines, pos);
  }
  if (pos === null) return { row: 0, col: 0 };
  if (isEmptyRow(lines, pos.row)) return { row: pos.row, col: 0 };
  const cls = classOf(lines, pos);
  for (;;) {
    const prev = prevPos(lines, pos);
    if (prev === null || prev.row !== pos.row || classOf(lines, prev) !== cls) {
      return pos;
    }
    pos = prev;
  }
}

/**
 * Last character of the word before the cursor, which is vim's `ge`: the run the
 * cursor sits in is skipped first, so the motion always goes backward.
 *
 * @param classOf - Word classes; `bigClassAt` makes this vim's `gE`.
 * @returns The first character of the buffer when there is no word before the
 *   cursor, and null when the cursor already sits there, where vim fails.
 */
export function wordEndBackward(
  lines: readonly string[],
  cur: Pos,
  classOf: ClassAt = classAt,
): Pos | null {
  let pos = prevPos(lines, cur);
  const cls = classOf(lines, cur);
  while (pos !== null && cls !== 0 && classOf(lines, pos) === cls) {
    pos = prevPos(lines, pos);
  }
  while (pos !== null && classOf(lines, pos) === 0) pos = prevPos(lines, pos);
  if (pos === null) return firstCharacter(cur);
  if (isEmptyRow(lines, pos.row)) return { row: pos.row, col: 0 };
  const target = classOf(lines, pos);
  for (;;) {
    const next = nextPos(lines, pos);
    if (
      next === null ||
      next.row !== pos.row ||
      classOf(lines, next) !== target
    )
      return pos;
    pos = next;
  }
}

/** `}`: the next blank row, which is what separates blocks in the chat; the last row when there is none. */
export function paragraphForward(lines: readonly string[], cur: Pos): Pos {
  for (let row = cur.row + 1; row < lines.length; row++) {
    if (isBlankRow(lines, row)) return { row, col: 0 };
  }
  return { row: Math.max(0, lines.length - 1), col: 0 };
}

/** `{`: the previous blank row, or the first row. */
export function paragraphBackward(lines: readonly string[], cur: Pos): Pos {
  for (let row = cur.row - 1; row >= 0; row--) {
    if (isBlankRow(lines, row)) return { row, col: 0 };
  }
  return { row: 0, col: 0 };
}

const isBracket = (char: string | undefined): char is string =>
  char !== undefined && Object.hasOwn(BRACKET_PAIRS, char);

/**
 * Position of the bracket that matches the one under the cursor, counting
 * nesting across the whole buffer; null when the cursor is not on a bracket or
 * the bracket is unclosed.
 */
export function matchingBracket(
  lines: readonly string[],
  cur: Pos,
): Pos | null {
  const char = lines[cur.row]?.[cur.col];
  if (!isBracket(char)) return null;
  const partner = BRACKET_PAIRS[char];
  const step = OPENING_BRACKETS.has(char) ? nextPos : prevPos;
  let depth = 0;
  for (let pos = step(lines, cur); pos !== null; pos = step(lines, pos)) {
    const current = lines[pos.row]?.[pos.col];
    if (current === char) depth++;
    else if (current === partner) {
      if (depth === 0) return pos;
      depth--;
    }
  }
  return null;
}

/** The first bracket on the row at or after `cur`; `%` uses it when the cursor is not on one. */
function bracketAhead(lines: readonly string[], cur: Pos): Pos | null {
  const line = lines[cur.row] ?? "";
  for (let col = cur.col; col < line.length; col++) {
    if (isBracket(line[col])) return { row: cur.row, col };
  }
  return null;
}

/** The word at or after the cursor on its row (letters, digits and underscore), or null. */
export function wordAt(lines: readonly string[], cur: Pos): string | null {
  const line = lines[cur.row] ?? "";
  let start = cur.col;
  while (start < line.length && !isWordChar(line[start])) start++;
  if (start >= line.length) return null;
  let end = start;
  while (end < line.length && isWordChar(line[end])) end++;
  return line.slice(start, end);
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}_]/u.test(char);

const comparePos = (a: Pos, b: Pos): number => a.row - b.row || a.col - b.col;

/**
 * Where a character motion lands, or null when the character is not on the
 * cursor's row. Character motions stay on their row, as vim's do.
 *
 * @param from - Position to search from; the search starts next to it.
 * @param char - The character to look for.
 * @param count - Occurrences to pass, at least one.
 */
export function charMotionTarget(
  lines: readonly string[],
  from: Pos,
  kind: CharMotion,
  char: string,
  count = 1,
): CharHit | null {
  const line = lines[from.row] ?? "";
  const forward = kind === "f" || kind === "t";
  const last = line.length - 1;
  let found = -1;
  for (let step = 0; step < Math.max(1, count); step++) {
    // The first search starts next to `from`, later ones past the last hit.
    const start =
      step === 0
        ? forward
          ? from.col + 1
          : from.col - 1
        : forward
          ? found + 1
          : found - 1;
    if (start < 0 || start > last) return null;
    found = forward ? line.indexOf(char, start) : line.lastIndexOf(char, start);
    if (found < 0) return null;
  }
  const col = kind === "t" ? found - 1 : kind === "T" ? found + 1 : found;
  return {
    pos: { row: from.row, col: clamp(col, 0, Math.max(0, last)) },
    at: { row: from.row, col: found },
  };
}

/** The cursor or the character last found, whichever a repeated search starts from. */
const searchStart = (cursor: Pos, at: Pos, forward: boolean): Pos =>
  (forward ? comparePos(at, cursor) > 0 : comparePos(at, cursor) < 0)
    ? at
    : cursor;

/** The bracket a text object names; `b`, `B` and the closing characters are aliases. */
function objectBracket(key: string): string | undefined {
  switch (key) {
    case "(":
    case ")":
    case "b":
      return "(";
    case "[":
    case "]":
      return "[";
    case "{":
    case "}":
    case "B":
      return "{";
    case "<":
    case ">":
      return "<";
  }
  return undefined;
}

/** Whether a token is the `i` or `a` that prefixes a text object. */
const isObjectPrefix = (token: string): token is "i" | "a" =>
  token === "i" || token === "a";

/**
 * The text `i` or `a` plus `key` selects around `cur`, repeated `count` times
 * forward as `2aw` does, except for tag blocks, whose count steps outward to
 * enclosing blocks as vim's does; null when the key names no object or none
 * surrounds the cursor.
 *
 * @param prefix - `i` for the inside of the object, `a` to include its delimiters.
 * @param key - The character typed after the prefix.
 */
export function textObject(
  lines: readonly string[],
  cur: Pos,
  prefix: "i" | "a",
  key: string,
  count = 1,
): TextObject | null {
  const around = prefix === "a";
  if (key === "t") return tagObject(lines, cur, around, count);
  let object = objectAt(lines, cur, around, key);
  if (object === null) return null;
  for (let step = 1; step < Math.max(1, count); step++) {
    const after = object.linewise
      ? { row: object.end.row + 1, col: 0 }
      : nextPos(lines, object.end);
    if (after === null || after.row >= lines.length) break;
    const next = objectAt(lines, after, around, key);
    if (next === null || next.linewise !== object.linewise) break;
    object = { start: object.start, end: next.end, linewise: object.linewise };
  }
  return object;
}

/** One text object, without the count a repeated `2aw` adds. */
function objectAt(
  lines: readonly string[],
  cur: Pos,
  around: boolean,
  key: string,
): TextObject | null {
  if (key === "w") return wordObject(lines, cur, false, around);
  if (key === "W") return wordObject(lines, cur, true, around);
  if (key === "p") return paragraphObject(lines, cur, around);
  const open = objectBracket(key);
  if (open !== undefined) return bracketObject(lines, cur, open, around);
  if (QUOTES.has(key)) return quoteObject(lines, cur, key, around);
  return null;
}

/** One tag block: where its open tag and its close tag start and end. */
interface TagBlock {
  /** The `<` of the open tag. */
  readonly open: Pos;
  /** The `>` of the open tag. */
  readonly openEnd: Pos;
  /** The `<` of the close tag. */
  readonly close: Pos;
  /** The `>` of the close tag. */
  readonly closeEnd: Pos;
}

/**
 * A tag, its name, and whether it closes; attribute values may hold `>`, and a
 * comment or a stray `<` matches nothing, as neither names a tag.
 */
const TAG_TOKEN = /<(\/?)([A-Za-z][\w.:-]*)(?:"[^"]*"|'[^']*'|[^>"'])*>/g;

/**
 * The tag blocks around the cursor, `count` steps out to enclosing blocks, as
 * vim's `it` and `at` do; null when no block encloses the cursor, when `count`
 * names none, or for the empty inside of an adjacent pair.
 *
 * @param around - Whether the tags themselves are part of the block.
 */
function tagObject(
  lines: readonly string[],
  cur: Pos,
  around: boolean,
  count: number,
): TextObject | null {
  const enclosing = tagBlocks(lines).filter(
    (block) =>
      comparePos(block.open, cur) <= 0 && comparePos(cur, block.closeEnd) <= 0,
  );
  enclosing.sort((a, b) => comparePos(b.open, a.open));
  const chosen = enclosing[Math.max(1, count) - 1];
  if (chosen === undefined) return null;
  if (around)
    return { start: chosen.open, end: chosen.closeEnd, linewise: false };
  const start = charAfter(lines, chosen.openEnd);
  const end = charBefore(lines, chosen.close);
  if (start === null || end === null || comparePos(end, start) < 0) return null;
  return { start, end, linewise: false };
}

/**
 * The character right after `pos`, which is the next row's first when `pos`
 * ends its row; null when the buffer ends there.
 */
function charAfter(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col + 1 < (lines[pos.row]?.length ?? 0))
    return { row: pos.row, col: pos.col + 1 };
  if (pos.row + 1 < lines.length) return { row: pos.row + 1, col: 0 };
  return null;
}

/**
 * The character right before `pos`, which is the previous row's last when
 * `pos` starts its row; null when no character precedes it.
 */
function charBefore(lines: readonly string[], pos: Pos): Pos | null {
  if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
  const row = pos.row - 1;
  const length = lines[row]?.length ?? 0;
  return row < 0 || length === 0 ? null : { row, col: length - 1 };
}

/**
 * Every tag block in the buffer. Names are matched case-insensitively and a
 * close tag pairs with the nearest open one of its name, so a stray close tag
 * and a tag with no close of its own (`<br>`, `<a/>`) form no block and stay
 * text inside their parent, as vim's tolerance does.
 */
function tagBlocks(lines: readonly string[]): TagBlock[] {
  const rowStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    rowStarts.push(offset);
    offset += line.length + 1;
  }
  const text = lines.join("\n");
  const posAt = (index: number): Pos => {
    let row = rowStarts.length - 1;
    while (row > 0 && rowStarts[row] > index) row--;
    return { row, col: index - rowStarts[row] };
  };
  const blocks: TagBlock[] = [];
  const opened = new Map<string, Array<{ at: Pos; end: Pos }>>();
  for (const token of text.matchAll(TAG_TOKEN)) {
    const name = (token[2] ?? "").toLowerCase();
    const start = token.index;
    const last = start + token[0].length - 1;
    const selfClosing = token[0].slice(0, -1).trimEnd().endsWith("/");
    if (token[1] === "") {
      if (selfClosing) continue;
      const stack = opened.get(name) ?? [];
      stack.push({ at: posAt(start), end: posAt(last) });
      opened.set(name, stack);
      continue;
    }
    const open = opened.get(name)?.pop();
    if (open === undefined) continue;
    blocks.push({
      open: open.at,
      openEnd: open.end,
      close: posAt(start),
      closeEnd: posAt(last),
    });
  }
  return blocks;
}

/**
 * The word or WORD around the cursor. With `around` the blanks after it are
 * included, or the blanks before it when the word ends its row.
 */
function wordObject(
  lines: readonly string[],
  cur: Pos,
  big: boolean,
  around: boolean,
): TextObject | null {
  const line = lines[cur.row] ?? "";
  if (line === "") return null;
  const classOf = big ? bigCharClass : charClass;
  const col = Math.min(cur.col, line.length - 1);
  const own = classOf(line[col]);
  let start = col;
  while (start > 0 && classOf(line[start - 1]) === own) start--;
  let end = col;
  while (end + 1 < line.length && classOf(line[end + 1]) === own) end++;
  const range = (first: number, last: number): TextObject => ({
    start: { row: cur.row, col: first },
    end: { row: cur.row, col: last },
    linewise: false,
  });
  if (!around) return range(start, end);
  if (own === 0) {
    // On blanks, `aw` takes the word after them, as vim's does.
    if (end + 1 >= line.length) return range(start, end);
    const word = classOf(line[end + 1]);
    let last = end + 1;
    while (last + 1 < line.length && classOf(line[last + 1]) === word) last++;
    return range(start, last);
  }
  let after = end + 1;
  while (after < line.length && classOf(line[after]) === 0) after++;
  if (after > end + 1) return range(start, after - 1);
  let before = start;
  while (before > 0 && classOf(line[before - 1]) === 0) before--;
  return range(before, end);
}

/**
 * The paragraph around the cursor. With `around` the blank rows after it are
 * included, or the blank rows before it when no blank row follows.
 */
function paragraphObject(
  lines: readonly string[],
  cur: Pos,
  around: boolean,
): TextObject | null {
  if (lines.length === 0) return null;
  const blank = isBlankRow(lines, cur.row);
  let start = cur.row;
  let end = cur.row;
  while (start > 0 && isBlankRow(lines, start - 1) === blank) start--;
  while (end + 1 < lines.length && isBlankRow(lines, end + 1) === blank) end++;
  if (around && !blank) {
    let after = end + 1;
    while (after < lines.length && isBlankRow(lines, after)) after++;
    if (after > end + 1) {
      end = after - 1;
    } else {
      let before = start - 1;
      while (before >= 0 && isBlankRow(lines, before)) before--;
      start = before + 1;
    }
  }
  return {
    start: { row: start, col: 0 },
    end: { row: end, col: Math.max(0, (lines[end]?.length ?? 0) - 1) },
    linewise: true,
  };
}

/** Every pair of `open` and `close` in the buffer, innermost last. */
function bracketPairs(
  lines: readonly string[],
  open: string,
  close: string,
): Array<{ open: Pos; close: Pos }> {
  const pairs: Array<{ open: Pos; close: Pos }> = [];
  const stack: Pos[] = [];
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row] ?? "";
    for (let col = 0; col < line.length; col++) {
      if (line[col] === open) stack.push({ row, col });
      else if (line[col] === close) {
        const at = stack.pop();
        if (at !== undefined) pairs.push({ open: at, close: { row, col } });
      }
    }
  }
  return pairs;
}

/**
 * The bracket block around the cursor. When no pair surrounds it, the first
 * pair after the cursor on its row is taken, as vim does.
 */
function bracketObject(
  lines: readonly string[],
  cur: Pos,
  open: string,
  around: boolean,
): TextObject | null {
  const pairs = bracketPairs(lines, open, BRACKET_CLOSERS[open] ?? open);
  let chosen: { open: Pos; close: Pos } | undefined;
  for (const pair of pairs) {
    if (comparePos(pair.open, cur) > 0 || comparePos(cur, pair.close) > 0)
      continue;
    if (chosen === undefined || comparePos(pair.open, chosen.open) > 0)
      chosen = pair;
  }
  chosen ??= pairs.find(
    (pair) => pair.open.row === cur.row && pair.open.col >= cur.col,
  );
  if (chosen === undefined) return null;
  if (around) return { start: chosen.open, end: chosen.close, linewise: false };
  const start = nextPos(lines, chosen.open);
  const end = prevPos(lines, chosen.close);
  if (start === null || end === null || comparePos(end, start) < 0) return null;
  return { start, end, linewise: false };
}

/**
 * The quoted string around the cursor, on its row. When the cursor is not
 * inside quotes, the first string after it on the row is taken.
 */
function quoteObject(
  lines: readonly string[],
  cur: Pos,
  quote: string,
  around: boolean,
): TextObject | null {
  const line = lines[cur.row] ?? "";
  const pairs: Array<{ open: number; close: number }> = [];
  let open = -1;
  for (let col = 0; col < line.length; col++) {
    if (line[col] !== quote || isEscaped(line, col)) continue;
    if (open < 0) {
      open = col;
    } else {
      pairs.push({ open, close: col });
      open = -1;
    }
  }
  const chosen =
    pairs.find((pair) => pair.open <= cur.col && cur.col <= pair.close) ??
    pairs.find((pair) => pair.open >= cur.col);
  if (chosen === undefined) return null;
  const start = around ? chosen.open : chosen.open + 1;
  const end = around ? chosen.close : chosen.close - 1;
  if (end < start) return null;
  return {
    start: { row: cur.row, col: start },
    end: { row: cur.row, col: end },
    linewise: false,
  };
}

/** Whether the character at `col` hides behind an odd number of backslashes. */
function isEscaped(line: string, col: number): boolean {
  let slashes = 0;
  for (let at = col - 1; at >= 0 && line[at] === "\\"; at--) slashes++;
  return slashes % 2 === 1;
}

/** A query with an uppercase character is case-sensitive, vim's smartcase. */
function isCaseSensitive(query: string): boolean {
  return query !== query.toLowerCase();
}

/** Compiled literal matcher for repeated line scans; case-sensitive needs no regex. */
type SearchMatcher =
  | { readonly literal: string }
  | { readonly pattern: RegExp };

/** Compile `query` once for a scan across many lines. */
function compileSearch(query: string): SearchMatcher {
  if (isCaseSensitive(query)) return { literal: query };
  return { pattern: new RegExp(escapeRegExp(query), "giu") };
}

/** Find every occurrence of a precompiled `matcher` in `line`, left to right. */
function findMatches(
  line: string,
  matcher: SearchMatcher,
  wholeWord: boolean,
): Range[] {
  const out: Range[] = [];
  if ("literal" in matcher) {
    const query = matcher.literal;
    const step = query.length;
    let from = 0;
    while (from <= line.length - step) {
      const start = line.indexOf(query, from);
      if (start < 0) break;
      const end = start + step;
      if (
        !wholeWord ||
        (!isWordChar(line[start - 1]) && !isWordChar(line[end]))
      ) {
        out.push({ start, end });
      }
      from = end;
    }
    return out;
  }
  const pattern = matcher.pattern;
  pattern.lastIndex = 0;
  for (
    let match = pattern.exec(line);
    match !== null;
    match = pattern.exec(line)
  ) {
    const start = match.index;
    const end = start + match[0].length;
    if (
      !wholeWord ||
      (!isWordChar(line[start - 1]) && !isWordChar(line[end]))
    ) {
      out.push({ start, end });
    }
  }
  return out;
}

/**
 * Every occurrence of `query` in `line`, left to right.
 *
 * @param wholeWord - Only count occurrences that stand as a word of their own,
 *   as `*` and `#` do.
 */
export function findInLine(
  line: string,
  query: string,
  wholeWord = false,
): Range[] {
  if (query === "") return [];
  return findMatches(line, compileSearch(query), wholeWord);
}

/** Binary search for `target` in a sorted list of positions, or -1 if absent. */
function findPosIndex(positions: readonly Pos[], target: Pos): number {
  let low = 0;
  let high = positions.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const diff = comparePos(positions[mid], target);
    if (diff === 0) return mid;
    if (diff < 0) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

/**
 * How many matches `query` has in the buffer, and which one the cursor sits on
 * (1-based, or 0 when it sits on none).
 *
 * @param wholeWord - Count only whole-word matches, as `*` and `#` do.
 */
export function searchCount(
  lines: readonly string[],
  cursor: Pos,
  query: string,
  wholeWord = false,
): { readonly index: number; readonly count: number } {
  if (query === "") return { index: 0, count: 0 };
  const matcher = compileSearch(query);
  let count = 0;
  let index = 0;
  for (let row = 0; row < lines.length; row++) {
    for (const hit of findMatches(lines[row] ?? "", matcher, wholeWord)) {
      count++;
      if (row === cursor.row && hit.start === cursor.col) index = count;
    }
  }
  return { index, count };
}

/** A query is literal text, so its regex metacharacters must not act. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether `hit` lies inside `scope`: its row is one the scope covers and both
 * of its ends are in the selected columns of that row. A word running past the
 * selection's edge is not a match.
 */
function scopeHolds(
  scope: Bounds,
  row: number,
  text: string,
  hit: Range,
): boolean {
  if (row < scope.start.row || row > scope.end.row) return false;
  const allowed = selectionOnRow(text, row, scope);
  return hit.start >= allowed.start && hit.end <= allowed.end;
}

/**
 * First match after (or before) the cursor, wrapping around the buffer or,
 * with a `scope`, the rows and columns it selects.
 *
 * @param scope - Selection a scoped search stays inside; null searches every row.
 */
function searchFrom(
  lines: readonly string[],
  cur: Pos,
  query: string,
  forward: boolean,
  wholeWord = false,
  scope: Bounds | null = null,
): Pos | null {
  if (query === "" || lines.length === 0) return null;
  const first = clamp(scope?.start.row ?? 0, 0, lines.length - 1);
  const last = clamp(scope?.end.row ?? lines.length - 1, 0, lines.length - 1);
  const rowCount = last - first + 1;
  // A cursor outside the scope has no column to start after, so the scan just
  // covers the scope's rows from its top.
  const from = cur.row >= first && cur.row <= last ? cur.row : null;
  const origin = from ?? first;
  const matcher = compileSearch(query);
  // One step past the last row revisits the origin row, where a match before
  // the cursor is found when nothing else follows the cursor.
  for (let step = 0; step <= rowCount; step++) {
    const offset = forward ? step : -step;
    const row =
      first + ((((origin - first + offset) % rowCount) + rowCount) % rowCount);
    const text = lines[row] ?? "";
    const hits = findMatches(text, matcher, wholeWord).filter((hit) => {
      if (scope !== null && !scopeHolds(scope, row, text, hit)) return false;
      if (step !== 0 || from === null) return true;
      return forward ? hit.start > cur.col : hit.start < cur.col;
    });
    const hit = forward ? hits[0] : hits[hits.length - 1];
    if (hit !== undefined) return { row, col: hit.start };
  }
  return null;
}

/**
 * The fenced code block that contains `row`, without its fences or the fence's
 * indentation; null when the row is outside one. Fences come from the text
 * itself, so a block Pi's Markdown renderer already drew (indented, fences
 * dropped) is not found.
 */
export function codeBlockAt(
  lines: readonly string[],
  row: number,
): string | null {
  let open = -1;
  let marker = "";
  let indent = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const match = FENCE.exec(line);
    if (match === null) continue;
    if (open < 0) {
      open = index;
      marker = match[1];
      indent = /^\s*/.exec(line)?.[0] ?? "";
      continue;
    }
    if (match[1] !== marker) continue;
    if (row >= open && row <= index)
      return fenceBody(lines, open, index, indent);
    open = -1;
  }
  // An unterminated block runs to the end of the buffer.
  return open >= 0 && row >= open
    ? fenceBody(lines, open, lines.length, indent)
    : null;
}

/** The rows between two fences without the fence's own indentation, so pasted code keeps its columns. */
function fenceBody(
  lines: readonly string[],
  open: number,
  close: number,
  indent: string,
): string {
  return lines
    .slice(open + 1, close)
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n");
}

function count(text: string, char: string): number {
  let total = 0;
  for (const current of text) if (current === char) total++;
  return total;
}

/** A URI or path without the punctuation that follows it, and without a bracket it does not close. */
function trimUri(uri: string): string {
  let text = uri;
  for (;;) {
    if (TRAILING_PUNCTUATION.test(text)) {
      text = text.slice(0, -1);
      continue;
    }
    const last = text[text.length - 1];
    const open = last === undefined ? undefined : CLOSING_BRACKETS[last];
    if (open === undefined || count(text, last) <= count(text, open))
      return text;
    text = text.slice(0, -1);
  }
}

/** A path with an optional `:line`; null for text a path cannot hold, a URI among it. */
function parseFileRef(text: string): FileRef | null {
  // A path holds no URI: `mailto:me@x.com` and `-https://x/y` both end here.
  if (isUri(text) || AUTHORITY.test(text)) return null;
  const parts = PATH_LINE.exec(text);
  if (parts === null) return null;
  const path = parts[1];
  if (!IS_PATH_TEXT.test(path) || DOT_PATH.test(path)) return null;
  return parts[2] === undefined ? { path } : { path, line: Number(parts[2]) };
}

/**
 * A path, when `text` is one; a bare word is prose unless it has a slash or a
 * file extension.
 */
function pathOf(text: string): FileRef | null {
  const ref = parseFileRef(text);
  if (ref === null) return null;
  return ref.path.includes("/") || FILE_EXTENSION.test(ref.path) ? ref : null;
}

/** The run of path characters around `col`, with its `:line` and `:column`; empty off a path. */
function pathRun(line: string, col: number): string {
  if (col < 0 || col >= line.length || !IN_PATH.test(line[col])) return "";
  let start = col;
  while (start > 0 && IN_PATH.test(line[start - 1])) start--;
  let end = col + 1;
  while (end < line.length && IN_PATH.test(line[end])) end++;
  return line.slice(start, end);
}

/** The file path (with an optional `:line`) under `col`; null for URIs, plain words and spaces. */
export function fileAt(line: string, col: number): FileRef | null {
  const run = pathRun(line, col);
  return run === "" ? null : pathOf(run);
}

/** The URI or file path whose own cells cover `col`; null when no target holds it. */
function uriRun(line: string, col: number): string | null {
  for (const match of line.matchAll(URI_PATTERN)) {
    const start = match.index;
    const uri = trimUri(match[0]);
    if (!isUri(uri)) continue;
    if (col >= start && col < start + uri.length) return uri;
  }
  return fileAt(line, col)?.path ?? null;
}

/** Whether the cell at `col` could be part of a target of its own. */
const pathCell = (line: string, col: number): boolean =>
  col >= 0 && col < line.length && IN_PATH.test(line[col]);

/** The URI or file path under `col`, without its `:line`; null for a plain word. */
export function uriAt(line: string, col: number): string | null {
  const own = uriRun(line, col);
  if (own !== null || pathCell(line, col)) return own;
  // A wrapper character -- `(`, `<`, a quote or a backtick -- belongs to the
  // target it opens, as vim's own `<cfile>` takes it.
  return uriRun(line, col + 1);
}

/** An OSC 8 hyperlink, whose second field is the URL it opens and empty to close one. */
const HYPERLINK = new RegExp(
  `^${ESC}\\]8;[^;]*;([^\\x07${ESC}]*)(?:\\x07|${ESC}\\\\)$`,
);

/**
 * The link target covering `col` of a chat row; null where the row draws no
 * link. Pi puts a markdown link's URL in an OSC 8 escape around its label, so
 * the URL is nowhere in the row's text that a cursor can reach.
 *
 * @param styled - The chat's own rendering of the row, escapes and Pi's pad included.
 * @param pad - Columns Pi pads the row's text with, which the reader's text leaves out.
 * @param col - Column of the target, counted in the reader's own text.
 */
export function linkAt(
  styled: string,
  pad: number,
  col: number,
): string | null {
  let url = "";
  let used = 0;
  for (const item of items(styled)) {
    if ("esc" in item) {
      const match = HYPERLINK.exec(item.esc);
      if (match !== null) url = match[1];
      continue;
    }
    const start = used - pad;
    if (url !== "" && col >= start && col < start + item.width) return url;
    used += item.width;
  }
  return null;
}

/** The one URI or file path `text` names, without its `:line`; null when it holds more. */
function targetOf(text: string): string | null {
  if (WHOLE_URI.test(text) && isUri(text)) return text;
  return pathOf(text)?.path ?? null;
}

/** The target under the cursor: the link the chat drew, else the text the row shows. */
function uriUnder(state: State, styled: readonly string[]): string | null {
  const row = state.cursor.row;
  const linked = linkAt(styled[row] ?? "", state.pad, state.cursor.col);
  return (
    (linked === null ? null : targetOf(linked)) ??
    uriAt(state.lines[row] ?? "", state.cursor.col)
  );
}

/** One character the user can see: a single grapheme that is not a control character. */
const isPrintable = (text: string): boolean =>
  [...text].length === 1 && !/\p{C}/u.test(text);

/** The token a printable character arrives as: a space types as `space`. */
const charToken = (char: string): string => (char === " " ? "space" : char);

/** The character a token types, or null for a key that types none. */
function typedChar(token: string): string | null {
  const char = token === "space" ? " " : token;
  return [...char].length === 1 ? char : null;
}

/**
 * Canonical key id for a settings value, or undefined when no key matches.
 * Single uppercase characters stay as they are: vim's `G` and `V` are
 * shift+letter, and the reader's tokens keep that spelling.
 */
export function canonicalKeyId(raw: string): string | undefined {
  const text = raw.trim();
  if (text === "") return undefined;
  if (isPrintable(text)) return charToken(text);
  let rest = text;
  const seen = new Set<string>();
  for (
    let match = MODIFIER_PREFIX.exec(rest);
    match;
    match = MODIFIER_PREFIX.exec(rest)
  ) {
    const modifier = match[1].toLowerCase();
    if (seen.has(modifier)) return undefined;
    seen.add(modifier);
    rest = rest.slice(match[0].length);
  }
  const base =
    rest.length === 1
      ? charToken(rest.toLowerCase())
      : NAMED_KEYS.get(rest.toLowerCase());
  if (base === undefined) return undefined;
  // Vim spells shift+letter as the uppercase letter, and so does the token set.
  if (seen.size === 1 && seen.has("shift") && /^[a-z]$/.test(base)) {
    return base.toUpperCase();
  }
  return [...MODIFIERS.filter((modifier) => seen.has(modifier)), base].join(
    "+",
  );
}

/**
 * Tokens one key spec stands for: `"ctrl+d"` and `"G"` are one token, `"gg"`
 * two. Undefined when a character or a name is not a key.
 */
export function parseKeySpec(spec: string): readonly string[] | undefined {
  const key = canonicalKeyId(spec);
  if (key !== undefined) return [key];
  const chars = [...spec.trim()];
  // `+` is a modifier separator, so a sequence never contains one:
  // `ctrl+ctrld` is a typo, not eight keys.
  if (chars.length < 2 || chars.includes("+")) return undefined;
  return chars.every(isPrintable) ? chars : undefined;
}

/**
 * Compile `vimSurf.keys` over the defaults.
 *
 * @param overrides - The `vimSurf.keys` object; each entry replaces that action's keys.
 * @param keybindings - Pi's keybindings, which the search prompt edits, submits
 *   and aborts by; defaults to the bindings Pi installed for this session.
 * @throws Error naming the offending property: unknown action, invalid key, or
 *   two actions on one sequence.
 */
export function compileKeys(
  overrides: Record<string, unknown> = {},
  keybindings: KeybindingsManager = getKeybindings(),
): Keymap {
  for (const name of Object.keys(overrides)) {
    if (!ACTIONS.includes(name as Action)) {
      throw new Error(
        `vimSurf.keys.${name}: not an action (${ACTIONS.join(", ")})`,
      );
    }
  }
  const sequences = new Map<string, Action>();
  const prefixes = new Set<string>();
  const single = new Map<string, Action>();
  for (const action of ACTIONS) {
    const value =
      overrides[action] === undefined
        ? DEFAULT_KEYS[action]
        : overrides[action];
    for (const spec of specsOf(value, `vimSurf.keys.${action}`)) {
      const tokens = parseKeySpec(spec);
      if (tokens === undefined) {
        throw new Error(
          `vimSurf.keys.${action}: ${JSON.stringify(spec)} is not a key`,
        );
      }
      const joined = tokens.join(SEP);
      const owner = sequences.get(joined);
      if (owner === action) continue;
      if (owner !== undefined) {
        throw new Error(
          `vimSurf.keys.${action}: ${JSON.stringify(spec)} is already bound to ${owner}`,
        );
      }
      sequences.set(joined, action);
      if (tokens.length === 1) single.set(joined, action);
      for (let length = 1; length < tokens.length; length++) {
        prefixes.add(tokens.slice(0, length).join(SEP));
      }
    }
  }
  return {
    actions: sequences,
    prefixes,
    single,
    ...compilePromptKeys(single, keybindings),
  };
}

/** A settings value: one key spec, or a list of them for the same action. */
function specsOf(value: unknown, name: string): readonly string[] {
  if (typeof value === "string") return [value];
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string")
  ) {
    return value;
  }
  throw new Error(`${name}: expected a key or a list of keys`);
}

/**
 * Feed one key token to the keymap: complete an action, hold the keys for a
 * longer sequence, or drop them. Keys that matched nothing start over, so `gg`
 * typed first and then `j` still moves down.
 *
 * @param immediate - Run a complete key at once even though a longer sequence
 *   starts with it. Visual modes set this so `y` yanks instead of waiting.
 */
export function resolveKeys(
  keymap: Keymap,
  pending: readonly string[],
  token: string,
  immediate = false,
): Resolution {
  const tokens = [...pending, token];
  const joined = tokens.join(SEP);
  const action = keymap.actions.get(joined);
  if (action !== undefined && (immediate || !keymap.prefixes.has(joined))) {
    return { action, pending: [] };
  }
  if (keymap.prefixes.has(joined)) return { pending: tokens };
  if (pending.length > 0) return resolveKeys(keymap, [], token);
  return { pending: [] };
}

/** One chunk of terminal input as reader tokens; pasted text is one token per character. */
export function normalizeKey(data: string, options: KeyOptions = {}): string[] {
  if (data === "") return [];
  const key = options.decodePrintable?.(data) ?? options.parseKey?.(data);
  // pi-tui's ids and the settings' ids meet in one canonical spelling.
  if (key !== undefined) return [canonicalKeyId(key) ?? key];
  // A single character pi-tui does not name (non-ASCII) and pasted text: one
  // token per code point. Escape sequences fail `isPrintable` and stay dropped.
  const chars = [...data];
  return chars.every(isPrintable) ? chars.map(charToken) : [];
}

/**
 * Read and validate the `vimSurf` settings.
 *
 * @param settings - Parsed `settings.json`.
 * @throws Error naming the offending property when a value is not a key id.
 */
export function readConfig(settings: unknown): Config {
  const thinkingHidden =
    isRecord(settings) && settings.hideThinkingBlock === true;
  // Pi pads the transcript by its `outputPad` setting, 0 or 1; its own
  // `getOutputPad` treats anything but 0 as 1.
  const pad = isRecord(settings) && settings.outputPad === 0 ? 0 : 1;
  const raw = isRecord(settings) ? settings[SETTINGS_KEY] : undefined;
  if (raw === undefined) {
    return {
      open: [...ENTRY_KEYS.open],
      fromPrompt: ENTRY_KEYS.fromPrompt[0],
      thinkingHidden,
      scrolloff: DEFAULT_SCROLLOFF,
      pad,
      keys: compileKeys(),
    };
  }
  if (!isRecord(raw)) throw new Error(`${SETTINGS_KEY} must be an object`);
  for (const name of Object.keys(raw)) {
    if (
      name !== "open" &&
      name !== "fromPrompt" &&
      name !== "scrolloff" &&
      name !== "keys"
    ) {
      throw new Error(
        `${SETTINGS_KEY}.${name}: not a setting (open, fromPrompt, scrolloff, keys)`,
      );
    }
  }
  const keys = raw.keys ?? {};
  if (!isRecord(keys))
    throw new Error(`${SETTINGS_KEY}.keys must be an object`);
  return {
    open: openKeys(raw.open),
    fromPrompt: promptKey(raw.fromPrompt),
    thinkingHidden,
    scrolloff: scrolloffSetting(raw.scrolloff),
    pad,
    keys: compileKeys(keys),
  };
}

/**
 * Read `<agentDir>/settings.json`. The file is read directly because Pi refuses
 * action calls while extensions load, and the open keys must be known before
 * the shortcut is registered.
 *
 * @param agentDir - Pi's agent directory, normally `~/.pi/agent`.
 * @param readFile - Reads a file, or returns undefined when there is none.
 */
export function loadConfig(
  agentDir: string,
  readFile: (path: string) => string | undefined,
): Config {
  const raw = readFile(join(agentDir, SETTINGS_FILE));
  if (raw === undefined) return readConfig({});
  let settings: unknown;
  try {
    settings = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${SETTINGS_FILE} is not valid JSON: ${reason}`);
  }
  return readConfig(settings);
}

/** `vimSurf.scrolloff`: rows kept above and below the cursor. */
function scrolloffSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_SCROLLOFF;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `${SETTINGS_KEY}.scrolloff: ${JSON.stringify(value)} is not a whole number of rows`,
    );
  }
  return value;
}

/** `vimSurf.fromPrompt`: a key id, null to turn the prompt entry off. */
function promptKey(value: unknown): string | null {
  if (value === undefined) return ENTRY_KEYS.fromPrompt[0];
  if (value === null || value === false) return null;
  const key = typeof value === "string" ? canonicalKeyId(value) : undefined;
  if (key === undefined) {
    throw new Error(
      `${SETTINGS_KEY}.fromPrompt: ${JSON.stringify(value)} is not a key or null`,
    );
  }
  return key;
}

function openKeys(value: unknown): readonly string[] {
  if (value === undefined) return [...ENTRY_KEYS.open];
  const list = Array.isArray(value) ? value : [value];
  return list.map((entry) => {
    const key = typeof entry === "string" ? canonicalKeyId(entry) : undefined;
    if (key === undefined) {
      throw new Error(
        `${SETTINGS_KEY}.open: ${JSON.stringify(entry)} is not a key`,
      );
    }
    return key;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Start a reader on `lines`.
 *
 * @param lines - Transcript rows.
 * @param options - Buffer metadata, viewport height and whether to open following.
 */
export function createState(
  lines: readonly string[],
  options: CreateOptions = {},
): State {
  const state: State = {
    lines: [...lines],
    lineMeta: [...(options.lineMeta ?? [])],
    userMessages: [...(options.userMessages ?? [])],
    lineAnchors: [...(options.lineAnchors ?? [])],
    lineParts: [...(options.lineParts ?? [])],
    cursor: { row: 0, col: 0 },
    wantCol: null,
    top: 0,
    height: Math.max(1, options.height ?? 20),
    scrolloff: Math.max(0, Math.floor(options.scrolloff ?? DEFAULT_SCROLLOFF)),
    pad: Math.max(0, Math.floor(options.pad ?? 0)),
    count: null,
    mode: "normal",
    anchor: null,
    lastVisual: null,
    visualObject: null,
    register: null,
    pending: [],
    operator: null,
    operatorKeys: [],
    charWaiting: null,
    charSearch: null,
    searchInput: "",
    searchCursor: 0,
    searchKill: "",
    prompt: null,
    searchQuery: null,
    searchScope: null,
    searchWholeWord: false,
    searchHighlight: true,
    searchForward: true,
    searchReturn: "normal",
    following: false,
    marks: marksOf(options.record),
    markWaiting: null,
    jumps: [...(options.record?.jumps ?? [])],
    jumpIndex: options.record?.jumpIndex ?? -1,
  };
  return (options.follow ?? true)
    ? move(state, { row: lastRow(state), col: 0 })
    : state;
}

/** Replace the buffer (live output). A following reader stays on the new last row. */
export function setLines(
  state: State,
  lines: readonly string[],
  lineMeta: readonly number[],
  userMessages: readonly boolean[],
  lineAnchors: readonly (string | null)[] = [],
  lineParts: readonly unknown[] = [],
): State {
  const next: State = {
    ...state,
    lines: [...lines],
    lineMeta: [...lineMeta],
    userMessages: [...userMessages],
    lineAnchors: [...lineAnchors],
    lineParts: [...lineParts],
  };
  if (state.following) {
    return scroll({
      ...next,
      cursor: { row: lastRow(next), col: 0 },
      wantCol: null,
    });
  }
  const row = clamp(state.cursor.row, 0, lastRow(next));
  return clampTop({
    ...next,
    cursor: { row, col: clampCol(next, row, state.cursor.col) },
  });
}

/** Put the cursor on the start of `row`, clamped to the buffer, as a jump. */
function jumpTo(state: State, row: number): State {
  return jumped(state, {
    row: clamp(Math.floor(row), 0, lastRow(state)),
    col: 0,
  });
}

/**
 * Resize the viewport, keeping the cursor visible.
 *
 * @param state - Reader state.
 * @param height - Rows the transcript may use.
 */
export function setHeight(state: State, height: number): State {
  return keepVisible({ ...state, height: Math.max(1, Math.floor(height)) });
}

/**
 * Scroll the viewport just enough to keep the cursor on screen. Re-reading the
 * chat or resizing the overlay uses this, not `scroll`, so the margin of
 * `scrolloff` cannot move a viewport that nothing scrolled -- an explicit `zt`
 * or the position the reader opened at stay put until the cursor moves.
 */
function keepVisible(state: State): State {
  let top = state.top;
  if (state.cursor.row < top) top = state.cursor.row;
  if (state.cursor.row >= top + state.height)
    top = state.cursor.row - state.height + 1;
  return clampTop({ ...state, top });
}

/**
 * The rows on screen with their cursor, selection and match columns.
 *
 * @param state - Reader state.
 */
export function visibleSlice(state: State): Slice {
  const query = state.searchQuery ?? "";
  const matcher =
    state.searchHighlight && query !== "" ? compileSearch(query) : null;
  const scope = state.searchScope;
  const bounds = selectionBounds(state);
  const rows: SliceRow[] = [];
  const end = Math.min(state.lines.length, state.top + state.height);
  for (let row = state.top; row < end; row++) {
    const text = state.lines[row] ?? "";
    const found =
      matcher === null ? [] : findMatches(text, matcher, state.searchWholeWord);
    const slice: SliceRow = {
      row,
      text,
      matches:
        scope === null
          ? found
          : found.filter((hit) => scopeHolds(scope, row, text, hit)),
    };
    if (row === state.cursor.row) slice.cursorCol = state.cursor.col;
    if (bounds !== null && row >= bounds.start.row && row <= bounds.end.row) {
      slice.selection = selectionOnRow(text, row, bounds);
    }
    rows.push(slice);
  }
  return { top: state.top, total: state.lines.length, pad: state.pad, rows };
}

/** The selected columns of one row, end exclusive; the paint and the copy share it. */
function selectionOnRow(text: string, row: number, bounds: Bounds): Range {
  if (bounds.block) {
    return {
      start: Math.min(bounds.start.col, text.length),
      end: bounds.toLineEnd
        ? text.length
        : Math.min(bounds.end.col + 1, text.length),
    };
  }
  if (bounds.linewise) return { start: 0, end: Math.max(1, text.length) };
  const start = row === bounds.start.row ? bounds.start.col : 0;
  const end = row === bounds.end.row ? bounds.end.col + 1 : text.length;
  return {
    start: Math.min(start, text.length),
    end: Math.min(end, text.length),
  };
}

/**
 * Handle one key token: hold it for a sequence, type into the search prompt, or
 * run the action it completes.
 *
 * @param state - Reader state.
 * @param token - Key token, as `normalizeKey` produces it.
 * @param keymap - Compiled keys.
 * @param styled - The chat's own rendering per transcript row, as the reader
 * last read it; empty when it is unknown.
 */
export function handleKey(
  state: State,
  token: string,
  keymap: Keymap,
  styled: readonly string[] = [],
): HandleResult {
  if (state.mode === "search") return handleSearchKey(state, token, keymap);
  if (state.charWaiting !== null) return takeCharArgument(state, token);
  if (state.markWaiting !== null) {
    return takeMarkKey(state, token, state.markWaiting);
  }
  if (state.operator !== null) {
    return handleOperatorKey(state, state.operator, token, keymap);
  }
  if (state.visualObject !== null) {
    return selectObject(state, state.visualObject, token);
  }
  const visual = state.mode !== "normal";
  const held = state.pending.length > 0;
  // `y` opens its operator before the keymap sees it: `y` is also the start of
  // `yy` and `y.`, so the keymap alone would only ever hold it.
  if (!(visual || held) && keymap.single.get(token) === "yank") {
    return startOperator(state, token);
  }
  // In a selection `i` and `a` name a text object, as vim's visual mode does.
  if (visual && !held && isObjectPrefix(token)) {
    return { state: { ...state, visualObject: token } };
  }
  // Digits in front of a key repeat it; `0` without a count is the line start.
  if (!held && isCountDigit(token, state.count)) {
    return { state: { ...state, count: extendCount(state.count, token) } };
  }
  const resolution = resolveKeys(keymap, state.pending, token, visual);
  if (resolution.action === undefined) {
    return { state: { ...state, pending: resolution.pending } };
  }
  // Esc drops keys held for a sequence or a count instead of closing the reader.
  if ((held || state.count !== null) && resolution.action === "cancel") {
    return { state: { ...state, pending: [], count: null } };
  }
  return runAction(
    { ...state, pending: [], count: null },
    countedAction(resolution.action, state.count !== null),
    state.count ?? undefined,
    styled,
  );
}

/** `y`: hold the operator until its motion, object or second key arrives. */
function startOperator(state: State, key: string): HandleResult {
  return {
    state: {
      ...state,
      operator: { count: state.count ?? 1, key, object: null },
      operatorKeys: [],
      count: null,
      pending: [],
    },
  };
}

/** Drop the operator and everything held for it. */
function clearOperator(state: State): State {
  return {
    ...state,
    operator: null,
    operatorKeys: [],
    charWaiting: null,
    count: null,
  };
}

/**
 * A key after `y`: a count, a character motion's character, a text object, or
 * the motion the yank covers. Anything else drops the operator.
 */
function handleOperatorKey(
  state: State,
  operator: Operator,
  token: string,
  keymap: Keymap,
): HandleResult {
  if (token === "escape") return { state: clearOperator(state) };
  if (operator.object !== null) {
    const object = textObject(
      state.lines,
      state.cursor,
      operator.object,
      token,
      operator.count * (state.count ?? 1),
    );
    if (object === null) return { state: clearOperator(state) };
    return object.linewise
      ? copyRows(state, object.start.row, object.end.row)
      : copyRange(state, object.start, object.end);
  }
  if (state.operatorKeys.length === 0 && isObjectPrefix(token)) {
    return { state: { ...state, operator: { ...operator, object: token } } };
  }
  if (isCountDigit(token, state.count)) {
    return { state: { ...state, count: extendCount(state.count, token) } };
  }
  const times = operator.count * (state.count ?? 1);
  // The operator's own key is still a prefix, so `yy` and `y.` resolve as the
  // sequences the settings bind; a key that starts no sequence resolves alone.
  const held =
    state.operatorKeys.length > 0 ? state.operatorKeys : [operator.key];
  const resolution = resolveKeys(keymap, held, token, false);
  if (resolution.action === undefined) {
    return { state: { ...state, operatorKeys: resolution.pending } };
  }
  const action = countedAction(
    resolution.action,
    state.count !== null || operator.count > 1,
  );
  const moved: State = { ...state, operatorKeys: [], count: null };
  const kind = CHAR_MOTIONS.get(action);
  if (kind !== undefined) {
    return { state: { ...moved, charWaiting: { kind, count: times } } };
  }
  if (action === "charNextRepeat" || action === "charPrevRepeat") {
    return repeatOperatorCharSearch(moved, action, times);
  }
  if (action === "yankLine") {
    return copyRows(state, state.cursor.row, state.cursor.row + times - 1);
  }
  if (action === "yankCode") return runAction(clearOperator(state), "yankCode");
  // The percent jump is absolute, so a repeated motion would not scale it.
  if (action === "percentJump") {
    return copyRows(moved, state.cursor.row, percentRow(moved, times));
  }
  if (!MOTIONS.has(action)) return { state: clearOperator(moved) };
  const target = motionTarget(moved, action, times);
  if (target === null) return nothingToYank(moved);
  if (LINEWISE_MOTIONS.has(action)) {
    const [start, end] = linewiseRows(
      moved.lines,
      action,
      state.cursor.row,
      target.pos.row,
    );
    return copyRows(moved, start, end);
  }
  return copyTo(
    moved,
    target.pos,
    !EXCLUSIVE_MOTIONS.has(action) || target.ranOut,
    FORWARD_MOTIONS.has(action),
  );
}

/**
 * The character after `f`, `F`, `t` or `T`: run the motion, or drop it when the
 * key is not a character.
 */
function takeCharArgument(state: State, token: string): HandleResult {
  const waiting = state.charWaiting;
  if (waiting === null) return { state };
  const operator = state.operator;
  const bare: State = clearOperator({ ...state, charWaiting: null });
  const char = typedChar(token);
  if (char === null) return { state: bare };
  const run = runCharSearch(
    bare,
    waiting.kind,
    char,
    waiting.count,
    state.cursor,
  );
  if (run.hit === null) {
    return operator === null ? { state: run.state } : nothingToYank(run.state);
  }
  if (operator === null) return { state: move(run.state, run.hit.pos) };
  const forward = FORWARD_CHAR_MOTIONS.has(waiting.kind);
  return copyTo(run.state, run.hit.pos, forward, forward);
}

/**
 * The character after `m`, `` ` ``, `` g` ``, `'` or `g'`: set the mark it
 * names, or jump to the one already set.
 */
function takeMarkKey(
  state: State,
  token: string,
  waiting: MarkWaiting,
): HandleResult {
  // Esc drops the pending key, as it drops a count or a held sequence.
  const bare: State = { ...state, markWaiting: null, count: null };
  if (token === "escape") return { state: bare };
  const mark = markChar(token);
  if (mark === null) return { state: bare };
  if (waiting === "set") return setMark(bare, mark);
  const found = bare.marks.get(mark);
  if (found === undefined) {
    return {
      state: bare,
      effect: { type: "notice", text: `Mark not set: ${mark}` },
    };
  }
  const at = markPos(bare, found);
  const line = firstNonBlank(bare, at.row);
  // `` g` `` and `g'` land where `` ` `` and `'` do but leave the jump list
  // alone, as vim's `:keepjumps`.
  switch (waiting) {
    case "exact":
      return { state: jumped(bare, at) };
    case "exactKeepJumps":
      return { state: move(bare, at) };
    case "line":
      return { state: jumped(bare, line) };
    case "lineKeepJumps":
      return { state: move(bare, line) };
  }
}

/** The character a mark key names, or null for a key that names none. */
function markChar(token: string): string | null {
  const char = typedChar(token);
  return char === null || char === " " ? null : char;
}

/** `m<char>`: remember the cursor's cell, the text of its row and the message it is in. */
function setMark(state: State, mark: string): HandleResult {
  const row = state.cursor.row;
  const entry = state.lineAnchors[row] ?? null;
  const range = entry === null ? null : anchorRange(state, entry);
  const marks = new Map(state.marks);
  marks.set(mark, {
    pos: state.cursor,
    text: (state.lines[row] ?? "").slice(0, MARK_TEXT_LIMIT),
    entry,
    offset: range === null ? 0 : row - range.start,
  });
  return { state: { ...state, marks } };
}

/**
 * The cell a mark names in the transcript as it stands now: its message's own
 * rows when the chat still draws them, and the row it had when it was set
 * otherwise, clipped to the buffer.
 */
function markPos(state: State, mark: Mark): Pos {
  const range = mark.entry === null ? null : anchorRange(state, mark.entry);
  const row =
    range === null
      ? clamp(mark.pos.row, 0, lastRow(state))
      : range.start + Math.min(mark.offset, range.end - range.start);
  return { row, col: clampCol(state, row, mark.pos.col) };
}

/** First and last row the session entry `entry` shows, or null when it shows none. */
function anchorRange(
  state: Pick<State, "lineAnchors">,
  entry: string,
): { start: number; end: number } | null {
  let start = -1;
  let end = -1;
  for (let row = 0; row < state.lineAnchors.length; row++) {
    if (state.lineAnchors[row] !== entry) continue;
    if (start < 0) start = row;
    end = row;
  }
  return start < 0 ? null : { start, end };
}

/** The marks a session record holds, by the character that names them. */
function marksOf(record: ReaderRecord | undefined): ReadonlyMap<string, Mark> {
  const marks = new Map<string, Mark>();
  for (const mark of record?.marks ?? []) {
    marks.set(mark.char, {
      pos: { row: mark.row, col: mark.col },
      text: mark.text,
      entry: mark.entry,
      offset: mark.offset,
    });
  }
  return marks;
}

/**
 * Run a character search and remember it, so `;` and `,` repeat it from the
 * character it found; a search that found nothing is remembered too, as vim
 * does.
 */
function runCharSearch(
  state: State,
  kind: CharMotion,
  char: string,
  count: number,
  from: Pos,
  remembered: CharMotion = kind,
): { state: State; hit: CharHit | null } {
  const hit = charMotionTarget(state.lines, from, kind, char, count);
  return {
    state: {
      ...state,
      charSearch: { kind: remembered, char, at: hit?.at ?? from },
    },
    hit,
  };
}

/** `y;` and `y,`: copy through the character the last search found. */
function repeatOperatorCharSearch(
  state: State,
  action: Action,
  count: number,
): HandleResult {
  const search = state.charSearch;
  if (search === null) return { state: clearOperator(state) };
  const kind =
    action === "charNextRepeat"
      ? search.kind
      : OPPOSITE_CHAR_MOTION[search.kind];
  const forward = FORWARD_CHAR_MOTIONS.has(kind);
  const run = runCharSearch(
    state,
    kind,
    search.char,
    count,
    searchStart(state.cursor, search.at, forward),
    search.kind,
  );
  return run.hit === null
    ? nothingToYank(run.state)
    : copyTo(run.state, run.hit.pos, forward, forward);
}

/**
 * The characters between two positions. An inclusive motion keeps both ends; an
 * exclusive one keeps the start and drops the far end, as vim does both ways. A
 * forward exclusive motion that cannot move still keeps the cursor's character,
 * which is how vim's `yl` behaves at the end of a row.
 */
function charRange(
  lines: readonly string[],
  from: Pos,
  to: Pos,
  inclusive: boolean,
  forward: boolean,
): { start: Pos; end: Pos } | null {
  const ahead = comparePos(to, from) >= 0;
  const low = ahead ? from : to;
  const high = ahead ? to : from;
  if (inclusive) return { start: low, end: high };
  const end = prevPos(lines, high);
  if (end !== null && comparePos(end, low) >= 0) return { start: low, end };
  return forward ? { start: low, end: low } : null;
}

/** The text of a range of characters, with newlines between the rows it spans. */
function rangeText(lines: readonly string[], start: Pos, end: Pos): string {
  const rows = lines.slice(start.row, end.row + 1);
  const first = (rows[0] ?? "").slice(start.col);
  if (rows.length === 1) return first.slice(0, end.col - start.col + 1);
  const last = (rows[rows.length - 1] ?? "").slice(0, end.col + 1);
  return [first, ...rows.slice(1, -1), last].join("\n");
}

/**
 * The rows a linewise motion covers. A section motion stops on the row that
 * opens the next block, so `}` leaves the blank row out and `]]` the message
 * row it lands on.
 */
function linewiseRows(
  lines: readonly string[],
  action: Action,
  from: number,
  to: number,
): [number, number] {
  switch (action) {
    case "paragraphNext":
      return [from, Math.max(from, isBlankRow(lines, to) ? to - 1 : to)];
    case "paragraphPrev":
      return [isBlankRow(lines, to) ? Math.min(to + 1, from) : to, from];
    case "userMessageNext":
      return [from, Math.max(from, to - 1)];
    default:
      break;
  }
  return from > to ? [to, from] : [from, to];
}

/** Copy from the cursor to `target`, which an inclusive motion keeps. */
function copyTo(
  state: State,
  target: Pos,
  inclusive: boolean,
  forward: boolean,
): HandleResult {
  const range = charRange(
    state.lines,
    state.cursor,
    target,
    inclusive,
    forward,
  );
  return range === null
    ? nothingToYank(state)
    : copyRange(state, range.start, range.end);
}

/**
 * A yank: `next` is the state it leaves, and the text it copied goes to the
 * system clipboard and stays as the reader's own register, which `p` and `P`
 * fall back to where there is no clipboard to read.
 *
 * A linewise yank carries its rows' final newline, as vim's registers do, which
 * is what tells a put of whole rows from a put of characters. A text whose last
 * row is empty already ends that way, so it gains nothing.
 */
function yanked(next: State, text: string, linewise: boolean): HandleResult {
  const copied = linewise ? `${text.replace(FINAL_NEWLINE, "")}\n` : text;
  return {
    state: { ...next, register: copied },
    effect: { type: "copy", text: copied },
  };
}

/** Copy a character range and put the cursor on its first character. */
function copyRange(state: State, start: Pos, end: Pos): HandleResult {
  return yanked(
    move(clearOperator(state), start),
    rangeText(state.lines, start, end),
    false,
  );
}

/** Copy whole rows and put the cursor on the first one. */
function copyRows(state: State, start: number, end: number): HandleResult {
  const low = clamp(Math.min(start, end), 0, lastRow(state));
  const high = clamp(Math.max(start, end), 0, lastRow(state));
  return yanked(
    move(clearOperator(state), { row: low, col: 0 }),
    state.lines.slice(low, high + 1).join("\n"),
    true,
  );
}

/** An operator that found nothing says so instead of copying an empty string. */
function nothingToYank(state: State): HandleResult {
  return {
    state: clearOperator(state),
    effect: { type: "notice", text: "Nothing to yank" },
  };
}

/**
 * What `y.` copies: the fenced code block under the cursor, else the chat block
 * it is in -- one user message, tool block, thinking block or response.
 *
 * @returns The block's text, or null when the block holds nothing at all.
 */
function blockText(state: State): string | null {
  const code = codeBlockAt(state.lines, state.cursor.row);
  if (code !== null) return code;
  const range = blockRange(state);
  return range === null
    ? null
    : state.lines.slice(range.start, range.end + 1).join("\n");
}

/**
 * Rows of the chat block the cursor is in, blank rows at either end left out.
 * Rows of one message are a block; an assistant message splits its thinking
 * from its answer, which `lineParts` marks. Without chat metadata the block is
 * the run of rows around the cursor, as `yip` takes a paragraph.
 */
function blockRange(state: State): Range | null {
  const { lines, cursor, lineMeta, lineParts } = state;
  const keyed = lineParts.length > 0 || lineMeta.length > 0;
  const key = (row: number): unknown => lineParts[row] ?? lineMeta[row];
  let start = cursor.row;
  let end = cursor.row;
  if (keyed) {
    const own = key(cursor.row);
    while (start > 0 && key(start - 1) === own) start--;
    while (end + 1 < lines.length && key(end + 1) === own) end++;
  } else if (!isBlankRow(lines, cursor.row)) {
    while (start > 0 && !isBlankRow(lines, start - 1)) start--;
    while (end + 1 < lines.length && !isBlankRow(lines, end + 1)) end++;
  }
  while (start <= end && isBlankRow(lines, start)) start++;
  while (end >= start && isBlankRow(lines, end)) end--;
  return start <= end ? { start, end } : null;
}

/**
 * Open the search prompt, remembering the mode to return to, the direction,
 * the rows it may match in, and the search it is about to replace.
 */
function openSearch(
  state: State,
  forward: boolean,
  scope: Bounds | null = null,
): HandleResult {
  return {
    state: {
      ...state,
      mode: "search",
      searchInput: "",
      searchCursor: 0,
      searchForward: forward,
      searchReturn: state.mode,
      searchScope: scope,
      prompt: {
        anchor: state.cursor,
        previous: {
          query: state.searchQuery,
          wholeWord: state.searchWholeWord,
          highlight: state.searchHighlight,
          forward: state.searchForward,
          scope: state.searchScope,
        },
      },
    },
  };
}

/** Whether `token` is a digit of a count: `0` only extends one already typed. */
function isCountDigit(token: string, count: number | null): boolean {
  if (!/^[0-9]$/.test(token)) return false;
  return token !== "0" || count !== null;
}

function extendCount(count: number | null, digit: string): number {
  return Math.min(MAX_COUNT, (count ?? 0) * 10 + Number(digit));
}

/** Repeat a motion `count` times, each step from where the last one ended. */
function repeatMotion(state: State, action: Action, count: number): State {
  const target = motionTarget(state, action, count);
  return target === null ? state : move(state, target.pos);
}

/**
 * Where `count` repetitions of a motion from the cursor end, carrying the wanted
 * column as a repeated motion does; null when the first one finds nothing.
 */
function motionTarget(
  state: State,
  action: Action,
  count: number,
): MotionTarget | null {
  let pos: Pos & { want?: number } = state.cursor;
  let want = state.wantCol;
  let ranOut = false;
  const classOf = action === "bigWordNext" ? bigClassAt : classAt;
  for (let step = 0; step < Math.max(1, count); step++) {
    const next = motion({ ...state, cursor: pos, wantCol: want }, action);
    if (next === null) return step === 0 ? null : { pos, ranOut };
    if (action === "wordNext" || action === "bigWordNext") {
      ranOut = !hasWordAfter(state.lines, pos, classOf);
    }
    pos = next;
    want = next.want ?? null;
  }
  return { pos, ranOut };
}

/** Whether the buffer holds a word after the run `from` sits in. */
function hasWordAfter(
  lines: readonly string[],
  from: Pos,
  classOf: ClassAt,
): boolean {
  const cls = classOf(lines, from);
  let pos = nextPos(lines, from);
  while (pos !== null && cls !== 0 && classOf(lines, pos) === cls) {
    pos = nextPos(lines, pos);
  }
  for (; pos !== null; pos = nextPos(lines, pos)) {
    if (classOf(lines, pos) !== 0) return true;
  }
  return false;
}

/** The motions and jumps that a count simply repeats or scales. */
function counted(
  state: State,
  action: Action,
  count: number,
): HandleResult | undefined {
  switch (action) {
    case "down":
    case "up":
    case "left":
    case "right":
    case "wordNext":
    case "wordPrev":
    case "wordEnd":
    case "bigWordNext":
    case "bigWordPrev":
    case "bigWordEnd":
    case "wordEndBack":
    case "bigWordEndBack":
    case "lineStart":
    case "lineEnd":
      return { state: repeatMotion(state, action, count) };
    case "paragraphNext":
    case "paragraphPrev": {
      // A counted paragraph motion still lands once, so it is one entry in the
      // jump list rather than one per paragraph crossed.
      const target = motionTarget(state, action, count);
      return { state: target === null ? state : jumped(state, target.pos) };
    }
    case "halfPageDown":
      return { state: scrollHalf(state, 1, count) };
    case "halfPageUp":
      return { state: scrollHalf(state, -1, count) };
    case "pageDown":
      return { state: scrollPage(state, 1, count) };
    case "pageUp":
      return { state: scrollPage(state, -1, count) };
    case "scrollDown":
      return { state: scrollBy(state, count) };
    case "scrollUp":
      return { state: scrollBy(state, -count) };
    case "userMessageNext":
    case "userMessagePrev": {
      const forward = action === "userMessageNext";
      let at = state;
      for (let step = 0; step < count; step++) {
        at = { ...at, cursor: messageStart(at, forward) };
      }
      return { state: jumped(state, at.cursor) };
    }
    case "searchNext":
    case "searchPrev": {
      const same = action === "searchNext";
      let result: HandleResult = { state };
      for (let step = 0; step < count; step++) {
        result = repeatSearch(result.state, same);
        if (result.state === state && step === 0) return result;
      }
      return result;
    }
    case "yankLine": {
      const row = state.cursor.row;
      return yanked(
        state,
        state.lines.slice(row, row + count).join("\n"),
        true,
      );
    }
  }
  return undefined;
}

/**
 * Run one action against the reader state.
 *
 * @param state - Current reader state.
 * @param action - Action to run, as the keymap names it.
 * @param count - Digits typed before the key; undefined when none.
 * @param styled - The chat's own rendering per transcript row, which the
 * `openUri` action reads a link's target from; empty when it is unknown.
 * @returns The next state and the side effect expected, if any.
 */
export function runAction(
  state: State,
  action: Action,
  count?: number,
  styled: readonly string[] = [],
): HandleResult {
  const times = count ?? 1;
  if (times > 1) {
    const repeated = counted(state, action, times);
    if (repeated !== undefined) return repeated;
  }
  switch (action) {
    case "close":
      return { state, effect: { type: "close", insert: false } };
    case "closeInsert":
      return { state, effect: { type: "close", insert: true } };
    case "quit":
    case "quitForce":
      return { state, effect: { type: "quit", force: action === "quitForce" } };
    case "restart":
      // A count is vim's `:restart!`, which restores no session; 9 is
      // `:restart! +qall!`, which leaves a running response unfinished.
      return {
        state,
        effect: {
          type: "restart",
          fresh: count !== undefined,
          force: count === 9,
        },
      };
    case "cancel":
      // The cancel keys leave a visual selection; outside one they close the reader.
      if (state.mode !== "normal") return { state: leaveVisual(state) };
      return { state, effect: { type: "close", insert: false } };
    case "select":
    case "selectLine":
    case "selectBlock":
      return select(state, SELECT_MODES[action]);
    case "reselect":
      return reselect(state);
    case "yank":
      return yankSelection(state);
    case "yankLine":
      return yanked(state, state.lines[state.cursor.row] ?? "", true);
    case "putAfter":
    case "putBefore":
      return {
        state,
        effect: {
          type: "paste",
          register: state.register,
          after: action === "putAfter",
        },
      };
    case "yankToEnd":
      // `Y` copies to the end of the row, except in a selection, where vim
      // copies the lines it covers.
      if (state.mode !== "normal") return yankSelection(state, true);
      return yanked(
        state,
        (state.lines[state.cursor.row] ?? "").slice(state.cursor.col),
        false,
      );
    case "swapEnds":
      return swapEnds(state);
    case "swapSides":
      return swapEnds(state, true);
    case "yankCode": {
      const text = blockText(state);
      // `y.` copies a whole chat block or code block, which puts as rows.
      return text === null ? nothingToYank(state) : yanked(state, text, true);
    }
    case "openUri": {
      const selection = selectedContent(state);
      const uri =
        selection === null ? uriUnder(state, styled) : targetOf(selection);
      if (uri === null) {
        const text =
          selection === null ? "No URI under cursor" : "No URI in selection";
        return { state, effect: { type: "notice", text } };
      }
      return {
        state: selection === null ? state : leaveVisual(state),
        effect: { type: "open-uri", uri },
      };
    }
    case "openFold":
    case "toggleFold":
    case "closeFold":
      // Folding moves rows under the selection, so it only acts outside one.
      return state.mode === "normal"
        ? { state, effect: { type: "fold", mode: FOLD_MODES[action] } }
        : { state };
    case "openAllFolds":
    case "closeAllFolds":
      return state.mode === "normal"
        ? { state, effect: { type: "foldAll", mode: FOLD_ALL_MODES[action] } }
        : { state };
    case "openFile": {
      const selection = selectedContent(state);
      const ref =
        selection === null
          ? fileAt(state.lines[state.cursor.row] ?? "", state.cursor.col)
          : parseFileRef(selection);
      if (ref === null) {
        const text =
          selection === null ? "No file under cursor" : "No file in selection";
        return { state, effect: { type: "notice", text } };
      }
      return {
        state: selection === null ? state : leaveVisual(state),
        effect: { type: "open-file", ...ref },
      };
    }
    case "halfPageDown":
      return { state: scrollHalf(state, 1) };
    case "halfPageUp":
      return { state: scrollHalf(state, -1) };
    case "pageDown":
      return { state: scrollPage(state, 1) };
    case "pageUp":
      return { state: scrollPage(state, -1) };
    case "scrollDown":
      return { state: scrollBy(state, 1) };
    case "scrollUp":
      return { state: scrollBy(state, -1) };
    case "topLine":
      return { state: viewportTop(state, 0) };
    case "centerLine":
      return { state: viewportTop(state, Math.floor(state.height / 2)) };
    case "bottomLine":
      return { state: viewportTop(state, state.height - 1) };
    case "userMessageNext":
      return { state: jumped(state, messageStart(state, true)) };
    case "userMessagePrev":
      return { state: jumped(state, messageStart(state, false)) };
    case "searchForward":
    case "searchBackward":
      return openSearch(state, action === "searchForward");
    case "searchForwardWithinSelection":
    case "searchBackwardWithinSelection":
      return searchWithinSelection(
        state,
        action === "searchForwardWithinSelection",
      );
    case "searchNext":
      return repeatSearch(state, true);
    case "searchPrev":
      return repeatSearch(state, false);
    case "percentJump":
      return { state: percentJump(state, times) };
    case "searchWordForward":
      return searchWord(state, true);
    case "searchWordBackward":
      return searchWord(state, false);
    case "clearSearch":
      // The pattern stays, as with `:nohlsearch`; the next search lights it up.
      return { state: { ...state, searchHighlight: false } };
    case "jumpBackward":
      return { state: walkJumps(state, -1) };
    case "jumpForward":
      return { state: walkJumps(state, 1) };
    case "setMark":
      return { state: { ...state, markWaiting: "set" } };
    case "jumpMark":
      return { state: { ...state, markWaiting: "exact" } };
    case "jumpMarkKeepJumps":
      return { state: { ...state, markWaiting: "exactKeepJumps" } };
    case "jumpMarkLine":
      return { state: { ...state, markWaiting: "line" } };
    case "jumpMarkLineKeepJumps":
      return { state: { ...state, markWaiting: "lineKeepJumps" } };
    case "fileStart":
    case "fileEnd": {
      // `3gg` and `5G` go to that line, as vim's do; without a count they go to
      // the end of the buffer the action names.
      const line = count ?? (action === "fileStart" ? 1 : lastRow(state) + 1);
      return { state: jumpTo(state, line - 1) };
    }
    case "paragraphNext":
    case "paragraphPrev":
    case "matchBracket": {
      // Vim's jump motions: each one is a place `ctrl+o` comes back to.
      const pos = motion(state, action);
      return pos === null ? { state } : { state: jumped(state, pos) };
    }
    case "charNext":
      return waitForChar(state, "f", times);
    case "charPrev":
      return waitForChar(state, "F", times);
    case "tillNext":
      return waitForChar(state, "t", times);
    case "tillPrev":
      return waitForChar(state, "T", times);
    case "charNextRepeat":
    case "charPrevRepeat":
      return repeatCharSearch(state, action, times);
  }
  const pos = motion(state, action);
  return pos === null ? { state } : { state: move(state, pos) };
}

/** Hold a character motion until its character arrives. */
function waitForChar(
  state: State,
  kind: CharMotion,
  count: number,
): HandleResult {
  return {
    state: { ...state, charWaiting: { kind, count: Math.max(1, count) } },
  };
}

/** `;` and `,`: run the last character search again, the second one the other way. */
function repeatCharSearch(
  state: State,
  action: Action,
  count: number,
): HandleResult {
  const search = state.charSearch;
  if (search === null) return { state };
  const kind =
    action === "charNextRepeat"
      ? search.kind
      : OPPOSITE_CHAR_MOTION[search.kind];
  const run = runCharSearch(
    state,
    kind,
    search.char,
    count,
    searchStart(state.cursor, search.at, FORWARD_CHAR_MOTIONS.has(kind)),
    search.kind,
  );
  return run.hit === null
    ? { state: run.state }
    : { state: move(run.state, run.hit.pos) };
}

/**
 * The action a key runs, given the count typed before it: `%` doubles as the
 * percent jump, and the two are separate actions here.
 *
 * @param counted - Whether a count was typed, which `runAction` can no longer
 *   tell apart from a count of one.
 */
function countedAction(action: Action, counted: boolean): Action {
  return counted && action === "matchBracket" ? "percentJump" : action;
}

/**
 * Row `count` percent into the transcript, by vim's `{count}%` formula
 * `(count * rows + 99) / 100`, in whole rows and clipped to the buffer.
 */
function percentRow(state: Pick<State, "lines">, count: number): number {
  const rows = state.lines.length;
  const line = Math.floor((count * rows + 99) / 100);
  return clamp(line - 1, 0, Math.max(0, rows - 1));
}

/** Vim's `{count}%`: the first non-blank of the row `count` percent down. */
function percentJump(state: State, count: number): State {
  const row = percentRow(state, count);
  return jumped(state, firstNonBlank(state, row));
}

function motion(
  state: State,
  action: Action,
): (Pos & { want?: number }) | null {
  const lines = state.lines.length > 0 ? state.lines : [""];
  const { row, col } = state.cursor;
  const line = lines[row] ?? "";
  const vertical = (target: number): Pos & { want: number } => {
    const want = state.wantCol ?? col;
    const targetRow = clamp(target, 0, lines.length - 1);
    return { row: targetRow, col: clampCol(state, targetRow, want), want };
  };
  switch (action) {
    case "left":
      return { row, col: clusterStep(line, col, -1) };
    case "right":
      return { row, col: clusterStep(line, col, 1) };
    case "down":
      return vertical(row + 1);
    case "up":
      return vertical(row - 1);
    case "lineStart":
      return { row, col: 0 };
    case "lineEnd":
      return { row, col: lastCluster(line), want: MAX_COL };
    case "wordNext":
      return wordForward(lines, state.cursor);
    case "wordPrev":
      return wordBackward(lines, state.cursor);
    case "wordEnd":
      return wordEnd(lines, state.cursor);
    case "bigWordNext":
      return wordForward(lines, state.cursor, bigClassAt);
    case "bigWordPrev":
      return wordBackward(lines, state.cursor, bigClassAt);
    case "bigWordEnd":
      return wordEnd(lines, state.cursor, bigClassAt);
    case "wordEndBack":
      return wordEndBackward(lines, state.cursor);
    case "bigWordEndBack":
      return wordEndBackward(lines, state.cursor, bigClassAt);
    case "paragraphNext":
      return paragraphForward(lines, state.cursor);
    case "paragraphPrev":
      return paragraphBackward(lines, state.cursor);
    case "matchBracket": {
      const at = bracketAhead(lines, state.cursor);
      return at === null ? null : matchingBracket(lines, at);
    }
    case "userMessageNext":
      return messageStart(state, true);
    case "userMessagePrev":
      return messageStart(state, false);
    case "fileEnd":
      return { row: lines.length - 1, col: 0 };
    case "fileStart":
      return { row: 0, col: 0 };
  }
  return null;
}

/** ctrl+d / ctrl+u: move the viewport and the cursor by half a page. */
function scrollHalf(state: State, direction: 1 | -1, times = 1): State {
  return scrollLines(state, direction, Math.floor(state.height / 2) * times);
}

/** ctrl+f / ctrl+b: a page less two rows, so a few lines stay in view. */
function scrollPage(state: State, direction: 1 | -1, times = 1): State {
  return scrollLines(state, direction, (state.height - 2) * times);
}

/** Move the viewport and the cursor together by `lines` rows. */
function scrollLines(state: State, direction: 1 | -1, lines: number): State {
  const step = Math.max(1, lines);
  const top = clamp(state.top + direction * step, 0, maxTop(state));
  const row = clamp(state.cursor.row + direction * step, 0, lastRow(state));
  const want = state.wantCol ?? state.cursor.col;
  return move(
    { ...state, top },
    { row, col: clampCol(state, row, want), want },
  );
}

/**
 * Put the cursor's row `offset` rows below the top of the viewport, `scrolloff`
 * aside: `zt` and `zb` stop a margin short of the edge, as vim's do, and the
 * margin gives way only where the buffer itself does.
 */
function viewportTop(state: State, offset: number): State {
  const keep = scrollMargin(state);
  const top = clamp(
    state.cursor.row - offset,
    state.cursor.row - state.height + 1 + keep,
    state.cursor.row - keep,
  );
  return clampTop({ ...state, top });
}

/**
 * Mouse wheel and `ctrl+e`/`ctrl+y`: scroll the viewport by `delta` rows
 * (negative scrolls up). The cursor stays where it is while `scrolloff` rows
 * remain around it and moves to the nearest row that keeps them otherwise;
 * scrolling past the last row follows live output again.
 */
export function scrollBy(state: State, delta: number): State {
  if (delta === 0) return state;
  const top = clamp(state.top + Math.trunc(delta), 0, maxTop(state));
  // Nothing moved: the buffer fits or is already at an end, so leave the cursor alone.
  if (top === state.top) return state;
  const atEnd = delta > 0 && top === maxTop(state);
  const keep = scrollMargin(state);
  const bottom = Math.min(top + state.height - 1 - keep, lastRow(state));
  const row = atEnd
    ? lastRow(state)
    : clamp(state.cursor.row, Math.min(top + keep, bottom), bottom);
  if (row === state.cursor.row) {
    return { ...state, top, following: row === lastRow(state) };
  }
  const want = state.wantCol ?? state.cursor.col;
  return {
    ...state,
    top,
    cursor: { row, col: clampCol(state, row, want) },
    wantCol: want,
    following: row === lastRow(state),
  };
}

/**
 * The offset in `text` of the cell drawn at display column `column`. A tab
 * fills `TAB` spaces and a wide character two, so columns do not count units;
 * a column past the end lands on the last cell, as a click beyond it does.
 */
function offsetAtColumn(text: string, column: number): number {
  let offset = 0;
  let last = 0;
  let used = 0;
  for (const cell of cells(text)) {
    if (column < used + cell.width) return offset;
    last = offset;
    used += cell.width;
    offset += cell.units;
  }
  return last;
}

/**
 * Put the cursor on the cell a click hit: the row drawn at `y` and the cell at
 * column `x` of it. A row the chat drew (`styled`) starts `pad` columns in,
 * which the reader's text leaves out, so a click there drops them first.
 *
 * @param state - Reader state, as the clicked frame was rendered from.
 * @param x - Column of the click, from the left of the reader's rows.
 * @param y - Row of the click, from the top of the viewport.
 * @param styled - The chat's rendering per transcript row.
 */
function clickAt(
  state: State,
  x: number,
  y: number,
  styled: readonly string[],
): State {
  const row = clamp(state.top + y, 0, lastRow(state));
  const pad = styled[row] === undefined ? 0 : state.pad;
  const col = offsetAtColumn(state.lines[row] ?? "", x - pad);
  return move(state, { row, col: clampCol(state, row, col) });
}

/** Start of the next (or previous) message the user sent; forward past the last one goes to the end. */
function messageStart(state: State, forward: boolean): Pos {
  const isUserStart = (row: number): boolean =>
    (row === 0 || state.lineMeta[row] !== state.lineMeta[row - 1]) &&
    state.userMessages[state.lineMeta[row]] === true;
  const here = Math.min(state.cursor.row, lastRow(state));
  if (forward) {
    for (let row = here + 1; row < state.lines.length; row++) {
      if (isUserStart(row)) return { row, col: 0 };
    }
    return { row: lastRow(state), col: 0 };
  }
  for (let row = here - 1; row >= 0; row--) {
    if (isUserStart(row)) return { row, col: 0 };
  }
  return state.cursor;
}

/**
 * Put the cursor on `pos` and keep it on screen. Landing on the start of the
 * last row means the reader is back at the tail of the transcript and follows
 * new output again; a cursor anywhere else, even later on that row, does not,
 * so a match or `$` there is left alone.
 */
function move(state: State, pos: Pos & { want?: number }): State {
  const next: State = {
    ...state,
    cursor: { row: pos.row, col: pos.col },
    wantCol: pos.want === undefined ? null : pos.want,
  };
  const tail = next.cursor.row === lastRow(next) && next.cursor.col === 0;
  return scroll({ ...next, following: tail });
}

/** Jump list entries kept, as vim keeps the last 100 jumps. */
const MAX_JUMP_LIST = 100;

const samePos = (a: Pos, b: Pos): boolean => a.row === b.row && a.col === b.col;

/** Jump list entries are keyed by row, as vim's list keeps one entry per line. */
const sameRow = (a: Pos, b: Pos): boolean => a.row === b.row;

/**
 * `jumps` with `pos` appended, after the entry on its row if there is one: vim
 * adds the position it leaves at the end of the list and drops the older entry
 * for the same line, so `ctrl+o` reaches a line only once.
 *
 * @param jumps - Jump list to extend; not modified.
 * @param pos - Position to record as the newest entry.
 * @returns The new list, at most `MAX_JUMP_LIST` entries long.
 */
function addJump(jumps: readonly Pos[], pos: Pos): Pos[] {
  const kept = jumps.filter((entry) => !sameRow(entry, pos));
  return [...kept, pos].slice(-MAX_JUMP_LIST);
}

/**
 * Put the cursor on `pos` as a jump motion does, so the cell left behind joins
 * the jump list that `ctrl+o` walks back and `ctrl+i` forward.
 */
function jumped(state: State, pos: Pos & { want?: number }): State {
  return jumpedFrom(state, state.cursor, pos);
}

/**
 * `jumped` for a move that already happened, such as the preview a `/` prompt
 * walked to: `from` is where the jump started, which is what `ctrl+o` returns
 * to, and `pos` is where it ends.
 */
function jumpedFrom(
  state: State,
  from: Pos,
  pos: Pos & { want?: number },
): State {
  if (samePos(from, pos)) return move(state, pos);
  return move({ ...state, ...withJump(state, from, pos) }, pos);
}

/**
 * The jump list after a jump from `from` to `to`. Entries past the current one
 * go, as vim drops what `ctrl+i` had left to redo; the cell left behind and the
 * cell landed on then follow, each taking the place of the row's older entry -
 * a jump that stays on one row leaves that row once, as vim leaves its line.
 */
function withJump(
  state: State,
  from: Pos,
  to: Pos,
): Pick<State, "jumps" | "jumpIndex"> {
  const kept = state.jumps.slice(0, state.jumpIndex + 1);
  const jumps = addJump(addJump(kept, from), to);
  return { jumps, jumpIndex: jumps.length - 1 };
}

/**
 * `state` with the cursor on the jump list as its newest entry, which is what
 * vim does when `ctrl+o` finds the cursor off the list: "the cursor position [is]
 * added to the jump list, so you can get back to the position before the
 * CTRL-O". A cursor the list already points at, or one off a list that still
 * has entries `ctrl+i` can reach, is left alone: walking from an older entry
 * goes on from that entry, as vim's pointer does.
 */
function recordCursor(state: State): State {
  const newest = state.jumps.length - 1;
  if (state.jumpIndex !== newest) return state;
  const at = state.jumps[newest];
  if (at !== undefined && samePos(at, state.cursor)) return state;
  const jumps = addJump(state.jumps, state.cursor);
  return { ...state, jumps, jumpIndex: jumps.length - 1 };
}

/** `ctrl+o` and `ctrl+i`: step the jump list one entry back or forward. */
function walkJumps(state: State, step: 1 | -1): State {
  // Going back is what records a cursor no jump put on the list; `ctrl+i` has
  // nothing newer to leave behind.
  const from = step === -1 ? recordCursor(state) : state;
  const index = from.jumpIndex + step;
  const target = from.jumps[index];
  if (target === undefined) return from;
  const row = clamp(target.row, 0, lastRow(from));
  return move(
    { ...from, jumpIndex: index },
    { row, col: clampCol(from, row, target.col) },
  );
}

/** First non-blank column of `row`, where `'` puts the cursor. */
function firstNonBlank(state: State, row: number): Pos {
  const line = state.lines[row] ?? "";
  return {
    row,
    col: clampCol(state, row, line.length - line.trimStart().length),
  };
}

/**
 * The key after `i` or `a` in a selection: the object it names becomes the
 * selection, in the kind the object has -- a paragraph is linewise, the rest
 * charwise -- whatever the selection was before, as vim does.
 *
 * @param prefix - `i` for the inside of the object, `a` to include its delimiters.
 * @param token - The key naming the object, or a digit of the count.
 */
function selectObject(
  state: State,
  prefix: "i" | "a",
  token: string,
): HandleResult {
  if (isCountDigit(token, state.count)) {
    return { state: { ...state, count: extendCount(state.count, token) } };
  }
  const object = textObject(
    state.lines,
    state.cursor,
    prefix,
    token,
    state.count ?? 1,
  );
  const picked: State = { ...state, visualObject: null, count: null };
  // A key that names no object leaves the selection as it was.
  if (object === null) return { state: picked };
  return {
    state: {
      ...picked,
      mode: object.linewise ? "visual-line" : "visual",
      anchor: object.start,
      cursor: object.end,
      following: false,
    },
  };
}

/** Start a visual mode, or leave it when it is already on; the anchor stays put when switching between them. */
function select(state: State, mode: Mode): HandleResult {
  if (state.mode === mode) return { state: leaveVisual(state) };
  const anchor = state.mode === "normal" ? state.cursor : state.anchor;
  // Output that keeps arriving must not drag the cursor and grow the selection.
  return { state: { ...state, mode, anchor, following: false } };
}

/**
 * `o` and `O`: put the cursor on the other end of the selection. `sideways`,
 * which `O` asks for in a block, keeps each end on its own row and trades only
 * the columns, so the cursor crosses to the other side of the rectangle. Either
 * way the column every row aims for starts over, which drops blockwise `$`'s
 * widened right edge down to the far corner's column, as vim does.
 *
 * @param sideways - Trade columns instead of corners.
 */
function swapEnds(state: State, sideways = false): HandleResult {
  const anchor = state.anchor;
  if (anchor === null) return { state };
  const cursor = state.cursor;
  if (!sideways || state.mode !== "visual-block") {
    return {
      state: { ...state, cursor: anchor, anchor: cursor, wantCol: null },
    };
  }
  // Vim keeps a swapped column that sits past the shorter row's end; a
  // position here always names a character, so each one clips to its row.
  const anchorCol = clampCol(state, anchor.row, cursor.col);
  const cursorCol = clampCol(state, cursor.row, anchor.col);
  return {
    state: {
      ...state,
      cursor: { row: cursor.row, col: cursorCol },
      anchor: { row: anchor.row, col: anchorCol },
      wantCol: null,
    },
  };
}

/**
 * Leave the visual mode `state` is in, remembering the selection for `gv`.
 *
 * @returns The state in normal mode, its selection kept for `reselect`.
 */
function leaveVisual(state: State): State {
  const mode = state.mode;
  const anchor = state.anchor;
  const left: State = {
    ...state,
    mode: "normal",
    anchor: null,
    visualObject: null,
  };
  if (mode === "normal" || mode === "search" || anchor === null) return left;
  return {
    ...left,
    lastVisual: { mode, anchor, cursor: state.cursor, wantCol: state.wantCol },
  };
}

/**
 * `gv`: put the last visual selection back, mode and ends included. With none,
 * vim starts a characterwise selection at the cursor, as `v` does.
 */
function reselect(state: State): HandleResult {
  const last = state.lastVisual;
  if (last === null) return select(state, "visual");
  const row = clamp(last.cursor.row, 0, lastRow(state));
  const anchorRow = clamp(last.anchor.row, 0, lastRow(state));
  const placed = move(
    {
      ...state,
      mode: last.mode,
      anchor: {
        row: anchorRow,
        col: clampCol(state, anchorRow, last.anchor.col),
      },
    },
    { row, col: clampCol(state, row, last.cursor.col) },
  );
  // Output that keeps arriving must not drag the cursor and grow the selection.
  return { state: { ...placed, wantCol: last.wantCol, following: false } };
}

/** The selected range, ordered so `start` is the top-left end; null outside a visual mode. */
function selectionBounds(state: State): Bounds | null {
  const mode = state.mode === "search" ? state.searchReturn : state.mode;
  if (mode === "normal" || mode === "search" || state.anchor === null)
    return null;
  const anchor = state.anchor;
  const cursor = state.cursor;
  if (mode === "visual-block") {
    return {
      start: {
        row: Math.min(anchor.row, cursor.row),
        col: Math.min(anchor.col, cursor.col),
      },
      end: {
        row: Math.max(anchor.row, cursor.row),
        col: Math.max(anchor.col, cursor.col),
      },
      linewise: false,
      block: true,
      // Blockwise `$` wants the widest column there is, which in a rectangle
      // means the end of every row it covers.
      toLineEnd: state.wantCol === MAX_COL,
    };
  }
  const anchorFirst =
    anchor.row < cursor.row ||
    (anchor.row === cursor.row && anchor.col <= cursor.col);
  return {
    start: anchorFirst ? anchor : cursor,
    end: anchorFirst ? cursor : anchor,
    linewise: mode === "visual-line",
    block: false,
    toLineEnd: false,
  };
}

/** The selection's characters, joined by newlines, one run per row it covers. */
function selectionText(state: State, bounds: Bounds): string {
  return state.lines
    .slice(bounds.start.row, bounds.end.row + 1)
    .map((line, index) => {
      const range = selectionOnRow(line, bounds.start.row + index, bounds);
      return line.slice(range.start, range.end);
    })
    .join("\n");
}

/** `y`: copy the selection, drop it and put the cursor on its first character. */
function yankSelection(state: State, asLines?: boolean): HandleResult {
  const bounds = selectionBounds(state);
  const done: State = leaveVisual(state);
  if (bounds === null) return { state: done };
  const wholeLines = asLines ?? bounds.linewise;
  const text = wholeLines
    ? state.lines.slice(bounds.start.row, bounds.end.row + 1).join("\n")
    : selectionText(state, bounds);
  const cursor = wholeLines ? { row: bounds.start.row, col: 0 } : bounds.start;
  return yanked(move(done, cursor), text, wholeLines);
}

/** Run one of vim's prompt keys: abort, finish, or step the preview a match. */
function runPromptControl(
  control: PromptControl,
  state: State,
  prompt: SearchPrompt,
): HandleResult {
  switch (control) {
    case "abort":
      return { state: cancelPrompt(state, prompt) };
    case "finish":
      return finishPrompt(state, prompt);
    case "searchPreviewNext":
      return stepMatch(state, true);
    case "searchPreviewPrev":
      return stepMatch(state, false);
  }
}

/**
 * Type into the search prompt. The query applies as it is typed, the way vim's
 * `incsearch` does, so matches light up and the cursor moves to the first one;
 * the key Pi submits input with keeps what the cursor reached, and Pi's cancel
 * key puts the cursor and the search it replaced back. Every other key steps
 * the preview, edits the query with Pi's input keys, or types its character.
 */
function handleSearchKey(
  state: State,
  token: string,
  keymap: Keymap,
): HandleResult {
  const prompt = state.prompt;
  if (prompt === null) return { state: closePrompt(state) };
  const control = keymap.promptControls.get(token);
  if (control !== undefined) return runPromptControl(control, state, prompt);
  const edit = keymap.promptEdits.get(token);
  // Vim aborts the prompt when backspace runs off its start.
  if (edit === "deleteCharBackward" && state.searchInput === "") {
    return { state: cancelPrompt(state, prompt) };
  }
  const next =
    edit === undefined ? typeInto(state, token) : searchEdit(state, edit);
  if (next === null) return { state };
  const typed: State = {
    ...state,
    searchInput: next.text,
    searchCursor: clamp(next.cursor, 0, next.text.length),
    searchKill: next.kill ?? state.searchKill,
  };
  // Only text changes re-run the query; moving the cursor in the prompt must not
  // move the cursor in the transcript.
  return next.text === state.searchInput
    ? { state: typed }
    : { state: applyQuery(typed, prompt, typed.searchInput) };
}

/** What one editing key does to the query, as the prompt editor's keys do it. */
interface SearchEdit {
  readonly text: string;
  readonly cursor: number;
  /** Text a kill removed, for a following yank. */
  readonly kill?: string;
}

/**
 * The cursor `direction` words from `cursor`, over graphemes so a combining mark
 * or an emoji moves as one cell.
 */
function wordStep(text: string, cursor: number, direction: 1 | -1): number {
  const starts = clusterStarts(text);
  let index = starts.filter((start) => start < cursor).length;
  const grapheme = (slot: number): string =>
    text.slice(starts[slot], starts[slot + 1] ?? text.length);
  const inside = (slot: number): boolean => isWordChar(grapheme(slot));
  if (direction < 0) {
    while (index > 0 && !inside(index - 1)) index--;
    while (index > 0 && inside(index - 1)) index--;
  } else {
    while (index < starts.length && !inside(index)) index++;
    while (index < starts.length && inside(index)) index++;
  }
  return index < starts.length ? (starts[index] as number) : text.length;
}

/** The grapheme boundary before `at`, for an insertion cursor at `at`. */
function boundaryBefore(text: string, at: number): number {
  let before = 0;
  for (const start of clusterStarts(text)) {
    if (start >= at) break;
    before = start;
  }
  return before;
}

/** The grapheme boundary after `at`, which is `text.length` at the end. */
function boundaryAfter(text: string, at: number): number {
  for (const start of clusterStarts(text)) {
    if (start > at) return start;
  }
  return text.length;
}

/**
 * The query after one readline edit, or null when that edit has nothing to do
 * there: at either end for a delete, or with nothing killed for a yank. The
 * edit's keys are Pi's own `tui.editor.*` bindings, so a remap reaches here too.
 */
function searchEdit(state: State, edit: PromptEdit): SearchEdit | null {
  const text = state.searchInput;
  const cursor = state.searchCursor;
  const before = boundaryBefore(text, cursor);
  const after = boundaryAfter(text, cursor);
  const cut = (from: number, to: number): SearchEdit => ({
    text: text.slice(0, from) + text.slice(to),
    cursor: from,
    kill: text.slice(from, to),
  });
  switch (edit) {
    case "left":
      return { text, cursor: before };
    case "right":
      return { text, cursor: after };
    case "wordLeft":
      return { text, cursor: wordStep(text, cursor, -1) };
    case "wordRight":
      return { text, cursor: wordStep(text, cursor, 1) };
    case "lineStart":
      return { text, cursor: 0 };
    case "lineEnd":
      return { text, cursor: text.length };
    case "deleteCharBackward":
      return cursor === before
        ? null
        : { text: text.slice(0, before) + text.slice(cursor), cursor: before };
    case "deleteCharForward":
      return cursor === after
        ? null
        : { text: text.slice(0, cursor) + text.slice(after), cursor };
    case "deleteWordBackward": {
      const word = wordStep(text, cursor, -1);
      return word === cursor ? null : cut(word, cursor);
    }
    case "deleteWordForward": {
      const word = wordStep(text, cursor, 1);
      return word === cursor ? null : cut(cursor, word);
    }
    case "deleteToStart":
      return cursor === 0 ? null : cut(0, cursor);
    case "deleteToEnd":
      return cursor === text.length ? null : cut(cursor, text.length);
    case "yank": {
      const kill = state.searchKill;
      if (kill === "") return null;
      return {
        text: text.slice(0, cursor) + kill + text.slice(cursor),
        cursor: cursor + kill.length,
      };
    }
  }
}

/** The query with the character `token` types at the cursor; null for a key that types none. */
function typeInto(state: State, token: string): SearchEdit | null {
  const char = typedChar(token);
  if (char === null) return null;
  const at = state.searchCursor;
  const text = state.searchInput;
  return {
    text: text.slice(0, at) + char + text.slice(at),
    cursor: at + char.length,
  };
}

/**
 * Step the preview to the next or previous match of what has been typed,
 * wrapping around, while the prompt stays open. A pattern that is still empty
 * has no match to step through.
 */
function stepMatch(state: State, forward: boolean): HandleResult {
  const query = state.searchInput;
  if (query === "" || state.lines.length === 0) return { state };
  const hit = searchFrom(
    state.lines,
    state.cursor,
    query,
    forward,
    false,
    state.searchScope,
  );
  return hit === null ? { state } : { state: move(state, hit) };
}

/**
 * Apply the query as it stands: matches light up and the cursor goes to the
 * first one from where the prompt opened. A query that matches nothing leaves
 * the cursor there.
 */
function applyQuery(state: State, prompt: SearchPrompt, input: string): State {
  const query = input === "" ? null : input;
  const applied: State = {
    ...state,
    searchQuery: query,
    searchWholeWord: false,
    searchHighlight: true,
  };
  const hit =
    query === null || state.lines.length === 0
      ? null
      : searchFrom(
          state.lines,
          prompt.anchor,
          query,
          state.searchForward,
          false,
          state.searchScope,
        );
  return move(applied, hit ?? prompt.anchor);
}

/** Enter: keep the query the typing applied, or repeat the last one when nothing was typed. */
function finishPrompt(state: State, prompt: SearchPrompt): HandleResult {
  const typed = state.searchInput !== "";
  if (!typed) {
    const query = state.searchQuery;
    if (query === null || query === "") return { state: closePrompt(state) };
    return runSearch(closePrompt(state), query, state.searchForward);
  }
  // The typed query is already applied; it only still owes a report when it
  // matched nothing at all.
  const hit = searchFrom(
    state.lines,
    prompt.anchor,
    state.searchInput,
    state.searchForward,
    false,
    state.searchScope,
  );
  if (hit === null) {
    return {
      state: closePrompt(state),
      effect: patternNotFound(state.searchInput),
    };
  }
  // The preview already moved the cursor; the place the prompt opened is what
  // `ctrl+o` comes back to.
  return { state: closePrompt(jumpedFrom(state, prompt.anchor, state.cursor)) };
}

/** Abort the prompt: close the box and put the cursor and the search it replaced back. */
function cancelPrompt(state: State, prompt: SearchPrompt): State {
  return move(
    {
      ...closePrompt(state),
      searchQuery: prompt.previous.query,
      searchWholeWord: prompt.previous.wholeWord,
      searchHighlight: prompt.previous.highlight,
      searchForward: prompt.previous.forward,
      searchScope: prompt.previous.scope,
    },
    prompt.anchor,
  );
}

/** Leave the prompt, keeping the query it applied and closing the box. */
function closePrompt(state: State): State {
  return {
    ...state,
    mode: state.searchReturn,
    searchInput: "",
    prompt: null,
  };
}

/** What a search with no match reports. */
const patternNotFound = (query: string): Effect => ({
  type: "notice",
  text: `Pattern not found: ${query}`,
});

/**
 * `*` and `#`: search the selected text, or else the word under the cursor.
 * Normal-mode searches match whole words only; a visual selection is literal.
 */
function searchWord(state: State, forward: boolean): HandleResult {
  const selected = selectedText(state);
  const query = selected ?? wordAt(state.lines, state.cursor);
  if (query === null) return { state };
  const started: State = {
    ...leaveVisual(state),
    pending: [],
    searchQuery: query,
    searchScope: null,
    searchWholeWord: selected === null,
    searchHighlight: true,
    searchForward: forward,
  };
  return runSearch(started, query, forward);
}

/**
 * `alt+/` and `alt+?`: `/` and `?` that match only inside the selection. The
 * selection is left so the matches can be stepped with `n`/`N`; with none,
 * there is nothing to search within and the key does nothing.
 */
function searchWithinSelection(state: State, forward: boolean): HandleResult {
  const scope = selectionBounds(state);
  if (scope === null) return { state };
  return openSearch(leaveVisual(state), forward, scope);
}

/** Text of a single-row selection, trimmed; null for no selection or a multi-row one. */
function selectedText(state: State): string | null {
  const bounds = selectionBounds(state);
  if (bounds === null || bounds.start.row !== bounds.end.row) return null;
  const row = bounds.start.row;
  const line = state.lines[row] ?? "";
  const range = selectionOnRow(line, row, bounds);
  const text = line.slice(range.start, range.end).trim();
  return text === "" ? null : text;
}

/** The whole selection as one target, trimmed; null outside a visual mode. */
function selectedContent(state: State): string | null {
  const bounds = selectionBounds(state);
  return bounds === null ? null : selectionText(state, bounds).trim();
}

function repeatSearch(state: State, same: boolean): HandleResult {
  const query = state.searchQuery;
  if (query === null) return { state };
  return runSearch(
    state,
    query,
    same ? state.searchForward : !state.searchForward,
  );
}

function runSearch(
  state: State,
  query: string,
  forward: boolean,
): HandleResult {
  const hit =
    state.lines.length > 0
      ? searchFrom(
          state.lines,
          state.cursor,
          query,
          forward,
          state.searchWholeWord,
          state.searchScope,
        )
      : null;
  if (hit === null) return { state, effect: patternNotFound(query) };
  return { state: jumped({ ...state, searchHighlight: true }, hit) };
}

const clamp = (n: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, n));

const lastRow = (state: Pick<State, "lines">): number =>
  Math.max(0, state.lines.length - 1);

const maxTop = (state: State): number =>
  Math.max(0, state.lines.length - state.height);

function clampCol(
  state: Pick<State, "lines">,
  row: number,
  col: number,
): number {
  return clamp(col, 0, Math.max(0, (state.lines[row]?.length ?? 0) - 1));
}

/** Offsets where the graphemes of `line` start. */
function clusterStarts(line: string): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const { segment } of GRAPHEMES.segment(line)) {
    starts.push(at);
    at += segment.length;
  }
  return starts;
}

/** Start of the grapheme one step from the cursor, so a combining mark or emoji moves as one cell. */
function clusterStep(line: string, col: number, step: 1 | -1): number {
  if (line.length === 0) return 0;
  if (PRINTABLE_ASCII.test(line)) {
    const index = clamp(col, 0, line.length - 1);
    return clamp(index + step, 0, line.length - 1);
  }
  const starts = clusterStarts(line);
  if (starts.length === 0) return 0;
  const found = starts.findIndex((start) => start >= col);
  const index = found < 0 ? starts.length - 1 : found;
  return starts[clamp(index + step, 0, starts.length - 1)];
}

/** Start of the last grapheme of `line`. */
function lastCluster(line: string): number {
  if (line.length === 0) return 0;
  if (PRINTABLE_ASCII.test(line)) return line.length - 1;
  const starts = clusterStarts(line);
  return starts.length === 0 ? 0 : starts[starts.length - 1];
}

function clampTop(state: State): State {
  return { ...state, top: clamp(state.top, 0, maxTop(state)) };
}

/**
 * The rows `scrolloff` can keep clear: vim halves a margin that does not fit, so
 * a huge setting centres the cursor instead of fighting itself.
 */
const scrollMargin = (state: Pick<State, "scrolloff" | "height">): number =>
  Math.min(state.scrolloff, Math.floor((state.height - 1) / 2));

/** Scroll the viewport just enough to keep `scrolloff` rows around the cursor. */
function scroll(state: State): State {
  const keep = scrollMargin(state);
  let top = state.top;
  if (state.cursor.row - keep < top) top = state.cursor.row - keep;
  if (state.cursor.row + keep >= top + state.height)
    top = state.cursor.row + keep - state.height + 1;
  return clampTop({ ...state, top });
}

/** The text of a rendered line without escapes and without pi-tui's right padding. */
export function plain(line: string): string {
  if (!line.includes(ESC)) return line.trimEnd();
  return line.replace(ESCAPE, "").trimEnd();
}

const isComponent = (
  value: unknown,
): value is { render(width: number): string[] } =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { render?: unknown }).render === "function";

const isContainer = (value: unknown): value is ChatLike =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { children?: unknown }).children);

/**
 * The transcript container of Pi's chat.
 *
 * `getPrimaryScrollView()` is the same private anchor Pi's own footer uses for
 * the scroll position; its `child` is exactly the content the chat scrolls, so
 * the header block, the messages and the tail are all here.
 */
export function findChat(tui: unknown): ChatLike | undefined {
  const scrollView = (
    tui as { getPrimaryScrollView?(): unknown }
  ).getPrimaryScrollView?.();
  const child = (scrollView as { child?: unknown } | undefined)?.child;
  return isContainer(child) ? child : undefined;
}

/** The fold a chat block offers, or null when it folds nothing, as `foldBlock` does. */
function foldKind(child: unknown): FoldKind | null {
  const value = child as {
    expanded?: unknown;
    setExpanded?: unknown;
    setHideThinkingBlock?: unknown;
  };
  if (
    typeof value?.setExpanded === "function" &&
    typeof value.expanded === "boolean"
  ) {
    return "block";
  }
  return typeof value?.setHideThinkingBlock === "function" ? "thinking" : null;
}

/** Whether Pi draws this node as a message of its own rather than a wrapper. */
function isMessageBlock(child: unknown): boolean {
  return isUserMessage(child) || foldKind(child) !== null;
}

/**
 * Whether `child` draws exactly its children's rows, which is how Pi's document,
 * header and chat containers work. A container that stacks its children always
 * does, so the check is kept per container instead of per frame.
 */
function stacksChildren(
  child: ChatLike,
  width: number,
  height: number,
): boolean {
  if (stacked.has(child)) return true;
  let total = 0;
  for (const nested of child.children) {
    if (isComponent(nested)) total += nested.render(width).length;
  }
  if (total !== height) return false;
  stacked.add(child);
  return true;
}

/** `line` without up to `padding` of its leading spaces. */
function dedent(line: string, padding: number): string {
  let at = 0;
  while (at < padding && line[at] === " ") at++;
  return line.slice(at);
}

/** The scroll view the chat lives in; `getPrimaryScrollView` is private in Pi's typings. */
function transcriptScroll(tui: unknown): ChatScroll | undefined {
  const runtime = tui as { getPrimaryScrollView?(): ChatScroll | undefined };
  return runtime.getPrimaryScrollView?.();
}

/** Pi's user-message component, recognized by shape because Pi's bundle renames the classes. */
function isUserMessage(child: unknown): boolean {
  const value = child as Record<string, unknown>;
  return (
    typeof value?.text === "string" &&
    "markdownTheme" in value &&
    !("contentContainer" in value) &&
    !("message" in value) &&
    !("skillBlock" in value) &&
    !("command" in value)
  );
}

/** Whether two rendered row lists hold the exact same lines. */
function sameRows(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * The visible part of a message each rendered row came from, so `y.` can copy
 * one of them. An assistant message stacks its thinking and its answer as
 * separate children; every other block is one part of its own, so this is empty.
 *
 * @param rows - Rows the message itself rendered, which the parts must add up to.
 * @returns One part per row, or an empty list when the parts do not line up.
 */
function readParts(child: object, width: number, rows: number): unknown[] {
  if (foldKind(child) !== "thinking") return [];
  const stack = (child as { children?: readonly unknown[] }).children;
  const content = stack?.length === 1 ? stack[0] : undefined;
  if (!isContainer(content)) return [];
  const parts: Array<unknown | null> = [];
  for (const part of content.children) {
    if (!isComponent(part)) return [];
    for (const row of part.render(width)) {
      parts.push(plain(row).trim() === "" ? null : part);
    }
  }
  if (parts.length !== rows) return [];
  // A blank spacer belongs with the part before it, or with the first part
  // after it when it opens the message, so `y.` on a blank row copies a block.
  let before: unknown = null;
  for (let at = 0; at < parts.length; at++) {
    if (parts[at] === null) parts[at] = before;
    else before = parts[at];
  }
  let after: unknown = null;
  for (let at = parts.length - 1; at >= 0; at--) {
    if (parts[at] === null) parts[at] = after;
    else after = parts[at];
  }
  return parts;
}

/**
 * Plain, dedented lines for one rendered chat leaf, cached on the child object.
 *
 * `rows` is copied on miss so a component mutating its returned array in place
 * still invalidates the cache on the next frame.
 */
function readBlock(
  child: object,
  rows: readonly string[],
  width: number,
  pad: number,
): BlockCache {
  const cached = blockCache.get(child);
  if (
    cached !== undefined &&
    cached.width === width &&
    cached.pad === pad &&
    sameRows(cached.rows, rows)
  ) {
    return cached;
  }
  const lines = new Array<string>(rows.length);
  let nonBlank = false;
  for (let index = 0; index < rows.length; index++) {
    const stripped = plain(rows[index]);
    if (!nonBlank && stripped.trim() !== "") nonBlank = true;
    lines[index] = pad > 0 ? dedent(stripped, pad) : stripped;
  }
  const entry: BlockCache = {
    width,
    pad,
    rows: [...rows],
    lines,
    nonBlank,
    parts: readParts(child, width, rows.length),
  };
  blockCache.set(child, entry);
  return entry;
}

/**
 * The session entry id a rendered message came from, when Pi's component keeps
 * one; tool output and spacers carry none and stay with the message before them.
 */
function messageEntry(owner: unknown): string | null {
  const id = (owner as { messageId?: unknown }).messageId;
  return typeof id === "string" ? id : null;
}

/** Flatten cached leaf blocks into the row-indexed transcript arrays. */
function assembleTranscript(leaves: readonly LeafEntry[]): ChatTranscript {
  let total = 0;
  for (const leaf of leaves) total += leaf.block.lines.length;
  const lines = new Array<string>(total);
  const styled = new Array<string>(total);
  const meta = new Array<number>(total);
  const block = new Array<unknown>(total);
  const part = new Array<unknown>(total);
  const anchors = new Array<string | null>(total);
  const user: boolean[] = [];
  let message = -1;
  let anchor: string | null = null;
  let activeBlock: unknown;
  let at = 0;
  for (const leaf of leaves) {
    const { owner, block: cached } = leaf;
    // Spacers and blank blocks belong to the message before them.
    if (message < 0 || cached.nonBlank) {
      message++;
      user[message] = isUserMessage(owner);
      anchor = messageEntry(owner) ?? anchor;
      if (foldKind(owner) !== null) activeBlock = owner;
    }
    const count = cached.lines.length;
    for (let index = 0; index < count; index++) {
      styled[at] = cached.rows[index];
      lines[at] = cached.lines[index];
      meta[at] = message;
      block[at] = activeBlock;
      part[at] = cached.parts[index] ?? message;
      anchors[at] = anchor;
      at++;
    }
  }
  return { lines, styled, meta, user, block, part, anchors };
}

/**
 * Walk `chat` at `width`, reusing `previous` verbatim when every leaf block
 * produced the same rendered rows.
 */
function readChatSnapshot(
  chat: ChatLike,
  width: number,
  pad: number,
  previous: TranscriptSnapshot | null,
): TranscriptSnapshot | null {
  const reuse =
    previous !== null &&
    previous.chat === chat &&
    previous.width === width &&
    previous.pad === pad;
  const prevLeaves = reuse ? previous.leaves : undefined;
  let leaves: LeafEntry[] | null = reuse ? null : [];
  let leafIndex = 0;

  const visit = (child: unknown): void => {
    if (!isComponent(child)) return;
    if (!isMessageBlock(child) && isContainer(child) && stacked.has(child)) {
      for (const nested of child.children) visit(nested);
      return;
    }
    const rows = child.render(width);
    if (
      !isMessageBlock(child) &&
      isContainer(child) &&
      stacksChildren(child, width, rows.length)
    ) {
      for (const nested of child.children) visit(nested);
      return;
    }
    if (rows.length === 0) return;
    const block = readBlock(child, rows, width, pad);
    if (leaves === null) {
      const prev = prevLeaves?.[leafIndex];
      if (prev !== undefined && prev.owner === child && prev.block === block) {
        leafIndex++;
        return;
      }
      leaves = prevLeaves ? prevLeaves.slice(0, leafIndex) : [];
    }
    leaves.push({ owner: child, block });
    leafIndex++;
  };

  for (const child of chat.children) visit(child);
  if (leafIndex === 0) return null;
  if (leaves === null) {
    if (prevLeaves !== undefined && leafIndex === prevLeaves.length) {
      return previous;
    }
    leaves = prevLeaves ? prevLeaves.slice(0, leafIndex) : [];
  }
  return {
    chat,
    width,
    pad,
    leaves,
    transcript: assembleTranscript(leaves),
  };
}

/**
 * Render every chat child at `width` as plain rows.
 *
 * Pi wraps messages in containers of its own -- the full-screen transcript
 * scrolls a document container that holds the header and the chat -- so a
 * container that only stacks its children is walked through. Every row keeps
 * the message that owns it, and the block a fold key would act on.
 *
 * @param pad - Columns Pi pads every row with; the text leaves them out so
 *   yanks and columns start at the first character, while `styled` keeps them
 *   and the chat still draws where it drew.
 */
export function readChat(
  chat: ChatLike,
  width: number,
  pad = 0,
): ChatTranscript {
  const snapshot = readChatSnapshot(chat, width, pad, null);
  return (
    snapshot?.transcript ?? {
      lines: [],
      styled: [],
      meta: [],
      user: [],
      block: [],
      part: [],
      anchors: [],
    }
  );
}

/** Whether the reader hid the thinking of `block`, falling back to Pi's setting. */
function thinkingHidden(block: object, fallback: boolean): boolean {
  return thinkingFolds.get(block) ?? fallback;
}

/**
 * Open, close or toggle what one chat block can fold: a tool output's body, or
 * an assistant message's thinking.
 *
 * @param block - The chat child under the cursor.
 * @param mode - What the key asks for.
 * @param hidden - Whether thinking starts hidden, from Pi's settings.
 * @returns What happened, or null when the block folds nothing.
 */
export function foldBlock(
  block: unknown,
  mode: FoldMode,
  hidden: boolean,
): FoldState | null {
  const kind = foldKind(block);
  if (kind === "block") {
    const target = block as {
      readonly expanded: boolean;
      setExpanded(value: boolean): void;
    };
    const next = mode === "toggle" ? !target.expanded : mode === "open";
    target.setExpanded(next);
    return next ? "Expanded block" : "Collapsed block";
  }
  if (kind === "thinking") {
    const target = block as { setHideThinkingBlock(value: boolean): void };
    const next =
      mode === "toggle"
        ? !thinkingHidden(block as object, hidden)
        : mode === "close";
    target.setHideThinkingBlock(next);
    thinkingFolds.set(target, next);
    return next ? "Thinking hidden" : "Thinking shown";
  }
  return null;
}

/**
 * Open or close every block of the kind the cursor's block folds, as `zR` and
 * `zM` do.
 *
 * @param blocks - One block per transcript row, in document order with repeats.
 * @param cursor - The block on the cursor's row, which picks the kind.
 * @param mode - What the key asks for.
 * @param hidden - Whether thinking starts hidden, from Pi's settings.
 * @returns What happened, or null when the cursor's row folds nothing.
 */
export function foldAllBlocks(
  blocks: readonly unknown[],
  cursor: unknown,
  mode: FoldAllMode,
  hidden: boolean,
): FoldState | null {
  const kind = foldKind(cursor);
  if (kind === null) return null;
  for (const block of new Set(blocks)) {
    if (foldKind(block) === kind) foldBlock(block, mode, hidden);
  }
  return FOLD_ALL_STATES[kind][mode];
}

/**
 * The reader's colours from Pi's theme. The search marks match Pi's own
 * transcript search: every match underlined on `searchMatchBg`, and the one the
 * cursor is in reversed and bold on top of it.
 */
function themed(theme: Theme): PaintStyle {
  const match = (text: string): string =>
    theme.bg("searchMatchBg", theme.fg("searchMatchText", text));
  return {
    cursor: (text) => theme.inverse(text),
    selection: (text) => theme.bg("selectedBg", text),
    match: (text) => theme.underline(match(text)),
    matchCurrent: (text) => theme.bold(theme.inverse(match(text))),
    dim: (text) => theme.fg("dim", text),
  };
}

function cells(line: string): Cell[] {
  const out: Cell[] = [];
  if (PRINTABLE_ASCII.test(line)) {
    for (let index = 0; index < line.length; index++) {
      out.push({ text: line[index], units: 1, width: 1 });
    }
    return out;
  }
  for (const { segment } of GRAPHEMES.segment(line)) {
    const text = segment === "\t" ? TAB : segment;
    out.push({ text, units: segment.length, width: visibleWidth(text) });
  }
  return out;
}

function within(
  range: Range | undefined,
  offset: number,
  units: number,
): boolean {
  return (
    range !== undefined && offset < range.end && offset + units > range.start
  );
}

/**
 * What a cell belongs to; the cursor wins over the selection, which wins over a
 * match. The match the cursor is in is marked apart from the other matches.
 */
function kindAt(row: SliceRow, offset: number, units: number): Kind {
  const cursor = row.cursorCol;
  if (cursor !== undefined && cursor >= offset && cursor < offset + units) {
    return "cursor";
  }
  if (within(row.selection, offset, units)) return "selection";
  const hit = row.matches.find((match) => within(match, offset, units));
  if (hit === undefined) return "plain";
  const current =
    cursor !== undefined && cursor >= hit.start && cursor < hit.end;
  return current ? "matchCurrent" : "match";
}

/** One row of exactly `width` columns, with the cursor, selection and matches painted. */
function paintRow(row: SliceRow, width: number, style: PaintStyle): string {
  let out = "";
  let run = "";
  let kind: Kind = "plain";
  let used = 0;
  let offset = 0;
  const flush = (): void => {
    if (run !== "") out += kind === "plain" ? run : style[kind](run);
    run = "";
  };
  const put = (text: string, next: Kind): void => {
    if (next !== kind) {
      flush();
      kind = next;
    }
    run += text;
  };
  for (const cell of cells(row.text)) {
    if (used + cell.width > width) break;
    put(cell.text, kindAt(row, offset, cell.units));
    used += cell.width;
    offset += cell.units;
  }
  if (row.text === "" && row.selection !== undefined && used < width) {
    put(" ", "selection");
    used += 1;
  }
  // A cursor on the end of the row, or on an empty row, is an inverted space.
  if (row.cursorCol !== undefined && row.cursorCol >= offset && used < width) {
    put(" ", "cursor");
    used += 1;
  }
  flush();
  return out + " ".repeat(Math.max(0, width - used));
}

/** Split a rendered chat line into its escape sequences and its graphemes. */
function items(line: string): Item[] {
  const out: Item[] = [];
  let offset = 0;
  let last = 0;
  const pushText = (text: string): void => {
    if (PRINTABLE_ASCII.test(text)) {
      for (let index = 0; index < text.length; index++) {
        out.push({ text: text[index], units: 1, offset, width: 1 });
        offset += 1;
      }
      return;
    }
    for (const { segment } of GRAPHEMES.segment(text)) {
      const drawn = segment === "\t" ? TAB : segment;
      out.push({
        text: drawn,
        units: segment.length,
        offset,
        width: visibleWidth(drawn),
      });
      offset += segment.length;
    }
  };
  for (const match of line.matchAll(ESCAPE)) {
    if (match.index > last) pushText(line.slice(last, match.index));
    // APC (pi-tui's cursor marker, kitty images) is positional: drop it.
    if (!match[0].startsWith("\x1b_")) out.push({ esc: match[0] });
    last = match.index + match[0].length;
  }
  if (last < line.length) pushText(line.slice(last));
  return out;
}

const isUnmarked = (row: SliceRow): boolean =>
  row.cursorCol === undefined &&
  row.selection === undefined &&
  row.matches.length === 0;

/**
 * Fast path for a styled row with no cursor, selection or search match: keeps
 * its escapes intact without per-grapheme segmentation.
 */
function paintUnmarkedStyledRow(line: string, width: number): string {
  const clean = line.includes(`${ESC}_`) ? line.replace(APC_ESCAPE, "") : line;
  const text = clean.includes("\t") ? clean.replaceAll("\t", TAB) : clean;
  const used = visibleWidth(text);
  if (used > width) {
    const sliced = sliceByColumn(text, 0, width, true);
    const slicedWidth = visibleWidth(sliced);
    return sliced + " ".repeat(Math.max(0, width - slicedWidth)) + RESET;
  }
  return text + " ".repeat(width - used) + RESET;
}

/**
 * Paint the reader's marks over the chat's own styled line.
 *
 * The chat's SGR codes are kept in place and replayed after each mark, so the
 * line keeps its colors and only the cursor, the selection and matches change.
 */
function paintStyledRow(
  line: string,
  row: SliceRow,
  width: number,
  style: PaintStyle,
  pad: number,
): string {
  if (isUnmarked(row)) return paintUnmarkedStyledRow(line, width);
  let out = "";
  let active = "";
  let run = "";
  let kind: Kind = "plain";
  let used = 0;
  let drawn = false;
  const flush = (): void => {
    if (run === "") return;
    out += kind === "plain" ? run : style[kind](run) + RESET + active;
    run = "";
  };
  const put = (text: string, next: Kind): void => {
    if (next !== kind) {
      flush();
      kind = next;
    }
    run += text;
  };
  for (const item of items(line)) {
    if ("esc" in item) {
      flush();
      out += item.esc;
      active = SGR.test(item.esc)
        ? SGR_RESET.test(item.esc)
          ? ""
          : active + item.esc
        : active;
      continue;
    }
    if (used + item.width > width) break;
    const next = kindAt(row, item.offset - pad, item.units);
    if (next === "cursor") drawn = true;
    put(item.text, next);
    used += item.width;
  }
  if (row.cursorCol !== undefined && !drawn && used < width) {
    put(" ", "cursor");
    used += 1;
  }
  flush();
  return out + " ".repeat(Math.max(0, width - used)) + RESET;
}

/**
 * Draw the search prompt in a box at the top-right corner, the way Pi's own
 * transcript search looks, rather than spending a row of the transcript on it.
 * The box is painted over the first rows, so the reader keeps its whole
 * viewport while the query is typed.
 *
 * @param rows - Painted rows, top first.
 * @param width - Columns each row has.
 * @param prompt - `/` or `?` followed by what has been typed.
 * @param style - Cursor paint for the cell after the query.
 * @param result - What the query matched so far, shown faintly at the right.
 * @returns The rows with the box composited in.
 */
export function searchBox(
  rows: string[],
  width: number,
  prompt: string,
  cursor: number,
  style: PaintStyle,
  result = "",
): string[] {
  const boxWidth = Math.min(
    width - SEARCH_BOX_MARGIN,
    Math.max(SEARCH_BOX_MIN_WIDTH, Math.round(width * SEARCH_BOX_SHARE)),
  );
  const inner = Math.max(0, boxWidth - 2);
  // The count keeps its two spaces clear of the query, or goes when the box is
  // too narrow to hold both.
  const label =
    result === "" || visibleWidth(result) + 2 > inner
      ? ""
      : style.dim(` ${result} `);
  const inputWidth = Math.max(0, inner - visibleWidth(label));
  const total = visibleWidth(prompt);
  const at = visibleWidth(prompt.slice(0, cursor));
  // A query wider than its part of the box scrolls just enough to keep the
  // cursor in it, one column of the box being its cursor cell.
  const shown = Math.max(1, inputWidth - 1);
  const from = total > shown ? clamp(at - (shown - 1), 0, total - shown) : 0;
  const text = total > shown ? sliceByColumn(prompt, from, shown) : prompt;
  const input: SliceRow = {
    row: -1,
    text,
    cursorCol: sliceByColumn(prompt.slice(0, cursor), from, at - from).length,
    matches: [],
  };
  const line = `│${paintRow(input, inputWidth, style)}${label}│`;
  const fits = rows.length >= SEARCH_BOX_ROWS + SEARCH_BOX_MARGIN;
  const box = fits
    ? [`┌${"─".repeat(inner)}┐`, line, `└${"─".repeat(inner)}┘`]
    : [line];
  const start = width - boxWidth - SEARCH_BOX_MARGIN;
  // A viewport too short for the box keeps its one line, on the last row.
  const top = fits ? SEARCH_BOX_MARGIN : rows.length - 1;
  return rows.map((row, index) => {
    const drawn = box[index - top];
    return drawn === undefined
      ? row
      : compositeTuiLine(row, drawn, start, boxWidth, width);
  });
}

/** The visible rows, padded with blank rows to `height`. */
export function paintRows(
  slice: Slice,
  width: number,
  height: number,
  style: PaintStyle,
): string[] {
  const rows = slice.rows.map((row) =>
    row.styled === undefined
      ? paintRow(row, width, style)
      : paintStyledRow(row.styled, row, width, style, slice.pad),
  );
  while (rows.length < height) rows.push(" ".repeat(width));
  return rows;
}

/** The whole terminal. */
function fullScreen(terminal: { rows: number; columns: number }): Region {
  return {
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    rows: terminal.rows,
    columns: terminal.columns,
  };
}

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

/**
 * Margins and size of `rect` inside the terminal; undefined when the rect is
 * missing or implausible, so that its caller keeps the region it already had.
 *
 * @param rect - The chat's box in the terminal.
 * @param terminal - Terminal size.
 */
export function regionFromRect(
  rect: Rect | undefined,
  terminal: { rows: number; columns: number },
): Region | undefined {
  if (
    rect === undefined ||
    ![rect.x, rect.y, rect.width, rect.height].every(isInt)
  ) {
    return undefined;
  }
  const right = terminal.columns - rect.x - rect.width;
  const bottom = terminal.rows - rect.y - rect.height;
  if (rect.x < 0 || rect.y < 0 || right < 0 || bottom < 0) return undefined;
  if (rect.width < 1 || rect.height < 1) return undefined;
  return {
    top: rect.y,
    left: rect.x,
    right,
    bottom,
    rows: rect.height,
    columns: rect.width,
  };
}

const isBox = (
  value: unknown,
): value is { rect?: Rect; children?: unknown[] } =>
  typeof value === "object" && value !== null;

/** Box of `scrollView` in pi-tui's layout tree, by identity. */
export function findScrollRect(
  layout: unknown,
  scrollView: unknown,
): Rect | undefined {
  const visit = (box: unknown): Rect | undefined => {
    if (!isBox(box)) return undefined;
    if ((box as { scrollView?: unknown }).scrollView === scrollView) {
      return box.rect;
    }
    if (!Array.isArray(box.children)) return undefined;
    for (const child of box.children) {
      const found = visit(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit((layout as { root?: unknown } | undefined)?.root);
}

/**
 * Where the chat is on screen, so the reader covers it and leaves the prompt,
 * the status line and any side panels untouched.
 *
 * Pi has no public API for this; the chat's ScrollView is reachable, and Pi's
 * last layout frame carries its rect.
 *
 * @returns The region the chat covers, or undefined while Pi's layout does not
 *   place it, as for the frame after Pi restarts its TUI.
 */
export function chatRegion(tui: unknown): Region | undefined {
  const layout = (tui as { currentLayout?: { primaryScrollView?: unknown } })
    .currentLayout;
  const scrollView =
    (tui as { getPrimaryScrollView?(): unknown }).getPrimaryScrollView?.() ??
    layout?.primaryScrollView;
  if (scrollView === undefined || scrollView === null) return undefined;
  const rect = findScrollRect(layout, scrollView);
  if (rect === undefined) return undefined;
  const terminal = (tui as { terminal: { rows: number; columns: number } })
    .terminal;
  return regionFromRect(rect, terminal);
}

/** Write `region` into the overlay options in place; true when anything changed. */
export function applyMargin(
  options: Record<string, unknown>,
  region: Region,
): boolean {
  const margin = {
    top: region.top,
    right: region.right,
    bottom: region.bottom,
    left: region.left,
  };
  const current = options.margin as Record<string, number> | undefined;
  const same =
    options.anchor === "top-left" &&
    options.width === region.columns &&
    options.maxHeight === region.rows &&
    current !== undefined &&
    current.top === margin.top &&
    current.right === margin.right &&
    current.bottom === margin.bottom &&
    current.left === margin.left;
  if (same) return false;
  options.anchor = "top-left";
  options.width = region.columns;
  options.maxHeight = region.rows;
  options.margin = margin;
  return true;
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

/** Whether a session entry's data holds a row and a column. */
const isPos = (value: unknown): value is Pos =>
  isRecord(value) && Number.isInteger(value.row) && Number.isInteger(value.col);

/**
 * The marks and jumps the last record on `branch` holds, or an empty reader
 * when the branch has none. Custom entries belong to a branch, so the record
 * read here is the one the reader left on this branch, not another's.
 *
 * @param branch - Entries of the session path the reader is on.
 */
function readReaderRecord(branch: readonly SessionEntry[]): ReaderRecord {
  let record: ReaderRecord = { marks: [], jumps: [], jumpIndex: -1 };
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== READER_ENTRY) continue;
    const parsed = parseReaderRecord(entry.data);
    if (parsed !== null) record = parsed;
  }
  return record;
}

/** One session entry's record, or null when it does not hold a readable one. */
function parseReaderRecord(data: unknown): ReaderRecord | null {
  if (!isRecord(data) || !Array.isArray(data.marks)) return null;
  const marks: MarkRecord[] = [];
  for (const mark of data.marks) {
    if (!isRecord(mark)) continue;
    const { char, entry, offset, row, col, text } = mark;
    if (
      typeof char !== "string" ||
      typeof offset !== "number" ||
      typeof row !== "number" ||
      typeof col !== "number" ||
      typeof text !== "string" ||
      (entry !== null && typeof entry !== "string")
    ) {
      continue;
    }
    marks.push({ char, entry, offset, row, col, text });
  }
  const jumps = Array.isArray(data.jumps) ? data.jumps.filter(isPos) : [];
  const index = data.jumpIndex;
  return {
    marks,
    jumps,
    jumpIndex:
      typeof index === "number" && Number.isInteger(index)
        ? clamp(index, -1, jumps.length - 1)
        : -1,
  };
}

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
