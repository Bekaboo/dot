/**
 * Settings and bindings: the reader's defaults, how `vimSurf.actions` and
 * `vimSurf.objects` compile into a keymap, and how `settings.json` becomes a
 * `Config`.
 *
 * Everything here works on the spellings a user writes, because a key is a
 * string until the keymap is compiled.
 */

import { join } from "node:path";

import {
  decodeKittyPrintable,
  getKeybindings,
  type Keybinding,
  type KeybindingsManager,
  parseKey,
} from "@earendil-works/pi-tui";

import type { ObjectKind, ObjectSide } from "./text.ts";

/** Settings object that holds the reader's configuration. */
const SETTINGS_KEY = "vimSurf";

const SETTINGS_FILE = "settings.json";

/** Rows kept above and below the cursor when the viewport scrolls, vim's `scrolloff`. */
export const DEFAULT_SCROLLOFF = 0;

/** Columns `>` and `<` shift a row by, vim's `shiftwidth`. */
export const DEFAULT_SHIFTWIDTH = 2;

/**
 * Vim's keys, plus the terminal's own arrows, home/end and page keys. The ids in
 * `vimSurf.actions` are this object's keys.
 *
 * `j` and `k` ask for the next or previous line and, at the last or first one,
 * for Pi's next or previous prompt, which only the prompt editor has. The
 * arrows keep the plain `down` and `up` motions.
 */
export const DEFAULT_KEYS = {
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
export const EDIT_KEYS = {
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
 * The prompt editor's defaults: every reader action, the editing keys, and the
 * reader actions that have no prompt equivalent turned off. `i`, `o` and `O`
 * are the editing keys in the prompt and the reader's own in the transcript.
 */
export const PROMPT_KEYS = {
  ...DEFAULT_KEYS,
  close: [],
  closeInsert: [],
  quit: [],
  quitForce: [],
  restart: [],
  sectionNext: [],
  sectionPrev: [],
  sectionEndNext: [],
  sectionEndPrev: [],
  swapEnds: [],
  swapSides: [],
  ...EDIT_KEYS,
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

/** Everything the reader can do. */
export type ReaderAction = keyof typeof DEFAULT_KEYS;

/** Everything the prompt editor can do, editing keys included. */
export type Action = ReaderAction | keyof typeof EDIT_KEYS;

/**
 * What a text object sequence selects: one of the text's own kinds, or the
 * chat block the dispatcher reads itself.
 */
export interface ObjectSpec {
  readonly side: ObjectSide;
  readonly kind: ObjectKind | "block";
}

/** A text object's default entry: what it selects and the vim keys that type it. */
interface ObjectDef extends ObjectSpec {
  readonly keys: readonly string[];
}

/**
 * Every text object, named by its side and then its kind; each settings entry
 * replaces that object's keys. The aliases are vim's: `b`, `B` and the closing
 * brackets, and one entry per quote character.
 */
export const DEFAULT_OBJECTS = {
  innerWord: { side: "inner", kind: "word", keys: ["iw"] },
  outerWord: { side: "outer", kind: "word", keys: ["aw"] },
  innerBigWord: { side: "inner", kind: "bigWord", keys: ["iW"] },
  outerBigWord: { side: "outer", kind: "bigWord", keys: ["aW"] },
  innerParagraph: { side: "inner", kind: "paragraph", keys: ["ip"] },
  outerParagraph: { side: "outer", kind: "paragraph", keys: ["ap"] },
  innerSentence: { side: "inner", kind: "sentence", keys: ["is"] },
  outerSentence: { side: "outer", kind: "sentence", keys: ["as"] },
  innerTag: { side: "inner", kind: "tag", keys: ["it"] },
  outerTag: { side: "outer", kind: "tag", keys: ["at"] },
  innerFile: { side: "inner", kind: "file", keys: ["if"] },
  outerFile: { side: "outer", kind: "file", keys: ["af"] },
  innerBlock: { side: "inner", kind: "block", keys: ["i."] },
  outerBlock: { side: "outer", kind: "block", keys: ["a."] },
  innerParen: { side: "inner", kind: "paren", keys: ["i(", "i)", "ib"] },
  outerParen: { side: "outer", kind: "paren", keys: ["a(", "a)", "ab"] },
  innerSquare: { side: "inner", kind: "square", keys: ["i[", "i]"] },
  outerSquare: { side: "outer", kind: "square", keys: ["a[", "a]"] },
  innerBrace: { side: "inner", kind: "brace", keys: ["i{", "i}", "iB"] },
  outerBrace: { side: "outer", kind: "brace", keys: ["a{", "a}", "aB"] },
  innerAngle: { side: "inner", kind: "angle", keys: ["i<", "i>"] },
  outerAngle: { side: "outer", kind: "angle", keys: ["a<", "a>"] },
  innerDoubleQuote: { side: "inner", kind: "doubleQuote", keys: ['i"'] },
  outerDoubleQuote: { side: "outer", kind: "doubleQuote", keys: ['a"'] },
  innerSingleQuote: { side: "inner", kind: "singleQuote", keys: ["i'"] },
  outerSingleQuote: { side: "outer", kind: "singleQuote", keys: ["a'"] },
  innerBacktick: { side: "inner", kind: "backtick", keys: ["i`"] },
  outerBacktick: { side: "outer", kind: "backtick", keys: ["a`"] },
} as const satisfies Record<string, ObjectDef>;

/** Every text object, as `vimSurf.objects` spells it: the side, then the kind. */
type ObjectName = keyof typeof DEFAULT_OBJECTS;

const OBJECT_NAMES = Object.keys(DEFAULT_OBJECTS) as ObjectName[];

const READER_ACTIONS = Object.keys(DEFAULT_KEYS) as ReaderAction[];
const PROMPT_ACTIONS = Object.keys(PROMPT_KEYS) as Action[];

/** Token sequences are joined with a separator no key can contain. */
const SEP = "\u0000";

export interface Keymap extends Sequences<Action> {
  /** Single-key sequences: `y` starts its operator without waiting for `yy`. */
  readonly single: ReadonlyMap<string, Action>;
  /** Text objects' own sequences, resolved only after an operator or in a selection. */
  readonly objects: Sequences<ObjectSpec>;
  /** Keys the search prompt runs itself, before its editing keys see them. */
  readonly promptControls: ReadonlyMap<string, PromptControl>;
  /** The search prompt's editing keys, from Pi's editor bindings rather than `vimSurf.actions`. */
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
  /** Columns `>` and `<` shift a row by; vim's `shiftwidth`. */
  readonly shiftwidth: number;
  /** Columns Pi pads every transcript row with, from its `outputPad` setting. */
  readonly pad: number;
  /** Keys the transcript reader dispatches. */
  readonly keys: Keymap;
  /** Keys the prompt editor dispatches, editing keys included. */
  readonly promptKeys: Keymap;
}

export const KEY_OPTIONS: KeyOptions = {
  parseKey,
  decodePrintable: decodeKittyPrintable,
};

/** The settings `settings.json` may put under `vimSurf`; errors list them. */
const SETTINGS = [
  "open",
  "fromPrompt",
  "scrolloff",
  "shiftwidth",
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
 * Compile `vimSurf.actions` and `vimSurf.objects` over the defaults.
 *
 * @param actions - The `vimSurf.actions` object; each entry replaces that action's keys.
 * @param objects - The `vimSurf.objects` object; each entry replaces that object's keys.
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
  const table = compileTable(
    READER_ACTIONS,
    (action) => DEFAULT_KEYS[action],
    actions,
    "vimSurf.actions",
    "an action",
  );
  return {
    actions: table.actions,
    prefixes: table.prefixes,
    single: table.single,
    objects: compileObjects(objects),
    ...compileSearchKeys(table.single, keybindings),
  };
}

/**
 * Compile the prompt editor's keys: the reader's, remapped as `vimSurf.actions`
 * says, plus the editing keys. A prompt-only action is not configurable yet;
 * the settings name reader actions only.
 *
 * @param actions - The `vimSurf.actions` object; each entry replaces that action's keys.
 * @param objects - The `vimSurf.objects` object; each entry replaces that object's keys.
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
  // A reader override must not turn a transcript-only action back on in the
  // prompt, where its effects do nothing.
  const enabled = Object.fromEntries(
    Object.entries(actions).filter(
      ([name]) =>
        (PROMPT_KEYS[name as keyof typeof PROMPT_KEYS]?.length ?? 0) > 0,
    ),
  );
  const table = compileTable(
    PROMPT_ACTIONS,
    (action) => PROMPT_KEYS[action as keyof typeof PROMPT_KEYS],
    enabled,
    "vimSurf.actions",
    "an action",
  );
  return {
    actions: table.actions,
    prefixes: table.prefixes,
    single: table.single,
    objects: compileObjects(objects),
    ...compileSearchKeys(table.single, keybindings),
  };
}

/**
 * Compile `vimSurf.objects`: each object's key sequences, which only an
 * operator or a selection reads.
 *
 * @throws Error naming the offending property: unknown object, invalid key, two
 *   objects on one sequence, or a key that types a count digit.
 */
export function compileObjects(
  overrides: Record<string, unknown> = {},
): Sequences<ObjectSpec> {
  const table = compileTable(
    OBJECT_NAMES,
    (name) => DEFAULT_OBJECTS[name].keys,
    overrides,
    "vimSurf.objects",
    "a text object",
    // Counts read digits before the object table, so a digit inside an object
    // would never be typed.
    (tokens) =>
      tokens.some((token) => /^[0-9]$/.test(token))
        ? "holds a count digit"
        : undefined,
  );
  const objects = new Map<string, ObjectSpec>();
  for (const [sequence, name] of table.actions) {
    const { side, kind } = DEFAULT_OBJECTS[name];
    objects.set(sequence, { side, kind });
  }
  return { actions: objects, prefixes: table.prefixes };
}

/**
 * Compile one settings table of key sequences over its defaults: each entry
 * replaces that name's keys, and no sequence may name two entries.
 *
 * @param names - Everything the table can name, in the order errors list them.
 * @param defaults - The keys a name has when the settings say nothing.
 * @param overrides - The settings object: a name to a key spec or a list of them.
 * @param settings - Settings path the errors name, e.g. `vimSurf.actions`.
 * @param noun - What the names are, for the unknown-name error.
 * @param check - Why a parsed sequence is not allowed, if it is not.
 */
function compileTable<T extends string>(
  names: readonly T[],
  defaults: (name: T) => readonly string[],
  overrides: Record<string, unknown>,
  settings: string,
  noun: string,
  check?: (tokens: readonly string[]) => string | undefined,
): Sequences<T> & { readonly single: ReadonlyMap<string, T> } {
  for (const name of Object.keys(overrides)) {
    if (!names.includes(name as T)) {
      throw new Error(`${settings}.${name}: not ${noun} (${names.join(", ")})`);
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
      shiftwidth: DEFAULT_SHIFTWIDTH,
      pad,
      keys: compileKeys(),
      promptKeys: compileEditorKeys(),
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
    pad,
    keys: compileKeys(actions, objects),
    promptKeys: compileEditorKeys(actions, objects),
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

/** `vimSurf.shiftwidth`: columns `>` and `<` shift a row by, at least one. */
function shiftwidthSetting(value: unknown): number {
  if (value === undefined) return DEFAULT_SHIFTWIDTH;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `${SETTINGS_KEY}.shiftwidth: ${JSON.stringify(value)} is not a whole number of columns`,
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
