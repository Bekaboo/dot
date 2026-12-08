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
 * The prompt editor's edits, by name. The reader never dispatches them: its
 * transcript has nothing to edit.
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
const SEP = "\u0000";

/**
 * A name a default key runs: an action, a text object, or the prompt's
 * `toTranscript`, which the prompt editor handles itself.
 */
type DefaultName = Action | ObjectName | "toTranscript";

/** One mode's default bindings, as `vimify.keys` spells them: key spec to name. */
type DefaultKeys = Readonly<Record<string, DefaultName>>;

/**
 * Every zone's and mode's defaults, keyed the way `vimify.keys` keys them: the
 * transcript binds vim's own keys plus the reader's insertion and section ones,
 * the prompt binds the shared keys and its own edits. Modes read a key
 * differently only where a comment says so.
 */
// biome-ignore format: every key is quoted, so it reads like the settings spell it
export const DEFAULT_KEYS: {
  readonly [Z in KeyZone]: Readonly<Record<ModeOf<Z>, DefaultKeys>>;
} = {
  transcript: {
    n: {
      "down": "down",
      "up": "up",
      "j": "downOrNextPrompt",
      "k": "upOrPrevPrompt",
      "gj": "displayDown",
      "g<down>": "displayDown",
      "gk": "displayUp",
      "g<up>": "displayUp",
      "h": "left",
      "left": "left",
      "l": "right",
      "right": "right",
      "w": "wordNext",
      "b": "wordPrev",
      "e": "wordEnd",
      "W": "bigWordNext",
      "B": "bigWordPrev",
      "E": "bigWordEnd",
      "ge": "wordEndBack",
      "gE": "bigWordEndBack",
      "f": "charNext",
      "F": "charPrev",
      "t": "tillNext",
      "T": "tillPrev",
      ";": "charNextRepeat",
      ",": "charPrevRepeat",
      "0": "lineStart",
      "home": "lineStart",
      "$": "lineEnd",
      "end": "lineEnd",
      "g0": "displayLineStart",
      "g$": "displayLineEnd",
      "gg": "fileStart",
      "G": "fileEnd",
      "H": "screenTop",
      "M": "screenMiddle",
      "L": "screenBottom",
      "ctrl+d": "halfPageDown",
      "ctrl+u": "halfPageUp",
      "ctrl+f": "pageDown",
      "pageDown": "pageDown",
      "ctrl+b": "pageUp",
      "pageUp": "pageUp",
      "ctrl+e": "scrollDown",
      "ctrl+y": "scrollUp",
      "zt": "topLine",
      "zz": "centerLine",
      "zb": "bottomLine",
      "}": "paragraphNext",
      "{": "paragraphPrev",
      ")": "sentenceNext",
      "(": "sentencePrev",
      "%": "matchBracket",
      "/": "searchForward",
      "?": "searchBackward",
      "n": "searchNext",
      "N": "searchPrev",
      "ctrl+g": "searchPreviewNext",
      "ctrl+t": "searchPreviewPrev",
      "*": "searchWordForward",
      "#": "searchWordBackward",
      "g*": "searchPartialWordForward",
      "g#": "searchPartialWordBackward",
      "ctrl+o": "jumpBackward",
      "ctrl+i": "jumpForward",
      "tab": "jumpForward",
      "m": "setMark",
      "`": "jumpMark",
      "g`": "jumpMarkKeepJumps",
      "'": "jumpMarkLine",
      "g'": "jumpMarkLineKeepJumps",
      "alt+/": "searchForwardWithinSelection",
      "alt+?": "searchBackwardWithinSelection",
      "ctrl+l": "clearSearch",
      "v": "select",
      "V": "selectLine",
      "ctrl+v": "selectBlock",
      "gv": "reselect",
      "y": "yank",
      "yy": "yankLine",
      "Y": "yankToEnd",
      "p": "putAfter",
      "P": "putBefore",
      "gx": "openUri",
      "gf": "openFile",
      "]f": "openFile",
      "zo": "openFold",
      "za": "toggleFold",
      "zc": "closeFold",
      "zR": "openAllFolds",
      "zM": "closeAllFolds",
      "ZZ": "quit",
      "ZQ": "quitForce",
      "ZR": "restart",
      "escape": "cancel",
      "ctrl+c": "interrupt",
      "iw": "innerWord",
      "aw": "outerWord",
      "iW": "innerBigWord",
      "aW": "outerBigWord",
      "ip": "innerParagraph",
      "ap": "outerParagraph",
      "is": "innerSentence",
      "as": "outerSentence",
      "it": "innerTag",
      "at": "outerTag",
      "if": "innerFile",
      "af": "outerFile",
      "i.": "innerBlock",
      "a.": "outerBlock",
      "i(": "innerParen",
      "i)": "innerParen",
      "ib": "innerParen",
      "a(": "outerParen",
      "a)": "outerParen",
      "ab": "outerParen",
      "i[": "innerSquare",
      "i]": "innerSquare",
      "a[": "outerSquare",
      "a]": "outerSquare",
      "i{": "innerBrace",
      "i}": "innerBrace",
      "iB": "innerBrace",
      "a{": "outerBrace",
      "a}": "outerBrace",
      "aB": "outerBrace",
      "i<": "innerAngle",
      "i>": "innerAngle",
      "a<": "outerAngle",
      "a>": "outerAngle",
      'i"': "innerDoubleQuote",
      'a"': "outerDoubleQuote",
      "i'": "innerSingleQuote",
      "a'": "outerSingleQuote",
      "i`": "innerBacktick",
      "a`": "outerBacktick",
      "]]": "sectionNext",
      "[[": "sectionPrev",
      "][": "sectionEndNext",
      "[]": "sectionEndPrev",
      "o": "swapEnds",
      "O": "swapSides",
      "i": "closeInsert",
      "a": "closeInsertAfter",
    },
    x: {
      "down": "down",
      "up": "up",
      "j": "downOrNextPrompt",
      "k": "upOrPrevPrompt",
      "gj": "displayDown",
      "g<down>": "displayDown",
      "gk": "displayUp",
      "g<up>": "displayUp",
      "h": "left",
      "left": "left",
      "l": "right",
      "right": "right",
      "w": "wordNext",
      "b": "wordPrev",
      "e": "wordEnd",
      "W": "bigWordNext",
      "B": "bigWordPrev",
      "E": "bigWordEnd",
      "ge": "wordEndBack",
      "gE": "bigWordEndBack",
      "f": "charNext",
      "F": "charPrev",
      "t": "tillNext",
      "T": "tillPrev",
      ";": "charNextRepeat",
      ",": "charPrevRepeat",
      "0": "lineStart",
      "home": "lineStart",
      "$": "lineEnd",
      "end": "lineEnd",
      "g0": "displayLineStart",
      "g$": "displayLineEnd",
      "gg": "fileStart",
      "G": "fileEnd",
      "H": "screenTop",
      "M": "screenMiddle",
      "L": "screenBottom",
      "ctrl+d": "halfPageDown",
      "ctrl+u": "halfPageUp",
      "ctrl+f": "pageDown",
      "pageDown": "pageDown",
      "ctrl+b": "pageUp",
      "pageUp": "pageUp",
      "ctrl+e": "scrollDown",
      "ctrl+y": "scrollUp",
      "zt": "topLine",
      "zz": "centerLine",
      "zb": "bottomLine",
      "}": "paragraphNext",
      "{": "paragraphPrev",
      ")": "sentenceNext",
      "(": "sentencePrev",
      "%": "matchBracket",
      "/": "searchForward",
      "?": "searchBackward",
      "n": "searchNext",
      "N": "searchPrev",
      "ctrl+g": "searchPreviewNext",
      "ctrl+t": "searchPreviewPrev",
      "*": "searchWordForward",
      "#": "searchWordBackward",
      "g*": "searchPartialWordForward",
      "g#": "searchPartialWordBackward",
      "ctrl+o": "jumpBackward",
      "ctrl+i": "jumpForward",
      "tab": "jumpForward",
      "m": "setMark",
      "`": "jumpMark",
      "g`": "jumpMarkKeepJumps",
      "'": "jumpMarkLine",
      "g'": "jumpMarkLineKeepJumps",
      "alt+/": "searchForwardWithinSelection",
      "alt+?": "searchBackwardWithinSelection",
      "ctrl+l": "clearSearch",
      "v": "select",
      "V": "selectLine",
      "ctrl+v": "selectBlock",
      "gv": "reselect",
      "y": "yank",
      "yy": "yankLine",
      "Y": "yankToEnd",
      "p": "putAfter",
      "P": "putBefore",
      "gx": "openUri",
      "gf": "openFile",
      "]f": "openFile",
      "zo": "openFold",
      "za": "toggleFold",
      "zc": "closeFold",
      "zR": "openAllFolds",
      "zM": "closeAllFolds",
      "ZZ": "quit",
      "ZQ": "quitForce",
      "ZR": "restart",
      "escape": "cancel",
      "ctrl+c": "cancel",
      "iw": "innerWord",
      "aw": "outerWord",
      "iW": "innerBigWord",
      "aW": "outerBigWord",
      "ip": "innerParagraph",
      "ap": "outerParagraph",
      "is": "innerSentence",
      "as": "outerSentence",
      "it": "innerTag",
      "at": "outerTag",
      "if": "innerFile",
      "af": "outerFile",
      "i.": "innerBlock",
      "a.": "outerBlock",
      "i(": "innerParen",
      "i)": "innerParen",
      "ib": "innerParen",
      "a(": "outerParen",
      "a)": "outerParen",
      "ab": "outerParen",
      "i[": "innerSquare",
      "i]": "innerSquare",
      "a[": "outerSquare",
      "a]": "outerSquare",
      "i{": "innerBrace",
      "i}": "innerBrace",
      "iB": "innerBrace",
      "a{": "outerBrace",
      "a}": "outerBrace",
      "aB": "outerBrace",
      "i<": "innerAngle",
      "i>": "innerAngle",
      "a<": "outerAngle",
      "a>": "outerAngle",
      'i"': "innerDoubleQuote",
      'a"': "outerDoubleQuote",
      "i'": "innerSingleQuote",
      "a'": "outerSingleQuote",
      "i`": "innerBacktick",
      "a`": "outerBacktick",
      "]]": "sectionNext",
      "[[": "sectionPrev",
      "][": "sectionEndNext",
      "[]": "sectionEndPrev",
      "o": "swapEnds",
      "O": "swapSides",
      "i": "closeInsert",
      "a": "closeInsertAfter",
    },
  },
  prompt: {
    i: {
      "escape": "cancel",
      "ctrl+[": "cancel",
      "ctrl+c": "cancel",
    },
    n: {
      "down": "down",
      "up": "up",
      "j": "downOrNextPrompt",
      "k": "upOrPrevPrompt",
      "gj": "displayDown",
      "g<down>": "displayDown",
      "gk": "displayUp",
      "g<up>": "displayUp",
      "h": "left",
      "left": "left",
      "l": "right",
      "right": "right",
      "w": "wordNext",
      "b": "wordPrev",
      "e": "wordEnd",
      "W": "bigWordNext",
      "B": "bigWordPrev",
      "E": "bigWordEnd",
      "ge": "wordEndBack",
      "gE": "bigWordEndBack",
      "f": "charNext",
      "F": "charPrev",
      "t": "tillNext",
      "T": "tillPrev",
      ";": "charNextRepeat",
      ",": "charPrevRepeat",
      "0": "lineStart",
      "home": "lineStart",
      "$": "lineEnd",
      "end": "lineEnd",
      "g0": "displayLineStart",
      "g$": "displayLineEnd",
      "gg": "fileStart",
      "G": "fileEnd",
      "H": "screenTop",
      "M": "screenMiddle",
      "L": "screenBottom",
      "ctrl+d": "halfPageDown",
      "ctrl+u": "halfPageUp",
      "ctrl+f": "pageDown",
      "pageDown": "pageDown",
      "ctrl+b": "pageUp",
      "pageUp": "pageUp",
      "ctrl+e": "scrollDown",
      "ctrl+y": "scrollUp",
      "zt": "topLine",
      "zz": "centerLine",
      "zb": "bottomLine",
      "}": "paragraphNext",
      "{": "paragraphPrev",
      ")": "sentenceNext",
      "(": "sentencePrev",
      "%": "matchBracket",
      "/": "searchForward",
      "?": "searchBackward",
      "n": "searchNext",
      "N": "searchPrev",
      "ctrl+g": "searchPreviewNext",
      "ctrl+t": "searchPreviewPrev",
      "*": "searchWordForward",
      "#": "searchWordBackward",
      "g*": "searchPartialWordForward",
      "g#": "searchPartialWordBackward",
      "ctrl+o": "jumpBackward",
      "ctrl+i": "jumpForward",
      "tab": "jumpForward",
      "m": "setMark",
      "`": "jumpMark",
      "g`": "jumpMarkKeepJumps",
      "'": "jumpMarkLine",
      "g'": "jumpMarkLineKeepJumps",
      "alt+/": "searchForwardWithinSelection",
      "alt+?": "searchBackwardWithinSelection",
      "ctrl+l": "clearSearch",
      "v": "select",
      "V": "selectLine",
      "ctrl+v": "selectBlock",
      "gv": "reselect",
      "y": "yank",
      "yy": "yankLine",
      "Y": "yankToEnd",
      "p": "putAfter",
      "P": "putBefore",
      "gx": "openUri",
      "gf": "openFile",
      "]f": "openFile",
      "zo": "openFold",
      "za": "toggleFold",
      "zc": "closeFold",
      "zR": "openAllFolds",
      "zM": "closeAllFolds",
      "ZZ": "quit",
      "ZQ": "quitForce",
      "ZR": "restart",
      "escape": "toTranscript",
      "ctrl+c": "interrupt",
      "iw": "innerWord",
      "aw": "outerWord",
      "iW": "innerBigWord",
      "aW": "outerBigWord",
      "ip": "innerParagraph",
      "ap": "outerParagraph",
      "is": "innerSentence",
      "as": "outerSentence",
      "it": "innerTag",
      "at": "outerTag",
      "if": "innerFile",
      "af": "outerFile",
      "i.": "innerBlock",
      "a.": "outerBlock",
      "i(": "innerParen",
      "i)": "innerParen",
      "ib": "innerParen",
      "a(": "outerParen",
      "a)": "outerParen",
      "ab": "outerParen",
      "i[": "innerSquare",
      "i]": "innerSquare",
      "a[": "outerSquare",
      "a]": "outerSquare",
      "i{": "innerBrace",
      "i}": "innerBrace",
      "iB": "innerBrace",
      "a{": "outerBrace",
      "a}": "outerBrace",
      "aB": "outerBrace",
      "i<": "innerAngle",
      "i>": "innerAngle",
      "a<": "outerAngle",
      "a>": "outerAngle",
      'i"': "innerDoubleQuote",
      'a"': "outerDoubleQuote",
      "i'": "innerSingleQuote",
      "a'": "outerSingleQuote",
      "i`": "innerBacktick",
      "a`": "outerBacktick",
      "i": "insertBefore",
      "a": "insertAfter",
      "I": "insertLineStart",
      "gI": "insertLineBeginning",
      "gi": "insertLast",
      "A": "insertLineEnd",
      "o": "openBelow",
      "O": "openAbove",
      "R": "replaceMode",
      "d": "delete",
      "dd": "delete",
      "c": "change",
      "cc": "change",
      "x": "deleteChar",
      "X": "deleteCharBackward",
      "s": "substitute",
      "S": "substituteLine",
      "C": "changeToEnd",
      "D": "deleteToEnd",
      "r": "replaceChar",
      "~": "toggleCase",
      "J": "join",
      ">>": "indentLine",
      ">": "indentLine",
      "<<": "outdentLine",
      "<": "outdentLine",
      "gu": "lowerCase",
      "gU": "upperCase",
      "gq": "reflow",
      "gw": "reflowKeep",
      "u": "undo",
      "ctrl+r": "redo",
      ".": "repeatChange",
      "g;": "changeOlder",
      "g,": "changeNewer",
    },
    x: {
      "down": "down",
      "up": "up",
      "j": "downOrNextPrompt",
      "k": "upOrPrevPrompt",
      "gj": "displayDown",
      "g<down>": "displayDown",
      "gk": "displayUp",
      "g<up>": "displayUp",
      "h": "left",
      "left": "left",
      "l": "right",
      "right": "right",
      "w": "wordNext",
      "b": "wordPrev",
      "e": "wordEnd",
      "W": "bigWordNext",
      "B": "bigWordPrev",
      "E": "bigWordEnd",
      "ge": "wordEndBack",
      "gE": "bigWordEndBack",
      "f": "charNext",
      "F": "charPrev",
      "t": "tillNext",
      "T": "tillPrev",
      ";": "charNextRepeat",
      ",": "charPrevRepeat",
      "0": "lineStart",
      "home": "lineStart",
      "$": "lineEnd",
      "end": "lineEnd",
      "g0": "displayLineStart",
      "g$": "displayLineEnd",
      "gg": "fileStart",
      "G": "fileEnd",
      "H": "screenTop",
      "M": "screenMiddle",
      "L": "screenBottom",
      "ctrl+d": "halfPageDown",
      "ctrl+u": "halfPageUp",
      "ctrl+f": "pageDown",
      "pageDown": "pageDown",
      "ctrl+b": "pageUp",
      "pageUp": "pageUp",
      "ctrl+e": "scrollDown",
      "ctrl+y": "scrollUp",
      "zt": "topLine",
      "zz": "centerLine",
      "zb": "bottomLine",
      "}": "paragraphNext",
      "{": "paragraphPrev",
      ")": "sentenceNext",
      "(": "sentencePrev",
      "%": "matchBracket",
      "/": "searchForward",
      "?": "searchBackward",
      "n": "searchNext",
      "N": "searchPrev",
      "ctrl+g": "searchPreviewNext",
      "ctrl+t": "searchPreviewPrev",
      "*": "searchWordForward",
      "#": "searchWordBackward",
      "g*": "searchPartialWordForward",
      "g#": "searchPartialWordBackward",
      "ctrl+o": "jumpBackward",
      "ctrl+i": "jumpForward",
      "tab": "jumpForward",
      "m": "setMark",
      "`": "jumpMark",
      "g`": "jumpMarkKeepJumps",
      "'": "jumpMarkLine",
      "g'": "jumpMarkLineKeepJumps",
      "alt+/": "searchForwardWithinSelection",
      "alt+?": "searchBackwardWithinSelection",
      "ctrl+l": "clearSearch",
      "v": "select",
      "V": "selectLine",
      "ctrl+v": "selectBlock",
      "gv": "reselect",
      "y": "yank",
      "yy": "yankLine",
      "Y": "yankToEnd",
      "p": "putAfter",
      "P": "putBefore",
      "gx": "openUri",
      "gf": "openFile",
      "]f": "openFile",
      "zo": "openFold",
      "za": "toggleFold",
      "zc": "closeFold",
      "zR": "openAllFolds",
      "zM": "closeAllFolds",
      "ZZ": "quit",
      "ZQ": "quitForce",
      "ZR": "restart",
      "escape": "cancel",
      "ctrl+c": "cancel",
      "iw": "innerWord",
      "aw": "outerWord",
      "iW": "innerBigWord",
      "aW": "outerBigWord",
      "ip": "innerParagraph",
      "ap": "outerParagraph",
      "is": "innerSentence",
      "as": "outerSentence",
      "it": "innerTag",
      "at": "outerTag",
      "if": "innerFile",
      "af": "outerFile",
      "i.": "innerBlock",
      "a.": "outerBlock",
      "i(": "innerParen",
      "i)": "innerParen",
      "ib": "innerParen",
      "a(": "outerParen",
      "a)": "outerParen",
      "ab": "outerParen",
      "i[": "innerSquare",
      "i]": "innerSquare",
      "a[": "outerSquare",
      "a]": "outerSquare",
      "i{": "innerBrace",
      "i}": "innerBrace",
      "iB": "innerBrace",
      "a{": "outerBrace",
      "a}": "outerBrace",
      "aB": "outerBrace",
      "i<": "innerAngle",
      "i>": "innerAngle",
      "a<": "outerAngle",
      "a>": "outerAngle",
      'i"': "innerDoubleQuote",
      'a"': "outerDoubleQuote",
      "i'": "innerSingleQuote",
      "a'": "outerSingleQuote",
      "i`": "innerBacktick",
      "a`": "outerBacktick",
      "i": "insertBefore",
      "a": "insertAfter",
      "I": "insertLineStart",
      "gI": "insertLineBeginning",
      "gi": "insertLast",
      "A": "insertLineEnd",
      "o": "openBelow",
      "O": "openAbove",
      "R": "replaceMode",
      "d": "delete",
      "dd": "delete",
      "c": "change",
      "cc": "change",
      "x": "deleteChar",
      "X": "deleteCharBackward",
      "s": "substitute",
      "S": "substituteLine",
      "C": "changeToEnd",
      "D": "deleteToEnd",
      "r": "replaceChar",
      "~": "toggleCase",
      "J": "join",
      ">>": "indentLine",
      ">": "indentLine",
      "<<": "outdentLine",
      "<": "outdentLine",
      "gu": "lowerCase",
      "gU": "upperCase",
      "gq": "reflow",
      "gw": "reflowKeep",
      "u": "undo",
      "ctrl+r": "redo",
      ".": "repeatChange",
      "g;": "changeOlder",
      "g,": "changeNewer",
    },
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
    n: compileMode(
      "transcript",
      "n",
      tables.n,
      DEFAULT_KEYS.transcript.n,
      keybindings,
    ),
    x: compileMode(
      "transcript",
      "x",
      tables.x,
      DEFAULT_KEYS.transcript.x,
      keybindings,
    ),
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
    i: compileMode("prompt", "i", tables.i, DEFAULT_KEYS.prompt.i, keybindings),
    n: compileMode("prompt", "n", tables.n, DEFAULT_KEYS.prompt.n, keybindings),
    x: compileMode("prompt", "x", tables.x, DEFAULT_KEYS.prompt.x, keybindings),
  };
}

/**
 * Compile one zone's and mode's settings over the defaults it binds.
 *
 * @param zone - The zone the mode belongs to.
 * @param mode - One of that zone's modes, as `ZONES` lists them.
 * @param overrides - The mode's settings, or undefined for its defaults only.
 * @param defaults - The keys the mode binds when the settings say nothing.
 * @param keybindings - Pi's keybindings for the search prompt's own keys.
 */
function compileMode(
  zone: KeyZone,
  mode: KeyMode,
  overrides: KeyTable | undefined,
  defaults: DefaultKeys,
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
    defaults,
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
 * @param defaults - The keys the mode binds when the settings say nothing.
 * @param overrides - The mode's settings: a key spec to the name it runs.
 * @param actions - The actions the zone dispatches.
 * @param objects - The text objects the mode takes, or undefined in INSERT.
 * @returns Every key the mode resolves, by its joined tokens.
 * @throws Error naming the offending property: unknown name, invalid key, two
 *   names on one sequence, or a count digit in a text object's key.
 */
function mergeMode(
  label: string,
  defaults: DefaultKeys,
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

  for (const [spec, name] of Object.entries(defaults)) {
    // A default the zone cannot bind is a mistake in `DEFAULT_KEYS`, not a
    // setting to ignore: it would leave a key dead with nothing said.
    if (!bind(spec, tokensOf(spec), name)) {
      throw new Error(
        `${label}: default ${JSON.stringify(spec)} runs ${JSON.stringify(name)}, which this zone cannot bind`,
      );
    }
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

/** The scalar settings under `vimify.opts`. */
export interface Opts {
  /** Rows kept above and below the cursor when the viewport scrolls, vim's `scrolloff`. */
  readonly scrolloff: number;
  /** Columns `>` and `<` shift a row by, vim's `shiftwidth`. */
  readonly shiftwidth: number;
  /** Columns `gq` and `gw` wrap prose to, vim's `textwidth`. */
  readonly textwidth: number;
  /** Whether INSERT wraps at `textwidth` as it types, vim's `formatoptions` `t`. */
  readonly autowrap: boolean;
  /**
   * Whether an uppercase character in the query makes a search case-sensitive,
   * vim's `smartcase` over its `ignorecase`. Without it a search is always
   * case-insensitive.
   */
  readonly smartcase: boolean;
  /**
   * The prompt bar's border lines in INSERT mode; they start as the palette's
   * `thinkingMedium` colour above and below.
   */
  readonly insertBorder: InsertBorder;
}

/**
 * Every option at its default: the shape `vimify.opts` must take, and what a
 * settings file that names none of them gets.
 */
export const DEFAULT_OPTS: Opts = {
  scrolloff: 0,
  shiftwidth: 2,
  textwidth: 79,
  autowrap: false,
  smartcase: true,
  insertBorder: { top: "thinkingMedium", bottom: "thinkingMedium" },
};

/**
 * The settings with the options filled out from their defaults, before any key
 * name meets the catalogue: `vimify.opts` and the key tables under
 * `vimify.keys`.
 */
export interface Settings {
  readonly thinkingHidden: boolean;
  readonly pad: number;
  readonly opts: Opts;
  readonly keys: ZoneTables;
}

/**
 * Read and validate the settings' shape: the scalars, with the options merged
 * over their defaults, and the zones and modes whose tables the compile reads
 * later.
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
  // An absent table leaves every option and key at its default, so it reads
  // as the empty one.
  const named = isRecord(settings) ? settings[SETTINGS_KEY] : undefined;
  const raw = named === undefined ? {} : named;
  if (!isRecord(raw)) throw new Error(`${SETTINGS_KEY} must be an object`);
  for (const name of Object.keys(raw)) {
    if (!(SETTINGS as readonly string[]).includes(name)) {
      throw new Error(
        `${SETTINGS_KEY}.${name}: not a setting (${SETTINGS.join(", ")})`,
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
    opts: optsSetting(raw.opts),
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

/**
 * `vimify.opts` merged over its defaults, every option checked against the
 * shape its default has.
 *
 * @param value - What `vimify.opts` holds; undefined leaves every option at
 *   its default.
 * @throws Error naming the offending property when a value is not the shape
 *   its default has, or is not an option.
 */
function optsSetting(value: unknown): Opts {
  const raw = value ?? {};
  if (!isRecord(raw)) throw new Error(`${SETTINGS_KEY}.opts must be an object`);
  for (const name of Object.keys(raw)) {
    if (!Object.hasOwn(DEFAULT_OPTS, name)) {
      throw new Error(
        `${SETTINGS_KEY}.opts.${name}: not an option (${Object.keys(DEFAULT_OPTS).join(", ")})`,
      );
    }
  }
  const opts: Record<string, unknown> = { ...DEFAULT_OPTS, ...raw };
  return {
    scrolloff: countSetting("scrolloff", opts.scrolloff, 0, "rows"),
    shiftwidth: countSetting("shiftwidth", opts.shiftwidth, 1, "columns"),
    textwidth: countSetting("textwidth", opts.textwidth, 1, "columns"),
    autowrap: booleanSetting("autowrap", opts.autowrap),
    smartcase: booleanSetting("smartcase", opts.smartcase),
    // Half a border is still a border: its two lines merge with their defaults
    // one by one, unlike the scalars a spread replaces whole.
    insertBorder: insertBorderSetting(raw.insertBorder),
  };
}

/**
 * The option `name` as a whole number of `unit`s, no less than `min`.
 *
 * @throws Error naming the option when the value is not such a number.
 */
function countSetting(
  name: "scrolloff" | "shiftwidth" | "textwidth",
  value: unknown,
  min: number,
  unit: "rows" | "columns",
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(
      `${SETTINGS_KEY}.opts.${name}: ${JSON.stringify(value)} is not a whole number of ${unit}`,
    );
  }
  return value;
}

/**
 * The option `name` as true or false.
 *
 * @throws Error naming the option when the value is anything else.
 */
function booleanSetting(
  name: "autowrap" | "smartcase",
  value: unknown,
): boolean {
  if (typeof value !== "boolean") {
    throw new Error(
      `${SETTINGS_KEY}.opts.${name}: ${JSON.stringify(value)} is not a boolean`,
    );
  }
  return value;
}

/** `vimify.opts.insertBorder`: the prompt bar's two border colours in INSERT. */
function insertBorderSetting(value: unknown): InsertBorder {
  if (value === undefined) return { ...DEFAULT_OPTS.insertBorder };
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
  if (value === undefined) return DEFAULT_OPTS.insertBorder[name];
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
