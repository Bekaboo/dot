/**
 * The reader's settings: vim's built-in actions and text objects, the keys they
 * start with, how `vimify.actions` and `vimify.objects` compile over them, and
 * how `settings.json` becomes a `Config`.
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

import {
  type ActionDefinition,
  actionDefinitions,
  registerAction,
  runAction,
  type Zone,
} from "./actions.ts";
import { blockObject } from "./selection.ts";
import {
  type ObjectDefinition,
  type ObjectKind,
  type ObjectSide,
  objectDefinitions,
  registerObject,
  textObject,
} from "./text.ts";

/** Settings object that holds the reader's configuration. */
const SETTINGS_KEY = "vimify";

const SETTINGS_FILE = "settings.json";

/** Rows kept above and below the cursor when the viewport scrolls, vim's `scrolloff`. */
export const DEFAULT_SCROLLOFF = 0;

/** Columns `>` and `<` shift a row by, vim's `shiftwidth`. */
export const DEFAULT_SHIFTWIDTH = 2;

/** Columns `gq` and `gw` wrap prose to, vim's `textwidth`. */
export const DEFAULT_TEXTWIDTH = 79;

/**
 * The prompt bar's border lines in INSERT mode, `vimify.insertBorder`: the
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
 * Vim's keys, plus the terminal's own arrows, home/end and page keys. The ids in
 * `vimify.actions` are this object's keys, and the prompt editor dispatches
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
  close: ["q"],
  closeInsert: ["i"],
  quit: ["ZZ"],
  quitForce: ["ZQ"],
  restart: ["ZR"],
  cancel: ["escape", "ctrl+c"],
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
 * Pi's own bindings, not the reader's: the shortcut that opens the reader, and
 * the key that leaves the prompt for it. They sit outside the reader's keys
 * because the reader never dispatches them -- Pi takes one, the prompt editor
 * the other.
 */
export const ENTRY_KEYS = {
  open: ["ctrl+q"],
  fromPrompt: ["escape"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Text objects' default keys, by the name `vimify.objects` uses. Each name is
 * one side of one kind: `b`, `B` and the closing brackets are vim's aliases.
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

/** Everything `vimify.objects` can name by default. */
export type ObjectName = keyof typeof OBJECT_KEYS;

/**
 * Vim's built-in actions and text objects: what each name does and where it
 * runs, registered so `settings.json` keys them like any other name.
 */

/** One default text object: which side of which kind it selects. */
interface ObjectKindSpec {
  readonly side: ObjectSide;
  readonly kind: ObjectKind | "block";
}

/** Every default text object, under the name `vimify.objects` uses. */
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

let builtinsRegistered = false;

/**
 * Register vim's own actions and text objects, once, on the first compile, when
 * every module has loaded and both registries are ready.
 */
function registerBuiltins(): void {
  if (builtinsRegistered) return;
  builtinsRegistered = true;
  for (const [name, { side, kind }] of Object.entries(OBJECT_KINDS)) {
    registerObject({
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
    });
  }

  /**
   * Reader actions the prompt leaves unbound: `q` has no meaning there, `i`
   * starts INSERT, `o`/`O` open lines, and a section is a transcript's block.
   */
  const READER_ONLY: ReadonlySet<string> = new Set([
    "close",
    "closeInsert",
    "sectionNext",
    "sectionPrev",
    "sectionEndNext",
    "sectionEndPrev",
    "swapEnds",
    "swapSides",
  ]);

  for (const name of [
    ...Object.keys(READER_KEYS),
    ...Object.keys(PROMPT_KEYS),
  ]) {
    registerAction({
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
    });
  }
}

/** Token sequences are joined with a separator no key can contain. */
const SEP = "\u0000";

/** Bindings by name: the keys a registered name has when settings say nothing. */
type Bindings = Readonly<Record<string, readonly string[]>>;

/** Every built-in action's keys. */
const ACTION_BINDINGS: Bindings = { ...READER_KEYS, ...PROMPT_KEYS };

/** Every built-in text object's keys. */
const OBJECT_BINDINGS: Bindings = OBJECT_KEYS;

export interface Keymap extends Sequences<ActionDefinition> {
  /** Single-key sequences: `y` starts its operator without waiting for `yy`. */
  readonly single: ReadonlyMap<string, ActionDefinition>;
  /** Text objects' own sequences, resolved only after an operator or in a selection. */
  readonly objects: Sequences<ObjectDefinition>;
  /** Keys the search prompt runs itself, before its editing keys see them. */
  readonly promptControls: ReadonlyMap<string, PromptControl>;
  /** The search prompt's editing keys, from Pi's editor bindings rather than `vimify.actions`. */
  readonly promptEdits: ReadonlyMap<string, PromptEdit>;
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
  /** Key ids registered with Pi to open the reader; empty leaves only `/vimify`. */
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
  /** Columns `>` and `<` shift a row by; vim's `shiftwidth`. */
  readonly shiftwidth: number;
  /** Columns `gq` and `gw` wrap prose to; vim's `textwidth`. */
  readonly textwidth: number;
  /** Columns Pi pads every transcript row with, from its `outputPad` setting. */
  readonly pad: number;
  /** The prompt bar's upper and lower border colours in INSERT mode. */
  readonly insertBorder: InsertBorder;
  /** Keys the transcript reader dispatches. */
  readonly keys: Keymap;
  /** Keys the prompt editor dispatches, editing keys included. */
  readonly promptKeys: Keymap;
}

export const KEY_OPTIONS: KeyOptions = {
  parseKey,
  decodePrintable: decodeKittyPrintable,
};

/** The settings `settings.json` may put under `vimify`; errors list them. */
const SETTINGS = [
  "open",
  "fromPrompt",
  "scrolloff",
  "shiftwidth",
  "textwidth",
  "insertBorder",
  "actions",
  "objects",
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

/**
 * Compile `vimify.actions` and `vimify.objects` over the registered names.
 *
 * @param actions - The `vimify.actions` object; each entry replaces that action's keys.
 * @param objects - The `vimify.objects` object; each entry replaces that object's keys.
 * @param keybindings - Pi's keybindings, which the search prompt edits, submits
 *   and aborts by; defaults to the bindings Pi installed for this session.
 * @throws Error naming the offending property: unknown action, invalid key, or
 *   two actions on one sequence.
 */
export function compileKeys(
  actions: Record<string, unknown> = {},
  objects: Record<string, unknown> = {},
  keybindings: KeybindingsManager = getKeybindings(),
): Keymap {
  return {
    ...compileActions(actions, "reader", keybindings),
    objects: compileObjects(objects),
  };
}

/**
 * Compile the prompt editor's keys: the actions registered for the prompt,
 * remapped as `vimify.actions` says, plus the objects they take as ranges.
 *
 * @param actions - The `vimify.actions` object; each entry replaces that action's keys.
 * @param objects - The `vimify.objects` object; each entry replaces that object's keys.
 * @param keybindings - Pi's keybindings, which the search prompt edits, submits
 *   and aborts by; defaults to the bindings Pi installed for this session.
 * @throws Error naming the offending property: unknown action, invalid key, or
 *   two actions on one sequence.
 */
export function compileEditorKeys(
  actions: Record<string, unknown> = {},
  objects: Record<string, unknown> = {},
  keybindings: KeybindingsManager = getKeybindings(),
): Keymap {
  return {
    ...compileActions(actions, "prompt", keybindings),
    objects: compileObjects(objects),
  };
}

/** One zone's action table, compiled from the registered names that zone has. */
function compileActions(
  overrides: Record<string, unknown>,
  zone: Zone,
  keybindings: KeybindingsManager,
): Pick<
  Keymap,
  "actions" | "prefixes" | "single" | "promptControls" | "promptEdits"
> {
  registerBuiltins();
  const definitions = actionDefinitions();
  const registered = new Map(
    definitions.map((definition) => [definition.name, definition]),
  );
  const names = definitions
    .filter((definition) => definition.zones.includes(zone))
    .map((definition) => definition.name);
  const table = compileDefinitions(
    names,
    // The settings name actions, not zones: a name the other zone owns is
    // simply not bound in this one.
    definitions.map((definition) => definition.name),
    ACTION_BINDINGS,
    overrides,
    "vimify.actions",
    "an action",
    registered,
  );
  return {
    actions: table.actions,
    prefixes: table.prefixes,
    single: table.single,
    ...compileSearchKeys(table.single, keybindings),
  };
}

/**
 * Compile `vimify.objects`: each object's key sequences, which only an
 * operator or a selection reads.
 *
 * @throws Error naming the offending property: unknown object, invalid key, two
 *   objects on one sequence, or a key that types a count digit.
 */
export function compileObjects(
  overrides: Record<string, unknown> = {},
): Sequences<ObjectDefinition> {
  registerBuiltins();
  const definitions = objectDefinitions();
  const registered = new Map(
    definitions.map((definition) => [definition.name, definition]),
  );
  const names = definitions.map((definition) => definition.name);
  const table = compileDefinitions(
    names,
    names,
    OBJECT_BINDINGS,
    overrides,
    "vimify.objects",
    "a text object",
    registered,
    // Counts read digits before the object table, so a digit inside an object
    // would never be typed.
    (tokens) =>
      tokens.some((token) => /^[0-9]$/.test(token))
        ? "holds a count digit"
        : undefined,
  );
  return { actions: table.actions, prefixes: table.prefixes };
}

/** Compile one settings table into the registered definitions it names. */
function compileDefinitions<T>(
  names: readonly string[],
  known: readonly string[],
  defaults: Bindings,
  overrides: Record<string, unknown>,
  settings: string,
  noun: string,
  definitions: ReadonlyMap<string, T>,
  check?: (tokens: readonly string[]) => string | undefined,
): Sequences<T> & { readonly single: ReadonlyMap<string, T> } {
  const table = compileTable(
    names,
    known,
    (name) => defaults[name] ?? [],
    overrides,
    settings,
    noun,
    check,
  );
  const entries = new Map<string, T>();
  for (const [sequence, name] of table.actions) {
    entries.set(sequence, definitionOf(definitions, name, settings));
  }
  const single = new Map<string, T>();
  for (const [sequence, name] of table.single) {
    single.set(sequence, definitionOf(definitions, name, settings));
  }
  return { actions: entries, prefixes: table.prefixes, single };
}

/** The definition a compiled sequence names; the catalogue already has it. */
function definitionOf<T>(
  definitions: ReadonlyMap<string, T>,
  name: string,
  settings: string,
): T {
  const definition = definitions.get(name);
  if (definition === undefined)
    throw new Error(`${settings}.${name}: not registered`);
  return definition;
}

/**
 * Compile one settings table of key sequences over its defaults: each entry
 * replaces that name's keys, and no sequence may name two entries.
 *
 * @param names - Everything the table binds, in the order errors list them.
 * @param known - Everything the settings may name, which may be more.
 * @param defaults - The keys a name has when the settings say nothing.
 * @param overrides - The settings object: a name to a key spec or a list of them.
 * @param settings - Settings path the errors name, e.g. `vimify.actions`.
 * @param noun - What the names are, for the unknown-name error.
 * @param check - Why a parsed sequence is not allowed, if it is not.
 */
function compileTable<T extends string>(
  names: readonly T[],
  known: readonly T[],
  defaults: (name: T) => readonly string[],
  overrides: Record<string, unknown>,
  settings: string,
  noun: string,
  check?: (tokens: readonly string[]) => string | undefined,
): Sequences<T> & { readonly single: ReadonlyMap<string, T> } {
  for (const name of Object.keys(overrides)) {
    if (!known.includes(name as T)) {
      throw new Error(`${settings}.${name}: not ${noun} (${known.join(", ")})`);
    }
  }
  const sequences = new Map<string, T>();
  const prefixes = new Set<string>();
  const single = new Map<string, T>();
  for (const name of names) {
    const value =
      overrides[name] === undefined ? defaults(name) : overrides[name];
    for (const spec of specsOf(value, `${settings}.${name}`)) {
      const tokens = parseKeySpec(spec);
      if (tokens === undefined) {
        throw new Error(
          `${settings}.${name}: ${JSON.stringify(spec)} is not a key`,
        );
      }
      const reason = check?.(tokens);
      if (reason !== undefined) {
        throw new Error(
          `${settings}.${name}: ${JSON.stringify(spec)} ${reason}`,
        );
      }
      const joined = tokens.join(SEP);
      const owner = sequences.get(joined);
      if (owner === name) continue;
      if (owner !== undefined) {
        throw new Error(
          `${settings}.${name}: ${JSON.stringify(spec)} is already bound to ${owner}`,
        );
      }
      sequences.set(joined, name);
      if (tokens.length === 1) single.set(joined, name);
      for (let length = 1; length < tokens.length; length++) {
        prefixes.add(tokens.slice(0, length).join(SEP));
      }
    }
  }
  return { actions: sequences, prefixes, single };
}

/** A settings value: one key spec, or a list of them for the same entry. */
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

/**
 * The settings as written, before any name meets the catalogue: the scalars the
 * shortcut needs at load, and the two overrides the compile reads later.
 */
export interface Settings {
  readonly open: readonly string[];
  readonly fromPrompt: string | null;
  readonly thinkingHidden: boolean;
  readonly scrolloff: number;
  readonly shiftwidth: number;
  readonly textwidth: number;
  readonly pad: number;
  readonly insertBorder: InsertBorder;
  readonly actions: Record<string, unknown>;
  readonly objects: Record<string, unknown>;
}

/**
 * Read and validate the scalar settings and the two overrides they may carry.
 *
 * @param settings - Parsed `settings.json`.
 * @throws Error naming the offending property when a value is not a key id.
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
      open: [...ENTRY_KEYS.open],
      fromPrompt: ENTRY_KEYS.fromPrompt[0],
      thinkingHidden,
      scrolloff: DEFAULT_SCROLLOFF,
      shiftwidth: DEFAULT_SHIFTWIDTH,
      textwidth: DEFAULT_TEXTWIDTH,
      pad,
      insertBorder: { ...DEFAULT_INSERT_BORDER },
      actions: {},
      objects: {},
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
  const actions = raw.actions ?? {};
  if (!isRecord(actions))
    throw new Error(`${SETTINGS_KEY}.actions must be an object`);
  const objects = raw.objects ?? {};
  if (!isRecord(objects))
    throw new Error(`${SETTINGS_KEY}.objects must be an object`);
  return {
    open: openKeys(raw.open),
    fromPrompt: promptKey(raw.fromPrompt),
    thinkingHidden,
    scrolloff: scrolloffSetting(raw.scrolloff),
    shiftwidth: shiftwidthSetting(raw.shiftwidth),
    textwidth: textwidthSetting(raw.textwidth),
    pad,
    insertBorder: insertBorderSetting(raw.insertBorder),
    actions,
    objects,
  };
}

/**
 * Compile the settings' bindings over the catalogue, which must hold every name
 * they use: read this after every extension has registered what it offers.
 *
 * @throws Error naming the offending property: unknown action or text object,
 *   invalid key, or two names on one sequence.
 */
export function compileConfig(settings: Settings): Config {
  return {
    ...settings,
    keys: compileKeys(settings.actions, settings.objects),
    promptKeys: compileEditorKeys(settings.actions, settings.objects),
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

/** `vimify.scrolloff`: rows kept above and below the cursor. */
function scrolloffSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_SCROLLOFF;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `${SETTINGS_KEY}.scrolloff: ${JSON.stringify(value)} is not a whole number of rows`,
    );
  }
  return value;
}

/** `vimify.shiftwidth`: columns `>` and `<` shift a row by, at least one. */
function shiftwidthSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_SHIFTWIDTH;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `${SETTINGS_KEY}.shiftwidth: ${JSON.stringify(value)} is not a whole number of columns`,
    );
  }
  return value;
}

/** `vimify.textwidth`: columns `gq` and `gw` wrap prose to, at least one. */
function textwidthSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_TEXTWIDTH;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `${SETTINGS_KEY}.textwidth: ${JSON.stringify(value)} is not a whole number of columns`,
    );
  }
  return value;
}

/** `vimify.insertBorder`: the prompt bar's two border colours in INSERT. */
function insertBorderSetting(value: unknown): InsertBorder {
  if (value === undefined) return { ...DEFAULT_INSERT_BORDER };
  if (!isRecord(value)) {
    throw new Error(`${SETTINGS_KEY}.insertBorder must be an object`);
  }
  for (const name of Object.keys(value)) {
    if (name !== "top" && name !== "bottom") {
      throw new Error(
        `${SETTINGS_KEY}.insertBorder.${name}: not a setting (top, bottom)`,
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
      `${SETTINGS_KEY}.insertBorder.${name}: ${JSON.stringify(value)} is not a theme token or a colour`,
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

/** `vimify.fromPrompt`: a key id, null to turn the prompt entry off. */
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
