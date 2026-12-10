/**
 * Key handling: the zones and modes a keymap serves, how a key is spelled in
 * the settings and arrives as a token from the terminal, the actions and text
 * objects a key can name, and how a token resolves against a compiled keymap.
 */

import {
  decodeKittyPrintable,
  type Keybinding,
  type KeybindingsManager,
  parseKey,
} from "@earendil-works/pi-tui";

import { type ActionDefinition, runAction } from "./actions.ts";
import { blockObject } from "./selection.ts";
import type { Mode } from "./state.ts";
import {
  type ObjectDefinition,
  type ObjectKind,
  type ObjectSide,
  textObject,
} from "./text.ts";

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

/**
 * Everything the transcript reader can do, by name. `DEFAULT_KEYS` says which
 * key runs each one; `percentJump` and `close` have no default key at all, and
 * `vimify.keys` may bind them.
 *
 * `downOrNextPrompt` and `upOrPrevPrompt` ask for the next or previous line and,
 * at the last or first one, for Pi's next or previous prompt, which only the
 * prompt editor has. The arrows keep the plain `down` and `up` motions.
 */
export const READER_ACTIONS = [
  "down",
  "up",
  "downOrNextPrompt",
  "upOrPrevPrompt",
  "displayDown",
  "displayUp",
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
  "charNext",
  "charPrev",
  "tillNext",
  "tillPrev",
  "charNextRepeat",
  "charPrevRepeat",
  "lineStart",
  "lineEnd",
  "displayLineStart",
  "displayLineEnd",
  "fileStart",
  "fileEnd",
  "screenTop",
  "screenMiddle",
  "screenBottom",
  "halfPageDown",
  "halfPageUp",
  "pageDown",
  "pageUp",
  "scrollDown",
  "scrollUp",
  "topLine",
  "centerLine",
  "bottomLine",
  "paragraphNext",
  "paragraphPrev",
  "sentenceNext",
  "sentencePrev",
  "matchBracket",
  "percentJump",
  "sectionNext",
  "sectionPrev",
  "sectionEndNext",
  "sectionEndPrev",
  "searchForward",
  "searchBackward",
  "searchNext",
  "searchPrev",
  "searchPreviewNext",
  "searchPreviewPrev",
  "searchWordForward",
  "searchWordBackward",
  "searchPartialWordForward",
  "searchPartialWordBackward",
  "jumpBackward",
  "jumpForward",
  "setMark",
  "jumpMark",
  "jumpMarkKeepJumps",
  "jumpMarkLine",
  "jumpMarkLineKeepJumps",
  "searchForwardWithinSelection",
  "searchBackwardWithinSelection",
  "clearSearch",
  "select",
  "selectLine",
  "selectBlock",
  "reselect",
  "yank",
  "yankLine",
  "yankToEnd",
  "swapEnds",
  "swapSides",
  "putAfter",
  "putBefore",
  "openUri",
  "openFile",
  "openFold",
  "toggleFold",
  "closeFold",
  "openAllFolds",
  "closeAllFolds",
  "close",
  "closeInsert",
  "closeInsertAfter",
  "quit",
  "quitForce",
  "restart",
  "cancel",
  "interrupt",
] as const;
/**
 * The prompt editor's own actions, by name. The reader never dispatches them:
 * its transcript has nothing to edit or submit.
 */
export const PROMPT_ACTIONS = [
  "insertBefore",
  "insertAfter",
  "insertLineStart",
  "insertLineBeginning",
  "insertLast",
  "insertLineEnd",
  "openBelow",
  "openAbove",
  "replaceMode",
  "delete",
  "change",
  "deleteChar",
  "deleteCharBackward",
  "substitute",
  "substituteLine",
  "changeToEnd",
  "deleteToEnd",
  "replaceChar",
  "toggleCase",
  "join",
  "indentLine",
  "outdentLine",
  "lowerCase",
  "upperCase",
  "reflow",
  "reflowKeep",
  "undo",
  "redo",
  "repeatChange",
  "changeOlder",
  "changeNewer",
  "submit",
  "followUp",
] as const;

/** Everything the reader can do. */
export type ReaderAction = (typeof READER_ACTIONS)[number];

/** Everything only the prompt editor can do: its editing keys. */
export type PromptAction = (typeof PROMPT_ACTIONS)[number];

/** Everything a keymap can dispatch: the reader's actions and the prompt's edits. */
export type Action = ReaderAction | PromptAction;

/** Everything a mode's table can name as a text object by default. */
export type ObjectName = keyof typeof OBJECT_KINDS;

/** One default text object: which side of which kind it selects. */
interface ObjectKindSpec {
  readonly side: ObjectSide;
  readonly kind: ObjectKind | "block";
}

/** Every default text object, under the name `vimify.keys` uses. */
const OBJECT_KINDS = {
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
} as const satisfies Record<string, ObjectKindSpec>;

/**
 * Reader actions the prompt leaves unbound: `q` has no meaning there, `i` and
 * `a` start INSERT, `o`/`O` open lines, and a section is a transcript's block.
 */
const READER_ONLY_ACTIONS: ReadonlySet<string> = new Set([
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

/** The actions only the prompt editor has. */
const PROMPT_ONLY_ACTIONS: ReadonlySet<string> = new Set(PROMPT_ACTIONS);

/** Vim's own text objects, by the name `vimify.keys` spells them. */
export const OBJECTS: ReadonlyMap<string, ObjectDefinition> = new Map(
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
export const ACTIONS: ReadonlyMap<string, ActionDefinition> = new Map([
  [
    "toTranscript",
    {
      name: "toTranscript",
      zones: ["prompt"],
      // The prompt editor enters the transcript before a key reaches dispatch;
      // this runs only with keys held, where it drops them as Esc does.
      run: (state) => ({ ...state, pending: [], count: null }),
    },
  ],
  ...[...READER_ACTIONS, ...PROMPT_ACTIONS].map(
    (name): [string, ActionDefinition] => [
      name,
      {
        name,
        zones: PROMPT_ONLY_ACTIONS.has(name)
          ? ["prompt"]
          : READER_ONLY_ACTIONS.has(name)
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
export const SEP = "\u0000";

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
  /**
   * Whether the token extended the held keys, rather than starting over alone
   * because it belonged to no sequence they began.
   */
  readonly continued: boolean;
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

export const KEY_OPTIONS: KeyOptions = {
  parseKey,
  decodePrintable: decodeKittyPrintable,
};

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
 * Feed one key token to a table of sequences: complete an entry, hold the keys
 * for a longer sequence, or drop them. Keys that matched nothing start over, so
 * `gg` typed first and then `j` still moves down.
 *
 * @param immediate - Run a complete key at once even though a longer sequence
 *   starts with it. Visual modes set this so `y` yanks instead of waiting.
 * @returns The action the token completed; otherwise the keys still held. A
 *   token that completes an entry or extends it continues the held keys; one
 *   that belonged to no such sequence resolves alone, and says so.
 */
export function resolveKeys<T>(
  keymap: Sequences<T>,
  pending: readonly string[],
  token: string,
  immediate = false,
): Resolution<T> {
  const tokens = [...pending, token];
  const joined = tokens.join(SEP);
  const continued = pending.length > 0;
  const action = keymap.actions.get(joined);
  if (action !== undefined && (immediate || !keymap.prefixes.has(joined))) {
    return { action, pending: [], continued };
  }
  if (keymap.prefixes.has(joined)) return { pending: tokens, continued };
  if (pending.length > 0) return resolveKeys(keymap, [], token);
  return { pending: [], continued: false };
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
