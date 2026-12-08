/**
 * The reader's settings: vim's built-in actions and text objects, the keys they
 * start with, how `vimify.keys` compiles over them zone by zone and mode by
 * mode, and how `settings.json` becomes a `Config`.
 *
 * Everything here works on the spellings a user writes, because a key is a
 * string until the keymap is compiled.
 */

import { join } from "node:path";

import {
  type Color,
  decodeKittyPrintable,
  getKeybindings,
  type Keybinding,
  type KeybindingsManager,
  parseColor,
  parseKey,
} from "@earendil-works/pi-tui";

import { type ActionDefinition, runAction, type Zone } from "./actions.ts";
import { blockObject } from "./selection.ts";
import type { Mode } from "./state.ts";
import {
  type ObjectDefinition,
  type ObjectKind,
  type ObjectSide,
  textObject,
} from "./text.ts";

/** Settings object that holds the reader's configuration. */
const SETTINGS_KEY = "vimify";

const SETTINGS_FILE = "settings.json";

/** The zones a keymap serves, and the modes each one has. */
export const ZONES = {
  transcript: ["n", "x"],
  prompt: ["i", "n", "x"],
} as const;

/** A keymap zone: the transcript reader or the prompt editor. */
export type KeyZone = keyof typeof ZONES;

/** The modes a zone's keymap has: NORMAL and VISUAL, plus INSERT in the prompt. */
export type ModeOf<Z extends KeyZone> = (typeof ZONES)[Z][number];

/** Every mode a settings table can name. */
export type KeyMode = ModeOf<KeyZone>;

/** Rows kept above and below the cursor when the viewport scrolls, vim's `scrolloff`. */
export const DEFAULT_SCROLLOFF = 0;

/** Columns `>` and `<` shift a row by, vim's `shiftwidth`. */
export const DEFAULT_SHIFTWIDTH = 2;

/** Columns `gq` and `gw` wrap prose to, vim's `textwidth`. */
export const DEFAULT_TEXTWIDTH = 79;

/** Whether INSERT wraps at `textwidth` as it types, vim's `formatoptions` `t`. */
export const DEFAULT_AUTOWRAP = false;

/**
 * Whether an uppercase character in the query makes a search case-sensitive,
 * vim's `smartcase` over its `ignorecase`. Without it a search is always
 * case-insensitive.
 */
export const DEFAULT_SMARTCASE: boolean = true;

/**
 * The prompt bar's border lines in INSERT mode, `vimify.opts.insertBorder`: the
 * palette's `thinkingMedium` colour above and below until one is set.
 */
export const DEFAULT_INSERT_BORDER = {
  top: "thinkingMedium",
  bottom: "thinkingMedium",
} as const;

/** Colours the prompt bar's upper and lower border lines in INSERT mode. */
export interface InsertBorder {
  /**
   * The upper line: a theme token such as `thinkingMedium`, or a colour value
   * such as `#6185cc` or `oklch(...)`.
   */
  readonly top: string;
  /** The lower line; it may differ from the upper one. */
  readonly bottom: string;
}

/**
 * Vim's keys, plus the terminal's own arrows, home/end and page keys. The names
 * in `vimify.keys` are this object's keys, and the prompt editor dispatches
 * them too, adding the editing keys below.
 *
 * `j` and `k` ask for the next or previous line and, at the last or first one,
 * for Pi's next or previous prompt, which only the prompt editor has. The
 * arrows keep the plain `down` and `up` motions.
 */
export const READER_KEYS = {
  down: ["down"],
  up: ["up"],
  downOrNextPrompt: ["j"],
  upOrPrevPrompt: ["k"],
  displayDown: ["gj", "g<down>"],
  displayUp: ["gk", "g<up>"],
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
  displayLineStart: ["g0"],
  displayLineEnd: ["g$"],
  fileStart: ["gg"],
  fileEnd: ["G"],
  screenTop: ["H"],
  screenMiddle: ["M"],
  screenBottom: ["L"],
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
  sentenceNext: [")"],
  sentencePrev: ["("],
  matchBracket: ["%"],
  percentJump: [],
  sectionNext: ["]]"],
  sectionPrev: ["[["],
  sectionEndNext: ["]["],
  sectionEndPrev: ["[]"],
  searchForward: ["/"],
  searchBackward: ["?"],
  searchNext: ["n"],
  searchPrev: ["N"],
  searchPreviewNext: ["ctrl+g"],
  searchPreviewPrev: ["ctrl+t"],
  searchWordForward: ["*"],
  searchWordBackward: ["#"],
  searchPartialWordForward: ["g*"],
  searchPartialWordBackward: ["g#"],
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
  putAfter: ["p"],
  putBefore: ["P"],
  openUri: ["gx"],
  openFile: ["gf", "]f"],
  openFold: ["zo"],
  toggleFold: ["za"],
  closeFold: ["zc"],
  openAllFolds: ["zR"],
  closeAllFolds: ["zM"],
  // Unbound by default: `vimify.keys` can put `q` back on `close`.
  close: [],
  closeInsert: ["i"],
  closeInsertAfter: ["a"],
  quit: ["ZZ"],
  quitForce: ["ZQ"],
  restart: ["ZR"],
  cancel: ["escape"],
  interrupt: ["ctrl+c"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Keys that only the prompt editor uses. The reader never dispatches them: its
 * transcript has nothing to edit.
 */
export const PROMPT_KEYS = {
  insertBefore: ["i"],
  insertAfter: ["a"],
  insertLineStart: ["I"],
  insertLineBeginning: ["gI"],
  insertLast: ["gi"],
  insertLineEnd: ["A"],
  openBelow: ["o"],
  openAbove: ["O"],
  replaceMode: ["R"],
  delete: ["d", "dd"],
  change: ["c", "cc"],
  deleteChar: ["x"],
  deleteCharBackward: ["X"],
  substitute: ["s"],
  substituteLine: ["S"],
  changeToEnd: ["C"],
  deleteToEnd: ["D"],
  replaceChar: ["r"],
  toggleCase: ["~"],
  join: ["J"],
  indentLine: [">>", ">"],
  outdentLine: ["<<", "<"],
  lowerCase: ["gu"],
  upperCase: ["gU"],
  reflow: ["gq"],
  reflowKeep: ["gw"],
  undo: ["u"],
  redo: ["ctrl+r"],
  repeatChange: ["."],
  changeOlder: ["g;"],
  changeNewer: ["g,"],
} as const satisfies Record<string, readonly string[]>;

/**
 * The name that leaves the prompt for the transcript. The prompt editor enters
 * the transcript itself; the action is what a held key falls back to.
 */
export const TO_TRANSCRIPT = "toTranscript";

/**
 * Keys that leave the prompt for the transcript, by prompt mode. NORMAL takes
 * Esc: the prompt editor enters the transcript only when nothing is held, so
 * Esc keeps dropping a pending key. INSERT and the selections start with no
 * entry key; `toTranscript` may be bound under `vimify.keys.prompt`.
 */
export const ENTRY_KEYS = {
  i: [],
  n: ["escape"],
  x: [],
} as const satisfies Record<ModeOf<"prompt">, readonly string[]>;

/**
 * Text objects' default keys, by the name `vimify.keys` uses. Each name is one
 * side of one kind: `b`, `B` and the closing brackets are vim's aliases.
 */
export const OBJECT_KEYS = {
  innerWord: ["iw"],
  outerWord: ["aw"],
  innerBigWord: ["iW"],
  outerBigWord: ["aW"],
  innerParagraph: ["ip"],
  outerParagraph: ["ap"],
  innerSentence: ["is"],
  outerSentence: ["as"],
  innerTag: ["it"],
  outerTag: ["at"],
  innerFile: ["if"],
  outerFile: ["af"],
  innerBlock: ["i."],
  outerBlock: ["a."],
  innerParen: ["i(", "i)", "ib"],
  outerParen: ["a(", "a)", "ab"],
  innerSquare: ["i[", "i]"],
  outerSquare: ["a[", "a]"],
  innerBrace: ["i{", "i}", "iB"],
  outerBrace: ["a{", "a}", "aB"],
  innerAngle: ["i<", "i>"],
  outerAngle: ["a<", "a>"],
  innerDoubleQuote: ['i"'],
  outerDoubleQuote: ['a"'],
  innerSingleQuote: ["i'"],
  outerSingleQuote: ["a'"],
  innerBacktick: ["i`"],
  outerBacktick: ["a`"],
} as const satisfies Record<string, readonly string[]>;

/** Everything the reader can do. */
export type ReaderAction = keyof typeof READER_KEYS;

/** Everything only the prompt editor can do: its editing keys. */
export type PromptAction = keyof typeof PROMPT_KEYS;

/** Everything a keymap can dispatch: the reader's actions and the prompt's edits. */
export type Action = ReaderAction | PromptAction;

/** Everything a mode's table can name as a text object by default. */
export type ObjectName = keyof typeof OBJECT_KEYS;

/** One default text object: which side of which kind it selects. */
interface ObjectKindSpec {
  readonly side: ObjectSide;
  readonly kind: ObjectKind | "block";
}

/** Every default text object, under the name `vimify.keys` uses. */
const OBJECT_KINDS: Record<ObjectName, ObjectKindSpec> = {
  innerWord: { side: "inner", kind: "word" },
  outerWord: { side: "outer", kind: "word" },
  innerBigWord: { side: "inner", kind: "bigWord" },
  outerBigWord: { side: "outer", kind: "bigWord" },
  innerParagraph: { side: "inner", kind: "paragraph" },
  outerParagraph: { side: "outer", kind: "paragraph" },
  innerSentence: { side: "inner", kind: "sentence" },
  outerSentence: { side: "outer", kind: "sentence" },
  innerTag: { side: "inner", kind: "tag" },
  outerTag: { side: "outer", kind: "tag" },
  innerFile: { side: "inner", kind: "file" },
  outerFile: { side: "outer", kind: "file" },
  innerBlock: { side: "inner", kind: "block" },
  outerBlock: { side: "outer", kind: "block" },
  innerParen: { side: "inner", kind: "paren" },
  outerParen: { side: "outer", kind: "paren" },
  innerSquare: { side: "inner", kind: "square" },
  outerSquare: { side: "outer", kind: "square" },
  innerBrace: { side: "inner", kind: "brace" },
  outerBrace: { side: "outer", kind: "brace" },
  innerAngle: { side: "inner", kind: "angle" },
  outerAngle: { side: "outer", kind: "angle" },
  innerDoubleQuote: { side: "inner", kind: "doubleQuote" },
  outerDoubleQuote: { side: "outer", kind: "doubleQuote" },
  innerSingleQuote: { side: "inner", kind: "singleQuote" },
  outerSingleQuote: { side: "outer", kind: "singleQuote" },
  innerBacktick: { side: "inner", kind: "backtick" },
  outerBacktick: { side: "outer", kind: "backtick" },
};

/**
 * Reader actions the prompt leaves unbound: `q` has no meaning there, `i` and
 * `a` start INSERT, `o`/`O` open lines, and a section is a transcript's block.
 */
const READER_ONLY: ReadonlySet<string> = new Set([
  "close",
  "closeInsert",
  "closeInsertAfter",
  "sectionNext",
  "sectionPrev",
  "sectionEndNext",
  "sectionEndPrev",
  "swapEnds",
  "swapSides",
]);

/** Vim's own text objects, by the name `vimify.keys` spells them. */
const OBJECTS: ReadonlyMap<string, ObjectDefinition> = new Map(
  Object.entries(OBJECT_KINDS).map(
    ([name, { side, kind }]): [string, ObjectDefinition] => [
      name,
      {
        name,
        select:
          kind === "block"
            ? (state, count) => blockObject(state, side === "outer", count)
            : (state, count) =>
                textObject(
                  state.lines,
                  state.breaks,
                  state.cursor,
                  side,
                  kind,
                  count,
                ),
      },
    ],
  ),
);

/** Vim's own actions, by name, with the zones their keys may live in. */
const ACTIONS: ReadonlyMap<string, ActionDefinition> = new Map([
  [
    TO_TRANSCRIPT,
    {
      name: TO_TRANSCRIPT,
      zones: ["prompt"],
      // The prompt editor enters the transcript before a key reaches dispatch;
      // this runs only with keys held, where it drops them as Esc does.
      run: (state) => ({ ...state, pending: [], count: null }),
    },
  ],
  ...[...Object.keys(READER_KEYS), ...Object.keys(PROMPT_KEYS)].map(
    (name): [string, ActionDefinition] => [
      name,
      {
        name,
        zones:
          name in PROMPT_KEYS
            ? ["prompt"]
            : READER_ONLY.has(name)
              ? ["reader"]
              : ["reader", "prompt"],
        // The prompt editor runs its editing keys itself; the reader's switch runs
        // the rest, and leaves a prompt-only name alone.
        run: (state, action, effects, count, styled) =>
          runAction(state, action as Action, effects, count, styled),
      },
    ],
  ),
]);

/** Token sequences are joined with a separator no key can contain. */
const SEP = "\u0000";

/** Bindings by name: the keys a name has when settings say nothing. */
type Bindings = Readonly<Record<string, readonly string[]>>;

/** The transcript's keys: the reader's actions and every text object. */
const TRANSCRIPT_DEFAULTS: Bindings = { ...READER_KEYS, ...OBJECT_KEYS };

/**
 * A selection's keys: `ctrl+c` leaves the selection, as it always has, so it
 * does not interrupt there.
 */
const TRANSCRIPT_SELECT_DEFAULTS: Bindings = {
  ...TRANSCRIPT_DEFAULTS,
  cancel: ["escape", "ctrl+c"],
  interrupt: [],
};

/**
 * The prompt's base keys: the reader's shared actions, the prompt's own edits,
 * and every text object. `toTranscript` leaves for the transcript.
 */
const PROMPT_DEFAULTS: Bindings = {
  ...READER_KEYS,
  ...PROMPT_KEYS,
  ...OBJECT_KEYS,
  [TO_TRANSCRIPT]: ENTRY_KEYS.x,
};

/** A prompt selection also leaves on `ctrl+c`, instead of interrupting. */
const PROMPT_SELECT_DEFAULTS: Bindings = {
  ...PROMPT_DEFAULTS,
  cancel: ["escape", "ctrl+c"],
  interrupt: [],
};

/**
 * NORMAL's keys: Esc enters the transcript, leaving `ctrl+c` to interrupt the
 * running response.
 */
const PROMPT_NORMAL_DEFAULTS: Bindings = {
  ...PROMPT_DEFAULTS,
  cancel: [],
  [TO_TRANSCRIPT]: ENTRY_KEYS.n,
};

/**
 * INSERT types, so it binds only the keys that leave it: `cancel`, which
 * `ctrl+c` runs by default, and the transcript entry.
 */
const PROMPT_INSERT_DEFAULTS: Bindings = {
  cancel: ["ctrl+c"],
  [TO_TRANSCRIPT]: ENTRY_KEYS.i,
};

/** The defaults of every zone and mode, filtered to what each one can bind. */
const DEFAULTS: {
  readonly [Z in KeyZone]: Readonly<Record<ModeOf<Z>, Bindings>>;
} = {
  transcript: { n: TRANSCRIPT_DEFAULTS, x: TRANSCRIPT_SELECT_DEFAULTS },
  prompt: {
    i: PROMPT_INSERT_DEFAULTS,
    n: PROMPT_NORMAL_DEFAULTS,
    x: PROMPT_SELECT_DEFAULTS,
  },
};

export interface Keymap extends Sequences<ActionDefinition> {
  /** Single-key sequences: `y` starts its operator without waiting for `yy`. */
  readonly single: ReadonlyMap<string, ActionDefinition>;
  /** Text objects' own sequences, resolved only after an operator or in a selection. */
  readonly objects: Sequences<ObjectDefinition>;
  /** Keys the search prompt runs itself, before its editing keys see them. */
  readonly promptControls: ReadonlyMap<string, PromptControl>;
  /** The search prompt's editing keys, from Pi's editor bindings rather than `vimify.keys`. */
  readonly promptEdits: ReadonlyMap<string, PromptEdit>;
}

/** One mode's settings table: a key spec to the name it runs. */
export type KeyTable = Readonly<Record<string, unknown>>;

/** One zone's settings tables, by mode. */
export type ZoneTables = {
  readonly [Z in KeyZone]: Readonly<Record<ModeOf<Z>, KeyTable>>;
};

/** One zone's compiled keymaps, by mode. */
export type ZoneKeymaps = {
  readonly [Z in KeyZone]: Readonly<Record<ModeOf<Z>, Keymap>>;
};

/** The keymap a reader state dispatches: NORMAL and its search box, or a selection. */
export function transcriptKeymap(
  keys: Readonly<Record<ModeOf<"transcript">, Keymap>>,
  mode: Mode,
): Keymap {
  return keys[mode === "normal" || mode === "search" ? "n" : "x"];
}

/** The keymap a prompt state dispatches: INSERT types, NORMAL holds, selections extend. */
export function promptKeymap(
  keys: Readonly<Record<ModeOf<"prompt">, Keymap>>,
  mode: Mode,
): Keymap {
  switch (mode) {
    case "insert":
    case "replace":
      return keys.i;
    case "normal":
    case "search":
      return keys.n;
    default:
      return keys.x;
  }
}

/** Compiled key sequences of one table: what whole ones name, and their prefixes. */
export interface Sequences<T> {
  /** Whole key sequences, keyed by their joined tokens. */
  readonly actions: ReadonlyMap<string, T>;
  /** Every proper prefix of a longer sequence. */
  readonly prefixes: ReadonlySet<string>;
}

/** What the prompt itself does with a key: vim's command-line keys. */
export type PromptControl =
  | "abort"
  | "finish"
  | "searchPreviewNext"
  | "searchPreviewPrev";

/** A readline edit the search prompt performs, named by what it does, not by a key. */
export type PromptEdit =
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
export function compileSearchKeys(
  single: ReadonlyMap<string, { readonly name: string }>,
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
    const control = SEARCH_CONTROLS.get(action.name);
    if (control !== undefined) claim([token], control);
  }
  const edits = new Map<string, PromptEdit>();
  for (const [edit, action] of PROMPT_EDIT_ACTIONS) {
    for (const token of piKeys(keybindings, action)) {
      if (!controls.has(token) && !edits.has(token)) edits.set(token, edit);
    }
  }
  return { promptControls: controls, promptEdits: edits };
}

/** The preview steps the search prompt runs itself, by action name. */
const SEARCH_CONTROLS: ReadonlyMap<string, PromptControl> = new Map([
  ["searchPreviewNext", "searchPreviewNext"],
  ["searchPreviewPrev", "searchPreviewPrev"],
]);

export interface Resolution<T> {
  readonly action?: T;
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

export interface Config {
  /** Whether Pi's `hideThinkingBlock` starts thinking folded. */
  readonly thinkingHidden: boolean;
  /** Rows kept above and below the cursor; vim's `scrolloff`. */
  readonly scrolloff: number;
  /** Columns `>` and `<` shift a row by; vim's `shiftwidth`. */
  readonly shiftwidth: number;
  /** Columns `gq` and `gw` wrap prose to; vim's `textwidth`. */
  readonly textwidth: number;
  /** Whether INSERT wraps at `textwidth` as it types. */
  readonly autowrap: boolean;
  /** Whether an uppercase character in the query makes a search case-sensitive. */
  readonly smartcase: boolean;
  /** Columns Pi pads every transcript row with, from its `outputPad` setting. */
  readonly pad: number;
  /** The prompt bar's upper and lower border colours in INSERT mode. */
  readonly insertBorder: InsertBorder;
  /** Keys each zone and mode dispatches: the transcript reader and the prompt editor. */
  readonly keys: ZoneKeymaps;
}

export const KEY_OPTIONS: KeyOptions = {
  parseKey,
  decodePrintable: decodeKittyPrintable,
};

/** The settings `settings.json` may put under `vimify`; errors list them. */
const SETTINGS = ["opts", "keys"] as const;

/** The scalars under `vimify.opts`. */
const OPTS = [
  "scrolloff",
  "shiftwidth",
  "textwidth",
  "autowrap",
  "smartcase",
  "insertBorder",
] as const;

/** One character the user can see: a single grapheme that is not a control character. */
const isPrintable = (text: string): boolean =>
  [...text].length === 1 && !/\p{C}/u.test(text);

/** The token a printable character arrives as: a space types as `space`. */
const charToken = (char: string): string => (char === " " ? "space" : char);

/** The character a token types, or null for a key that types none. */
export function typedChar(token: string): string | null {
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

/** A `<name>` group at the start of `rest`, the vim spelling of one named key. */
const KEY_GROUP = /^<([^<>]+)>/;

/**
 * Tokens one key spec stands for: `"ctrl+d"` and `"G"` are one token, `"gg"`
 * two, and `"g<down>"` a character followed by a named key. Undefined when a
 * character or a name is not a key.
 *
 * A `<...>` group that names no key is taken as literal characters, so `"<<"`
 * stays the two brackets it is.
 */
export function parseKeySpec(spec: string): readonly string[] | undefined {
  const key = canonicalKeyId(spec);
  if (key !== undefined) return [key];
  const tokens: string[] = [];
  let rest = spec.trim();
  while (rest !== "") {
    const group = KEY_GROUP.exec(rest);
    if (group !== null) {
      const named = canonicalKeyId(group[1]);
      if (named !== undefined) {
        tokens.push(named);
        rest = rest.slice(group[0].length);
        continue;
      }
    }
    const [char] = rest;
    // `+` is a modifier separator, so a sequence never contains one:
    // `ctrl+ctrld` is a typo, not eight keys.
    if (char === "+" || !isPrintable(char)) return undefined;
    tokens.push(charToken(char));
    rest = rest.slice(char.length);
  }
  return tokens.length > 0 ? tokens : undefined;
}

/** The action zone a settings zone compiles. */
const ACTION_ZONE: Readonly<Record<KeyZone, Zone>> = {
  transcript: "reader",
  prompt: "prompt",
};

/** One key of a mode's table, resolved to what it runs. */
type KeyEntry =
  | {
      readonly kind: "action";
      readonly tokens: readonly string[];
      readonly action: ActionDefinition;
    }
  | {
      readonly kind: "object";
      readonly tokens: readonly string[];
      readonly object: ObjectDefinition;
    };

/**
 * Compile the transcript's key tables over the reader's defaults.
 *
 * @param tables - `vimify.keys.transcript`: each mode maps a key spec to the
 *   action or text object it runs, over that mode's defaults.
 * @param keybindings - Pi's keybindings, which the search prompt edits, submits
 *   and aborts by; defaults to the bindings Pi installed for this session.
 * @throws Error naming the offending property: unknown name, invalid key, two
 *   names on one sequence, or a count digit in a text object's key.
 */
export function compileKeys(
  tables: Partial<Readonly<Record<ModeOf<"transcript">, KeyTable>>> = {},
  keybindings: KeybindingsManager = getKeybindings(),
): Readonly<Record<ModeOf<"transcript">, Keymap>> {
  return {
    n: compileMode("transcript", "n", tables.n, keybindings),
    x: compileMode("transcript", "x", tables.x, keybindings),
  };
}

/**
 * Compile the prompt editor's key tables: the actions for the prompt, its
 * editing keys, and the text objects they take as ranges.
 *
 * @param tables - `vimify.keys.prompt`: each mode maps a key spec to the action
 *   or text object it runs, over that mode's defaults.
 * @param keybindings - Pi's keybindings, which the search prompt edits, submits
 *   and aborts by; defaults to the bindings Pi installed for this session.
 * @throws Error naming the offending property: unknown name, invalid key, two
 *   names on one sequence, or a count digit in a text object's key.
 */
export function compileEditorKeys(
  tables: Partial<Readonly<Record<ModeOf<"prompt">, KeyTable>>> = {},
  keybindings: KeybindingsManager = getKeybindings(),
): Readonly<Record<ModeOf<"prompt">, Keymap>> {
  return {
    i: compileMode("prompt", "i", tables.i, keybindings),
    n: compileMode("prompt", "n", tables.n, keybindings),
    x: compileMode("prompt", "x", tables.x, keybindings),
  };
}

/** Compile one zone's and mode's table over the defaults that mode binds. */
function compileMode(
  zone: KeyZone,
  mode: KeyMode,
  overrides: KeyTable | undefined,
  keybindings: KeybindingsManager,
): Keymap {
  const definitions = [...ACTIONS.values()].filter((definition) =>
    definition.zones.includes(ACTION_ZONE[zone]),
  );
  const actions = new Map(
    definitions.map((definition) => [definition.name, definition]),
  );
  const entries = mergeMode(
    `${SETTINGS_KEY}.keys.${zone}.${mode}`,
    DEFAULTS[zone][mode],
    overrides ?? {},
    actions,
    // INSERT types, so a text object has nowhere to resolve there.
    mode === "i" ? undefined : OBJECTS,
  );
  const actionSequences = new Map<string, ActionDefinition>();
  const actionPrefixes = new Set<string>();
  const single = new Map<string, ActionDefinition>();
  const objectSequences = new Map<string, ObjectDefinition>();
  const objectPrefixes = new Set<string>();
  for (const [joined, entry] of entries) {
    if (entry.kind === "action") {
      actionSequences.set(joined, entry.action);
      if (entry.tokens.length === 1) single.set(joined, entry.action);
      addPrefixes(actionPrefixes, entry.tokens);
    } else {
      objectSequences.set(joined, entry.object);
      addPrefixes(objectPrefixes, entry.tokens);
    }
  }
  return {
    actions: actionSequences,
    prefixes: actionPrefixes,
    single,
    objects: { actions: objectSequences, prefixes: objectPrefixes },
    ...compileSearchKeys(single, keybindings),
  };
}

/**
 * Merge one mode's settings over its defaults: every default key stays unless
 * the settings name its sequence, `null` unbinds it, and a name the zone or
 * mode cannot bind is an error.
 *
 * @param label - Settings path the errors name, e.g. `vimify.keys.prompt.n`.
 * @param defaults - The keys each name has when the settings say nothing.
 * @param overrides - The mode's settings: a key spec to the name it runs.
 * @param actions - The actions the zone dispatches.
 * @param objects - The text objects the mode takes, or undefined in INSERT.
 * @returns Every key the mode resolves, by its joined tokens.
 * @throws Error naming the offending property: unknown name, invalid key, two
 *   names on one sequence, or a count digit in a text object's key.
 */
function mergeMode(
  label: string,
  defaults: Bindings,
  overrides: KeyTable,
  actions: ReadonlyMap<string, ActionDefinition>,
  objects: ReadonlyMap<string, ObjectDefinition> | undefined,
): ReadonlyMap<string, KeyEntry> {
  const entries = new Map<string, KeyEntry>();
  const names = [
    ...actions.keys(),
    ...(objects === undefined ? [] : objects.keys()),
  ];

  /** The tokens a key spec stands for. */
  const tokensOf = (spec: string): readonly string[] => {
    const tokens = parseKeySpec(spec);
    if (tokens === undefined) throw new Error(`${label}.${spec}: not a key`);
    return tokens;
  };

  /**
   * Bind one key to one name.
   *
   * @returns False when the zone or mode cannot bind that name at all.
   */
  const bind = (
    spec: string,
    tokens: readonly string[],
    name: string,
  ): boolean => {
    const action = actions.get(name);
    const object = objects?.get(name);
    if (action === undefined && object === undefined) return false;
    // A count reads its digits before an operator or a selection reaches the
    // objects, so a digit inside an object's key would never be typed.
    if (object !== undefined && tokens.some((token) => /^[0-9]$/.test(token))) {
      throw new Error(`${label}.${spec}: holds a count digit`);
    }
    const joined = tokens.join(SEP);
    if (action !== undefined) {
      entries.set(joined, { kind: "action", tokens, action });
    } else if (object !== undefined) {
      entries.set(joined, { kind: "object", tokens, object });
    }
    return true;
  };

  for (const [name, specs] of Object.entries(defaults)) {
    for (const spec of specs) bind(spec, tokensOf(spec), name);
  }

  // Only the settings' own entries must not collide: an entry over a default
  // key is how a key is remapped.
  const claimed = new Map<string, string>();
  for (const [spec, value] of Object.entries(overrides)) {
    const tokens = tokensOf(spec);
    const joined = tokens.join(SEP);
    if (value === null) {
      entries.delete(joined);
      claimed.delete(joined);
      continue;
    }
    if (typeof value !== "string") {
      throw new Error(`${label}.${spec}: expected an action name or null`);
    }
    const owner = claimed.get(joined);
    if (owner !== undefined) {
      throw new Error(`${label}.${spec}: already bound to ${owner}`);
    }
    if (!bind(spec, tokens, value)) {
      const noun =
        objects === undefined ? "an action" : "an action or a text object";
      throw new Error(
        `${label}.${spec}: ${JSON.stringify(value)} is not ${noun} (${names.join(", ")})`,
      );
    }
    claimed.set(joined, value);
  }
  return entries;
}

/** Every proper prefix of a key sequence, as `resolveKeys` holds them. */
function addPrefixes(prefixes: Set<string>, tokens: readonly string[]): void {
  for (let length = 1; length < tokens.length; length++) {
    prefixes.add(tokens.slice(0, length).join(SEP));
  }
}

/**
 * Feed one key token to a table of sequences: complete an entry, hold the keys
 * for a longer sequence, or drop them. Keys that matched nothing start over, so
 * `gg` typed first and then `j` still moves down.
 *
 * @param immediate - Run a complete key at once even though a longer sequence
 *   starts with it. Visual modes set this so `y` yanks instead of waiting.
 */
export function resolveKeys<T>(
  keymap: Sequences<T>,
  pending: readonly string[],
  token: string,
  immediate = false,
): Resolution<T> {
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

/** The scalar settings under `vimify.opts`. */
export interface Opts {
  readonly scrolloff: number;
  readonly shiftwidth: number;
  readonly textwidth: number;
  readonly autowrap: boolean;
  readonly smartcase: boolean;
  readonly insertBorder: InsertBorder;
}

/**
 * The settings as written, before any name meets the catalogue: the scalars
 * under `vimify.opts` and the key tables under `vimify.keys`.
 */
export interface Settings {
  readonly thinkingHidden: boolean;
  readonly pad: number;
  readonly opts: Opts;
  readonly keys: ZoneTables;
}

/**
 * Read and validate the settings' shape: the scalars, and the zones and modes
 * whose tables the compile reads later.
 *
 * @param settings - Parsed `settings.json`.
 * @throws Error naming the offending property when a value is not a scalar, a
 *   zone, a mode, or a table.
 */
export function readSettings(settings: unknown): Settings {
  const thinkingHidden =
    isRecord(settings) && settings.hideThinkingBlock === true;
  // Pi pads the transcript by its `outputPad` setting, 0 or 1; its own
  // `getOutputPad` treats anything but 0 as 1.
  const pad = isRecord(settings) && settings.outputPad === 0 ? 0 : 1;
  const raw = isRecord(settings) ? settings[SETTINGS_KEY] : undefined;
  if (raw === undefined) {
    return {
      thinkingHidden,
      pad,
      opts: {
        scrolloff: DEFAULT_SCROLLOFF,
        shiftwidth: DEFAULT_SHIFTWIDTH,
        textwidth: DEFAULT_TEXTWIDTH,
        autowrap: DEFAULT_AUTOWRAP,
        smartcase: DEFAULT_SMARTCASE,
        insertBorder: { ...DEFAULT_INSERT_BORDER },
      },
      keys: { transcript: { n: {}, x: {} }, prompt: { i: {}, n: {}, x: {} } },
    };
  }
  if (!isRecord(raw)) throw new Error(`${SETTINGS_KEY} must be an object`);
  for (const name of Object.keys(raw)) {
    if (!(SETTINGS as readonly string[]).includes(name)) {
      throw new Error(
        `${SETTINGS_KEY}.${name}: not a setting (${SETTINGS.join(", ")})`,
      );
    }
  }
  const opts = raw.opts ?? {};
  if (!isRecord(opts))
    throw new Error(`${SETTINGS_KEY}.opts must be an object`);
  for (const name of Object.keys(opts)) {
    if (!(OPTS as readonly string[]).includes(name)) {
      throw new Error(
        `${SETTINGS_KEY}.opts.${name}: not an option (${OPTS.join(", ")})`,
      );
    }
  }
  const keys = raw.keys ?? {};
  if (!isRecord(keys))
    throw new Error(`${SETTINGS_KEY}.keys must be an object`);
  for (const name of Object.keys(keys)) {
    if (!(name in ZONES)) {
      throw new Error(
        `${SETTINGS_KEY}.keys.${name}: not a zone (${Object.keys(ZONES).join(", ")})`,
      );
    }
  }
  return {
    thinkingHidden,
    pad,
    opts: {
      scrolloff: scrolloffSetting(opts.scrolloff),
      shiftwidth: shiftwidthSetting(opts.shiftwidth),
      textwidth: textwidthSetting(opts.textwidth),
      autowrap: autowrapSetting(opts.autowrap),
      smartcase: smartcaseSetting(opts.smartcase),
      insertBorder: insertBorderSetting(opts.insertBorder),
    },
    keys: {
      transcript: modeTables("transcript", keys.transcript),
      prompt: modeTables("prompt", keys.prompt),
    },
  };
}

/**
 * One zone's tables: each mode's keys, or an empty table for a mode the
 * settings leave out.
 *
 * @param zone - The zone whose modes bound the table.
 * @param value - The zone's settings; undefined leaves every mode at its defaults.
 * @throws Error naming the offending property when a value is not a table, or
 *   names a mode the zone does not have.
 */
function modeTables<Z extends KeyZone>(
  zone: Z,
  value: unknown,
): Readonly<Record<ModeOf<Z>, KeyTable>> {
  const modes: readonly ModeOf<Z>[] = ZONES[zone];
  const raw = value ?? {};
  if (!isRecord(raw)) {
    throw new Error(`${SETTINGS_KEY}.keys.${zone} must be an object`);
  }
  for (const name of Object.keys(raw)) {
    if (!(modes as readonly string[]).includes(name)) {
      throw new Error(
        `${SETTINGS_KEY}.keys.${zone}.${name}: not a mode (${modes.join(", ")})`,
      );
    }
  }
  const tables = {} as Record<ModeOf<Z>, KeyTable>;
  for (const mode of modes) {
    const table = raw[mode] ?? {};
    if (!isRecord(table)) {
      throw new Error(`${SETTINGS_KEY}.keys.${zone}.${mode} must be an object`);
    }
    tables[mode] = table;
  }
  return tables;
}

/**
 * Compile the settings' bindings over the catalogue, which must hold every name
 * they use.
 *
 * @throws Error naming the offending property: unknown action or text object,
 *   invalid key, or two names on one sequence.
 */
export function compileConfig(settings: Settings): Config {
  return {
    thinkingHidden: settings.thinkingHidden,
    pad: settings.pad,
    scrolloff: settings.opts.scrolloff,
    shiftwidth: settings.opts.shiftwidth,
    textwidth: settings.opts.textwidth,
    autowrap: settings.opts.autowrap,
    smartcase: settings.opts.smartcase,
    insertBorder: settings.opts.insertBorder,
    keys: {
      transcript: compileKeys(settings.keys.transcript),
      prompt: compileEditorKeys(settings.keys.prompt),
    },
  };
}

/**
 * Read and compile `vimify` in one step.
 *
 * @param settings - Parsed `settings.json`.
 * @throws Error naming the offending property when a value is not a key id.
 */
export function readConfig(settings: unknown): Config {
  return compileConfig(readSettings(settings));
}

/**
 * Read `<agentDir>/settings.json`, scalars and overrides.
 *
 * The file is read directly because Pi refuses action calls while extensions
 * load, and the open keys must be known before the shortcut is registered.
 *
 * @param agentDir - Pi's agent directory, normally `~/.pi/agent`.
 * @param readFile - Reads a file, or returns undefined when there is none.
 */
export function loadSettings(
  agentDir: string,
  readFile: (path: string) => string | undefined,
): Settings {
  return readSettings(parseSettingsFile(agentDir, readFile));
}

/**
 * Read `<agentDir>/settings.json` and compile it over the catalogue.
 *
 * @param agentDir - Pi's agent directory, normally `~/.pi/agent`.
 * @param readFile - Reads a file, or returns undefined when there is none.
 */
export function loadConfig(
  agentDir: string,
  readFile: (path: string) => string | undefined,
): Config {
  return compileConfig(loadSettings(agentDir, readFile));
}

/** `settings.json` as data: the file's absence reads as an empty object. */
function parseSettingsFile(
  agentDir: string,
  readFile: (path: string) => string | undefined,
): unknown {
  const raw = readFile(join(agentDir, SETTINGS_FILE));
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${SETTINGS_FILE} is not valid JSON: ${reason}`);
  }
}

/** `vimify.opts.scrolloff`: rows kept above and below the cursor. */
function scrolloffSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_SCROLLOFF;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `${SETTINGS_KEY}.opts.scrolloff: ${JSON.stringify(value)} is not a whole number of rows`,
    );
  }
  return value;
}

/** `vimify.opts.shiftwidth`: columns `>` and `<` shift a row by, at least one. */
function shiftwidthSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_SHIFTWIDTH;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `${SETTINGS_KEY}.opts.shiftwidth: ${JSON.stringify(value)} is not a whole number of columns`,
    );
  }
  return value;
}

/** `vimify.opts.textwidth`: columns `gq` and `gw` wrap prose to, at least one. */
function textwidthSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_TEXTWIDTH;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `${SETTINGS_KEY}.opts.textwidth: ${JSON.stringify(value)} is not a whole number of columns`,
    );
  }
  return value;
}

/** `vimify.opts.autowrap`: whether INSERT wraps at `textwidth` as it types. */
function autowrapSetting(value: unknown): boolean {
  if (value === undefined) return DEFAULT_AUTOWRAP;
  if (typeof value !== "boolean") {
    throw new Error(
      `${SETTINGS_KEY}.opts.autowrap: ${JSON.stringify(value)} is not a boolean`,
    );
  }
  return value;
}

/** `vimify.opts.smartcase`: whether an uppercase query is case-sensitive. */
function smartcaseSetting(value: unknown): boolean {
  if (value === undefined) return DEFAULT_SMARTCASE;
  if (typeof value !== "boolean") {
    throw new Error(
      `${SETTINGS_KEY}.opts.smartcase: ${JSON.stringify(value)} is not a boolean`,
    );
  }
  return value;
}

/** `vimify.opts.insertBorder`: the prompt bar's two border colours in INSERT. */
function insertBorderSetting(value: unknown): InsertBorder {
  if (value === undefined) return { ...DEFAULT_INSERT_BORDER };
  if (!isRecord(value)) {
    throw new Error(`${SETTINGS_KEY}.opts.insertBorder must be an object`);
  }
  for (const name of Object.keys(value)) {
    if (name !== "top" && name !== "bottom") {
      throw new Error(
        `${SETTINGS_KEY}.opts.insertBorder.${name}: not a setting (top, bottom)`,
      );
    }
  }
  return {
    top: borderColorSetting("top", value.top),
    bottom: borderColorSetting("bottom", value.bottom),
  };
}

/** One border colour: a theme token, or a value `parseColor` reads. */
function borderColorSetting(name: "top" | "bottom", value: unknown): string {
  if (value === undefined) return DEFAULT_INSERT_BORDER[name];
  if (
    typeof value !== "string" ||
    (literalColor(value) === undefined && !isThemeToken(value))
  ) {
    throw new Error(
      `${SETTINGS_KEY}.opts.insertBorder.${name}: ${JSON.stringify(value)} is not a theme token or a colour`,
    );
  }
  return value;
}

/** Whether `value` is spelled like a theme token; the active theme resolves it. */
function isThemeToken(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9]*$/.test(value);
}

/** `value` as a colour literal, or undefined when it is not one. */
export function literalColor(value: string): Color | undefined {
  try {
    return parseColor(value);
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
