/**
 * The reader's settings: `vimify.opts` and `vimify.keys`, the defaults each
 * starts from, and how `settings.json` becomes a `Config`.
 *
 * The key tables compile over `DEFAULT_KEYS` into the keymaps `keys.ts` serves.
 */

import { join } from "node:path";

import {
  type Color,
  getKeybindings,
  type KeybindingsManager,
  parseColor,
} from "@earendil-works/pi-tui";

import type { ActionDefinition, Zone } from "./actions.ts";
import {
  ACTIONS,
  type Action,
  compileSearchKeys,
  type KeyMode,
  type Keymap,
  type KeyZone,
  type ModeOf,
  OBJECTS,
  type ObjectName,
  parseKeySpec,
  SEP,
  ZONES,
} from "./keys.ts";
import type { ObjectDefinition } from "./text.ts";

/** Settings object that holds the reader's configuration. */
const SETTINGS_KEY = "vimify";

const SETTINGS_FILE = "settings.json";

/** Every shape `vimify.opts.cursor` accepts, in the order its message lists them. */
const CURSOR_SHAPES = ["block", "vertical", "horizontal", "default"] as const;
export type CursorShape = (typeof CURSOR_SHAPES)[number];

/** Every mode `vimify.opts.cursor` may name, in vim's own letter. */
const CURSOR_MODES = ["n", "x", "r", "i", "f"] as const;
type CursorMode = (typeof CURSOR_MODES)[number];

/** The shapes `vimify.opts.cursor` names; a mode it leaves out keeps the terminal's. */
export type CursorShapes = Readonly<Partial<Record<CursorMode, CursorShape>>>;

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
  /** Whether new lines and line changes preserve Markdown-aware indentation. */
  readonly smartindent: boolean;
  /** Whether an uppercase character in the query makes a search case-sensitive. */
  readonly smartcase: boolean;
  /** Columns Pi pads every transcript row with, from its `outputPad` setting. */
  readonly pad: number;
  readonly cursor: CursorShapes | undefined;
  /** The prompt bar's upper and lower border colours in INSERT mode. */
  readonly insertBorder: InsertBorder;
  /** Keys each zone and mode dispatches: the transcript reader and the prompt editor. */
  readonly keys: ZoneKeymaps;
}

/** The settings `settings.json` may put under `vimify`; errors list them. */
const SETTINGS = ["opts", "keys"] as const;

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

/** The scalar settings under `vimify.opts`. */
export interface Opts {
  /**
   * Per-mode shapes, or undefined to leave the terminal cursor alone. A mode
   * left out keeps the shape the terminal gives it: there is no shape vimify
   * assumes.
   */
  readonly cursor: CursorShapes | undefined;
  /** Rows kept above and below the cursor when the viewport scrolls, vim's `scrolloff`. */
  readonly scrolloff: number;
  /** Columns `>` and `<` shift a row by, vim's `shiftwidth`. */
  readonly shiftwidth: number;
  /** Columns `gq` and `gw` wrap prose to, vim's `textwidth`. */
  readonly textwidth: number;
  /** Whether INSERT wraps at `textwidth` as it types, vim's `formatoptions` `t`. */
  readonly autowrap: boolean;
  /** Whether new lines and line changes preserve Markdown-aware indentation. */
  readonly smartindent: boolean;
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
  cursor: undefined,
  scrolloff: 0,
  shiftwidth: 2,
  textwidth: 79,
  autowrap: false,
  smartindent: false,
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
    smartindent: settings.opts.smartindent,
    smartcase: settings.opts.smartcase,
    cursor: settings.opts.cursor,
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
    smartindent: booleanSetting("smartindent", opts.smartindent),
    smartcase: booleanSetting("smartcase", opts.smartcase),
    cursor: cursorSetting(raw.cursor),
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
  name: "autowrap" | "smartindent" | "smartcase",
  value: unknown,
): boolean {
  if (typeof value !== "boolean") {
    throw new Error(
      `${SETTINGS_KEY}.opts.${name}: ${JSON.stringify(value)} is not a boolean`,
    );
  }
  return value;
}

/**
 * `vimify.opts.cursor`: the shape of each mode the settings file names, as it
 * names it. A mode left out is not filled in from a default.
 */
function cursorSetting(value: unknown): CursorShapes | undefined {
  if (value === undefined) return undefined;
  const path = `${SETTINGS_KEY}.opts.cursor`;
  if (!isRecord(value)) throw new Error(`${path} must be an object`);
  const shapes: Partial<Record<CursorMode, CursorShape>> = {};
  for (const [mode, shape] of Object.entries(value)) {
    if (!isCursorMode(mode)) {
      throw new Error(`${path}.${mode}: not a cursor mode`);
    }
    if (!isCursorShape(shape)) {
      throw new Error(
        `${path}.${mode}: not a cursor shape (${CURSOR_SHAPES.join(", ")})`,
      );
    }
    shapes[mode] = shape;
  }
  return shapes;
}

/** Whether `mode` is one `vimify.opts.cursor` may name. */
function isCursorMode(mode: string): mode is CursorMode {
  return CURSOR_MODES.some((known) => known === mode);
}

/** Whether `shape` is one `vimify.opts.cursor` accepts. */
function isCursorShape(shape: unknown): shape is CursorShape {
  return CURSOR_SHAPES.some((known) => known === shape);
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
