import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";

import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodeKittyPrintable,
  Editor,
  getKeybindings,
  KeybindingsManager,
  Markdown,
  parseKey,
  renderFakeCursor,
  setKeybindings,
  TUI_KEYBINDINGS,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import {
  resolveTarget,
  runAction,
  runCharSearch,
} from "../extensions/vimify/actions.ts";
import {
  compileEditorKeys,
  compileKeys,
  DEFAULT_KEYS,
  DEFAULT_OPTS,
  loadConfig,
  readConfig,
} from "../extensions/vimify/config.ts";
import {
  canonicalKeyId,
  normalizeKey,
  parseKeySpec,
  resolveKeys as resolveKeysOf,
} from "../extensions/vimify/keys.ts";

/**
 * Resolve one key against a compiled table, by the name it completes: a keymap
 * holds the registered definitions, these tests read names.
 */
const resolveKeys = (keymap, pending, token, immediate = false) => {
  const resolution = resolveKeysOf(keymap, pending, token, immediate);
  return resolution.action === undefined
    ? { pending: resolution.pending }
    : { action: resolution.action.name, pending: resolution.pending };
};

import { handleKey } from "../extensions/vimify/dispatch.ts";
import vimify from "../extensions/vimify/index.ts";
import { MarksFinder } from "../extensions/vimify/marks.ts";
import {
  borderPaint,
  enterInsert,
  enterInsertAfter,
  installPromptEntry,
  pasteIntoPrompt,
  setPromptCursor,
} from "../extensions/vimify/prompt-editor.ts";
import { keepRegister } from "../extensions/vimify/register.ts";
import {
  applyMargin,
  chatRegion,
  DEFAULT_STYLE,
  findChat,
  findScrollRect,
  foldAllBlocks,
  foldBlock,
  hostRect,
  paintRows,
  plain,
  readChat,
  regionFromRect,
  searchBox,
  searchBoxFrame,
  visibleSlice,
} from "../extensions/vimify/rows.ts";
import {
  compileSearch,
  findInLine,
  searchCount,
  searchPositions,
} from "../extensions/vimify/search.ts";
import { blockObject } from "../extensions/vimify/selection.ts";
import {
  createState,
  scrollBy,
  setHeight,
  setLines,
} from "../extensions/vimify/state.ts";
import {
  fileAt,
  linkAt,
  matchingBracket,
  paragraphBackward,
  paragraphForward,
  sentenceBackward,
  sentenceForward,
  textObject,
  uriAt,
  wordAt,
  wordBackward,
  wordEnd,
  wordForward,
} from "../extensions/vimify/text.ts";
import { ReaderView } from "../extensions/vimify/view.ts";

/**
 * What an action asked the host to do, in the order it asked: one record per
 * call, shaped like the effects the reader used to return.
 */
const recordingEffects = () => {
  const calls = [];
  return {
    calls,
    close: (entry) => void calls.push({ type: "close", entry }),
    interrupt: () => void calls.push({ type: "interrupt" }),
    leave: (request) => {
      calls.push(request);
      return true;
    },
    notify: (text) => void calls.push({ type: "notice", text }),
    copy: (text) => void calls.push({ type: "copy", text }),
    paste: (register, after, count) =>
      void calls.push({ type: "paste", register, after, count }),
    open: (target) => void calls.push(target),
    fold: (mode) => void calls.push({ type: "fold", mode }),
    foldAll: (mode) => void calls.push({ type: "foldAll", mode }),
  };
};

const closed = { type: "close", entry: "normal" };

/**
 * The next state, with non-enumerable views of what the action asked for:
 * `state`, `effects` and the single-or-array `effect`. Non-enumerable so a
 * state compares equal to itself in tests.
 */
const withViews = (state, calls) =>
  Object.defineProperties(state, {
    state: { value: state, configurable: true },
    effects: { value: calls, configurable: true },
    effect: {
      value:
        calls.length === 0 ? undefined : calls.length === 1 ? calls[0] : calls,
      configurable: true,
    },
  });

/** Run an action and read back both the next state and what it asked for. */
const run = (state, action, count, styled) => {
  const effects = recordingEffects();
  const next = runAction(state, action, effects, count, styled);
  return withViews(next, effects.calls);
};

/** The single-action form under another name, for tests that shadow `run`. */
const act = run;

/** Send one key token and read back both the next state and its effects. */
const hit = (state, token, keys, styled) => {
  const effects = recordingEffects();
  const next = handleKey(
    state,
    effects,
    token,
    keymapOf(keys, state.mode),
    styled,
  );
  return withViews(next, effects.calls);
};

// The hint helpers in Pi's finders paint with Pi's global theme, so a test that
// renders one needs the theme the app would have initialized.
initTheme("dark");

/** An OSC 8 hyperlink, as Pi's markdown renderer draws a link around its label. */
const hyperlink = (url, text) => `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;

/**
 * The key map a reader state dispatches: NORMAL and the search box, or a
 * selection.
 */
const keymapOf = (keys, mode) =>
  mode === "normal" || mode === "search" ? keys.n : keys.x;

/**
 * One mode's default keys by name, inverted from the key spec -> name table the
 * settings spell.
 */
const defaultsByName = (zone, mode) => {
  const names = {};
  for (const [spec, name] of Object.entries(DEFAULT_KEYS[zone][mode])) {
    names[name] = [...(names[name] ?? []), spec];
  }
  return names;
};

/** The reader's default keys by name, as `vimify.keys.transcript.n` binds them. */
const READER_DEFAULTS = defaultsByName("transcript", "n");

/** The prompt's default keys by name, the entry keys aside. */
const PROMPT_DEFAULTS = defaultsByName("prompt", "n");

/**
 * One name -> keys override map as `vimify.keys` spells it: a key spec to the
 * name it runs, with the name's default keys unbound first.
 */
const byKey = (defaults, overrides) => {
  const table = {};
  for (const [name, specs] of Object.entries(overrides)) {
    for (const spec of defaults[name] ?? []) table[spec] = null;
    for (const spec of typeof specs === "string" ? [specs] : specs) {
      table[spec] = name;
    }
  }
  return table;
};

/**
 * Compile the transcript's key maps from one name -> keys override map, applied
 * to NORMAL and Visual alike.
 */
const compileReader = (actions = {}, objects = {}, keybindings) => {
  const table = {
    ...byKey(READER_DEFAULTS, actions),
    ...byKey(READER_DEFAULTS, objects),
  };
  return compileKeys({ n: table, x: table }, keybindings);
};

/**
 * Compile the prompt's key maps the same way; INSERT keeps only its entry keys.
 */
const compilePrompt = (actions = {}, objects = {}, keybindings) => {
  const table = {
    ...byKey(PROMPT_DEFAULTS, actions),
    ...byKey(PROMPT_DEFAULTS, objects),
  };
  return compileEditorKeys({ n: table, x: table }, keybindings);
};

const keymap = compileReader();

/**
 * The key tokens of `action`'s first default binding, so a behavior test names
 * actions while the bindings stay free to change.
 */
const defaultSpec = (action) => READER_DEFAULTS[action][0];

/** The tokens of `action`'s first default binding. */
const tokensOf = (action) => parseKeySpec(defaultSpec(action));

/**
 * The default tokens of a text object. `vimify.objects` names objects rather
 * than actions, so `tokensOf` cannot read them.
 */
const objectTokens = {
  innerBlock: ["i", "."],
  aroundBlock: ["a", "."],
  innerSentence: ["i", "s"],
  aroundSentence: ["a", "s"],
};

/** pi-tui key decoding, as the extension's entry wires it. */
const KEY_OPTIONS = { parseKey, decodePrintable: decodeKittyPrintable };

/** Identity colors, so a markdown block's rows are its text and nothing else. */
const PLAIN_MARKDOWN = {
  heading: (text) => text,
  link: (text) => text,
  linkUrl: (text) => text,
  code: (text) => text,
  codeBlock: (text) => text,
  codeBlockBorder: (text) => text,
  quote: (text) => text,
  quoteBorder: (text) => text,
  hr: (text) => text,
  listBullet: (text) => text,
  bold: (text) => text,
  italic: (text) => text,
  strikethrough: (text) => text,
  underline: (text) => text,
};

/** Styles that mark a run with brackets, so paint tests never pin escape bytes. */
const MARK_STYLE = {
  cursor: (text) => `[${text}]`,
  selection: (text) => `{${text}}`,
  match: (text) => `<${text}>`,
  matchCurrent: (text) => `=${text}=`,
  dim: (text) => text,
};

const lines = ["hello there", "answer one here", "", "question two", "tail"];
const lineMeta = [0, 1, 1, 2, 2];
const userMessages = [true, false, true];

/** A reader on the fixture buffer, following from the last row. */
function open(height = 3) {
  return createState(lines, { lineMeta, userMessages, height });
}

describe("vimify", () => {
  describe("text", () => {
    test("wordForward stops at the start of the next word, and an empty row is its own stop", () => {
      const buffer = ["one two", "", "three.four"];
      assert.deepEqual(wordForward(buffer, { row: 0, col: 0 }), {
        row: 0,
        col: 4,
      });
      assert.deepEqual(wordForward(buffer, { row: 0, col: 4 }), {
        row: 1,
        col: 0,
      });
      assert.deepEqual(wordForward(buffer, { row: 1, col: 0 }), {
        row: 2,
        col: 0,
      });
      assert.deepEqual(wordForward(buffer, { row: 2, col: 0 }), {
        row: 2,
        col: 5,
      });
      assert.deepEqual(wordForward(buffer, { row: 2, col: 9 }), {
        row: 2,
        col: 9,
      });
    });

    test("wordEnd stops on the last character of the word", () => {
      const buffer = ["foo bar", "baz"];
      assert.deepEqual(wordEnd(buffer, { row: 0, col: 0 }), { row: 0, col: 2 });
      assert.deepEqual(wordEnd(buffer, { row: 0, col: 2 }), { row: 0, col: 6 });
      assert.deepEqual(wordEnd(buffer, { row: 0, col: 6 }), { row: 1, col: 2 });
    });

    test("wordBackward stops at the start of the word before", () => {
      const buffer = ["foo bar", "baz"];
      assert.deepEqual(wordBackward(buffer, { row: 0, col: 6 }), {
        row: 0,
        col: 4,
      });
      assert.deepEqual(wordBackward(buffer, { row: 0, col: 4 }), {
        row: 0,
        col: 0,
      });
      assert.deepEqual(wordBackward(buffer, { row: 1, col: 0 }), {
        row: 0,
        col: 4,
      });
    });

    test("matchBracket finds the bracket that matches the one under the cursor, counting nesting", () => {
      const buffer = ["f(a, [b], c)"];
      assert.deepEqual(matchingBracket(buffer, { row: 0, col: 1 }), {
        row: 0,
        col: 11,
      });
      assert.deepEqual(matchingBracket(buffer, { row: 0, col: 11 }), {
        row: 0,
        col: 1,
      });
      assert.deepEqual(matchingBracket(buffer, { row: 0, col: 5 }), {
        row: 0,
        col: 7,
      });
      assert.equal(
        matchingBracket(buffer, { row: 0, col: 3 }),
        null,
        "not on a bracket",
      );
    });

    test("matchBracket matches a bracket across rows, and an unclosed bracket goes nowhere", () => {
      assert.deepEqual(
        matchingBracket(["call(", "  arg", ")"], { row: 0, col: 4 }),
        {
          row: 2,
          col: 0,
        },
      );
      assert.equal(
        matchingBracket(["call(", "  arg"], { row: 0, col: 4 }),
        null,
      );
    });

    test("} and { stop on the blank rows between blocks", () => {
      const buffer = ["a", "b", "", "c", "", "d"];
      assert.deepEqual(paragraphForward(buffer, { row: 0, col: 0 }), {
        row: 2,
        col: 0,
      });
      assert.deepEqual(paragraphForward(buffer, { row: 2, col: 0 }), {
        row: 4,
        col: 0,
      });
      assert.deepEqual(paragraphForward(buffer, { row: 4, col: 0 }), {
        row: 5,
        col: 0,
      });
      assert.deepEqual(paragraphBackward(buffer, { row: 5, col: 0 }), {
        row: 4,
        col: 0,
      });
      assert.deepEqual(paragraphBackward(buffer, { row: 4, col: 0 }), {
        row: 2,
        col: 0,
      });
      assert.deepEqual(paragraphBackward(buffer, { row: 2, col: 0 }), {
        row: 0,
        col: 0,
      });
    });

    test("sentenceForward and sentenceBackward walk sentences, and an empty row ends one", () => {
      const buffer = ["One. Two! Three?", "", "Four.) Five", "  Six.  Seven"];
      const forward = (row, col) => sentenceForward(buffer, { row, col }).pos;
      assert.deepEqual(forward(0, 0), { row: 0, col: 5 });
      assert.deepEqual(forward(0, 5), { row: 0, col: 10 });
      assert.deepEqual(forward(0, 10), { row: 1, col: 0 });
      assert.deepEqual(forward(1, 0), { row: 2, col: 0 });
      assert.deepEqual(forward(2, 0), { row: 2, col: 7 });
      assert.deepEqual(forward(2, 7), { row: 3, col: 8 });
      assert.deepEqual(
        forward(3, 8),
        { row: 3, col: 12 },
        "the last sentence ends at the buffer's end",
      );
      const backward = (row, col) =>
        sentenceBackward(buffer, { row, col }) ?? { row, col };
      assert.deepEqual(backward(3, 12), { row: 3, col: 8 });
      assert.deepEqual(backward(3, 8), { row: 2, col: 7 });
      assert.deepEqual(backward(2, 7), { row: 2, col: 0 });
      assert.deepEqual(backward(2, 0), { row: 1, col: 0 });
      assert.deepEqual(backward(1, 0), { row: 0, col: 10 });
      assert.deepEqual(backward(0, 10), { row: 0, col: 5 });
      assert.deepEqual(backward(0, 5), { row: 0, col: 0 });
    });

    test("the sentence motions read blanks as whitespace but stop on an empty row", () => {
      const blanks = ["Hello.", "   ", "World"];
      assert.deepEqual(sentenceForward(blanks, { row: 0, col: 0 }).pos, {
        row: 2,
        col: 0,
      });
      assert.deepEqual(sentenceBackward(blanks, { row: 2, col: 0 }), {
        row: 0,
        col: 0,
      });
      const empty = ["Hello.", "", "", "World"];
      assert.deepEqual(sentenceForward(empty, { row: 0, col: 0 }).pos, {
        row: 1,
        col: 0,
      });
      assert.deepEqual(sentenceForward(empty, { row: 1, col: 0 }).pos, {
        row: 3,
        col: 0,
      });
      assert.deepEqual(sentenceBackward(empty, { row: 3, col: 0 }), {
        row: 2,
        col: 0,
      });
      assert.deepEqual(sentenceBackward(empty, { row: 2, col: 0 }), {
        row: 0,
        col: 0,
      });
    });

    test("sentenceForward stops on a mark only when a blank or the row's end follows it", () => {
      const buffer = ["Hi.World. Next"];
      assert.deepEqual(sentenceForward(buffer, { row: 0, col: 0 }).pos, {
        row: 0,
        col: 10,
      });
      assert.deepEqual(
        sentenceForward(["Hello World"], { row: 0, col: 0 }).pos,
        { row: 0, col: 10 },
        "no mark means the buffer's last character",
      );
      assert.deepEqual(
        sentenceForward(["Hi.)!  Wow"], { row: 0, col: 0 }).pos,
        { row: 0, col: 7 },
        "a run of marks and closers ends one sentence",
      );
    });
  });

  describe("references", () => {
    test("findInLine takes every occurrence, or only whole words", () => {
      assert.deepEqual(findInLine("cat concatenate cat", "cat"), [
        { start: 0, end: 3 },
        { start: 7, end: 10 },
        { start: 16, end: 19 },
      ]);
      assert.deepEqual(findInLine("cat concatenate cat", "cat", true), [
        { start: 0, end: 3 },
        { start: 16, end: 19 },
      ]);
      assert.deepEqual(findInLine("CATS", "cat", true), []);
    });

    test("smartcase off matches whatever case the query is spelled in", () => {
      assert.deepEqual(findInLine("Hello hello", "Hello"), [
        { start: 0, end: 5 },
      ]);
      assert.deepEqual(findInLine("Hello hello", "HELLO", false, false), [
        { start: 0, end: 5 },
        { start: 6, end: 11 },
      ]);
    });

    test("wordAt takes the whole word the cursor sits in, or the next one", () => {
      const buffer = ["call (alpha) end"];
      assert.equal(wordAt(buffer, { row: 0, col: 0 }), "call");
      assert.equal(wordAt(buffer, { row: 0, col: 2 }), "call");
      assert.equal(wordAt(buffer, { row: 0, col: 5 }), "alpha");
      assert.equal(wordAt(buffer, { row: 0, col: 9 }), "alpha");
      assert.equal(wordAt(buffer, { row: 0, col: 17 }), null);
    });

    test("non-ASCII text is a word of its own and a searchable query", () => {
      assert.equal(wordAt(["中文 ab"], { row: 0, col: 0 }), "中文");
      assert.deepEqual(findInLine("漢字 x 漢字", "漢字"), [
        { start: 0, end: 2 },
        { start: 5, end: 7 },
      ]);
      assert.deepEqual(normalizeKey("漢", KEY_OPTIONS), ["漢"]);
      assert.deepEqual(normalizeKey("é", KEY_OPTIONS), ["é"]);
    });

    test("case folding never shifts the match offsets", () => {
      // "İ".toLowerCase() is two code units, which would move every later offset.
      assert.deepEqual(findInLine("İx x", "x"), [
        { start: 1, end: 2 },
        { start: 3, end: 4 },
      ]);
    });

    test("a URI is found under the cursor and loses the punctuation after it", () => {
      const line =
        "see https://example.com/a?b=1, and (https://example.com/b) too";
      assert.equal(uriAt(line, 6), "https://example.com/a?b=1");
      assert.equal(uriAt(line, 0), null);
      assert.equal(
        uriAt(line, line.indexOf("(https") + 1),
        "https://example.com/b",
      );
    });

    test("a URI under the cursor has any scheme, or a path without its line", () => {
      assert.equal(uriAt("open file:///tmp/x.txt now", 6), "file:///tmp/x.txt");
      assert.equal(
        uriAt("mail mailto:me@example.com today", 6),
        "mailto:me@example.com",
      );
      assert.equal(uriAt("at src/core.ts:42 here", 4), "src/core.ts");
      assert.equal(
        uriAt("Updated ~/plots/plans-by-model.png: one panel", 12),
        "~/plots/plans-by-model.png",
      );
      assert.equal(uriAt("hello world", 2), null);
    });

    test("only an authority after the scheme, or a scheme that needs none, is a URI", () => {
      assert.equal(
        uriAt("open obsidian://open?vault=v now", 6),
        "obsidian://open?vault=v",
      );
      assert.equal(
        uriAt("magnet:?xt=urn:btih:x now", 3),
        "magnet:?xt=urn:btih:x",
      );
      assert.equal(uriAt("set key:value here", 6), null, "prose's colon only");
      assert.equal(uriAt("see javascript:alert(1) now", 6), null);
    });

    test("a target right after a bare dash keeps its own start", () => {
      const line = "see -https://x/y now";
      assert.equal(uriAt(line, 5), "https://x/y");
      assert.equal(uriAt(line, 4), null, "the dash is no part of it");
    });

    test("a target's opening wrapper belongs to the target it opens", () => {
      assert.equal(uriAt("see (https://x/y) now", 4), "https://x/y");
      assert.equal(uriAt("see <https://x/y> now", 4), "https://x/y");
      assert.equal(uriAt("see `src/a.ts` now", 4), "src/a.ts");
      assert.equal(
        uriAt("see [guide](../../docs/guide.md) now", 11),
        "../../docs/guide.md",
        "the bracket that opens a markdown link's target",
      );
      assert.equal(
        uriAt("see ) https://x now", 4),
        null,
        "a closing one is no opener",
      );
    });

    test("a file reference keeps its line number and ignores URIs and plain words", () => {
      assert.deepEqual(fileAt("src/core.ts:42:7", 3), {
        path: "src/core.ts",
        line: 42,
      });
      assert.deepEqual(fileAt("src/core.ts:100-139", 3), {
        path: "src/core.ts",
        line: 100,
      });
      assert.deepEqual(
        fileAt("src/core.ts:100-139:5", 3),
        { path: "src/core.ts", line: 100 },
        "a range opens where it starts, and a column is no part of the file",
      );
      assert.deepEqual(fileAt("see `src/core.ts` now", 6), {
        path: "src/core.ts",
      });
      assert.deepEqual(fileAt("~/notes.md", 2), { path: "~/notes.md" });
      assert.deepEqual(
        fileAt("see ~/plots/chart.png: one panel", 6),
        { path: "~/plots/chart.png" },
        "a colon that ends the path in prose is not part of it",
      );
      assert.equal(fileAt("https://example.com/x.ts", 8), null);
      assert.equal(fileAt("hello world", 2), null);
      assert.equal(fileAt("src/core.ts 42", 13), null, "a space has no file");
    });

    test("a path is read from any of its own cells, between the prose around it", () => {
      assert.deepEqual(fileAt("see [guide](../../docs/guide.md) now", 12), {
        path: "../../docs/guide.md",
      });
      assert.deepEqual(fileAt("|src/core.ts| 42", 3), { path: "src/core.ts" });
      assert.deepEqual(fileAt("see logs/app.log's output", 6), {
        path: "logs/app.log",
      });
      assert.deepEqual(fileAt("参见 src/笔记.md 一下", 6), {
        path: "src/笔记.md",
      });
      assert.deepEqual(fileAt("path：src/note.md", 8), { path: "src/note.md" });
      assert.deepEqual(fileAt("run $HOME/bin/gen.sh now", 6), {
        path: "$HOME/bin/gen.sh",
      });
    });

    test("a period that ends the sentence after a path is not part of it", () => {
      // The chat renders `inline code` without its backticks, so the sentence
      // period after it lands on the path itself.
      const line = "Written to /tmp/x.txt.";
      assert.equal(uriAt(line, 14), "/tmp/x.txt");
      assert.equal(
        uriAt(line, line.length - 1),
        "/tmp/x.txt",
        "the cursor on the period",
      );
      assert.deepEqual(fileAt("see src/core.ts:42.", 6), {
        path: "src/core.ts",
        line: 42,
      });
    });

    test("a link's target covers its label's cells and nothing around them", () => {
      const row = `see ${hyperlink("https://example.com/x", "docs")} now`;
      assert.equal(linkAt(row, 0, 3), null, "the space before the label");
      assert.equal(linkAt(row, 0, 4), "https://example.com/x");
      assert.equal(
        linkAt(row, 0, 7),
        "https://example.com/x",
        "the label's last cell",
      );
      assert.equal(linkAt(row, 0, 8), null, "the space after it");
      assert.equal(linkAt("see docs now", 0, 5), null, "a row with no link");
      const wide = `see ${hyperlink("https://x", "中文")} now`;
      assert.equal(
        linkAt(wide, 0, 4),
        "https://x",
        "a wide label's first cell",
      );
      assert.equal(linkAt(wide, 0, 5), "https://x", "a wide label's last cell");
      assert.equal(linkAt(wide, 0, 6), null, "the space after it");
      const afterWide = `中文 ${hyperlink("https://x", "label")} now`;
      assert.equal(linkAt(afterWide, 0, 2), null, "the space before it");
      assert.equal(linkAt(afterWide, 0, 3), "https://x");
      assert.equal(
        linkAt(afterWide, 0, 7),
        "https://x",
        "the label's last cell",
      );
      assert.equal(linkAt(afterWide, 0, 8), null, "the space after it");
    });

    test("a link's target is an offset of the reader's own text, Pi's pad left out", () => {
      const row = ` ${hyperlink("mailto:me@example.com", "me")}`;
      assert.equal(linkAt(row, 1, 0), "mailto:me@example.com");
      assert.equal(linkAt(row, 1, 2), null);
    });

    test("resolveTarget expands ~ and $VARS, and leaves an unknown variable as it was", () => {
      assert.equal(
        resolveTarget("~/plots/a.png", "/cwd", "/home/me"),
        "/home/me/plots/a.png",
      );
      assert.equal(resolveTarget("~", "/cwd", "/home/me"), "/home/me");
      assert.equal(
        resolveTarget("rel/a.png", "/cwd", "/home/me"),
        "/cwd/rel/a.png",
      );
      assert.equal(
        resolveTarget("/tmp/a.png", "/cwd", "/home/me"),
        "/tmp/a.png",
      );
      assert.equal(
        resolveTarget("$HOME/a.png", "/cwd", "/home/me"),
        join(process.env.HOME, "a.png"),
      );
      assert.equal(
        resolveTarget(`\${HOME}/a.png`, "/cwd", "/home/me"),
        join(process.env.HOME, "a.png"),
      );
      assert.equal(
        resolveTarget("$NO_SUCH_VAR_HERE/a.png", "/cwd", "/home/me"),
        "/cwd/$NO_SUCH_VAR_HERE/a.png",
      );
      assert.equal(
        resolveTarget("$HOME", "/cwd", "/home/me"),
        process.env.HOME,
      );
    });
  });

  describe("keys", () => {
    test("a spec is one key or a vim-style sequence of single characters", () => {
      assert.deepEqual(parseKeySpec("j"), ["j"]);
      assert.deepEqual(parseKeySpec("G"), ["G"]);
      assert.deepEqual(parseKeySpec("ctrl+d"), ["ctrl+d"]);
      assert.deepEqual(parseKeySpec("escape"), ["escape"]);
      assert.deepEqual(parseKeySpec("gg"), ["g", "g"]);
      assert.deepEqual(parseKeySpec("]]"), ["]", "]"]);
      assert.deepEqual(parseKeySpec("g."), ["g", "."]);
      assert.equal(parseKeySpec("ctrl+ctrl+d"), undefined);
    });

    test("a spec names keys in angle brackets, as vim spells them", () => {
      assert.deepEqual(parseKeySpec("g<down>"), ["g", "down"]);
      assert.deepEqual(parseKeySpec("g<Up>"), ["g", "up"]);
      assert.deepEqual(parseKeySpec("<pageup>"), ["pageUp"]);
      assert.deepEqual(parseKeySpec("g<ctrl+d>"), ["g", "ctrl+d"]);
      // A group that names no key stays the characters the user wrote.
      assert.deepEqual(parseKeySpec("g<nope>"), [
        "g",
        "<",
        "n",
        "o",
        "p",
        "e",
        ">",
      ]);
      assert.deepEqual(parseKeySpec("<<"), ["<", "<"]);
    });

    test("modifier order and shift+letter mean the same on both sides", () => {
      assert.equal(canonicalKeyId("shift+ctrl+a"), "ctrl+shift+a");
      assert.equal(canonicalKeyId("shift+g"), "G");
      const keys = compileReader({ down: "ctrl+shift+a", fileEnd: "shift+g" });
      const ctrlShiftA = normalizeKey("\x1b[97;6u", {
        parseKey: () => "shift+ctrl+a",
      });
      assert.deepEqual(ctrlShiftA, ["ctrl+shift+a"]);
      assert.equal(
        hit(createState(["row"], { height: 1 }), ctrlShiftA[0], keys).state
          .mode,
        "normal",
      );
      assert.deepEqual(
        resolveKeys(keys.n, [], "G"),
        { action: "fileEnd", pending: [] },
        "shift+g is G",
      );
    });

    test("key ids normalize modifier order and named-key spelling", () => {
      assert.equal(canonicalKeyId("shift+ctrl+p"), "ctrl+shift+p");
      assert.equal(canonicalKeyId("alt+pageup"), "alt+pageUp");
      assert.equal(canonicalKeyId("return"), "enter");
      assert.equal(canonicalKeyId("nope"), undefined);
      assert.equal(canonicalKeyId("cmd+a"), undefined);
    });

    /** The text objects by name, which resolve only after an operator. */
    const objectNames = new Set(
      [...keymap.n.objects.actions.values()].map((object) => object.name),
    );

    test("every default key reaches the action or object it names", () => {
      for (const [spec, name] of Object.entries(DEFAULT_KEYS.transcript.n)) {
        const tokens = parseKeySpec(spec);
        const objects = objectNames.has(name);
        let pending = [];
        let reached;
        for (const token of tokens) {
          // A single key runs at once in a visual mode, which is how `y` fires.
          const resolution = resolveKeys(
            objects ? keymap.n.objects : keymap.n,
            pending,
            token,
            !objects && tokens.length === 1,
          );
          pending = resolution.pending;
          reached = resolution.action ?? reached;
        }
        assert.equal(reached, name, `${name} on ${spec}`);
      }
    });

    test("a sequence waits for its last key and then runs one action", () => {
      assert.deepEqual(resolveKeys(keymap.n, [], "g"), { pending: ["g"] });
      assert.deepEqual(resolveKeys(keymap.n, ["g"], "g"), {
        action: "fileStart",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, ["g"], "down"), {
        action: "displayDown",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, ["g"], "up"), {
        action: "displayUp",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, [], "]"), { pending: ["]"] });
      assert.deepEqual(resolveKeys(keymap.n, ["]"], "]"), {
        action: "sectionNext",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, [], "Z"), { pending: ["Z"] });
      assert.deepEqual(resolveKeys(keymap.n, ["Z"], "Z"), {
        action: "quit",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, ["Z"], "Q"), {
        action: "quitForce",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, ["Z"], "R"), {
        action: "restart",
        pending: [],
      });
    });

    test("a false start drops the held keys and the new key starts over", () => {
      assert.deepEqual(resolveKeys(keymap.n, ["g"], "j"), {
        action: "displayDown",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keymap.n, ["g"], "Q"), { pending: [] });
    });

    test("settings replace only the actions they name", () => {
      const custom = compileReader({ downOrNextPrompt: ["ctrl+n"] });
      assert.deepEqual(resolveKeys(custom.n, [], "ctrl+n"), {
        action: "downOrNextPrompt",
        pending: [],
      });
      assert.deepEqual(resolveKeys(custom.n, [], "j"), { pending: [] });
      assert.deepEqual(resolveKeys(custom.n, [], "k"), {
        action: "upOrPrevPrompt",
        pending: [],
      });
    });

    test("an empty list disables the action; strings and lists both work", () => {
      const custom = compileReader({
        downOrNextPrompt: [],
        upOrPrevPrompt: "ctrl+p",
        fileStart: ["gg", "Q"],
      });
      assert.deepEqual(resolveKeys(custom.n, [], "j"), { pending: [] });
      assert.deepEqual(resolveKeys(custom.n, [], "ctrl+p"), {
        action: "upOrPrevPrompt",
        pending: [],
      });
      assert.deepEqual(resolveKeys(custom.n, [], "Q"), {
        action: "fileStart",
        pending: [],
      });
    });

    test("a bad key table fails loudly and names the property", () => {
      const compile = (table) => compileKeys({ n: table });
      assert.throws(
        () => compile({ j: "downn" }),
        /vimify\.keys\.transcript\.n\.j: "downn" is not an action or a text object/,
      );
      assert.throws(
        () => compile({ "ctrl+ctrl+j": "down" }),
        /vimify\.keys\.transcript\.n\.ctrl\+ctrl\+j: not a key/,
      );
      assert.throws(
        () => compile({ j: 7 }),
        /vimify\.keys\.transcript\.n\.j: expected an action name or null/,
      );
      assert.throws(
        () => compile({ "<esc>": "down", escape: "up" }),
        /vimify\.keys\.transcript\.n\.escape: already bound to down/,
      );
    });

    test("raw input becomes tokens, including arrows, control keys and pasted text", () => {
      assert.deepEqual(normalizeKey("j", KEY_OPTIONS), ["j"]);
      assert.deepEqual(normalizeKey(" ", KEY_OPTIONS), ["space"]);
      assert.deepEqual(normalizeKey("\x1b[A", KEY_OPTIONS), ["up"]);
      assert.deepEqual(normalizeKey("\x04", KEY_OPTIONS), ["ctrl+d"]);
      assert.deepEqual(normalizeKey("\x1b", KEY_OPTIONS), ["escape"]);
      assert.deepEqual(normalizeKey("\x1b[1;5A", KEY_OPTIONS), ["ctrl+up"]);
      assert.deepEqual(normalizeKey("\x1b/", KEY_OPTIONS), ["alt+/"]);
      assert.deepEqual(normalizeKey("\x1b?", KEY_OPTIONS), ["alt+?"]);
      assert.deepEqual(normalizeKey("hi there", KEY_OPTIONS), [
        "h",
        "i",
        "space",
        "t",
        "h",
        "e",
        "r",
        "e",
      ]);
      assert.deepEqual(
        normalizeKey("\x1b[106u", { decodePrintable: () => "j" }),
        ["j"],
        "a Kitty printable wins over the key id",
      );
    });
  });

  describe("config", () => {
    test("without vimify settings the defaults apply", () => {
      const config = readConfig({});
      assert.deepEqual(resolveKeys(config.keys.transcript.n, [], "j"), {
        action: "downOrNextPrompt",
        pending: [],
      });
      assert.deepEqual(
        resolveKeys(config.keys.transcript.n, [], "q"),
        { pending: [] },
        "close has no default key",
      );
      assert.deepEqual(resolveKeys(config.keys.transcript.n, [], "escape"), {
        action: "cancel",
        pending: [],
      });
      assert.deepEqual(resolveKeys(config.keys.prompt.n, [], "escape"), {
        action: "toTranscript",
        pending: [],
      });
    });

    test("every mode of a zone starts from that zone's defaults", () => {
      const config = readConfig({});
      const transcript = config.keys.transcript;
      assert.deepEqual(
        transcript.n.actions.keys().toArray().sort(),
        transcript.x.actions.keys().toArray().sort(),
      );
      assert.deepEqual(
        transcript.n.objects.actions.keys().toArray().sort(),
        transcript.x.objects.actions.keys().toArray().sort(),
      );
      const prompt = config.keys.prompt;
      assert.deepEqual(
        prompt.n.actions.keys().toArray().sort(),
        prompt.x.actions.keys().toArray().sort(),
      );
    });

    test("pad mirrors Pi's outputPad, one column unless it is off", () => {
      assert.equal(readConfig({}).pad, 1);
      assert.equal(readConfig({ outputPad: 0 }).pad, 0);
      assert.equal(readConfig({ outputPad: 3 }).pad, 1);
    });

    test("vimify.opts.scrolloff is a whole number of rows, zero unless set", () => {
      assert.equal(readConfig({}).scrolloff, DEFAULT_OPTS.scrolloff);
      assert.equal(readConfig({ vimify: { opts: {} } }).scrolloff, 0);
      assert.equal(
        readConfig({ vimify: { opts: { scrolloff: 3 } } }).scrolloff,
        3,
      );
      for (const bad of [-1, 1.5, "3", null]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { scrolloff: bad } } }),
          /vimify\.opts\.scrolloff/,
          JSON.stringify(bad),
        );
      }
    });

    test("vimify.opts.shiftwidth is a whole number of columns, two unless set", () => {
      assert.equal(readConfig({}).shiftwidth, DEFAULT_OPTS.shiftwidth);
      assert.equal(readConfig({ vimify: { opts: {} } }).shiftwidth, 2);
      assert.equal(
        readConfig({ vimify: { opts: { shiftwidth: 4 } } }).shiftwidth,
        4,
      );
      for (const bad of [0, -2, 1.5, "4", null]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { shiftwidth: bad } } }),
          /vimify\.opts\.shiftwidth/,
          JSON.stringify(bad),
        );
      }
    });

    test("vimify.opts.textwidth is a whole number of columns, 79 unless set", () => {
      assert.equal(readConfig({}).textwidth, DEFAULT_OPTS.textwidth);
      assert.equal(readConfig({ vimify: { opts: {} } }).textwidth, 79);
      assert.equal(
        readConfig({ vimify: { opts: { textwidth: 40 } } }).textwidth,
        40,
      );
      for (const bad of [0, -2, 1.5, "4", null]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { textwidth: bad } } }),
          /vimify\.opts\.textwidth/,
          JSON.stringify(bad),
        );
      }
    });

    test("vimify.opts.autowrap is a boolean, off unless set", () => {
      assert.equal(readConfig({}).autowrap, DEFAULT_OPTS.autowrap);
      assert.equal(readConfig({ vimify: { opts: {} } }).autowrap, false);
      assert.equal(
        readConfig({ vimify: { opts: { autowrap: true } } }).autowrap,
        true,
      );
      for (const bad of [1, "true", null]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { autowrap: bad } } }),
          /vimify\.opts\.autowrap/,
          JSON.stringify(bad),
        );
      }
    });

    test("vimify.opts.smartindent parses boolean overrides and rejects non-booleans", () => {
      assert.equal(readConfig({}).smartindent, DEFAULT_OPTS.smartindent);
      assert.equal(
        readConfig({ vimify: { opts: { smartindent: true } } }).smartindent,
        true,
      );
      assert.equal(
        readConfig({ vimify: { opts: { smartindent: false } } }).smartindent,
        false,
      );
      for (const bad of [1, "true", null]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { smartindent: bad } } }),
          /vimify\.opts\.smartindent/,
          JSON.stringify(bad),
        );
      }
    });

    test("vimify.opts.smartcase is a boolean, on unless set", () => {
      assert.equal(readConfig({}).smartcase, DEFAULT_OPTS.smartcase);
      assert.equal(readConfig({ vimify: { opts: {} } }).smartcase, true);
      assert.equal(
        readConfig({ vimify: { opts: { smartcase: false } } }).smartcase,
        false,
      );
      for (const bad of [0, "true", null]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { smartcase: bad } } }),
          /vimify\.opts\.smartcase/,
          JSON.stringify(bad),
        );
      }
    });

    test("vimify.opts.insertBorder takes palette tokens or colour values", () => {
      assert.deepEqual(
        readConfig({
          vimify: {
            opts: { insertBorder: { top: "warning", bottom: "#abcdef" } },
          },
        }).insertBorder,
        { top: "warning", bottom: "#abcdef" },
        "a token and a literal are both settings",
      );
      assert.deepEqual(
        readConfig({ vimify: { opts: { insertBorder: { top: "warning" } } } })
          .insertBorder,
        { top: "warning", bottom: readConfig({}).insertBorder.bottom },
        "one line keeps its default",
      );
      for (const bad of [
        "thinkingMedium",
        null,
        { top: "#123456", middle: "#abcdef" },
        { top: "#xyz" },
        { top: "not a token" },
      ]) {
        assert.throws(
          () => readConfig({ vimify: { opts: { insertBorder: bad } } }),
          /vimify\.opts\.insertBorder/,
          JSON.stringify(bad),
        );
      }
    });

    test("thinking starts folded only when Pi's setting says so", () => {
      assert.equal(readConfig({}).thinkingHidden, false);
      assert.equal(
        readConfig({ hideThinkingBlock: true }).thinkingHidden,
        true,
      );
      assert.equal(
        readConfig({ hideThinkingBlock: "yes" }).thinkingHidden,
        false,
      );
    });

    test("a mode's table maps a key to the name it runs, over the defaults", () => {
      const config = readConfig({
        vimify: {
          keys: { transcript: { n: { j: "up", Q: "fileStart" } } },
        },
      });
      const keys = config.keys.transcript.n;
      assert.deepEqual(resolveKeys(keys, [], "j"), {
        action: "up",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keys, [], "k"), {
        action: "upOrPrevPrompt",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keys, [], "Q"), {
        action: "fileStart",
        pending: [],
      });
      assert.deepEqual(resolveKeys(keys, [], "i"), {
        action: "closeInsert",
        pending: [],
      });
    });

    test("keys belong to one mode, so NORMAL's change leaves Visual's alone", () => {
      const config = readConfig({
        vimify: { keys: { transcript: { n: { j: "up" } } } },
      });
      assert.deepEqual(resolveKeys(config.keys.transcript.n, [], "j"), {
        action: "up",
        pending: [],
      });
      assert.deepEqual(resolveKeys(config.keys.transcript.x, [], "j"), {
        action: "downOrNextPrompt",
        pending: [],
      });
    });

    test("null unbinds a key", () => {
      const config = readConfig({
        vimify: { keys: { transcript: { n: { j: null, "ctrl+d": null } } } },
      });
      assert.deepEqual(resolveKeys(config.keys.transcript.n, [], "j"), {
        pending: [],
      });
      assert.deepEqual(resolveKeys(config.keys.transcript.n, [], "ctrl+d"), {
        pending: [],
      });
      assert.deepEqual(resolveKeys(config.keys.transcript.x, [], "ctrl+d"), {
        action: "halfPageDown",
        pending: [],
      });
    });

    test("text objects sit in the same mode table as the actions", () => {
      const config = readConfig({
        vimify: {
          keys: {
            transcript: { n: { qw: "innerWord", qW: "innerSentence" } },
          },
        },
      });
      const objects = config.keys.transcript.n.objects;
      assert.deepEqual(resolveKeys(objects, ["q"], "w"), {
        action: "innerWord",
        pending: [],
      });
      assert.deepEqual(resolveKeys(objects, ["i"], "p"), {
        action: "innerParagraph",
        pending: [],
      });
      assert.deepEqual(resolveKeys(objects, ["q"], "W"), {
        action: "innerSentence",
        pending: [],
      });
      assert.deepEqual(
        resolveKeys(config.keys.prompt.n.objects, ["q"], "w"),
        { pending: [] },
        "the prompt keeps its own table",
      );
    });

    test("an INSERT table binds the keys that leave it, not objects", () => {
      const config = readConfig({
        vimify: { keys: { prompt: { i: { "ctrl+t": "toTranscript" } } } },
      });
      assert.deepEqual(resolveKeys(config.keys.prompt.i, [], "ctrl+t"), {
        action: "toTranscript",
        pending: [],
      });
      assert.throws(
        () =>
          readConfig({
            vimify: { keys: { prompt: { i: { iw: "innerWord" } } } },
          }),
        /vimify\.keys\.prompt\.i\.iw: .* is not an action \(/,
      );
    });

    test("the prompt's entry, cancel and interrupt keys follow its modes", () => {
      const config = readConfig({});
      const normal = config.keys.prompt.n;
      const visual = config.keys.prompt.x;
      // Esc is the reader's `cancel` key; the prompt and a selection give it
      // another meaning, so the test follows the action names, not the keys.
      const cancelKey = tokensOf("cancel")[0];
      const interrupt = tokensOf("interrupt")[0];
      assert.deepEqual(resolveKeys(normal, [], cancelKey), {
        action: "toTranscript",
        pending: [],
      });
      assert.deepEqual(
        resolveKeys(normal, [], "ctrl+q"),
        { pending: [] },
        "INSERT and the selections start with no entry key",
      );
      assert.deepEqual(resolveKeys(normal, [], interrupt), {
        action: "interrupt",
        pending: [],
      });
      assert.deepEqual(resolveKeys(visual, [], cancelKey), {
        action: "cancel",
        pending: [],
      });
      assert.deepEqual(resolveKeys(visual, [], interrupt), {
        action: "cancel",
        pending: [],
      });
      assert.deepEqual(resolveKeys(visual, [], "ctrl+q"), { pending: [] });
    });

    test("the interrupt key aborts in NORMAL and cancels a selection", () => {
      const config = readConfig({});
      const interrupt = tokensOf("interrupt")[0];
      assert.deepEqual(resolveKeys(config.keys.transcript.n, [], interrupt), {
        action: "interrupt",
        pending: [],
      });
      assert.deepEqual(resolveKeys(config.keys.transcript.x, [], interrupt), {
        action: "cancel",
        pending: [],
      });
    });

    test("bad key tables fail loudly, naming the property", () => {
      assert.throws(
        () => readConfig({ vimify: "alt+a" }),
        /vimify must be an object/,
      );
      assert.throws(
        () => readConfig({ vimify: { open: "ctrl+q" } }),
        /vimify\.open: not a setting/,
      );
      assert.throws(
        () => readConfig({ vimify: { opts: { actions: {} } } }),
        /vimify\.opts\.actions: not an option/,
      );
      assert.throws(
        () => readConfig({ vimify: { opts: "scrolloff 3" } }),
        /vimify\.opts must be an object/,
      );
      assert.throws(
        () => readConfig({ vimify: { keys: { reader: {} } } }),
        /vimify\.keys\.reader: not a zone/,
      );
      assert.throws(
        () => readConfig({ vimify: { keys: { transcript: { v: {} } } } }),
        /vimify\.keys\.transcript\.v: not a mode/,
      );
      assert.throws(
        () => readConfig({ vimify: { keys: { transcript: { n: [] } } } }),
        /vimify\.keys\.transcript\.n must be an object/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: { keys: { transcript: { n: { z: "nope" } } } },
          }),
        /vimify\.keys\.transcript\.n\.z: "nope" is not an action or a text object/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: { keys: { transcript: { n: { "ctrl+": "down" } } } },
          }),
        /vimify\.keys\.transcript\.n\.ctrl\+: not a key/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: {
              keys: { transcript: { n: { escape: "down", "<esc>": "up" } } },
            },
          }),
        /vimify\.keys\.transcript\.n\.<esc>: already bound to down/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: { keys: { transcript: { n: { z: ["down"] } } } },
          }),
        /vimify\.keys\.transcript\.n\.z: expected an action name or null/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: { keys: { transcript: { n: { i2: "innerWord" } } } },
          }),
        /vimify\.keys\.transcript\.n\.i2: holds a count digit/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: { keys: { transcript: { n: { enter: "submit" } } } },
          }),
        /vimify\.keys\.transcript\.n\.enter: "submit" is not an action or a text object/,
      );
      assert.throws(
        () =>
          readConfig({
            vimify: {
              keys: { transcript: { n: { "alt+enter": "followUp" } } },
            },
          }),
        /vimify\.keys\.transcript\.n\.alt\+enter: "followUp" is not an action or a text object/,
      );
      const bound = readConfig({
        vimify: {
          keys: {
            prompt: {
              n: { enter: "submit", "alt+enter": "followUp" },
            },
          },
        },
      });
      assert.equal(bound.keys.prompt.n.actions.get("enter")?.name, "submit");
      assert.equal(
        bound.keys.prompt.n.actions.get("alt+enter")?.name,
        "followUp",
      );
    });

    test("loadConfig reads settings.json from the agent directory", () => {
      const path = join("/agent", "settings.json");
      const read = (file) =>
        file === path
          ? JSON.stringify({
              vimify: {
                keys: { transcript: { n: { "alt+s": "close" } } },
              },
            })
          : undefined;
      assert.equal(
        loadConfig("/agent", read).keys.transcript.n.actions.get("alt+s")?.name,
        "close",
      );
      assert.equal(
        loadConfig("/other", read).keys.transcript.n.actions.get("alt+s"),
        undefined,
      );
      assert.throws(
        () => loadConfig("/agent", () => "{ nope"),
        /settings\.json is not valid JSON/,
      );
    });
  });

  describe("core", () => {
    /**
     * Run actions in order, as their keys would.
     *
     * @param state - Reader state to start from.
     * @param actions - Action ids from the keymap.
     */
    const runAll = (state, ...args) => {
      const styled = Array.isArray(args[args.length - 1])
        ? args.pop()
        : undefined;
      const count =
        typeof args[args.length - 1] === "number" ? args.pop() : undefined;
      let calls = [];
      const next = args.reduce((current, action, index) => {
        const result = act(
          current,
          action,
          index === args.length - 1 ? count : undefined,
          styled,
        );
        calls = [...calls, ...result.effects];
        return result.state;
      }, state);
      return withViews(next, calls);
    };

    /**
     * Press keys of one keymap in order.
     *
     * @param keys - Keymap to press with.
     * @param state - Reader state to start from.
     * @param list - Key tokens, as `normalizeKey` would produce them.
     */
    const press = (keys, state, ...list) =>
      list.reduce((current, token) => hit(current, token, keys).state, state);

    /** Press keys in order and report the last state with its own effects. */
    const pressAll = (keys, state, ...list) => {
      let result = withViews(state, []);
      for (const token of list) result = hit(result.state, token, keys);
      return result;
    };

    /** A buffer of `count` numbered rows. */
    const numbered = (count) =>
      Array.from({ length: count }, (_, index) => `row ${index}`);

    /**
     * Type text into the search prompt, one character per key.
     *
     * @param state - State of a reader in search mode.
     * @param text - Characters to type.
     */
    const type = (state, text) =>
      [...text].reduce(
        (current, char) => hit(current, char, keymap).state,
        state,
      );

    /** Open the search prompt with the action, then type the query into it. */
    const find = (state, text, forward = true) =>
      type(runAll(state, forward ? "searchForward" : "searchBackward"), text);

    /** Enter in the search prompt runs the query. */
    const enter = (state) => hit(state, "enter", keymap).state;

    /** The character a mark action waits for, after `run` started it. */
    const afterMark = (state, char) => hit(state, char, keymap).state;

    test("opens on the last row and follows live output", () => {
      const state = open();
      assert.equal(state.cursor.row, 4);
      assert.equal(state.top, 2);
      assert.equal(state.following, true);
    });

    test("down and up move by a row and remember the column", () => {
      const state = runAll(
        open(5),
        "fileStart",
        "right",
        "right",
        "right",
        "right",
        "right",
      );
      assert.deepEqual(state.cursor, { row: 0, col: 5 });
      const down = runAll(state, "down");
      assert.deepEqual(
        down.cursor,
        { row: 1, col: 5 },
        "same column on a long row",
      );
      const clamped = runAll(down, "down");
      assert.deepEqual(
        clamped.cursor,
        { row: 2, col: 0 },
        "an empty row clamps the column",
      );
      assert.deepEqual(
        runAll(clamped, "up").cursor,
        { row: 1, col: 5 },
        "up restores the wanted column",
      );
    });

    test("left, right, lineStart and lineEnd stay on the row", () => {
      const state = open(2);
      assert.deepEqual(runAll(state, "lineStart").cursor, { row: 4, col: 0 });
      assert.deepEqual(runAll(state, "lineStart", "right", "right").cursor, {
        row: 4,
        col: 2,
      });
      assert.deepEqual(runAll(state, "lineStart", "left").cursor, {
        row: 4,
        col: 0,
      });
      assert.deepEqual(runAll(state, "lineEnd").cursor, { row: 4, col: 3 });
      assert.deepEqual(runAll(state, "lineEnd", "right").cursor, {
        row: 4,
        col: 3,
      });
    });

    test("wordNext, wordPrev and wordEnd walk words", () => {
      const top = runAll(open(), "fileStart");
      assert.deepEqual(runAll(top, "wordNext").cursor, { row: 0, col: 6 });
      assert.deepEqual(runAll(top, "wordNext", "wordNext").cursor, {
        row: 1,
        col: 0,
      });
      assert.deepEqual(runAll(top, "wordEnd").cursor, { row: 0, col: 4 });
      assert.deepEqual(runAll(top, "wordNext", "wordNext", "wordPrev").cursor, {
        row: 0,
        col: 6,
      });
      assert.deepEqual(runAll(top, "wordNext", "wordPrev").cursor, {
        row: 0,
        col: 0,
      });
    });

    test("fileStart goes to the top and fileEnd to the last row, following again", () => {
      const top = runAll(open(), "fileStart");
      assert.deepEqual(top.cursor, { row: 0, col: 0 });
      assert.equal(top.following, false);
      const bottom = runAll(top, "fileEnd");
      assert.deepEqual(bottom.cursor, { row: 4, col: 0 });
      assert.equal(bottom.following, true);
    });

    test("scrolloff keeps rows above and below the cursor", () => {
      const buffer = Array.from({ length: 40 }, (_, index) => `row ${index}`);
      const start = createState(buffer, {
        height: 10,
        follow: false,
        scrolloff: 3,
      });
      assert.equal(start.scrolloff, 3);
      assert.equal(
        runAll(start, "down", 6).top,
        0,
        "six rows down still leaves three below",
      );
      const seventh = runAll(start, "down", 7);
      assert.deepEqual([seventh.cursor.row, seventh.top], [7, 1]);
      const far = runAll(start, "down", 27);
      assert.deepEqual([far.cursor.row, far.top], [27, 21]);
      const back = runAll(far, "up", 20);
      assert.deepEqual([back.cursor.row, back.top], [7, 4]);
      assert.equal(
        runAll(back, "up", 6).top,
        0,
        "the margin gives way at the start",
      );
      const end = runAll(start, "fileEnd");
      assert.deepEqual(
        [end.cursor.row, end.top],
        [39, 30],
        "and at the end of the buffer",
      );
    });

    test("a scrolloff larger than the viewport centres the cursor", () => {
      const buffer = Array.from({ length: 40 }, (_, index) => `row ${index}`);
      const tiny = createState(buffer, {
        height: 5,
        follow: false,
        scrolloff: 999,
      });
      const state = runAll(tiny, "down", 8);
      assert.deepEqual([state.cursor.row, state.top], [8, 6]);
    });

    test("a wheel scroll keeps scrolloff around the cursor", () => {
      const state = createState(numbered(30), {
        height: 10,
        follow: false,
        scrolloff: 2,
      });
      const scrolled = scrollBy(state, 1);
      assert.deepEqual([scrolled.cursor.row, scrolled.top], [3, 1]);
      const end = scrollBy(scrolled, 40);
      assert.equal(end.cursor.row, 29, "the end of the buffer wins");
    });

    test("halfPageDown and halfPageUp move by half a page", () => {
      const long = Array.from({ length: 30 }, (_, index) => `line ${index}`);
      const state = createState(long, { height: 10, follow: false });
      assert.deepEqual([state.cursor.row, state.top], [0, 0]);
      const down = runAll(state, "halfPageDown");
      assert.deepEqual([down.cursor.row, down.top], [5, 5]);
      const up = runAll(down, "halfPageUp");
      assert.deepEqual([up.cursor.row, up.top], [0, 0]);
      assert.equal(runAll(state, "halfPageUp").cursor.row, 0);
    });

    test("paragraphNext and paragraphPrev jump between the blank rows", () => {
      const top = runAll(open(5), "fileStart");
      assert.deepEqual(runAll(top, "paragraphNext").cursor, { row: 2, col: 0 });
      assert.deepEqual(runAll(top, "paragraphNext", "paragraphNext").cursor, {
        row: 4,
        col: 0,
      });
      assert.deepEqual(
        runAll(top, "paragraphNext", "paragraphNext", "paragraphPrev").cursor,
        { row: 2, col: 0 },
      );
      assert.deepEqual(runAll(top, "paragraphPrev").cursor, { row: 0, col: 0 });
    });

    test("sentenceNext and sentencePrev move between sentences, a counted move as one jump", () => {
      const state = createState(["One. Two.", "Three.", ""], {
        height: 3,
        follow: false,
      });
      const top = runAll(state, "fileStart");
      assert.deepEqual(runAll(top, "sentenceNext").cursor, {
        row: 0,
        col: 5,
      });
      assert.deepEqual(runAll(top, "sentenceNext", "sentenceNext").cursor, {
        row: 1,
        col: 0,
      });
      assert.deepEqual(
        runAll(top, "sentenceNext", "sentenceNext", "sentencePrev").cursor,
        { row: 0, col: 5 },
      );
      assert.deepEqual(runAll(top, "sentencePrev").cursor, {
        row: 0,
        col: 0,
      });
      const counted = runAll(top, "sentenceNext", 2);
      assert.deepEqual(counted.cursor, { row: 1, col: 0 });
      assert.deepEqual(
        runAll(counted, "jumpBackward").cursor,
        { row: 0, col: 0 },
        "the whole counted move is one jump entry",
      );
    });

    test("the yank operator takes sentence motions as its range", () => {
      const state = createState(["One. Two. Three."], {
        height: 1,
        follow: false,
      });
      // The operator's own key, then each motion's, all from their actions.
      const copy = (from, ...actions) =>
        actions.reduce(
          (current, action) => press(keymap, current, ...tokensOf(action)),
          press(keymap, from, ...tokensOf("yank")),
        ).effect;
      const top = runAll(state, "fileStart");
      assert.deepEqual(copy(top, "sentenceNext"), {
        type: "copy",
        text: "One. ",
      });
      const last = runAll(top, "sentenceNext", "sentenceNext");
      assert.deepEqual(copy(last, "sentenceNext"), {
        type: "copy",
        text: "Three.",
      });
      assert.deepEqual(copy(last, "sentencePrev"), {
        type: "copy",
        text: "Two. ",
      });
      assert.deepEqual(copy(top, "sentencePrev"), {
        type: "notice",
        text: "Nothing to yank",
      });
    });

    test("matchBracket moves to the next bracket on the row and its partner", () => {
      const state = createState(["a (b)", "c"], { height: 2, follow: false });
      assert.deepEqual(runAll(state, "matchBracket").cursor, {
        row: 0,
        col: 4,
      });
      const nested = createState(["f(g(h))"], { height: 2 });
      assert.deepEqual(
        runAll(nested, "lineStart", "matchBracket").cursor,
        { row: 0, col: 6 },
        "first bracket on the row",
      );
      assert.deepEqual(
        runAll(nested, "lineEnd", "matchBracket").cursor,
        { row: 0, col: 1 },
        "the outer closing bracket matches the outer opening one",
      );
      assert.deepEqual(
        runAll(nested, "lineEnd", "left", "matchBracket").cursor,
        {
          row: 0,
          col: 3,
        },
      );
    });

    test("percentJump goes that far down, on the first non-blank", () => {
      const buffer = Array.from({ length: 40 }, (_, index) =>
        index === 19 ? "  indented twenty" : `row ${index}`,
      );
      const start = createState(buffer, { height: 10, follow: false });
      const at = (count) => runAll(start, "percentJump", count).cursor;
      assert.deepEqual(at(1), { row: 0, col: 0 });
      assert.deepEqual(at(5), { row: 1, col: 0 }, "(5 * 40 + 99) / 100");
      assert.deepEqual(at(50), { row: 19, col: 2 }, "on the first non-blank");
      assert.deepEqual(at(100), { row: 39, col: 0 });
      assert.deepEqual(at(200), { row: 39, col: 0 }, "clipped to the end");
    });

    test("a counted matchBracket hands the jump to percentJump", () => {
      const buffer = Array.from({ length: 40 }, (_, index) => `row ${index}`);
      const key = defaultSpec("matchBracket");
      const typed = (tokens) =>
        tokens.reduce(
          (state, token) => hit(state, token, keymap).state,
          createState(buffer, { height: 10, follow: false }),
        );
      assert.deepEqual(typed(["5", key]).cursor, { row: 1, col: 0 });
      assert.deepEqual(
        typed(["1", key]).cursor,
        { row: 0, col: 0 },
        "a typed one is a percentage too, though a bare keypress is not",
      );
    });

    test("a counted percentJump in the operator copies the rows down to it", () => {
      const buffer = Array.from({ length: 40 }, (_, index) => `row ${index}`);
      const effects = [];
      let state = createState(buffer, { height: 10, follow: false });
      const tokens = [defaultSpec("yank"), "5", defaultSpec("matchBracket")];
      for (const token of tokens) {
        const result = hit(state, token, keymap);
        state = result.state;
        if (result.effect) effects.push(result.effect);
      }
      assert.deepEqual(effects, [{ type: "copy", text: "row 0\nrow 1\n" }]);
    });

    test("sectionNext and sectionPrev move between the starts of the sections the user began", () => {
      const top = runAll(open(), "fileStart");
      assert.deepEqual(runAll(top, "sectionNext").cursor, {
        row: 3,
        col: 0,
      });
      assert.deepEqual(
        runAll(top, "sectionNext", "sectionNext").cursor,
        { row: 4, col: 0 },
        "past the last one: the end",
      );
      assert.deepEqual(
        runAll(top, "sectionNext", "sectionNext", "sectionPrev").cursor,
        { row: 3, col: 0 },
      );
      assert.deepEqual(
        runAll(top, "sectionPrev").cursor,
        { row: 0, col: 0 },
        "before the first one stays",
      );
    });

    test("sectionEndNext and sectionEndPrev move to the last row of a section", () => {
      const top = runAll(open(), "fileStart");
      assert.deepEqual(runAll(top, "sectionEndNext").cursor, {
        row: 2,
        col: 0,
      });
      assert.deepEqual(
        runAll(top, "sectionEndNext", "sectionEndNext").cursor,
        { row: 4, col: 0 },
        "the last section ends at the end of the buffer",
      );
      assert.deepEqual(
        runAll(top, "sectionEndNext", "sectionEndNext", "sectionEndNext")
          .cursor,
        { row: 4, col: 0 },
        "nothing ends past the last one",
      );
      assert.deepEqual(
        runAll(top, "sectionEndPrev").cursor,
        { row: 0, col: 0 },
        "before the first end stays",
      );
      assert.deepEqual(runAll(top, "sectionEndNext", "sectionEndPrev").cursor, {
        row: 2,
        col: 0,
      });
      const counted = runAll(top, "sectionEndNext", 2);
      assert.deepEqual(counted.cursor, { row: 4, col: 0 });
      assert.deepEqual(
        runAll(counted, "jumpBackward").cursor,
        { row: 0, col: 0 },
        "the whole counted move is one jump entry",
      );
    });

    test("a section runs over every reply the user's message got", () => {
      const state = createState(
        ["ask", "answer", "", "tool", "", "next ask", "next answer"],
        {
          height: 7,
          follow: false,
          lineMeta: [0, 1, 1, 2, 2, 3, 4],
          userMessages: [true, false, false, true, false],
        },
      );
      const top = runAll(state, "fileStart");
      assert.deepEqual(runAll(top, "sectionNext").cursor, {
        row: 5,
        col: 0,
      });
      assert.deepEqual(runAll(top, "sectionEndNext").cursor, {
        row: 4,
        col: 0,
      });
      assert.deepEqual(runAll(top, "sectionEndNext", "sectionEndNext").cursor, {
        row: 6,
        col: 0,
      });
      assert.deepEqual(
        runAll(top, "sectionEndNext", "sectionEndNext", "sectionEndPrev")
          .cursor,
        { row: 4, col: 0 },
      );
    });

    test("putAfter and putBefore ask for the system clipboard, after the caret or before it", () => {
      const put = (token) => hit(open(), token, keymap).effect;
      assert.deepEqual(put(defaultSpec("putAfter")), {
        type: "paste",
        register: null,
        after: true,
        count: 1,
      });
      assert.deepEqual(put(defaultSpec("putBefore")), {
        type: "paste",
        register: null,
        after: false,
        count: 1,
      });
    });

    test("a yank keeps the same text as the register a put falls back to", () => {
      const yank = defaultSpec("yank");
      const putAfter = defaultSpec("putAfter");
      const yanked = hit(open(), yank, keymap);
      assert.equal(
        yanked.state.register,
        null,
        "the operator alone copies nothing yet",
      );
      const copied = hit(yanked.state, yank, keymap);
      assert.deepEqual(copied.state.register, {
        text: "tail\n",
        shape: "line",
      });
      assert.deepEqual(hit(copied.state, putAfter, keymap).effect, {
        type: "paste",
        register: { text: "tail\n", shape: "line" },
        after: true,
        count: 1,
      });
    });

    test("a visual yank copies exactly the selection to the clipboard", () => {
      const select = defaultSpec("select");
      const right = defaultSpec("right");
      const selected = press(keymap, open(), select, right, right);
      assert.deepEqual(hit(selected, defaultSpec("yank"), keymap).effect, {
        type: "copy",
        text: "tai",
      });
    });

    test("a linewise text object and a linewise motion copy their rows with the newline a put reads them by", () => {
      assert.deepEqual(
        pressAll(
          keymap,
          open(),
          ...tokensOf("yank"),
          ...objectTokens.innerBlock,
        ).effect,
        {
          type: "copy",
          text: "question two\ntail\n",
        },
      );
      const yank = defaultSpec("yank");
      const operator = hit(runAll(open(), "fileStart"), yank, keymap);
      assert.deepEqual(
        hit(operator.state, defaultSpec("down"), keymap).effect,
        {
          type: "copy",
          text: "hello there\nanswer one here\n",
        },
      );
    });

    test("close leaves the reader, closeInsert leaves it into INSERT, closeInsertAfter past the caret; cancel clears a selection first", () => {
      assert.deepEqual(act(open(), "close").effect, closed);
      assert.deepEqual(act(open(), "closeInsert").effect, {
        type: "close",
        entry: "insert",
      });
      assert.deepEqual(act(open(), "closeInsertAfter").effect, {
        type: "close",
        entry: "append",
      });
      assert.deepEqual(act(open(), "cancel").effect, closed);
      const selected = runAll(open(), "select");
      const cancelled = runAll(selected, "cancel");
      assert.deepEqual(cancelled.effect, undefined);
      assert.equal(cancelled.state.mode, "normal");
      assert.equal(cancelled.state.anchor, null);
      assert.deepEqual(act(selected, "close").effect, closed);
    });

    test("interrupt aborts the running response and leaves the reader where it is", () => {
      const state = open();
      const interrupted = act(state, "interrupt");
      assert.deepEqual(interrupted.effect, { type: "interrupt" });
      assert.equal(interrupted.state.cursor.row, state.cursor.row);
      assert.equal(interrupted.state.mode, "normal");
    });

    test("quit leaves Pi, forcing it or reloading an empty session as the counts say", () => {
      assert.deepEqual(act(open(), "quit").effect, [
        { type: "quit", force: false },
        closed,
      ]);
      assert.deepEqual(act(open(), "quitForce").effect, [
        { type: "quit", force: true },
        closed,
      ]);
      assert.deepEqual(act(open(), "restart").effect, [
        { type: "restart", fresh: false, force: false },
        closed,
      ]);
      assert.deepEqual(act(open(), "restart", 1).effect, [
        { type: "restart", fresh: true, force: false },
        closed,
      ]);
      assert.deepEqual(act(open(), "restart", 8).effect, [
        { type: "restart", fresh: true, force: false },
        closed,
      ]);
      assert.deepEqual(act(open(), "restart", 9).effect, [
        { type: "restart", fresh: true, force: true },
        closed,
      ]);
    });

    test("a held sequence is dropped when the next key starts over", () => {
      const custom = compileReader({ fileStart: ["qq"], up: ["u"] });
      const held = hit(open(), "q", custom).state;
      assert.deepEqual(held.pending, ["q"]);
      assert.deepEqual(hit(held, "q", custom).state.cursor, {
        row: 0,
        col: 0,
      });
      assert.deepEqual(hit(held, "u", custom).state.cursor, {
        row: 3,
        col: 0,
      });
    });

    test("cancel drops held keys instead of closing the reader", () => {
      const custom = compileReader({ fileStart: ["qq"] });
      const held = hit(open(), "q", custom).state;
      const escaped = hit(held, "escape", custom);
      assert.deepEqual(escaped.effect, undefined);
      assert.deepEqual(escaped.state.pending, []);
      assert.equal(escaped.state.mode, "normal");
    });

    test("the interrupt key aborts in NORMAL and leaves a selection instead", () => {
      const keys = readConfig({}).keys.transcript;
      const interrupt = tokensOf("interrupt")[0];
      const interrupted = hit(open(), interrupt, keys);
      assert.deepEqual(interrupted.effect, { type: "interrupt" });
      assert.equal(interrupted.state.mode, "normal");

      const selected = hit(open(), tokensOf("select")[0], keys).state;
      const left = hit(selected, interrupt, keys);
      assert.deepEqual(left.effect, undefined);
      assert.equal(left.state.mode, "normal");
      assert.equal(left.state.anchor, null);
    });

    test("horizontal motions step by grapheme, not by code unit", () => {
      const state = createState(["e\u0301x", "👍x"], {
        height: 2,
        follow: false,
      });
      assert.deepEqual(runAll(state, "right").cursor, { row: 0, col: 2 });
      assert.deepEqual(runAll(state, "right", "left").cursor, {
        row: 0,
        col: 0,
      });
      assert.deepEqual(runAll(state, "lineEnd").cursor, { row: 0, col: 2 });
      assert.deepEqual(runAll(state, "down", "right").cursor, {
        row: 1,
        col: 2,
      });
    });

    test("a wheel that cannot scroll leaves the cursor alone", () => {
      const state = createState(["a", "b"], { height: 10, follow: false });
      assert.deepEqual(scrollBy(state, 1), state);
      assert.deepEqual(scrollBy(state, -1), state);
    });

    test("matchBracket does not move when the bracket under the cursor never closes", () => {
      const state = createState(["x ( y"], { height: 2, follow: false });
      assert.deepEqual(runAll(state, "right", "right", "matchBracket").cursor, {
        row: 0,
        col: 2,
      });
    });

    test("yankToEnd in a selection copies whole lines", () => {
      const selected = runAll(
        createState(["alpha beta"], { height: 2 }),
        "select",
        "right",
        "right",
      );
      const copied = runAll(selected, "yankToEnd");
      assert.deepEqual(copied.effect, { type: "copy", text: "alpha beta\n" });
      assert.equal(copied.state.mode, "normal");
    });

    test("searchWordForward survives a cancelled search prompt", () => {
      const buffer = ["cat concatenate cat"];
      const starred = runAll(
        createState(buffer, { height: 2, follow: false }),
        "searchWordForward",
      );
      const prompt = runAll(starred, "searchForward");
      assert.equal(
        prompt.searchWholeWord,
        true,
        "the flag is not touched until enter",
      );
      const cancelled = hit(prompt, "escape", keymap).state;
      assert.equal(cancelled.searchWholeWord, true);
      assert.deepEqual(runAll(cancelled, "searchNext").cursor, {
        row: 0,
        col: 0,
      });
    });

    test("digits repeat the next motion and are used up by it", () => {
      const keys = compileReader({ down: ["J"], right: ["R"] });
      const start = createState(numbered(30), { height: 30, follow: false });
      assert.equal(press(keys, start, "5", "J").cursor.row, 5);
      assert.equal(press(keys, start, "1", "0", "J").cursor.row, 10);
      assert.equal(
        press(keys, start, "5", "0", "J").cursor.row,
        29,
        "a count clamps at the end",
      );
      assert.equal(press(keys, start, "3", "R").cursor.col, 3);
      assert.equal(
        press(keys, start, "5", "J").count,
        null,
        "the count is used up",
      );
      assert.equal(
        press(keys, start, "J").cursor.row,
        1,
        "no count is one step",
      );
    });

    test("lineStart without a count is still the start of the row", () => {
      const state = runAll(open(2), "lineEnd");
      assert.deepEqual(press(keymap, state, "0").cursor, { row: 4, col: 0 });
      assert.equal(press(keymap, state, "0").count, null);
    });

    test("a count before a sequence goes to that line, and cancel drops a count", () => {
      const start = createState(numbered(10), { height: 10, follow: false });
      assert.equal(press(keymap, start, "5", "g", "g").cursor.row, 4);
      assert.equal(press(keymap, start, "3", "G").cursor.row, 2);
      const dropped = hit(press(keymap, start, "5"), "escape", keymap);
      assert.equal(
        dropped.effect,
        undefined,
        "Esc drops the count, not the reader",
      );
      assert.equal(dropped.state.count, null);
    });

    test("fileStart and fileEnd take a count for the line, line 1 included", () => {
      const start = createState(numbered(10), { height: 10, follow: false });
      const row = (action, count) => runAll(start, action, count).cursor.row;
      assert.equal(row("fileStart"), 0, "no count, the top of the buffer");
      assert.equal(row("fileEnd"), 9, "no count, the end of the buffer");
      assert.equal(row("fileStart", 3), 2);
      assert.equal(row("fileEnd", 3), 2);
      assert.equal(row("fileEnd", 1), 0, "a count of 1 is the first line");
      assert.equal(row("fileStart", 1), 0);
      assert.equal(
        row("fileEnd", 99),
        9,
        "a count past the end stops at the last line",
      );
      // A typed count reaches the action: `1` is a line, not "no count".
      const typed = (count, action) =>
        [...String(count), ...tokensOf(action)].reduce(
          (current, token) => hit(current, token, keymap).state,
          start,
        );
      assert.equal(typed(1, "fileEnd").cursor.row, 0);
      assert.equal(typed(5, "fileStart").cursor.row, 4);
    });

    test("a count scales half pages, scrolls and copies", () => {
      const keys = compileReader({
        halfPageDown: ["D"],
        scrollDown: ["R"],
        yankLine: ["Q"],
        yankToEnd: [],
      });
      const start = createState(numbered(40), { height: 10, follow: false });
      const halved = press(keys, start, "2", "D");
      assert.deepEqual([halved.cursor.row, halved.top], [10, 10]);
      assert.equal(press(keys, start, "3", "R").top, 3);
      const copied = hit(press(keys, start, "3"), "Q", keys);
      assert.deepEqual(copied.effect, {
        type: "copy",
        text: "row 0\nrow 1\nrow 2\n",
      });
    });

    test("scrollDown and scrollUp scroll one row at a time", () => {
      const keys = compileReader({ scrollDown: ["R"], scrollUp: ["U"] });
      const start = createState(numbered(10), { height: 4, follow: false });
      assert.equal(press(keys, start, "R").top, 1);
      assert.equal(press(keys, start, "R", "R", "U").top, 1);
      assert.equal(press(keys, start, "U").top, 0, "already at the top");
    });

    test("pageDown and pageUp move a page, keeping two rows in view", () => {
      const keys = compileReader({ pageDown: ["J"], pageUp: ["K"] });
      const start = createState(numbered(40), { height: 10, follow: false });
      const down = press(keys, start, "J");
      assert.deepEqual([down.cursor.row, down.top], [8, 8]);
      const up = press(keys, down, "K");
      assert.deepEqual([up.cursor.row, up.top], [0, 0]);
      assert.deepEqual(
        [press(keys, start, "2", "J").cursor.row],
        [16],
        "a count pages",
      );
    });

    test("topLine, centerLine and bottomLine put the cursor row at the top, middle and bottom", () => {
      const keys = compileReader({
        putBefore: [],
        topLine: ["P"],
        centerLine: ["C"],
        bottomLine: ["X"],
      });
      const start = runAll(
        createState(numbered(20), { height: 10, follow: false }),
        "fileEnd",
        9,
      );
      assert.equal(start.cursor.row, 8);
      assert.equal(press(keys, start, "P").top, 8);
      assert.equal(press(keys, start, "C").top, 3);
      assert.equal(press(keys, start, "X").top, 0, "a row near the top clamps");
      const later = runAll(start, "fileEnd");
      assert.equal(press(keys, later, "X").top, later.cursor.row - 9);
    });

    test("screenTop, screenMiddle and screenBottom keep scrolloff, a count stepping in", () => {
      const start = createState(numbered(40), {
        height: 10,
        scrolloff: 2,
        follow: false,
      });
      // Land on the last row of the window, step in one, then back up two: the
      // cursor sits mid-window with four rows above and below it.
      const low = runAll(start, "fileEnd", 26);
      const mid = runAll(runAll(low, "down", 3), "up", 2);
      assert.deepEqual(
        [mid.cursor.row, mid.top],
        [26, 21],
        "the fixture starts mid-window",
      );
      assert.deepEqual(
        [
          runAll(mid, "screenTop").cursor.row,
          runAll(mid, "screenMiddle").cursor.row,
          runAll(mid, "screenBottom").cursor.row,
        ],
        [23, 25, 28],
        "scrolloff keeps the cursor two rows clear of the window's edges",
      );
      assert.deepEqual(
        [
          runAll(mid, "screenTop", 4).cursor.row,
          runAll(mid, "screenBottom", 4).cursor.row,
          runAll(mid, "screenMiddle", 4).cursor.row,
        ],
        [24, 27, 25],
        "a count steps in from the edge, and M ignores it",
      );
      const top = runAll(mid, "fileStart");
      assert.equal(
        runAll(top, "screenTop").cursor.row,
        0,
        "nothing keeps the cursor from the buffer's first row",
      );
      const end = runAll(mid, "fileEnd");
      assert.equal(
        runAll(end, "screenBottom").cursor.row,
        end.cursor.row,
        "nothing keeps the cursor from the buffer's last row",
      );
    });

    test("the wheel scrolls without moving a visible cursor, and follows at the end", () => {
      const state = runAll(open(3), "fileStart", "down", "down");
      assert.deepEqual([state.cursor.row, state.top], [2, 0]);
      const scrolled = scrollBy(state, 1);
      assert.equal(scrolled.top, 1);
      assert.equal(
        scrolled.cursor.row,
        2,
        "the cursor is still visible: it stays",
      );
      assert.equal(scrolled.following, false);
      const end = scrollBy(scrolled, 10);
      assert.equal(end.cursor.row, 4);
      assert.equal(end.following, true);
      assert.equal(scrollBy(scrolled, -5).top, 0);
    });

    test("a following reader stays at the end when the buffer grows", () => {
      const following = setLines(
        open(),
        [...lines, "new tail"],
        lineMeta,
        userMessages,
      );
      assert.deepEqual(following.cursor, { row: 5, col: 0 });
      assert.equal(following.following, true);
      const scrolled = runAll(open(2), "fileStart");
      const kept = setLines(
        scrolled,
        [...lines, "new tail"],
        lineMeta,
        userMessages,
      );
      assert.deepEqual(kept.cursor, { row: 0, col: 0 });
      assert.equal(kept.following, false);
      assert.equal(setHeight(kept, 2).height, 2);
    });

    test("the slice marks the cursor row and reports the buffer size", () => {
      const slice = visibleSlice(runAll(open(2), "fileStart"));
      assert.equal(slice.top, 0);
      assert.equal(slice.total, 5);
      assert.deepEqual(
        slice.rows.map((row) => [row.row, row.cursorCol]),
        [
          [0, 0],
          [1, undefined],
        ],
      );
    });

    test("searchCount counts the matches and finds the cursor's own", () => {
      const buffer = ["one two one", "zzz"];
      assert.deepEqual(searchCount(buffer, { row: 0, col: 0 }, "o"), {
        index: 1,
        count: 3,
      });
      assert.deepEqual(
        searchCount(buffer, { row: 0, col: 8 }, "o"),
        { index: 3, count: 3 },
        "the last match of the buffer",
      );
      assert.deepEqual(
        searchCount(buffer, { row: 1, col: 0 }, "o"),
        { index: 0, count: 3 },
        "the cursor sits on no match",
      );
      assert.deepEqual(searchCount(buffer, { row: 0, col: 0 }, "z"), {
        index: 0,
        count: 3,
      });
      assert.deepEqual(
        searchCount(buffer, { row: 0, col: 0 }, "o", false, true, [], {
          start: { row: 0, col: 0 },
          end: { row: 0, col: 6 },
          linewise: false,
          block: false,
          toLineEnd: false,
        }),
        { index: 1, count: 2 },
        "a scoped search counts only the matches the selection holds",
      );
    });

    test("the query applies as it is typed, from where the search started", () => {
      const start = createState(["alpha beta", "gamma alpha"], {
        height: 2,
        follow: false,
      });
      const typed = type(runAll(start, "searchForward"), "a");
      assert.deepEqual(
        typed.cursor,
        { row: 0, col: 4 },
        "the first match after the start, not the one under it",
      );
      assert.equal(typed.searchQuery, "a", "matches light up while typing");
      const longer = hit(typed, "l", keymap).state;
      assert.deepEqual(
        longer.cursor,
        { row: 1, col: 6 },
        "the longer query is searched from the start again",
      );
      const back = hit(longer, "backspace", keymap).state;
      assert.deepEqual(back.cursor, { row: 0, col: 4 });
    });

    test("the prompt takes the prompt editor's editing keys", () => {
      const start = createState(["alpha beta", "beta alpha"], {
        height: 2,
        follow: false,
      });
      const opened = runAll(start, "searchForward");

      const typed = type(opened, "alpha");
      assert.equal(typed.prompt?.input, "alpha");
      assert.equal(
        typed.prompt?.cursor,
        5,
        "typing leaves the cursor at the end",
      );
      assert.deepEqual(
        typed.cursor,
        { row: 1, col: 5 },
        "the query is live: the next match after the start",
      );

      const home = press(keymap, typed, "ctrl+a");
      assert.equal(home.prompt?.cursor, 0);
      assert.deepEqual(
        home.cursor,
        typed.cursor,
        "moving in the prompt leaves the transcript cursor alone",
      );
      assert.equal(press(keymap, typed, "ctrl+e").prompt?.cursor, 5);
      assert.equal(press(keymap, typed, "ctrl+b").prompt?.cursor, 4);
      assert.equal(press(keymap, home, "ctrl+f").prompt?.cursor, 1);
      assert.equal(press(keymap, home, "end").prompt?.cursor, 5);
      assert.equal(press(keymap, typed, "home").prompt?.cursor, 0);

      const inserted = press(keymap, home, "x");
      assert.equal(inserted.prompt?.input, "xalpha");
      assert.equal(inserted.prompt?.cursor, 1);
      assert.equal(
        press(keymap, typed, "ctrl+a", "ctrl+e", "y").prompt?.input,
        "alphay",
      );
      assert.equal(
        press(keymap, type(opened, "alpha beta"), "ctrl+a", "alt+f").prompt
          ?.cursor,
        5,
        "alt+f stops at the end of a word",
      );
      assert.equal(
        press(keymap, type(opened, "alpha beta"), "alt+b").prompt?.cursor,
        6,
        "alt+b stops at the start of the word before",
      );
    });

    test("the prompt deletes like the prompt editor", () => {
      const start = createState(["alpha beta"], { height: 2, follow: false });
      const withText = (text) => type(runAll(start, "searchForward"), text);
      const edited = (text, ...list) => press(keymap, withText(text), ...list);

      assert.equal(edited("abc", "backspace").prompt?.input, "ab");
      assert.equal(
        edited("ab", "space").prompt?.input,
        "ab ",
        "the space key types a space",
      );
      assert.equal(
        edited("abc", "ctrl+a", "delete").prompt?.input,
        "bc",
        "delete takes the character under the cursor",
      );
      assert.equal(
        edited("abc", "ctrl+a", "ctrl+d").prompt?.input,
        "bc",
        "ctrl+d takes it too",
      );
      assert.equal(
        edited("alpha beta", "ctrl+w").prompt?.input,
        "alpha ",
        "ctrl+w takes the word before",
      );
      assert.equal(
        edited("alpha beta", "ctrl+a", "alt+d").prompt?.input,
        " beta",
        "alt+d takes the word after the cursor",
      );
      assert.equal(edited("alpha", "ctrl+u").prompt?.input, "");
      assert.equal(
        edited("alpha", "ctrl+a", "ctrl+k").prompt?.input,
        "",
        "ctrl+k takes everything from the cursor",
      );
      const yanked = edited("alpha beta", "ctrl+w", "ctrl+y");
      assert.equal(
        yanked.prompt?.input,
        "alpha beta",
        "ctrl+y puts the kill back",
      );
      assert.equal(yanked.prompt?.cursor, 10);
    });

    test("the prompt edits with Pi's editor keys", () => {
      const remapped = new KeybindingsManager(TUI_KEYBINDINGS, {
        "tui.editor.deleteWordBackward": "ctrl+backspace",
        "tui.editor.deleteCharBackward": "ctrl+x",
      });
      const keys = compileReader({}, {}, remapped);
      const pressed = (state, ...list) => press(keys, state, ...list);
      const start = createState(["alpha beta"], { height: 2, follow: false });
      const typed = type(runAll(start, "searchForward"), "alpha beta");
      assert.equal(
        pressed(typed, "ctrl+backspace").prompt?.input,
        "alpha ",
        "the remapped delete word",
      );
      assert.equal(
        pressed(typed, "ctrl+w").prompt?.input,
        "alpha beta",
        "the key it replaced deletes nothing",
      );
      assert.equal(pressed(typed, "ctrl+x").prompt?.input, "alpha bet");
      const emptied = pressed(typed, "ctrl+u");
      assert.equal(emptied.prompt?.input, "");
      assert.equal(
        emptied.mode,
        "search",
        "emptying the query keeps the prompt",
      );
      const aborted = pressed(emptied, "ctrl+x");
      assert.equal(aborted.prompt, null, "the remapped backspace aborts too");
      assert.equal(aborted.mode, "normal");
    });

    test("the preview steps to the next and previous match without touching the pattern", () => {
      const start = createState(["one two one", "zzz one"], {
        height: 3,
        follow: false,
      });
      const typed = type(runAll(start, "searchForward"), "one");
      assert.deepEqual(typed.cursor, { row: 0, col: 8 });
      const next = hit(typed, "ctrl+g", keymap).state;
      assert.equal(next.mode, "search", "the prompt stays open");
      assert.equal(next.prompt?.input, "one", "the pattern stays as typed");
      assert.deepEqual(next.cursor, { row: 1, col: 4 });
      assert.deepEqual(
        hit(next, "ctrl+g", keymap).state.cursor,
        { row: 0, col: 0 },
        "stepping past the last match wraps",
      );
      assert.deepEqual(
        hit(next, "ctrl+t", keymap).state.cursor,
        { row: 0, col: 8 },
        "the previous match",
      );
      assert.deepEqual(hit(typed, "ctrl+t", keymap).state.cursor, {
        row: 0,
        col: 0,
      });
    });

    test("the cursor on the last row only follows the tail at its start", () => {
      const start = createState(["aa", "bb"], { height: 2, follow: false });
      const end = runAll(start, "fileEnd");
      assert.equal(end.following, true);
      const column = runAll(end, "lineEnd");
      assert.deepEqual(column.cursor, { row: 1, col: 1 });
      assert.equal(
        column.following,
        false,
        "a cursor later on the row is not the tail",
      );
      assert.deepEqual(
        setLines(column, ["aa", "bb", "cc"], [], []).cursor,
        { row: 1, col: 1 },
        "and new output leaves it where it is",
      );
    });

    test("stepping the preview does nothing before a pattern is typed", () => {
      const opened = runAll(
        createState(["one"], { height: 2, follow: false }),
        "searchForward",
      );
      assert.deepEqual(hit(opened, "ctrl+g", keymap).state.cursor, {
        row: 0,
        col: 0,
      });
      assert.equal(hit(opened, "ctrl+t", keymap).state.mode, "search");
    });

    test("finishing the prompt keeps the match a step reached", () => {
      const start = createState(["one two one", "zzz one"], {
        height: 3,
        follow: false,
      });
      const peeked = hit(
        type(runAll(start, "searchForward"), "one"),
        "ctrl+g",
        keymap,
      );
      assert.deepEqual(peeked.cursor, { row: 1, col: 4 });
      const done = hit(peeked, "enter", keymap).state;
      assert.equal(done.mode, "normal");
      assert.deepEqual(done.cursor, { row: 1, col: 4 });
      assert.equal(done.searchQuery, "one");
    });

    test("finishing the prompt keeps the match the typing reached", () => {
      const start = createState(["alpha beta", "gamma alpha"], {
        height: 2,
        follow: false,
      });
      const typed = type(runAll(start, "searchForward"), "al");
      assert.deepEqual(typed.cursor, { row: 1, col: 6 });
      const done = enter(typed);
      assert.equal(done.mode, "normal");
      assert.deepEqual(done.cursor, { row: 1, col: 6 }, "not the next match");
      assert.equal(done.searchQuery, "al");
      assert.deepEqual(runAll(done, "searchNext").cursor, { row: 0, col: 0 });
    });

    test("cancelling puts the cursor and the search the prompt replaced back", () => {
      const starred = runAll(
        createState(["cat concatenate cat"], { height: 2, follow: false }),
        "searchWordForward",
      );
      const typed = type(runAll(starred, "searchForward"), "conc");
      assert.equal(typed.searchQuery, "conc");
      assert.deepEqual(typed.cursor, { row: 0, col: 4 });
      const cancelled = hit(typed, "escape", keymap).state;
      assert.equal(cancelled.mode, "normal");
      assert.equal(cancelled.prompt, null, "the query is gone");
      assert.deepEqual(cancelled.cursor, starred.cursor);
      assert.equal(cancelled.searchQuery, "cat");
      assert.equal(cancelled.searchWholeWord, true);
      assert.equal(cancelled.prompt, null);
      assert.deepEqual(runAll(cancelled, "searchNext").cursor, {
        row: 0,
        col: 0,
      });
    });

    test("backspace on an empty prompt cancels it the way vim does", () => {
      const starred = runAll(
        createState(["cat concatenate cat"], { height: 2, follow: false }),
        "searchWordForward",
      );
      const opened = runAll(starred, "searchForward");
      assert.equal(opened.prompt?.input, "");
      const cancelled = hit(opened, "backspace", keymap).state;
      assert.equal(cancelled.mode, "normal");
      assert.equal(cancelled.prompt, null);
      assert.deepEqual(cancelled.cursor, starred.cursor);
      assert.equal(cancelled.searchQuery, "cat");
      const erased = hit(type(opened, "x"), "backspace", keymap).state;
      const aborted = hit(erased, "backspace", keymap).state;
      assert.equal(erased.prompt?.input, "", "one backspace only erases");
      assert.equal(aborted.prompt, null);
      assert.equal(aborted.mode, "normal");
      assert.deepEqual(aborted.cursor, starred.cursor);
    });

    test("a query that matches nothing moves nothing and reports when finished", () => {
      const typed = type(
        runAll(
          createState(["alpha beta"], { height: 2, follow: false }),
          "searchForward",
        ),
        "zz",
      );
      assert.deepEqual(typed.cursor, { row: 0, col: 0 });
      assert.equal(typed.searchQuery, "zz");
      assert.equal(typed.mode, "search", "typing says nothing");
      const entered = hit(typed, "enter", keymap);
      assert.deepEqual(entered.effect, {
        type: "notice",
        text: "Pattern not found: zz",
      });
      assert.equal(entered.state.mode, "normal");
      assert.deepEqual(entered.state.cursor, { row: 0, col: 0 });
    });

    test("a backward search moves as it is typed, and finishing an empty pattern repeats the last search", () => {
      const start = {
        ...createState(["alpha beta", "gamma alpha"], {
          height: 2,
          follow: false,
        }),
        cursor: { row: 1, col: 11 },
      };
      const typed = type(runAll(start, "searchBackward"), "a");
      assert.deepEqual(typed.cursor, { row: 1, col: 10 });
      const erased = hit(typed, "backspace", keymap).state;
      assert.equal(erased.searchQuery, null);
      assert.deepEqual(erased.cursor, { row: 1, col: 11 });

      const found = enter(
        type(
          runAll(
            createState(["alpha beta"], { height: 2, follow: false }),
            "searchForward",
          ),
          "beta",
        ),
      );
      const prompt = runAll(
        { ...found, cursor: { row: 0, col: 11 } },
        "searchBackward",
      );
      const repeated = hit(prompt, "enter", keymap).state;
      assert.equal(repeated.searchQuery, "beta");
      assert.deepEqual(repeated.cursor, { row: 0, col: 6 });
    });

    test("a live search extends a visual selection, and cancelling takes it back", () => {
      const selected = runAll(
        createState(["one two one"], { height: 3 }),
        "select",
        "right",
      );
      const typed = type(runAll(selected, "searchForward"), "o");
      assert.equal(typed.mode, "search");
      assert.deepEqual(typed.cursor, { row: 0, col: 6 });
      const cancelled = hit(typed, "escape", keymap).state;
      assert.equal(cancelled.mode, "visual");
      assert.deepEqual(cancelled.cursor, { row: 0, col: 1 });
      assert.deepEqual(act(cancelled, "yank").effect, {
        type: "copy",
        text: "on",
      });
    });

    test("searchNext and searchPrev repeat the search and wrap around", () => {
      const buffer = ["alpha beta", "gamma alpha"];
      const start = createState(buffer, { height: 2 });
      const found = enter(find(start, "alpha"));
      assert.deepEqual(
        found.cursor,
        { row: 1, col: 6 },
        "the next match, not the one under the cursor",
      );
      assert.deepEqual(
        runAll(found, "searchNext").cursor,
        { row: 0, col: 0 },
        "wraps to the top",
      );
      assert.deepEqual(runAll(found, "searchNext", "searchNext").cursor, {
        row: 1,
        col: 6,
      });
      assert.deepEqual(
        runAll(found, "searchPrev").cursor,
        { row: 0, col: 0 },
        "searchPrev goes the other way",
      );
      assert.deepEqual(runAll(found, "searchPrev", "searchPrev").cursor, {
        row: 1,
        col: 6,
      });
    });

    test("searchWordForward searches the word under the cursor, whole words only, without moving first", () => {
      const buffer = ["cat concatenate cat"];
      const start = createState(buffer, { height: 2, follow: false });
      const found = runAll(start, "searchWordForward");
      assert.equal(found.searchQuery, "cat");
      assert.equal(found.searchWholeWord, true);
      assert.deepEqual(visibleSlice(found).rows[0].matches, [
        { start: 0, end: 3 },
        { start: 16, end: 19 },
      ]);
      assert.deepEqual(
        found.cursor,
        { row: 0, col: 16 },
        "skips the longer word and the match under the cursor",
      );
      assert.deepEqual(runAll(found, "searchNext").cursor, { row: 0, col: 0 });
      assert.deepEqual(runAll(found, "searchWordBackward").cursor, {
        row: 0,
        col: 0,
      });
    });

    test("searchWordForward from mid-word searches the whole word, not its tail", () => {
      const start = createState(["grape grape"], {
        height: 2,
        follow: false,
      });
      const midWord = { ...start, cursor: { row: 0, col: 2 } };
      const found = runAll(midWord, "searchWordForward");
      assert.equal(found.searchQuery, "grape");
      assert.deepEqual(visibleSlice(found).rows[0].matches, [
        { start: 0, end: 5 },
        { start: 6, end: 11 },
      ]);
      assert.deepEqual(found.cursor, { row: 0, col: 6 });
    });

    test("clearSearch paints no matches but keeps the pattern", () => {
      const buffer = ["cat concatenate cat"];
      const starred = runAll(
        createState(buffer, { height: 2, follow: false }),
        "searchWordForward",
      );
      assert.equal(visibleSlice(starred).rows[0].matches.length, 2);
      const cleared = runAll(starred, "clearSearch");
      assert.deepEqual(
        visibleSlice(cleared).rows[0].matches,
        [],
        "nothing is painted",
      );
      assert.equal(cleared.searchQuery, "cat", "the pattern stays for n");
      assert.deepEqual(cleared.cursor, starred.cursor, "and the cursor stays");
      const next = runAll(cleared, "searchNext");
      assert.deepEqual(next.cursor, { row: 0, col: 0 });
      assert.equal(
        visibleSlice(next).rows[0].matches.length,
        2,
        "searching again lights the matches up",
      );
    });

    test("cancelling after clearing leaves the highlights off, and keeps the pattern", () => {
      const starred = runAll(
        createState(["cat cat"], { height: 2, follow: false }),
        "searchWordForward",
      );
      const cleared = runAll(starred, "clearSearch");
      const typed = type(runAll(cleared, "searchForward"), "cat");
      assert.equal(
        visibleSlice(typed).rows[0].matches.length,
        2,
        "typing lights them up again",
      );
      const cancelled = hit(typed, "escape", keymap).state;
      assert.deepEqual(visibleSlice(cancelled).rows[0].matches, []);
      assert.equal(cancelled.searchQuery, "cat");
    });

    test("searchWordForward in visual mode searches the selected text literally", () => {
      const buffer = ["foo bar foo"];
      const selected = runAll(
        createState(buffer, { height: 2 }),
        "right",
        "right",
        "right",
        "right",
        "select",
        "right",
        "right",
      );
      const found = runAll(selected, "searchWordForward");
      assert.equal(found.searchQuery, "bar");
      assert.equal(found.searchWholeWord, false);
      assert.equal(found.mode, "normal");
      assert.equal(found.anchor, null);
      assert.deepEqual(found.cursor, { row: 0, col: 4 });
    });

    test("searchWordForward in visual mode falls back to the word under the cursor for a multi-row selection", () => {
      const selected = runAll(
        createState(["alpha beta", "gamma"], { height: 2, follow: false }),
        "select",
        "down",
      );
      const found = runAll(selected, "searchWordForward");
      assert.equal(found.searchQuery, "gamma");
      assert.equal(found.searchWholeWord, true);
    });

    test("searchPartialWordForward searches the word under the cursor, partial matches allowed", () => {
      const buffer = ["cat concatenate cat"];
      const start = createState(buffer, { height: 2, follow: false });
      const found = runAll(start, "searchPartialWordForward");
      assert.equal(found.searchQuery, "cat");
      assert.equal(found.searchWholeWord, false);
      assert.deepEqual(visibleSlice(found).rows[0].matches, [
        { start: 0, end: 3 },
        { start: 7, end: 10 },
        { start: 16, end: 19 },
      ]);
      assert.deepEqual(
        found.cursor,
        { row: 0, col: 7 },
        "lands on the match inside the longer word",
      );
      assert.deepEqual(
        runAll(found, "searchPrev").cursor,
        { row: 0, col: 0 },
        "searchPrev keeps matching partial words",
      );
    });

    test("searchPartialWordBackward wraps to the last partial match", () => {
      const found = runAll(
        createState(["cat concatenate cat"], { height: 2, follow: false }),
        "searchPartialWordBackward",
      );
      assert.equal(found.searchQuery, "cat");
      assert.equal(found.searchWholeWord, false);
      assert.deepEqual(found.cursor, { row: 0, col: 16 });
      assert.deepEqual(
        runAll(found, "searchNext").cursor,
        { row: 0, col: 7 },
        "searchNext keeps matching partial words",
      );
    });

    test("the partial word searches run from their keys in NORMAL and Visual mode", () => {
      const forward = tokensOf("searchPartialWordForward");
      const backward = tokensOf("searchPartialWordBackward");
      const start = createState(["cat concatenate"], {
        height: 2,
        follow: false,
      });
      const found = press(keymap, start, ...forward);
      assert.equal(found.searchQuery, "cat");
      assert.equal(found.searchWholeWord, false);
      assert.deepEqual(found.cursor, { row: 0, col: 7 });
      const back = press(keymap, start, ...backward);
      assert.equal(back.searchQuery, "cat");
      assert.equal(back.searchWholeWord, false);
      assert.deepEqual(back.cursor, { row: 0, col: 7 });
      const selected = runAll(start, "select", "right", "right");
      const visual = press(keymap, selected, ...forward);
      assert.equal(visual.searchQuery, "cat");
      assert.equal(visual.searchWholeWord, false);
      assert.equal(visual.mode, "normal");
      assert.deepEqual(visual.cursor, { row: 0, col: 7 });
    });

    test("a typed search is literal again after searchWordForward", () => {
      const state = runAll(
        createState(["cat concatenate cat"], { height: 2 }),
        "searchWordForward",
      );
      const typed = enter(find(state, "con"));
      assert.equal(typed.searchWholeWord, false);
      assert.equal(typed.searchQuery, "con");
      assert.deepEqual(
        typed.cursor,
        { row: 0, col: 4 },
        "matches inside a longer word",
      );
    });

    test("searchForwardWithinSelection and searchBackwardWithinSelection stay inside the selection", () => {
      const buffer = ["one two one", "one two one"];
      const selected = runAll(
        createState(buffer, { height: 2, follow: false }),
        "down",
        "lineStart",
        "right",
        "right",
        "right",
        "select",
        "lineEnd",
      );
      const found = enter(
        type(runAll(selected, "searchForwardWithinSelection"), "one"),
      );
      assert.equal(found.mode, "normal", "the selection is left");
      assert.deepEqual(
        visibleSlice(found).rows.map((row) => row.matches),
        [[], [{ start: 8, end: 11 }]],
        "only the match inside the selection is painted",
      );
      assert.deepEqual(
        runAll(found, "searchNext").cursor,
        { row: 1, col: 8 },
        "searchNext wraps inside the selection",
      );
      assert.deepEqual(runAll(found, "searchPrev").cursor, { row: 1, col: 8 });

      const rows = runAll(
        createState(buffer, { height: 2, follow: false }),
        "selectLine",
        "down",
      );
      const forward = enter(
        type(runAll(rows, "searchForwardWithinSelection"), "one"),
      );
      assert.deepEqual(forward.cursor, { row: 1, col: 8 });
      const back = enter(
        type(runAll(rows, "searchBackwardWithinSelection"), "one"),
      );
      assert.equal(back.searchForward, false);
      assert.deepEqual(
        back.cursor,
        { row: 0, col: 8 },
        "the nearest match before the cursor, wrapping up a row",
      );

      const bare = createState(buffer, { height: 2, follow: false });
      for (const action of [
        "searchForwardWithinSelection",
        "searchBackwardWithinSelection",
      ]) {
        const result = runAll(bare, action);
        assert.equal(result.state.mode, "normal", `${action} opens no prompt`);
        assert.deepEqual(result.effect, undefined, action);
      }
    });

    test("a scoped match must lie inside the selection's columns", () => {
      const block = runAll(
        createState(["abcabc", "abcabc"], { height: 2, follow: false }),
        "selectBlock",
        "right",
        "down",
      );
      const found = enter(
        type(runAll(block, "searchForwardWithinSelection"), "ab"),
      );
      assert.deepEqual(
        visibleSlice(found).rows.map((row) => row.matches),
        [[{ start: 0, end: 2 }], [{ start: 0, end: 2 }]],
        "the block's columns of every row, and no match starting past them",
      );
      const overrun = type(
        runAll(block, "searchForwardWithinSelection"),
        "abc",
      );
      assert.deepEqual(hit(overrun, "enter", keymap).effect, {
        type: "notice",
        text: "Pattern not found: abc",
      });
    });

    test("a plain search drops the scope; cancelling puts it back", () => {
      const selected = runAll(
        createState(["one two one", "one two one"], {
          height: 2,
          follow: false,
        }),
        "down",
        "lineStart",
        "right",
        "right",
        "right",
        "select",
        "lineEnd",
      );
      const scoped = enter(
        type(runAll(selected, "searchForwardWithinSelection"), "one"),
      );
      const prompt = runAll(scoped, "searchForward");
      assert.equal(
        prompt.searchScope,
        null,
        "a plain search looks at the whole buffer",
      );
      const cancelled = hit(prompt, "escape", keymap).state;
      assert.deepEqual(
        visibleSlice(cancelled).rows.map((row) => row.matches),
        [[], [{ start: 8, end: 11 }]],
        "cancelling puts the scoped highlights back",
      );
      const plain = enter(type(prompt, "one"));
      assert.equal(plain.searchScope, null);
      assert.deepEqual(
        plain.cursor,
        { row: 0, col: 0 },
        "the match outside the old selection is found again",
      );
    });

    test("the search prompt inside a selection returns to it", () => {
      const selected = runAll(
        createState(["one two", "three"], { height: 2 }),
        "select",
        "right",
      );
      const typed = runAll(selected, "searchForward");
      assert.equal(typed.mode, "search");
      const back = hit(typed, "escape", keymap).state;
      assert.equal(back.mode, "visual");
      assert.deepEqual(back.anchor, { row: 1, col: 0 });
    });

    test("an uppercase query is case-sensitive", () => {
      const state = enter(find(runAll(open(5), "fileStart"), "HELLO", false));
      assert.equal(state.searchQuery, "HELLO");
      assert.deepEqual(state.cursor, { row: 0, col: 0 });
      assert.deepEqual(runAll(state, "searchNext").cursor, { row: 0, col: 0 });
    });

    test("smartcase off finds a differently cased query, wrapping around", () => {
      const loose = enter(find({ ...open(), smartcase: false }, "HELLO"));
      assert.equal(loose.searchQuery, "HELLO");
      assert.deepEqual(loose.cursor, { row: 0, col: 0 }, "hello is found");
      const exact = enter(find(open(), "HELLO"));
      assert.deepEqual(
        exact.cursor,
        { row: 4, col: 0 },
        "smartcase leaves HELLO exact, so nothing matches",
      );
    });

    test("select extends a characterwise selection and yank copies it", () => {
      const state = runAll(
        createState(["alpha beta"], { height: 2 }),
        "select",
        "right",
        "right",
      );
      assert.equal(state.mode, "visual");
      const copied = runAll(state, "yank");
      assert.deepEqual(copied.effect, { type: "copy", text: "alp" });
      assert.equal(copied.state.mode, "normal");
      assert.equal(copied.state.anchor, null);
      assert.deepEqual(copied.state.cursor, { row: 0, col: 0 });
    });

    test("select takes the text objects the operator does", () => {
      const start = createState(["foo bar baz"], { height: 2, follow: false });
      const at = (cursor, ...tokens) =>
        press(keymap, { ...start, cursor }, ...tokens);
      const word = at({ row: 0, col: 5 }, "v", "i", "w");
      assert.equal(word.mode, "visual");
      assert.deepEqual(word.anchor, { row: 0, col: 4 });
      assert.deepEqual(word.cursor, { row: 0, col: 6 });
      assert.deepEqual(act(word, "yank").effect, {
        type: "copy",
        text: "bar",
      });
      assert.deepEqual(
        act(at({ row: 0, col: 5 }, "v", "a", "w"), "yank").effect,
        {
          type: "copy",
          text: "bar ",
        },
      );
      assert.deepEqual(
        act(at({ row: 0, col: 5 }, "v", "a", "w", "y"), "yank").effect,
        undefined,
        "the object already left the selection with y",
      );
    });

    test("a linewise object makes the selection whole lines", () => {
      const selected = press(
        keymap,
        runAll(
          createState(["a b", "c d", "", "e f"], { height: 4, follow: false }),
          "select",
        ),
        "i",
        "p",
      );
      assert.equal(selected.mode, "visual-line");
      assert.deepEqual(act(selected, "yank").effect, {
        type: "copy",
        text: "a b\nc d\n",
      });
    });

    test("a sentence object selects charwise from a linewise selection", () => {
      const selected = press(
        keymap,
        runAll(
          createState(["One.  Two."], { height: 2, follow: false }),
          "selectLine",
        ),
        ...objectTokens.aroundSentence,
      );
      assert.equal(
        selected.mode,
        "visual",
        "a text object in Visual mode is charwise",
      );
      assert.deepEqual(act(selected, "yank").effect, {
        type: "copy",
        text: "One.  ",
      });
    });

    test("a charwise object wins over a linewise selection", () => {
      const selected = press(
        keymap,
        runAll(
          createState(["foo bar baz"], { height: 2, follow: false }),
          "selectLine",
        ),
        "i",
        "w",
      );
      assert.equal(selected.mode, "visual", "as vim's Viw does");
      assert.deepEqual(act(selected, "yank").effect, {
        type: "copy",
        text: "foo",
      });
    });

    test("a count takes that many objects", () => {
      const selected = press(
        keymap,
        runAll(
          createState(["foo bar baz"], { height: 2, follow: false }),
          "select",
        ),
        "2",
        "i",
        "w",
      );
      assert.deepEqual(act(selected, "yank").effect, {
        type: "copy",
        text: "foo ",
      });
    });

    test("a key that names no object leaves the selection as it was", () => {
      const selected = press(
        keymap,
        {
          ...createState(["foo bar baz"], { height: 2, follow: false }),
          cursor: { row: 0, col: 5 },
        },
        "v",
        "i",
        "z",
      );
      assert.equal(selected.mode, "visual");
      assert.deepEqual(selected.anchor, { row: 0, col: 5 });
      assert.deepEqual(selected.cursor, { row: 0, col: 5 });
    });

    test("a tag block selects its inside, and a count steps outward", () => {
      const start = createState(["<div><p>hi</p></div>"], {
        height: 2,
        follow: false,
      });
      const object = (cursor, ...tokens) =>
        press(keymap, runAll({ ...start, cursor }, "select"), ...tokens);
      const inner = object({ row: 0, col: 9 }, "i", "t");
      assert.equal(inner.mode, "visual");
      assert.deepEqual(act(inner, "yank").effect, {
        type: "copy",
        text: "hi",
      });
      assert.deepEqual(
        act(object({ row: 0, col: 9 }, "a", "t"), "yank").effect,
        { type: "copy", text: "<p>hi</p>" },
      );
      assert.deepEqual(
        act(object({ row: 0, col: 9 }, "2", "a", "t"), "yank").effect,
        { type: "copy", text: "<div><p>hi</p></div>" },
      );
    });

    test("selectLine copies whole rows", () => {
      const state = runAll(
        createState(["one", "two", "three"], { height: 3, follow: false }),
        "selectLine",
        "down",
      );
      const copied = runAll(state, "yank");
      assert.deepEqual(copied.effect, { type: "copy", text: "one\ntwo\n" });
      assert.deepEqual(copied.state.cursor, { row: 0, col: 0 });
    });

    test("yankToEnd copies to the end of the row and yankLine the whole row", () => {
      const state = runAll(
        createState(["alpha beta"], { height: 2 }),
        "right",
        "right",
      );
      assert.deepEqual(act(state, "yankToEnd").effect, {
        type: "copy",
        text: "pha beta",
      });
      assert.deepEqual(act(state, "yankLine").effect, {
        type: "copy",
        text: "alpha beta\n",
      });
    });

    test("swapEnds swaps the two ends of the selection", () => {
      const state = runAll(
        createState(["alpha beta"], { height: 2 }),
        "select",
        "right",
        "right",
      );
      const swapped = runAll(state, "swapEnds");
      assert.deepEqual(swapped.cursor, { row: 0, col: 0 });
      assert.deepEqual(swapped.anchor, { row: 0, col: 2 });
      assert.deepEqual(act(swapped, "yank").effect, {
        type: "copy",
        text: "alp",
      });
    });

    test("swapSides crosses a block to its other side, on the cursor's row", () => {
      const state = runAll(
        createState(["ab", "ghijkl"], { height: 2, follow: false }),
        "selectBlock",
        "down",
        "right",
        "right",
      );
      const crossed = runAll(state, "swapSides");
      assert.deepEqual(crossed.cursor, { row: 1, col: 0 });
      assert.deepEqual(
        crossed.anchor,
        { row: 0, col: 1 },
        "the anchor keeps its row and its column clips to the shorter row",
      );
      assert.deepEqual(act(crossed, "yank").effect, {
        type: "copy",
        text: "ab\ngh",
      });
    });

    test("swapSides swaps the ends outside a block, as swapEnds does", () => {
      const state = runAll(
        createState(["alpha beta"], { height: 2, follow: false }),
        "select",
        "right",
        "right",
      );
      const swapped = runAll(state, "swapSides");
      assert.deepEqual(swapped.cursor, { row: 0, col: 0 });
      assert.deepEqual(swapped.anchor, { row: 0, col: 2 });
    });

    test("swapEnds drops the blockwise $ widening of a block", () => {
      const state = runAll(
        createState(["abcdefghij", "klmn"], { height: 2, follow: false }),
        "right",
        "right",
        "selectBlock",
        "down",
        "lineEnd",
      );
      assert.deepEqual(act(state, "yank").effect, {
        type: "copy",
        text: "cdefghij\nmn",
      });
      const swapped = runAll(state, "swapEnds");
      assert.deepEqual(
        act(swapped, "yank").effect,
        { type: "copy", text: "cd\nmn" },
        "the right edge is the far corner's column again, as vim's curswant",
      );
    });

    test("reselect puts back the area the last selection covered", () => {
      const state = runAll(
        createState(["alpha beta"], { height: 2, follow: false }),
        "select",
        "right",
        "right",
      );
      const yanked = runAll(state, "yank");
      assert.equal(yanked.state.mode, "normal");
      const back = press(keymap, yanked.state, "g", "v");
      assert.equal(back.mode, "visual");
      assert.deepEqual(back.anchor, { row: 0, col: 0 });
      assert.deepEqual(
        back.cursor,
        { row: 0, col: 2 },
        "the cursor comes back to the end it was left on, not where yank put it",
      );
      assert.deepEqual(act(back, "yank").effect, {
        type: "copy",
        text: "alp",
      });
    });

    test("reselect puts the selection back in the mode it had", () => {
      const state = runAll(
        createState(["one", "two", "three"], { height: 3, follow: false }),
        "selectLine",
        "down",
      );
      const left = press(keymap, state, "escape");
      assert.equal(left.mode, "normal");
      const back = press(keymap, left, "g", "v");
      assert.equal(back.mode, "visual-line");
      assert.deepEqual(act(back, "yank").effect, {
        type: "copy",
        text: "one\ntwo\n",
      });
    });

    test("reselect with no earlier selection starts one at the cursor", () => {
      const state = runAll(
        createState(["alpha beta"], { height: 2, follow: false }),
        "right",
        "reselect",
      );
      assert.equal(state.mode, "visual");
      assert.deepEqual(state.anchor, { row: 0, col: 1 });
      assert.deepEqual(state.cursor, { row: 0, col: 1 });
    });

    test("selectBlock selects a rectangle and yank copies each row's slice", () => {
      const buffer = ["abcdef", "ghijkl", "mnopqr"];
      const state = runAll(
        createState(buffer, { height: 3, follow: false }),
        "selectBlock",
        "down",
        "right",
        "right",
      );
      assert.equal(state.mode, "visual-block");
      assert.deepEqual(
        visibleSlice(state).rows.map((row) => row.selection),
        [{ start: 0, end: 3 }, { start: 0, end: 3 }, undefined],
        "only the rows between the two ends are selected",
      );
      const copied = runAll(state, "yank");
      assert.deepEqual(copied.effect, { type: "copy", text: "abc\nghi" });
      assert.deepEqual(copied.state.cursor, { row: 0, col: 0 });
    });

    test("fileEnd and fileStart keep a block's column", () => {
      const buffer = ["abcdef", "ghijkl", "mnopqr"];
      const bottom = runAll(
        createState(buffer, { height: 3, follow: false }),
        "right",
        "right",
        "selectBlock",
        "fileEnd",
      );
      assert.equal(bottom.mode, "visual-block");
      assert.deepEqual(bottom.cursor, { row: 2, col: 2 });
      assert.deepEqual(
        act(bottom, "yank").effect,
        { type: "copy", text: "c\ni\no" },
        "the rectangle keeps the column it started in",
      );

      const top = runAll(
        createState(buffer, { height: 3, follow: false }),
        "fileEnd",
        "right",
        "right",
        "selectBlock",
        "fileStart",
      );
      assert.deepEqual(top.cursor, { row: 0, col: 2 });
      assert.deepEqual(act(top, "yank").effect, {
        type: "copy",
        text: "c\ni\no",
      });
    });

    test("selectBlock clips each row to its own length", () => {
      const state = runAll(
        createState(["abcdef", "ghi", "jklmno"], { height: 3, follow: false }),
        "right",
        "selectBlock",
        "down",
        "down",
        "right",
        "right",
        "right",
      );
      assert.deepEqual(
        visibleSlice(state).rows.map((row) => row.selection),
        [
          { start: 1, end: 5 },
          { start: 1, end: 3 },
          { start: 1, end: 5 },
        ],
        "the short row keeps its own length",
      );
      assert.deepEqual(act(state, "yank").effect, {
        type: "copy",
        text: "bcde\nhi\nklmn",
      });
    });

    test("the slice carries the selected columns of every row", () => {
      const state = runAll(
        createState(["abc", "def"], { height: 3, follow: false }),
        "select",
        "down",
        "right",
      );
      assert.deepEqual(
        visibleSlice(state).rows.map((row) => row.selection),
        [
          { start: 0, end: 3 },
          { start: 0, end: 2 },
        ],
      );
    });

    test("the block object takes the chat block under the cursor, its around form the blank rows that follow it", () => {
      const buffer = ["first", "", "second", ""];
      const state = createState(buffer, {
        height: 4,
        follow: false,
        lineMeta: [0, 0, 1, 1],
        userMessages: [true, false],
      });
      const object = (row, around, count = 1) =>
        blockObject({ ...state, cursor: { row, col: 0 } }, around, count);
      assert.deepEqual(object(0, false), {
        start: { row: 0, col: 0 },
        end: { row: 0, col: 4 },
        linewise: true,
      });
      assert.deepEqual(
        object(0, true),
        { start: { row: 0, col: 0 }, end: { row: 1, col: 0 }, linewise: true },
        "the around form keeps the blank row that separates the block from the next one",
      );
      assert.deepEqual(
        object(1, false),
        { start: { row: 0, col: 0 }, end: { row: 0, col: 4 }, linewise: true },
        "a separator row takes the block before it",
      );
    });

    test("the around block takes the blank rows before a block that ends the buffer", () => {
      const state = createState(["", "last"], {
        height: 2,
        follow: false,
        lineMeta: [0, 1],
        userMessages: [true, false],
      });
      assert.deepEqual(
        blockObject({ ...state, cursor: { row: 1, col: 0 } }, true),
        {
          start: { row: 0, col: 0 },
          end: { row: 1, col: 3 },
          linewise: true,
        },
      );
    });

    test("a block count steps out from a thinking block to its whole message", () => {
      const thinking = { name: "thinking" };
      const answer = { name: "answer" };
      const state = createState(["thinking one", "thinking two", "answer"], {
        height: 3,
        follow: false,
        lineMeta: [0, 0, 0],
        lineParts: [thinking, thinking, answer],
      });
      const object = (count) =>
        blockObject({ ...state, cursor: { row: 0 } }, false, count);
      assert.deepEqual(object(1), {
        start: { row: 0, col: 0 },
        end: { row: 1, col: 11 },
        linewise: true,
      });
      assert.deepEqual(object(2), {
        start: { row: 0, col: 0 },
        end: { row: 2, col: 5 },
        linewise: true,
      });
      assert.equal(object(3), null, "the message is the outermost block");
    });

    test("the block object drops the operator on a block that holds nothing", () => {
      const state = createState([""], { height: 1, follow: false });
      const result = pressAll(
        keymap,
        state,
        ...tokensOf("yank"),
        ...objectTokens.innerBlock,
      );
      assert.equal(result.effect, undefined);
      assert.equal(result.state.operator, null);
    });

    test("openUri opens the URI or file path under the cursor, and says when there is none", () => {
      const state = createState(["see https://example.com/x now"], {
        height: 2,
      });
      const onUrl = runAll(state, "right", "right", "right", "right");
      assert.deepEqual(act(onUrl, "openUri").effect, {
        type: "open-uri",
        uri: "https://example.com/x",
      });
      const onPath = runAll(
        createState(["at src/core.ts:42 now"], { height: 2 }),
        "right",
        "right",
        "right",
      );
      assert.deepEqual(act(onPath, "openUri").effect, {
        type: "open-uri",
        uri: "src/core.ts",
      });
      assert.deepEqual(act(act(state, "lineStart"), "openUri").effect, {
        type: "notice",
        text: "No URI under cursor",
      });
    });

    test("openFile opens the file under the cursor at its line", () => {
      const state = runAll(
        createState(["at src/core.ts:42 here"], { height: 2 }),
        "right",
        "right",
        "right",
      );
      assert.deepEqual(act(state, "openFile").effect, {
        type: "open-file",
        path: "src/core.ts",
        line: 42,
      });
      assert.deepEqual(act(act(state, "lineStart"), "openFile").effect, {
        type: "notice",
        text: "No file under cursor",
      });
    });

    test("openFile opens a range at its first line, and openUri drops the position", () => {
      const state = runAll(
        createState(["at src/core.ts:100-139 here"], { height: 2 }),
        "right",
        "right",
        "right",
      );
      assert.deepEqual(act(state, "openFile").effect, {
        type: "open-file",
        path: "src/core.ts",
        line: 100,
      });
      assert.deepEqual(act(state, "openUri").effect, {
        type: "open-uri",
        uri: "src/core.ts",
      });
    });

    test("openUri opens the target a link carries, in place of the label it shows", () => {
      const state = createState(["docs now"], { height: 2, follow: false });
      const styled = [`${hyperlink("https://example.com/x", "docs")} now`];
      assert.deepEqual(act(state, "openUri", undefined, styled).effect, {
        type: "open-uri",
        uri: "https://example.com/x",
      });
      assert.deepEqual(
        act(state, "openUri").effect,
        { type: "notice", text: "No URI under cursor" },
        "without the chat's own rendering, the label is all there is",
      );
    });

    test("a link whose target is no URI or path is left alone", () => {
      const state = createState(["intro now"], { height: 2, follow: false });
      const styled = [`${hyperlink("#intro", "intro")} now`];
      assert.deepEqual(act(state, "openUri", undefined, styled).effect, {
        type: "notice",
        text: "No URI under cursor",
      });
    });

    test("openUri opens the selection itself as the URI or path", () => {
      const state = runAll(
        createState(["https://example.com/x"], { height: 2 }),
        "selectLine",
      );
      const result = runAll(state, "openUri");
      assert.deepEqual(result.effect, {
        type: "open-uri",
        uri: "https://example.com/x",
      });
      assert.equal(result.state.mode, "normal", "the selection is consumed");

      const path = runAll(
        createState(["src/core.ts:42"], { height: 2 }),
        "selectLine",
      );
      assert.deepEqual(act(path, "openUri").effect, {
        type: "open-uri",
        uri: "src/core.ts",
      });
    });

    test("openUri and openFile take the whole selection, and keep it when it is no target", () => {
      const state = runAll(
        createState(["see https://example.com/x now"], { height: 2 }),
        "selectLine",
      );
      const uri = runAll(state, "openUri");
      assert.deepEqual(uri.effect, {
        type: "notice",
        text: "No URI in selection",
      });
      assert.equal(uri.state.mode, "visual-line", "the selection stays");
      assert.deepEqual(act(state, "openFile").effect, {
        type: "notice",
        text: "No file in selection",
      });
    });

    test("openFile opens the selection itself as a path and line", () => {
      const state = runAll(
        createState(["src/core.ts:42"], { height: 2 }),
        "selectLine",
      );
      const result = runAll(state, "openFile");
      assert.deepEqual(result.effect, {
        type: "open-file",
        path: "src/core.ts",
        line: 42,
      });
      assert.equal(result.state.mode, "normal", "the selection is consumed");
    });

    test("openFold, toggleFold and closeFold ask for open, toggle and close, outside a selection", () => {
      const state = open();
      assert.deepEqual(act(state, "toggleFold").effect, {
        type: "fold",
        mode: "toggle",
      });
      assert.deepEqual(act(state, "openFold").effect, {
        type: "fold",
        mode: "open",
      });
      assert.deepEqual(act(state, "closeFold").effect, {
        type: "fold",
        mode: "close",
      });
      assert.deepEqual(act(state, "openAllFolds").effect, {
        type: "foldAll",
        mode: "open",
      });
      assert.deepEqual(act(state, "closeAllFolds").effect, {
        type: "foldAll",
        mode: "close",
      });
      assert.equal(
        act(act(state, "select"), "toggleFold").effect,
        undefined,
        "folding would move the selection",
      );
      assert.equal(
        act(act(state, "select"), "closeAllFolds").effect,
        undefined,
        "folding every block would move the selection",
      );
    });

    test("jumpBackward and jumpForward walk the jump list a jump motion left behind", () => {
      const top = runAll(open(5), "fileStart");
      assert.deepEqual(top.cursor, { row: 0, col: 0 });
      const jumped = runAll(top, "fileEnd");
      assert.deepEqual(jumped.cursor, { row: 4, col: 0 });
      const back = runAll(jumped, "jumpBackward");
      assert.deepEqual(
        back.cursor,
        { row: 0, col: 0 },
        "back to where fileEnd left",
      );
      const forward = runAll(back, "jumpForward");
      assert.deepEqual(forward.cursor, { row: 4, col: 0 }, "forward again");
      const oldest = runAll(forward, "jumpBackward", "jumpBackward");
      assert.deepEqual(
        oldest.cursor,
        { row: 0, col: 0 },
        "the oldest entry is the place the walk came back to",
      );
      const past = runAll(oldest, "jumpBackward");
      assert.equal(past.jumpIndex, 0, "there is no entry before the oldest");
      assert.deepEqual(past.cursor, oldest.cursor);
    });

    test("the list holds a row once, so walking it never stops on a row twice", () => {
      // vim inserts the position a jump leaves at the end of the list and drops
      // the older entry for the same line: old positions are reached only once.
      const there = runAll(open(5), "fileStart", "fileEnd", "fileStart");
      assert.deepEqual(
        there.jumps.map(({ row }) => row),
        [4, 0],
        "three jumps between two rows leave two entries",
      );
      const back = runAll(there, "jumpBackward");
      assert.deepEqual(back.cursor, { row: 4, col: 0 });
      const oldest = runAll(back, "jumpBackward");
      assert.equal(oldest.jumpIndex, 0, "the row 4 entry is the oldest");
      assert.deepEqual(oldest.cursor, back.cursor, "nothing older to reach");
    });

    test("jumpBackward records a cursor no jump put on the list, so jumpForward returns to it", () => {
      // vim adds the cursor to the list when a walk finds it off the newest
      // entry, so the place before the walk can be reached again.
      const scrolled = runAll(open(5), "fileStart", "down", "down");
      assert.deepEqual(scrolled.cursor, { row: 2, col: 0 });
      const back = runAll(scrolled, "jumpBackward");
      assert.deepEqual(
        back.cursor,
        { row: 0, col: 0 },
        "to the newest entry before the row it left",
      );
      assert.deepEqual(
        back.jumps.map(({ row }) => row),
        [4, 0, 2],
        "the row it left is the newest entry",
      );
      assert.deepEqual(
        runAll(back, "jumpForward").cursor,
        { row: 2, col: 0 },
        "forward puts the cursor back on the row the walk left",
      );
      assert.deepEqual(
        runAll(scrolled, "jumpForward").jumps,
        scrolled.jumps,
        "forward has nothing newer, so it records nothing",
      );
    });

    test("a walk from an older entry goes on from it, as vim's pointer does", () => {
      const walked = runAll(open(5), "fileStart", "fileEnd", "jumpBackward");
      assert.equal(walked.jumpIndex, 0, "walking back twice leaves the oldest");
      const moved = runAll(walked, "down", "down");
      const back = runAll(moved, "jumpBackward");
      assert.deepEqual(back.cursor, moved.cursor, "there is nothing older");
      assert.deepEqual(
        back.jumps,
        walked.jumps,
        "a walk from an older entry records nothing",
      );
    });

    test("a jump inside one row leaves that row with one entry", () => {
      const oneRow = createState(["a (b) c"], { height: 1, follow: false });
      const onParen = runAll(oneRow, "right", "right");
      assert.deepEqual(onParen.cursor, { row: 0, col: 2 });
      const matched = runAll(onParen, "matchBracket");
      assert.deepEqual(matched.cursor, { row: 0, col: 4 });
      assert.deepEqual(
        matched.jumps.map(({ row }) => row),
        [0],
        "the row is in the list once, as vim keeps one entry per line",
      );
      assert.deepEqual(
        runAll(matched, "jumpBackward").cursor,
        matched.cursor,
        "one entry, so nothing older to reach",
      );
    });

    test("a search the prompt walked through is one jump, from where it opened", () => {
      const found = enter(find(open(5), "tail"));
      assert.deepEqual(found.cursor, { row: 4, col: 0 });
      assert.deepEqual(
        runAll(found, "jumpBackward").cursor,
        { row: 4, col: 0 },
        "the cursor opened on the last row, so there is nowhere older",
      );
      const fromStart = enter(find(runAll(open(5), "fileStart"), "question"));
      assert.deepEqual(fromStart.cursor, { row: 3, col: 0 });
      assert.deepEqual(
        runAll(fromStart, "jumpBackward").cursor,
        { row: 0, col: 0 },
        "back to where `/` opened, not to a preview step",
      );
    });

    test("setMark remembers a cell, jumpMark reaches it and jumpMarkLine its first non-blank", () => {
      const at = runAll(open(5), "fileStart", "right", "right");
      assert.deepEqual(at.cursor, { row: 0, col: 2 });
      const marked = afterMark(runAll(at, "setMark"), "a");
      assert.deepEqual(marked.marks.get("a"), {
        pos: { row: 0, col: 2 },
        text: "hello there",
        entry: null,
        offset: 0,
      });
      assert.equal(marked.markWaiting, null, "the mark key is consumed");

      const bottom = runAll(marked, "fileEnd");
      assert.deepEqual(afterMark(runAll(bottom, "jumpMark"), "a").cursor, {
        row: 0,
        col: 2,
      });
      // jumpMarkLine keeps the row and goes to its first non-blank, as vim's does.
      const indented = createState(["  indented", "tail"], {
        height: 2,
        follow: false,
      });
      const onTail = runAll(
        afterMark(runAll(indented, "setMark"), "b"),
        "fileEnd",
      );
      assert.deepEqual(afterMark(runAll(onTail, "jumpMarkLine"), "b").cursor, {
        row: 0,
        col: 2,
      });
    });

    test("jumpMarkKeepJumps takes the mark's cell and leaves the jump list alone", () => {
      // vim's `` g` ``: like `` ` ``, "but don't change the jump list".
      const indented = createState(["  indented", "second", "third"], {
        height: 3,
        follow: false,
      });
      // The mark sits off the row's first non-blank, so the cell it names and
      // the cell the line variant names are told apart.
      const marked = afterMark(
        runAll(indented, "right", "right", "right", "right", "setMark"),
        "a",
      );
      const walked = runAll(marked, "fileEnd", "jumpBackward");
      const ahead = runAll(walked, "down");
      assert.equal(ahead.cursor.row, 1);
      const reached = afterMark(runAll(ahead, "jumpMarkKeepJumps"), "a");
      assert.deepEqual(
        reached.cursor,
        { row: 0, col: 4 },
        "the mark's own cell",
      );
      assert.equal(reached.jumpIndex, 0, "the walk's position is kept");
      assert.deepEqual(
        reached.jumps.map(({ row }) => row),
        [0, 2],
        "the list is untouched, its forward entry included",
      );
      assert.deepEqual(
        runAll(reached, "jumpForward").cursor,
        { row: 2, col: 0 },
        "forward still reaches what the walk left to redo",
      );
    });

    test("jumpMarkLineKeepJumps takes the mark's line and leaves the jump list alone", () => {
      // vim's `g'`: like `'`, "but don't change the jump list".
      const indented = createState(["  indented", "second", "third"], {
        height: 3,
        follow: false,
      });
      const marked = afterMark(runAll(indented, "setMark"), "a");
      // Leave a forward entry to redo: the end of the buffer, walked back from.
      const walked = runAll(marked, "fileEnd", "jumpBackward");
      const ahead = runAll(walked, "down");
      assert.equal(ahead.cursor.row, 1);
      const reached = afterMark(runAll(ahead, "jumpMarkLineKeepJumps"), "a");
      assert.deepEqual(
        reached.cursor,
        { row: 0, col: 2 },
        "the mark's row, on its first non-blank",
      );
      assert.equal(reached.jumpIndex, 0, "the walk's position is kept");
      assert.deepEqual(
        reached.jumps.map(({ row }) => row),
        [0, 2],
        "the list is untouched, its forward entry included",
      );
      assert.deepEqual(
        runAll(reached, "jumpForward").cursor,
        { row: 2, col: 0 },
        "forward still reaches what the walk left to redo",
      );
    });

    test("a mark jump joins the jump list, and an unset mark reports instead", () => {
      const top = runAll(open(5), "fileStart");
      const marked = runAll(afterMark(runAll(top, "setMark"), "a"), "fileEnd");
      const jumped = afterMark(runAll(marked, "jumpMark"), "a");
      assert.deepEqual(jumped.cursor, { row: 0, col: 0 });
      assert.deepEqual(runAll(jumped, "jumpBackward").cursor, {
        row: 4,
        col: 0,
      });

      const missing = hit(runAll(open(5), "jumpMark"), "z", keymap);
      assert.deepEqual(missing.effect, {
        type: "notice",
        text: "Mark not set: z",
      });
      assert.deepEqual(
        missing.state.cursor,
        { row: 4, col: 0 },
        "nothing moves",
      );
    });

    test("a mark anchors to its message, so rows arriving above it move it along", () => {
      const at = createState(["intro", "one", "two", "tail"], {
        height: 4,
        follow: false,
        lineAnchors: [null, "entry-1", "entry-1", null],
      });
      const marked = afterMark(runAll(at, "down", "down", "setMark"), "b");
      const mark = marked.marks.get("b");
      assert.equal(mark.entry, "entry-1");
      assert.equal(mark.offset, 1, "one row into the message it belongs to");

      // The same message, two rows lower because new output came before it.
      const moved = setLines(
        marked,
        ["new", "rows", "intro", "one", "two", "tail"],
        [],
        [],
        [null, null, null, "entry-1", "entry-1", null],
      );
      assert.deepEqual(afterMark(runAll(moved, "jumpMark"), "b").cursor, {
        row: 4,
        col: 0,
      });
      assert.deepEqual(
        afterMark(runAll(moved, "jumpMarkLine"), "b").cursor,
        { row: 4, col: 0 },
        "the line jump starts from the row the mark now names",
      );
    });

    test("cancel drops a pending mark key instead of closing", () => {
      const waiting = runAll(open(5), "setMark");
      assert.equal(waiting.state.markWaiting, "set");
      const dropped = hit(waiting.state, "escape", keymap);
      assert.equal(dropped.state.markWaiting, null);
      assert.equal(dropped.effect, undefined);
    });
  });

  describe("motions and the yank operator", () => {
    /** A reader on `lines` with the cursor moved where the test wants it. */
    const reader = (lines, cursor = { row: 0, col: 0 }, options = {}) => ({
      ...createState(lines, { height: 10, follow: false, ...options }),
      cursor,
    });

    /** Press key tokens on a reader state and report the last state and effects. */
    const pressState = (state, ...list) => {
      const calls = [];
      const next = list.reduce((current, token) => {
        const result = hit(current, token, keymap);
        calls.push(...result.effects);
        return result.state;
      }, state);
      return withViews(next, calls);
    };

    /** Press key tokens on a fresh reader and report the last state and effect. */
    const press = (lines, cursor, ...list) =>
      pressState(reader(lines, cursor), ...list);

    /** The text pressing the keys copied. */
    const copied = (lines, cursor, ...list) => {
      const effect = press(lines, cursor, ...list).effect;
      assert.equal(effect?.type, "copy");
      return effect.text;
    };

    test("bigWordNext, bigWordPrev and bigWordEnd walk WORDS, punctuation and all", () => {
      const lines = ["foo.bar baz-qux", "next word"];
      const at = (cursor, ...list) =>
        press(lines, cursor, ...list).state.cursor;
      assert.deepEqual(at({ row: 0, col: 0 }, "W"), { row: 0, col: 8 });
      assert.deepEqual(at({ row: 0, col: 0 }, "E"), { row: 0, col: 6 });
      assert.deepEqual(at({ row: 0, col: 0 }, "W", "W"), { row: 1, col: 0 });
      assert.deepEqual(at({ row: 1, col: 5 }, "B"), { row: 1, col: 0 });
      assert.deepEqual(at({ row: 0, col: 8 }, "B"), { row: 0, col: 0 });
    });

    test("WORDS run over punctuation that splits words", () => {
      const lines = ["foo.bar baz"];
      const at = (token) =>
        press(lines, { row: 0, col: 0 }, token).state.cursor;
      assert.deepEqual(at("w"), { row: 0, col: 3 });
      assert.deepEqual(at("e"), { row: 0, col: 2 });
      assert.deepEqual(at("W"), { row: 0, col: 8 });
      assert.deepEqual(at("E"), { row: 0, col: 6 });
    });

    test("wordEndBack and bigWordEndBack go to the end of the word before the cursor", () => {
      const lines = ["foo bar baz"];
      const at = (cursor, ...list) =>
        press(lines, cursor, ...list).state.cursor;
      assert.deepEqual(at({ row: 0, col: 10 }, "g", "e"), { row: 0, col: 6 });
      assert.deepEqual(at({ row: 0, col: 6 }, "g", "e"), { row: 0, col: 2 });
      assert.deepEqual(at({ row: 0, col: 0 }, "g", "e"), { row: 0, col: 0 });
      const dotted = ["a.b c.d e.f"];
      assert.deepEqual(
        press(dotted, { row: 0, col: 10 }, "g", "e").state.cursor,
        { row: 0, col: 9 },
        "a small word ends at the punctuation",
      );
      assert.deepEqual(
        press(dotted, { row: 0, col: 10 }, "g", "E").state.cursor,
        { row: 0, col: 6 },
      );
    });

    test("charNext, charPrev, tillNext and tillPrev take a character and stay on the row", () => {
      const lines = ["a-b-c d-e"];
      const at = (cursor, ...list) =>
        press(lines, cursor, ...list).state.cursor;
      assert.deepEqual(at({ row: 0, col: 0 }, "f", "-"), { row: 0, col: 1 });
      assert.deepEqual(at({ row: 0, col: 0 }, "2", "f", "-"), {
        row: 0,
        col: 3,
      });
      assert.deepEqual(at({ row: 0, col: 8 }, "F", "-"), { row: 0, col: 7 });
      assert.deepEqual(at({ row: 0, col: 0 }, "F", "-"), { row: 0, col: 0 });
      assert.deepEqual(at({ row: 0, col: 8 }, "T", "-"), { row: 0, col: 8 });
      assert.deepEqual(at({ row: 0, col: 4 }, "t", "-"), { row: 0, col: 6 });
      assert.deepEqual(
        at({ row: 0, col: 0 }, "t", "-"),
        { row: 0, col: 0 },
        "the character is next to the cursor",
      );
      assert.deepEqual(
        press(["a-b", "c-d"], { row: 0, col: 0 }, "f", "-").state.cursor,
        { row: 0, col: 1 },
        "not across rows",
      );
      assert.deepEqual(
        press(["ab cd"], { row: 0, col: 0 }, "f", "space").state.cursor,
        { row: 0, col: 2 },
        "the space key searches for a space",
      );
    });

    test("a character motion that finds nothing stays put and says nothing", () => {
      const failed = press(["a-b"], { row: 0, col: 0 }, "f", "z");
      assert.equal(failed.effect, undefined);
      assert.deepEqual(failed.state.cursor, { row: 0, col: 0 });
      const escaped = press(["a-b"], { row: 0, col: 0 }, "f", "escape");
      assert.deepEqual(escaped.effect, undefined);
      assert.equal(escaped.state.charWaiting, null);
      assert.equal(press(["a-b"], { row: 0, col: 0 }, ";").effect, undefined);
      const missing = press(["a-b"], { row: 0, col: 1 }, "f", "-", ";");
      assert.equal(
        missing.effect,
        undefined,
        "and a repeat that misses is quiet",
      );
      assert.deepEqual(missing.state.cursor, { row: 0, col: 1 });
    });

    test("charNextRepeat repeats the character search and charPrevRepeat takes it the other way", () => {
      const lines = ["a-b-c d-e"];
      const at = (...list) =>
        press(lines, { row: 0, col: 0 }, ...list).state.cursor;
      assert.deepEqual(at("f", "-", ";"), { row: 0, col: 3 });
      assert.deepEqual(at("f", "-", ";", ";"), { row: 0, col: 7 });
      assert.deepEqual(at("f", "-", ";", ","), { row: 0, col: 1 });
      assert.deepEqual(
        at("t", "-", ";"),
        { row: 0, col: 2 },
        "a repeated till skips the match it stopped before",
      );
    });

    test("charPrevRepeat keeps its direction, and charNextRepeat the explicit one", () => {
      const lines = ["a-b-c-d-e"];
      const path = (col, ...list) => {
        const columns = [];
        let state = {
          ...createState(lines, { height: 2, follow: false }),
          cursor: { row: 0, col },
        };
        for (const token of list) {
          state = hit(state, token, keymap).state;
          columns.push(state.cursor.col);
        }
        return columns;
      };
      assert.deepEqual(
        path(0, "f", "-", ";", ";", ",", ","),
        [0, 1, 3, 5, 3, 1],
        "two reverses in a row keep going back, as vim does",
      );
      assert.deepEqual(
        path(0, "f", "-", ",", ";"),
        [0, 1, 1, 3],
        "a repeat after a reverse still repeats the explicit direction",
      );
      assert.deepEqual(
        path(8, "F", "-", ",", ","),
        [8, 7, 7, 7],
        "reversing from the end finds nothing ahead",
      );
    });

    test("character motions extend a visual selection", () => {
      const forward = press(["abcdef"], { row: 0, col: 0 }, "v", "f", "c");
      assert.equal(forward.mode, "visual");
      assert.deepEqual(forward.anchor, { row: 0, col: 0 });
      assert.deepEqual(forward.cursor, { row: 0, col: 2 });
      assert.deepEqual(run(forward, "yank").effect, {
        type: "copy",
        text: "abc",
      });
      const backward = press(["abcdef"], { row: 0, col: 5 }, "v", "F", "c");
      assert.deepEqual(backward.cursor, { row: 0, col: 2 });
      assert.deepEqual(run(backward, "yank").effect, {
        type: "copy",
        text: "cdef",
      });
    });

    test("yank copies the characters a motion covers", () => {
      const lines = ["foo bar baz"];
      assert.equal(copied(lines, { row: 0, col: 0 }, "y", "w"), "foo ");
      assert.equal(copied(lines, { row: 0, col: 0 }, "y", "e"), "foo");
      assert.equal(copied(lines, { row: 0, col: 0 }, "y", "$"), "foo bar baz");
      assert.equal(copied(lines, { row: 0, col: 0 }, "y", "l"), "f");
      assert.equal(copied(lines, { row: 0, col: 2 }, "y", "h"), "o");
      assert.equal(
        copied(lines, { row: 0, col: 10 }, "y", "0"),
        "foo bar ba",
        "a backward exclusive motion leaves the cursor's character out",
      );
      assert.equal(copied(lines, { row: 0, col: 0 }, "y", "f", "o"), "fo");
      assert.equal(copied(lines, { row: 0, col: 0 }, "y", "t", "o"), "f");
      assert.equal(copied(lines, { row: 0, col: 10 }, "y", "g", "e"), "r baz");
      const dotted = ["foo.bar baz"];
      assert.equal(copied(dotted, { row: 0, col: 0 }, "y", "W"), "foo.bar ");
      assert.equal(copied(dotted, { row: 0, col: 0 }, "y", "E"), "foo.bar");
      const words = ["a.b c.d e.f"];
      assert.equal(copied(words, { row: 0, col: 10 }, "y", "g", "E"), "d e.f");
    });

    test("a count multiplies the operator's count and the motion's", () => {
      assert.equal(
        copied(["a b c d e"], { row: 0, col: 0 }, "y", "2", "w"),
        "a b ",
      );
      assert.equal(
        copied(["a b c d e"], { row: 0, col: 0 }, "2", "y", "2", "w"),
        "a b c d ",
      );
      assert.equal(
        copied(["foo bar baz"], { row: 0, col: 0 }, "y", "2", "w"),
        "foo bar ",
      );
    });

    test("linewise motions copy whole rows, ending them with a newline a put reads", () => {
      assert.equal(
        copied(["a", "b", "c"], { row: 0, col: 0 }, "y", "j"),
        "a\nb\n",
      );
      assert.equal(
        copied(["a", "b", "c", "d", "e"], { row: 0, col: 0 }, "y", "3", "j"),
        "a\nb\nc\nd\n",
      );
      assert.equal(
        copied(["a", "b", "c"], { row: 0, col: 0 }, "y", "G"),
        "a\nb\nc\n",
      );
      assert.equal(
        copied(["a", "b", "c"], { row: 2, col: 0 }, "y", "g", "g"),
        "a\nb\nc\n",
      );
      assert.equal(
        copied(["a", "b", "", "c"], { row: 0, col: 0 }, "y", "}"),
        "a\nb\n",
        "a paragraph break stops before its blank row",
      );
      assert.equal(
        copied(["a", "b", "c"], { row: 0, col: 0 }, "y", "}"),
        "a\nb\nc\n",
      );
      assert.equal(copied(["a", "b"], { row: 0, col: 0 }, "y", "y"), "a\n");
      assert.equal(
        copied(["a", "b", "c", "d"], { row: 0, col: 0 }, "3", "y", "y"),
        "a\nb\nc\n",
      );
      assert.equal(
        copied(["a", "b", "c"], { row: 0, col: 0 }, "y", "2", "y"),
        "a\nb\n",
      );
    });

    test("screenTop, screenMiddle and screenBottom copy whole rows from the viewport, a count stepping in", () => {
      const buffer = Array.from({ length: 40 }, (_, index) => `row ${index}`);
      // Cursor mid-window: four rows above it and below it.
      const state = {
        ...reader(buffer, { row: 26, col: 0 }, { scrolloff: 2 }),
        top: 21,
      };
      const yanked = (action, count) => {
        const run = pressState(
          state,
          ...tokensOf("yank"),
          ...(count === undefined ? [] : [String(count)]),
          ...tokensOf(action),
        );
        assert.equal(run.effect?.type, "copy");
        return run.effect.text;
      };
      assert.equal(yanked("screenTop"), "row 23\nrow 24\nrow 25\nrow 26\n");
      assert.equal(yanked("screenMiddle"), "row 25\nrow 26\n");
      assert.equal(yanked("screenBottom"), "row 26\nrow 27\nrow 28\n");
      assert.equal(yanked("screenTop", 4), "row 24\nrow 25\nrow 26\n");
    });

    test("textObject takes the word and the WORD, inside and around", () => {
      const lines = ["foo bar baz"];
      assert.equal(copied(lines, { row: 0, col: 5 }, "y", "i", "w"), "bar");
      assert.equal(copied(lines, { row: 0, col: 5 }, "y", "a", "w"), "bar ");
      assert.equal(
        copied(lines, { row: 0, col: 3 }, "y", "a", "w"),
        " bar",
        "on blanks aw takes the word after them",
      );
      assert.equal(
        copied(lines, { row: 0, col: 5 }, "y", "2", "a", "w"),
        "bar baz",
      );
      const dotted = ["foo.bar baz"];
      assert.equal(
        copied(dotted, { row: 0, col: 5 }, "y", "i", "W"),
        "foo.bar",
      );
      assert.equal(
        copied(dotted, { row: 0, col: 5 }, "y", "a", "W"),
        "foo.bar ",
      );
    });

    test("vimify.objects gives a text object its own keys", () => {
      const lines = ["foo bar baz"];
      const keys = compileReader({}, { innerWord: ["qw", "qW"] });
      const at = (...tokens) =>
        tokens.reduce(
          (current, token) => hit(current, token, keys),
          reader(lines, { row: 0, col: 5 }),
        );
      assert.deepEqual(at("y", "q", "W").effect, {
        type: "copy",
        text: "bar",
      });
      assert.equal(
        at("y", "i", "w").effect,
        undefined,
        "the entry replaces the default keys",
      );
    });

    test("ip and ap take the paragraph", () => {
      const lines = ["a b", "c d", "", "e f"];
      assert.equal(
        copied(lines, { row: 0, col: 0 }, "y", "i", "p"),
        "a b\nc d\n",
      );
      assert.equal(
        copied(lines, { row: 0, col: 0 }, "y", "a", "p"),
        "a b\nc d\n",
      );
      assert.equal(
        copied(lines, { row: 1, col: 2 }, "y", "i", "p"),
        "a b\nc d\n",
      );
    });

    test("a sentence object takes the sentence, its around form the blanks after it", () => {
      const lines = ["A sentence.  A sentence?  A sentence!"];
      assert.equal(
        copied(
          lines,
          { row: 0, col: 0 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "A sentence.",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 0 },
          ...tokensOf("yank"),
          ...objectTokens.aroundSentence,
        ),
        "A sentence.  ",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 5 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "A sentence.",
        "from inside the sentence",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 13 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "A sentence?",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 13 },
          ...tokensOf("yank"),
          ...objectTokens.aroundSentence,
        ),
        "A sentence?  ",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 26 },
          ...tokensOf("yank"),
          ...objectTokens.aroundSentence,
        ),
        "  A sentence!",
        "no blanks follow the last sentence, so the ones before it are taken",
      );
    });

    test("a counted sentence object walks sentences and the blanks between them", () => {
      const lines = ["A sentence.  A sentence?  A sentence!"];
      assert.equal(
        copied(
          lines,
          { row: 0, col: 0 },
          "2",
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "A sentence.  ",
        "vim counts a sentence and the blanks after it as separate steps",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 0 },
          "3",
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "A sentence.  A sentence?",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 0 },
          "2",
          ...tokensOf("yank"),
          ...objectTokens.aroundSentence,
        ),
        "A sentence.  A sentence?  ",
      );
    });

    test("a sentence runs over rows and past quotes and closing marks", () => {
      assert.equal(
        copied(
          ['A "sentence."  A sentence.'],
          { row: 0, col: 0 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        'A "sentence."',
      );
      assert.equal(
        copied(
          ["A '([sentence.])'  A sentence."],
          { row: 0, col: 15 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "A '([sentence.])'",
      );
      assert.equal(
        copied(
          ["Hello world", "this is one sentence."],
          { row: 0, col: 0 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "Hello world\nthis is one sentence.",
      );
      assert.equal(
        copied(
          ["One.", "Two.", "Three."],
          { row: 0, col: 0 },
          "3",
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        "One.\nTwo.",
      );
    });

    test("in the blanks before a sentence the object takes them, as vim does", () => {
      const lines = ["One. Two."];
      assert.equal(
        copied(
          lines,
          { row: 0, col: 4 },
          ...tokensOf("yank"),
          ...objectTokens.innerSentence,
        ),
        " ",
      );
      assert.equal(
        copied(
          lines,
          { row: 0, col: 4 },
          ...tokensOf("yank"),
          ...objectTokens.aroundSentence,
        ),
        " Two.",
      );
    });

    test("a text object can name the whole buffer", () => {
      const lines = ["a b", "c d", "e f"];
      const yank = tokensOf("yank");
      assert.equal(
        copied(lines, { row: 1, col: 2 }, ...yank, "i", "f"),
        "a b\nc d\ne f\n",
      );
      assert.equal(
        copied(lines, { row: 1, col: 2 }, ...yank, "a", "f"),
        "a b\nc d\ne f\n",
        "nothing lies outside the buffer, so both are its rows",
      );
      assert.equal(
        copied(lines, { row: 2, col: 0 }, ...yank, "2", "i", "f"),
        "a b\nc d\ne f\n",
        "a count names no buffer past the only one",
      );
    });

    test("bracket and quote objects cover the text inside or around them", () => {
      const call = ["call(abc, def)"];
      assert.equal(copied(call, { row: 0, col: 5 }, "y", "i", "("), "abc, def");
      assert.equal(
        copied(call, { row: 0, col: 5 }, "y", "a", "("),
        "(abc, def)",
      );
      assert.equal(copied(call, { row: 0, col: 5 }, "y", "i", "b"), "abc, def");
      assert.equal(copied(call, { row: 0, col: 5 }, "y", "i", ")"), "abc, def");
      assert.equal(
        copied(["x [a [b] c] y"], { row: 0, col: 5 }, "y", "i", "["),
        "b",
      );
      assert.equal(
        copied(["x {a {b} c} y"], { row: 0, col: 5 }, "y", "i", "{"),
        "b",
      );
      assert.equal(
        copied(["x {a {b} c} y"], { row: 0, col: 5 }, "y", "i", "B"),
        "b",
      );
      assert.equal(
        copied(["<a><b>x</b></a>"], { row: 0, col: 7 }, "y", "i", "<"),
        "/b",
      );
      assert.equal(
        copied(["x (a", "b) y"], { row: 1, col: 0 }, "y", "i", "("),
        "a\nb",
        "brackets may span rows",
      );
      const quoted = ['say "hi there" ok'];
      assert.equal(
        copied(quoted, { row: 0, col: 6 }, "y", "i", '"'),
        "hi there",
      );
      assert.equal(
        copied(quoted, { row: 0, col: 6 }, "y", "a", '"'),
        '"hi there"',
      );
      assert.equal(
        copied(["say 'hi' ok"], { row: 0, col: 5 }, "y", "i", "'"),
        "hi",
      );
      assert.equal(
        copied(["say `hi` ok"], { row: 0, col: 5 }, "y", "i", "`"),
        "hi",
      );
      assert.equal(
        press(["no brackets"], { row: 0, col: 0 }, "y", "i", "(").effect,
        undefined,
      );
    });

    test("a tag block is the text inside it, or the tags with it", () => {
      const html = ["<div><p>hi</p></div>"];
      assert.equal(copied(html, { row: 0, col: 8 }, "y", "i", "t"), "hi");
      assert.equal(
        copied(html, { row: 0, col: 8 }, "y", "a", "t"),
        "<p>hi</p>",
      );
      assert.equal(
        copied(html, { row: 0, col: 1 }, "y", "i", "t"),
        "<p>hi</p>",
        "the tags themselves enclose the cursor",
      );
      assert.equal(
        copied(html, { row: 0, col: 17 }, "y", "i", "t"),
        "<p>hi</p>",
        "so does the close tag's last character",
      );
    });

    test("a counted tag block steps out to the enclosing ones", () => {
      const lines = ["<div><div>x</div></div>"];
      const at = { row: 0, col: 11 };
      assert.equal(copied(lines, at, "y", "i", "t"), "x");
      assert.equal(copied(lines, at, "y", "2", "i", "t"), "<div>x</div>");
      assert.equal(
        copied(lines, at, "y", "2", "a", "t"),
        "<div><div>x</div></div>",
      );
      assert.equal(
        press(lines, at, "y", "3", "i", "t").effect,
        undefined,
        "a count past the outermost block leaves the operator dropped",
      );
      const mixed = ["<div><p>x</p></div>"];
      assert.equal(
        copied(mixed, { row: 0, col: 12 }, "y", "2", "i", "t"),
        "<p>x</p>",
        "the enclosing block need not share the inner one's name",
      );
    });

    test("a tag block may span rows and stays characterwise", () => {
      const lines = ["<a>", "  foo", "</a>"];
      assert.equal(copied(lines, { row: 1, col: 2 }, "y", "i", "t"), "  foo");
      assert.equal(
        copied(lines, { row: 1, col: 2 }, "y", "a", "t"),
        "<a>\n  foo\n</a>",
      );
      assert.equal(
        copied(["<a", 'class="x">y</a>'], { row: 1, col: 11 }, "y", "i", "t"),
        "y",
        "a tag may break across rows",
      );
    });

    test("tag blocks forgive the markup vim forgives", () => {
      assert.equal(
        copied(["<div><br>x</div>"], { row: 0, col: 11 }, "y", "i", "t"),
        "<br>x",
        "a tag with no close of its own is text, not a block",
      );
      assert.equal(
        copied(["<a/><b>x</b>"], { row: 0, col: 8 }, "y", "i", "t"),
        "x",
        "a self-closing tag is skipped",
      );
      assert.equal(
        copied(["<div>a</span>b</div>"], { row: 0, col: 14 }, "y", "i", "t"),
        "a</span>b",
        "a stray close tag is ignored",
      );
      assert.equal(
        copied(["<DIV>x</div>"], { row: 0, col: 6 }, "y", "i", "t"),
        "x",
        "tag names are matched case-insensitively",
      );
      assert.equal(
        copied(['<a title="a>b">x</a>'], { row: 0, col: 15 }, "y", "i", "t"),
        "x",
        "a quoted attribute value may hold a `>`",
      );
    });

    test("no tag block around the cursor leaves the operator dropped", () => {
      for (const [lines, cursor] of [
        [["x <b>1</b> y"], { row: 0, col: 0 }],
        [["x <b>1</b> y"], { row: 0, col: 10 }],
        [["<a></a>"], { row: 0, col: 3 }],
        [["<div>abc"], { row: 0, col: 6 }],
        [["plain text"], { row: 0, col: 2 }],
      ]) {
        assert.equal(
          press(lines, cursor, "y", "i", "t").effect,
          undefined,
          `${JSON.stringify(lines)} at ${cursor.col}`,
        );
      }
    });

    test("an operator that gets no motion is dropped, not run as a key", () => {
      for (const keys of [
        ["y", "q"],
        ["y", "escape"],
        ["y", "i", "z"],
        ["y", "o"],
      ]) {
        const dropped = press(["foo bar baz"], { row: 0, col: 0 }, ...keys);
        assert.equal(dropped.effect, undefined, keys.join(" "));
        assert.equal(dropped.state.mode, "normal");
        assert.equal(dropped.state.operator, null);
        assert.deepEqual(dropped.state.cursor, { row: 0, col: 0 });
      }
      const failed = press(["foo bar baz"], { row: 0, col: 0 }, "y", "f", "q");
      assert.deepEqual(failed.effect, {
        type: "notice",
        text: "Nothing to yank",
      });
    });

    test("yankLine and the block object still take whole rows", () => {
      const code = ["```js", "let a = 1;", "```"];
      assert.equal(
        copied(
          code,
          { row: 1, col: 0 },
          ...tokensOf("yank"),
          ...objectTokens.innerBlock,
        ),
        "```js\nlet a = 1;\n```\n",
      );
      assert.equal(
        copied(["alpha beta"], { row: 0, col: 4 }, "y", "y"),
        "alpha beta\n",
      );
    });

    test("sectionNext copies the rows up to the next section, sectionPrev from its first row", () => {
      const lines = ["msg one", "reply one", "msg two", "reply two"];
      const at = (row) =>
        reader(
          lines,
          { row, col: 0 },
          {
            lineMeta: [0, 1, 2, 3],
            userMessages: [true, false, true, false],
          },
        );
      assert.equal(
        pressState(at(0), ...tokensOf("yank"), ...tokensOf("sectionNext"))
          .effects[0].text,
        "msg one\nreply one\n",
      );
      assert.equal(
        pressState(at(2), ...tokensOf("yank"), ...tokensOf("sectionPrev"))
          .effects[0].text,
        "msg one\nreply one\nmsg two\n",
      );
    });

    test("sectionEndNext and sectionEndPrev copy whole rows through the end they land on", () => {
      const lines = ["msg one", "reply one", "msg two", "reply two"];
      const at = (row) =>
        reader(
          lines,
          { row, col: 0 },
          {
            lineMeta: [0, 1, 2, 3],
            userMessages: [true, false, true, false],
          },
        );
      assert.equal(
        pressState(at(0), ...tokensOf("yank"), ...tokensOf("sectionEndNext"))
          .effects[0].text,
        "msg one\nreply one\n",
      );
      assert.equal(
        pressState(at(3), ...tokensOf("yank"), ...tokensOf("sectionEndPrev"))
          .effects[0].text,
        "reply one\nmsg two\nreply two\n",
      );
    });

    test("an operator leaves the cursor on the first character it copied", () => {
      const yanked = press(["foo bar baz"], { row: 0, col: 10 }, "y", "b");
      assert.deepEqual(yanked.effect, { type: "copy", text: "ba" });
      assert.deepEqual(yanked.state.cursor, { row: 0, col: 8 });
    });
  });

  describe("chat", () => {
    const text = (rendered) => ({ render: () => rendered });
    const container = (children) => ({ render: () => [], children });
    const userBlock = (rendered) => ({
      text: "hi",
      markdownTheme: {},
      render: () => rendered,
    });
    /**
     * A leaf that wraps like pi's markdown renderer: its own text, split at the
     * source's line breaks and wrapped again at the width it has, then padded.
     */
    const wrapping = (source, paddingX = 1) => ({
      text: source,
      paddingX,
      paddingY: 0,
      render(width) {
        const inner = Math.max(1, width - paddingX * 2);
        return wrapTextWithAnsi(source, inner).map((row) => {
          const line = " ".repeat(paddingX) + row + " ".repeat(paddingX);
          return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
        });
      },
    });
    const expandable = (rendered, expanded) => {
      const block = {
        expanded,
        setExpanded(next) {
          block.expanded = next;
        },
        render: () => rendered,
      };
      return block;
    };

    /**
     * A block Pi expands through a state it keeps private, as the custom message
     * and custom entry components an extension renders into do.
     */
    const privateExpandable = (row) => {
      const block = {
        _expanded: false,
        setExpanded(next) {
          block._expanded = next;
        },
        render: () => [row(block._expanded)],
      };
      return block;
    };

    test("findChat takes the content of the chat's scroll view", () => {
      const content = container([text(["a"])]);
      assert.equal(
        findChat({ getPrimaryScrollView: () => ({ child: content }) }),
        content,
      );
      assert.equal(
        findChat({ getPrimaryScrollView: () => undefined }),
        undefined,
      );
      assert.equal(findChat({}), undefined);
    });

    test("rows keep their message and block; spacers join the message before them", () => {
      const [you, spacer, answer] = [
        userBlock(["you said"]),
        text([""]),
        text(["answer", "more"]),
      ];
      const transcript = readChat(container([you, spacer, answer]), 80);
      assert.deepEqual(transcript.lines, ["you said", "", "answer", "more"]);
      assert.deepEqual(transcript.meta, [0, 0, 1, 1]);
      assert.deepEqual(transcript.user, [true, false]);
      assert.deepEqual(transcript.block, [
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    test("rows keep the session entry their message came from, so marks can return", () => {
      const named = (rendered, messageId) => ({
        ...text(rendered),
        messageId,
      });
      const transcript = readChat(
        container([
          named(["you said"], "entry-a"),
          text([""]),
          named(["answer"], "entry-b"),
          text(["tool output"]),
        ]),
        80,
      );
      assert.deepEqual(
        transcript.anchors,
        ["entry-a", "entry-a", "entry-b", "entry-b"],
        "tool output stays with the message before it",
      );
    });

    test("a container Pi wraps the chat in is walked through", () => {
      const stacking = (children) => ({
        children,
        render: (width) => children.flatMap((child) => child.render(width)),
      });
      const said = userBlock(["you said"]);
      const answer = expandable(["answer"], false);
      const document = stacking([
        stacking([text(["pi header"])]),
        stacking([text([""]), said, text([""]), answer]),
      ]);
      const transcript = readChat(document, 80);
      assert.deepEqual(transcript.lines, [
        "pi header",
        "",
        "you said",
        "",
        "answer",
      ]);
      assert.deepEqual(
        transcript.user,
        [false, true, false],
        "the header, the user message and the tool block are blocks of their own",
      );
      assert.deepEqual(
        transcript.meta,
        [0, 0, 1, 1, 2],
        "the blank spacer joins the block before it",
      );
      assert.deepEqual(
        transcript.block,
        [undefined, undefined, undefined, undefined, answer],
        "fold keys reach the message inside the wrapper",
      );
    });

    test("a container that adds layout is not walked through", () => {
      const inner = expandable(["x"], false);
      const boxed = {
        children: [inner],
        render: () => ["", "x", ""],
      };
      const transcript = readChat(container([boxed]), 80);
      assert.equal(transcript.lines.length, 3, "its own rows are kept");
      assert.deepEqual(transcript.lines, ["", "x", ""]);
      assert.deepEqual(
        transcript.block,
        [undefined, undefined, undefined],
        "the padded rows must not be replaced by the child's rows",
      );
    });

    test("readChat leaves Pi's padding out of the text, not the styled rows", () => {
      const chat = container([text([" a", "  b", "", "c"])]);
      const transcript = readChat(chat, 10, 1);
      assert.deepEqual(transcript.lines, ["a", " b", "", "c"]);
      assert.deepEqual(
        transcript.styled,
        [" a", "  b", "", "c"],
        "the chat still draws its own columns",
      );
    });

    test("rows know which breaks the renderer wrapped and which the message wrote", () => {
      const source =
        "The quick brown fox jumps over the lazy dog and keeps running.\nA line the message broke itself.";
      const transcript = readChat(container([wrapping(source)]), 40, 1);
      assert.deepEqual(transcript.lines, [
        "The quick brown fox jumps over the",
        "lazy dog and keeps running.",
        "A line the message broke itself.",
      ]);
      assert.deepEqual(
        transcript.breaks,
        [" ", "\n", "\n"],
        "a wrap drops the space it broke at, a line break stays",
      );
    });

    test("a wrap inside one word leaves no separator to put back", () => {
      const source =
        "See https://example.com/a/path/that/cannot/fit/one/row/anywhere today.";
      const transcript = readChat(container([wrapping(source)]), 30, 1);
      const url = transcript.lines
        .map((line, index) => line + (transcript.breaks[index] ?? "\n"))
        .join("");
      assert.equal(
        url,
        `${source}\n`,
        "joining the rows by their breaks gives the message back",
      );
      assert.ok(
        transcript.breaks.includes(""),
        "the URL was broken inside itself, not at a space",
      );
    });

    test("a copy over the rows the chat wrapped reads as the message wrote it", () => {
      const source =
        "The quick brown fox jumps over the lazy dog and keeps on running.";
      const transcript = readChat(container([wrapping(source)]), 30, 1);
      assert.ok(transcript.lines.length > 1, "the chat wrapped the sentence");
      const state = createState(transcript.lines, {
        breaks: transcript.breaks,
        follow: false,
      });
      const yanked = runAction(state, "yankToEnd", recordingEffects());
      assert.deepEqual(yanked.register, { text: source, shape: "char" });
    });

    test("a leaf that only forwards rendering is followed to its text", () => {
      const leaf = wrapping("one two three four five six seven eight nine");
      const wrapped = {
        child: leaf,
        render: (width) => leaf.render(width),
      };
      const transcript = readChat(container([wrapped]), 20, 1);
      assert.equal(transcript.lines.length, 3);
      assert.deepEqual(transcript.breaks, [" ", " ", "\n"]);
    });

    test("a block the chat lays out by width keeps its own rows hard", () => {
      const source = [
        "A paragraph the model wrote on one line long enough that the chat has to wrap it again.",
        "",
        "| left | right |",
        "| --- | --- |",
        "| a table cell that is long | another one |",
      ].join("\n");
      const transcript = readChat(
        container([new Markdown(source, 1, 0, PLAIN_MARKDOWN)]),
        40,
        1,
      );
      assert.deepEqual(transcript.breaks.slice(0, 3), [" ", " ", "\n"]);
      const table = transcript.lines.findIndex((line) => line.startsWith("┌"));
      assert.ok(table > 0, "the table is drawn");
      assert.deepEqual(
        transcript.breaks.slice(table, -1),
        new Array(transcript.breaks.length - 1 - table).fill("\n"),
        "the table's own layout is no wrap the reader can rejoin",
      );
    });

    test("a code line the chat wrapped rejoins to the line the model wrote", () => {
      const code =
        "const long = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';";
      const source = ["```js", code, "```"].join("\n");
      const transcript = readChat(
        container([new Markdown(source, 1, 0, PLAIN_MARKDOWN)]),
        40,
        1,
      );
      const body = transcript.lines.slice(1, -1);
      const joined = body
        .map((line, index) => line + (transcript.breaks[index + 1] ?? "\n"))
        .join("");
      assert.ok(body.length > 1, "the code line wrapped");
      assert.equal(
        joined.slice(0, -1),
        `  ${code}`,
        "joining the rows by their breaks gives the code back, in the indent the chat drew",
      );
    });

    test("rows that a wider render does not give back keep every break hard", () => {
      const laidOut = {
        text: "alpha beta",
        paddingX: 0,
        render: () => ["alpha", "beta"],
      };
      const transcript = readChat(container([laidOut]), 20, 0);
      assert.deepEqual(transcript.lines, ["alpha", "beta"]);
      assert.deepEqual(transcript.breaks, ["\n", "\n"]);
    });

    test("a leaf without a source of its own keeps every break hard", () => {
      const transcript = readChat(container([text(["alpha", "beta"])]), 20);
      assert.deepEqual(transcript.breaks, ["\n", "\n"]);
    });

    test("blank rows join the message before them", () => {
      const chat = container([userBlock(["a"]), text(["", ""]), text(["b"])]);
      const transcript = readChat(chat, 80);
      assert.deepEqual(transcript.lines, ["a", "", "", "b"]);
      assert.deepEqual(transcript.meta, [0, 0, 0, 1]);
    });

    test("rows keep the chat's own styled line beside the plain text", () => {
      const chat = container([{ render: () => ["\x1b[31mred\x1b[0m  "] }]);
      const transcript = readChat(chat, 10);
      assert.deepEqual(transcript.lines, ["red"]);
      assert.deepEqual(transcript.styled, ["\x1b[31mred\x1b[0m  "]);
    });

    test("a tool block opens, closes and toggles its own output", () => {
      const block = expandable(["x"], false);
      assert.equal(foldBlock(block, "open", false), "Expanded block");
      assert.equal(block.expanded, true);
      assert.equal(foldBlock(block, "close", false), "Collapsed block");
      assert.equal(block.expanded, false);
      assert.equal(foldBlock(block, "toggle", false), "Expanded block");
      assert.equal(block.expanded, true);
    });

    test("an extension's custom message folds like a tool output", () => {
      const message = privateExpandable((expanded) =>
        expanded ? "long reminder" : "short reminder",
      );
      const transcript = readChat(container([text(["a"]), message]), 40);
      const at = transcript.block[transcript.lines.length - 1];
      assert.equal(
        at,
        message,
        "its rows are its own block, not rows of the message before it",
      );
      assert.equal(foldBlock(at, "toggle", false), "Expanded block");
      assert.equal(
        foldBlock(at, "toggle", false),
        "Collapsed block",
        "toggling follows the state the component kept",
      );
    });

    test("an assistant message folds its thinking, remembering the state it set", () => {
      const states = [];
      const message = {
        render: () => ["thinking"],
        setHideThinkingBlock: (hidden) => states.push(hidden),
      };
      assert.equal(foldBlock(message, "open", true), "Thinking shown");
      assert.equal(foldBlock(message, "close", false), "Thinking hidden");
      assert.equal(
        foldBlock(message, "toggle", true),
        "Thinking shown",
        "the reader's own last state wins over Pi's setting",
      );
      assert.deepEqual(states, [false, true, false]);
    });

    test("a block that folds nothing answers null", () => {
      assert.equal(foldBlock(text(["a"]), "toggle", false), null);
      assert.equal(foldBlock(undefined, "toggle", false), null);
    });

    test("folding all blocks folds the kind the cursor's block folds", () => {
      const first = expandable(["t1"], true);
      const second = expandable(["t2"], true);
      const states = [];
      const thinking = {
        render: () => ["thinking"],
        setHideThinkingBlock: (hidden) => states.push(hidden),
      };
      const rows = [first, thinking, second, first];

      assert.equal(
        foldAllBlocks(rows, first, "close", false),
        "Collapsed blocks",
      );
      assert.deepEqual(
        [first.expanded, second.expanded],
        [false, false],
        "every tool output closes, the repeated one once",
      );
      assert.deepEqual(states, [], "the thinking is left as it was");

      assert.equal(
        foldAllBlocks(rows, thinking, "open", true),
        "Thinking shown",
      );
      assert.deepEqual(states, [false]);
      assert.deepEqual(
        [first.expanded, second.expanded],
        [false, false],
        "and the tool outputs are left alone",
      );
    });

    test("folding all blocks does nothing from a row that folds nothing", () => {
      const output = expandable(["t"], true);
      const plainText = text(["a"]);
      assert.equal(
        foldAllBlocks([output, plainText], plainText, "close", false),
        null,
      );
      assert.equal(output.expanded, true);
    });

    test("plain drops CSI colors, OSC links and APC markers, and the right padding", () => {
      assert.equal(plain("\x1b[38;5;2mgreen\x1b[0m  "), "green");
      assert.equal(
        plain("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"),
        "link",
      );
      assert.equal(plain("\x1b_apc\x1b\\text"), "text");
      assert.equal(plain(`${CURSOR_MARKER}text`), "text");
    });

    test("readChat sees in-place row mutations and skips re-rendering known stacking wrappers", () => {
      const mutable = ["first"];
      const leaf = { render: () => mutable };
      let wrapperRenders = 0;
      const wrapper = {
        children: [leaf],
        render(width) {
          wrapperRenders += 1;
          return this.children.flatMap((child) => child.render(width));
        },
      };
      const chat = container([wrapper]);
      assert.deepEqual(readChat(chat, 20).lines, ["first"]);
      const afterFirst = wrapperRenders;
      mutable[0] = "changed";
      assert.deepEqual(readChat(chat, 20).lines, ["changed"]);
      assert.equal(
        wrapperRenders,
        afterFirst,
        "a stacking container is walked directly once identified",
      );
    });
  });

  describe("paint", () => {
    /**
     * One painted row.
     *
     * @param text - Row text.
     * @param cursorCol - Cursor column, or undefined for none.
     * @param width - Row width.
     */
    const paint = (text, cursorCol, width, matches = []) =>
      paintRows(
        {
          top: 0,
          total: 1,
          rows: [
            {
              row: 0,
              text,
              matches,
              ...(cursorCol === undefined ? {} : { cursorCol }),
            },
          ],
        },
        width,
        1,
        MARK_STYLE,
      )[0];

    test("the search box sits at the top-right and keeps every row", () => {
      const rows = ["alpha", "beta", "gamma", "delta"];
      const box = searchBox(rows, 40, "/two", 4, DEFAULT_STYLE);
      assert.equal(box.length, 4, "the box costs no row");
      assert.match(plain(box[0]), /^alpha$/, "the first row stays");
      assert.match(
        plain(box[1]),
        /^beta {3}┌─{30}┐$/,
        "thirty-two columns, one clear of the top and the right",
      );
      assert.match(
        plain(box[2]),
        /^gamma {2}│\/two {26}│$/,
        "the query, its cursor cell and the rest of the box",
      );
      assert.match(plain(box[3]), /^delta {2}└─{30}┘$/);

      const short = searchBox(["alpha"], 40, "/x", 2, DEFAULT_STYLE);
      assert.equal(short.length, 1, "a one-row viewport gains no rows");
      assert.match(
        plain(short[0]),
        /^alpha {2}│\/x/,
        "its only row carries the query, without a box top",
      );

      const long = searchBox(
        ["alpha", "beta", "gamma", "delta"],
        40,
        `/${"q".repeat(40)}`,
        41,
        DEFAULT_STYLE,
      );
      assert.match(plain(long[2]), /qqqq/, "a long query shows its tail");
      assert.doesNotMatch(plain(long[2]), /│\/q/, "and drops its head");
    });

    test("the box's frame is its own rows, for a host that draws it itself", () => {
      const box = searchBoxFrame(40, "/two", 4, DEFAULT_STYLE);
      assert.equal(box.rows.length, 3, "the frame and its one query line");
      assert.equal(box.width, 32, "thirty-two columns, as the reader draws it");
      assert.equal(box.margin, 1, "one column clear of the host's right edge");
      assert.match(plain(box.rows[0]), /^┌─{30}┐$/);
      assert.match(plain(box.rows[1]), /^│\/two {26}│$/);
      assert.match(plain(box.rows[2]), /^└─{30}┘$/);
    });

    test("hostRect finds the box of the container that draws a component", () => {
      const editor = { kind: "editor" };
      const wrapper = { children: [editor] };
      const holder = { children: [wrapper] };
      const tui = {
        currentLayout: {
          root: {
            component: { kind: "root" },
            rect: { x: 0, y: 0, width: 80, height: 24 },
            children: [
              {
                component: { children: [holder] },
                rect: { x: 0, y: 10, width: 80, height: 8 },
                children: [
                  {
                    component: holder,
                    rect: { x: 0, y: 20, width: 80, height: 3 },
                    children: [],
                  },
                ],
              },
            ],
          },
        },
      };
      assert.deepEqual(
        hostRect(tui, editor),
        { x: 0, y: 20, width: 80, height: 3 },
        "the closest container wins over the one around it",
      );
      assert.equal(hostRect({}, editor), undefined, "no frame, no box");
    });

    test("the search box keeps the query cursor in view", () => {
      const rows = ["alpha", "beta", "gamma", "delta"];
      const home = searchBox(rows, 40, "/alpha beta", 1, MARK_STYLE);
      assert.match(
        plain(home[2]),
        /^gamma {2}│\/\[a\]lpha beta/,
        "the cursor sits where it is in the query",
      );
      const middle = searchBox(rows, 40, "/alpha beta", 5, MARK_STYLE);
      assert.match(plain(middle[2]), /│\/alph\[a\] beta/);
      const end = searchBox(rows, 40, "/alpha beta", 11, MARK_STYLE);
      assert.match(plain(end[2]), /│\/alpha beta\[ \]/);
    });

    test("the search box shows the match count beside the query", () => {
      const rows = ["alpha", "beta", "gamma", "delta"];
      const counted = searchBox(rows, 40, "/two", 4, DEFAULT_STYLE, "1/2");
      assert.match(
        plain(counted[2]),
        /^gamma {2}│\/two +1\/2 │$/,
        "the count sits faintly at the right end of the box",
      );
      assert.equal(visibleWidth(counted[2]), 40, "the row keeps its width");
      const none = searchBox(rows, 40, "/zz", 3, DEFAULT_STYLE, "No matches");
      assert.match(plain(none[2]), /No matches/);
    });

    test("the cursor cell is marked and the row is padded to the width", () => {
      assert.equal(paint("abc", 1, 5), "a[b]c  ");
      assert.equal(paint("abc", 0, 3), "[a]bc");
    });

    test("a cursor on the end of the row draws a marked space", () => {
      assert.equal(paint("abc", 3, 5), "abc[ ] ");
      assert.equal(paint("", 0, 2), "[ ] ");
    });

    test("pi-tui widths decide the layout, tabs count 3 columns", () => {
      assert.equal(paint("\tab", undefined, 5), "   ab");
      assert.equal(paint("漢字", undefined, 4), "漢字");
      assert.equal(paint("漢字", undefined, 3), "漢 ");
      assert.equal(paint("abcdef", undefined, 4), "abcd");
    });

    test("a combining mark stays in one cell", () => {
      const e = "e\u0301";
      assert.equal(paint(`a${e}b`, 1, 3), `a[${e}]b`);
    });

    test("search matches are marked", () => {
      assert.equal(
        paint("a match and match", undefined, 17, [
          { start: 2, end: 7 },
          { start: 12, end: 17 },
        ]),
        "a <match> and <match>",
      );
    });

    test("the match the cursor is in is marked apart from the others", () => {
      const slice = {
        top: 0,
        total: 1,
        pad: 0,
        rows: [
          {
            row: 0,
            text: "foo bar foo",
            cursorCol: 9,
            matches: [
              { start: 0, end: 3 },
              { start: 8, end: 11 },
            ],
          },
        ],
      };
      assert.equal(
        paintRows(slice, 11, 1, MARK_STYLE)[0],
        "<foo> bar =f=[o]=o=",
        "only the match the cursor is in is reversed",
      );
    });

    test("a selection is marked, and an empty selected row keeps one cell", () => {
      const slice = (text, selection) => ({
        top: 0,
        total: 1,
        rows: [{ row: 0, text, selection, matches: [] }],
      });
      assert.equal(
        paintRows(slice("abc", { start: 0, end: 2 }), 3, 1, MARK_STYLE)[0],
        "{ab}c",
      );
      assert.equal(
        paintRows(
          slice("", { start: 0, end: 1 }),
          3,
          1,
          MARK_STYLE,
        )[0].trimEnd(),
        "{ }",
        "one cell, not two",
      );
    });

    test("the cursor wins over the selection, which wins over a match", () => {
      const slice = {
        top: 0,
        total: 1,
        rows: [
          {
            row: 0,
            text: "abc",
            cursorCol: 1,
            selection: { start: 0, end: 3 },
            matches: [{ start: 0, end: 3 }],
          },
        ],
      };
      assert.equal(paintRows(slice, 3, 1, MARK_STYLE)[0], "{a}[b]{c}");
    });

    test("a styled row keeps the chat's colors and carries the mark", () => {
      const slice = {
        top: 0,
        total: 1,
        pad: 0,
        rows: [
          {
            row: 0,
            text: "red",
            styled: "\x1b[31mred\x1b[0m",
            cursorCol: 1,
            matches: [],
          },
        ],
      };
      const painted = paintRows(slice, 3, 1, MARK_STYLE)[0];
      assert.match(painted, /\x1b\[31m/, "the chat's color is still there");
      assert.equal(painted.replace(/\x1b\[[0-9;]*m/g, "").trimEnd(), "r[e]d");
    });

    test("a match on a styled row is marked inside the colors", () => {
      const slice = {
        top: 0,
        total: 1,
        pad: 0,
        rows: [
          {
            row: 0,
            text: "red",
            styled: "\x1b[31mred\x1b[0m",
            matches: [{ start: 0, end: 3 }],
          },
        ],
      };
      const painted = paintRows(slice, 3, 1, MARK_STYLE)[0];
      assert.equal(painted.replace(/\x1b\[[0-9;]*m/g, "").trimEnd(), "<red>");
    });

    test("a padded styled row marks the character, not Pi's pad", () => {
      const slice = {
        top: 0,
        total: 1,
        pad: 1,
        rows: [
          {
            row: 0,
            text: "red",
            styled: "\x1b[31m red\x1b[0m",
            matches: [{ start: 0, end: 3 }],
          },
        ],
      };
      const painted = paintRows(slice, 4, 1, MARK_STYLE)[0];
      assert.equal(
        painted.replace(/\x1b\[[0-9;]*m/g, "").trimEnd(),
        " <red>",
        "the pad keeps its column, unmarked",
      );
    });

    test("blank rows fill the height", () => {
      assert.deepEqual(
        paintRows({ top: 0, total: 0, rows: [] }, 3, 2, MARK_STYLE),
        ["   ", "   "],
      );
    });

    test("an unmarked styled row keeps colors, drops APC, expands tabs and clips wide chars", () => {
      const slice = {
        top: 0,
        total: 3,
        pad: 0,
        rows: [
          {
            row: 0,
            text: "ab",
            styled: `\x1b[32m${CURSOR_MARKER}ab\x1b[0m`,
            matches: [],
          },
          {
            row: 1,
            text: "\ta",
            styled: "\x1b[33m\ta\x1b[0m",
            matches: [],
          },
          {
            row: 2,
            text: "漢字",
            styled: "\x1b[34m漢字\x1b[0m",
            matches: [],
          },
        ],
      };
      const painted = paintRows(slice, 3, 3, MARK_STYLE);
      assert.match(painted[0], /\x1b\[32m/);
      assert.doesNotMatch(painted[0], /\x1b_pi:/);
      assert.equal(plain(painted[0]), "ab");
      assert.equal(visibleWidth(painted[0]), 3);
      assert.equal(plain(painted[1]), "");
      assert.equal(visibleWidth(painted[1]), 3, "tab fills the 3-column width");
      assert.equal(plain(painted[2]), "漢");
      assert.equal(visibleWidth(painted[2]), 3, "wide char clips and pads");
    });
  });

  describe("region", () => {
    const terminal = { rows: 24, columns: 80 };

    test("a chat box inside the terminal becomes the overlay margins", () => {
      assert.deepEqual(
        regionFromRect(
          { x: 2, y: 3, width: 40, height: 10 },
          { rows: 24, columns: 80 },
        ),
        { top: 3, left: 2, right: 38, bottom: 11, rows: 10, columns: 40 },
      );
    });

    test("a missing or impossible box names no region", () => {
      assert.equal(regionFromRect(undefined, terminal), undefined);
      assert.equal(
        regionFromRect({ x: 70, y: 0, width: 40, height: 5 }, terminal),
        undefined,
        "a box that leaves the terminal",
      );
      assert.equal(
        regionFromRect({ x: 0, y: 0, width: 0, height: 5 }, terminal),
        undefined,
        "an empty box",
      );
      assert.equal(
        regionFromRect({ x: 0.5, y: 0, width: 4, height: 5 }, terminal),
        undefined,
        "a box that is not on the grid",
      );
    });

    test("the scroll view's box is found wherever the layout puts it", () => {
      const scrollView = { id: "sv" };
      const layout = {
        root: {
          rect: { x: 0, y: 0, width: 80, height: 24 },
          children: [
            { rect: { x: 0, y: 1, width: 60, height: 10 }, scrollView },
          ],
        },
      };
      assert.deepEqual(findScrollRect(layout, scrollView), {
        x: 0,
        y: 1,
        width: 60,
        height: 10,
      });
      assert.equal(findScrollRect(layout, { id: "other" }), undefined);
    });

    test("the region is written into the overlay options in place, once", () => {
      const options = {
        anchor: "top-left",
        width: "100%",
        maxHeight: "100%",
        margin: {},
      };
      const region = regionFromRect(
        { x: 1, y: 2, width: 10, height: 5 },
        { rows: 24, columns: 20 },
      );
      assert.equal(applyMargin(options, region), true);
      assert.deepEqual(options, {
        anchor: "top-left",
        width: 10,
        maxHeight: 5,
        margin: { top: 2, right: 9, bottom: 17, left: 1 },
      });
      assert.equal(
        applyMargin(options, region),
        false,
        "the same region changes nothing",
      );
    });

    test("chatRegion reads the scroll view's box through the layout", () => {
      const scrollView = { id: "sv" };
      const tui = {
        terminal: { rows: 20, columns: 60 },
        getPrimaryScrollView: () => scrollView,
        currentLayout: {
          root: {
            children: [
              { rect: { x: 0, y: 2, width: 40, height: 8 }, scrollView },
            ],
          },
        },
      };
      assert.deepEqual(chatRegion(tui), {
        top: 2,
        left: 0,
        right: 20,
        bottom: 10,
        rows: 8,
        columns: 40,
      });
    });

    test("chatRegion names no region while Pi's layout does not place the chat", () => {
      const scrollView = { id: "sv" };
      const terminal = { rows: 20, columns: 60 };
      assert.equal(
        chatRegion({ terminal }),
        undefined,
        "no scroll view and no layout",
      );
      assert.equal(
        chatRegion({ terminal, currentLayout: {} }),
        undefined,
        "a layout without the chat's box",
      );
      assert.equal(
        chatRegion({
          terminal,
          getPrimaryScrollView: () => scrollView,
          currentLayout: undefined,
        }),
        undefined,
        "the scroll view, with no layout to place it in",
      );
      assert.equal(
        chatRegion({
          terminal,
          getPrimaryScrollView: () => scrollView,
          currentLayout: {
            root: {
              children: [
                { rect: { x: 0, y: 0, width: 80, height: 8 }, scrollView },
              ],
            },
          },
        }),
        undefined,
        "a box from a layout the terminal has outgrown",
      );
    });
  });

  describe("view", () => {
    const block = (rendered) => ({ render: () => rendered });

    /** One macrotask, enough for a resolved clipboard or opener promise. */
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    /** Rows without the attribute resets the painter adds after each mark. */
    const text = (rows) => rows.map((row) => row.replace(/\x1b\[0m/g, ""));

    /**
     * Mount the overlay on a fake chat.
     *
     * @param children - Chat blocks, each a `render()` function or several.
     * @param overrides - Dependencies to replace, such as the clipboard.
     */
    function mount(children, overrides = {}) {
      const several =
        Array.isArray(children) &&
        !children.every((child) => typeof child === "string");
      const blocks = several ? children : [block(children)];
      const chat = { render: () => [], children: blocks };
      const closed = [];
      const view = new ReaderView({
        rows: () => 4,
        columns: () => 20,
        scrolloff: 0,
        pad: 0,
        smartcase: true,
        sync: () => {},
        position: () => ({ top: 0, following: true }),
        lastCursor: () => undefined,
        chat: () => chat,
        showHardwareCursor: () => false,
        keys: keymap,
        normalize: (data) => normalizeKey(data, KEY_OPTIONS),
        copy: async () => {},
        open: async () => {},
        fold: () => null,
        foldAll: () => null,
        notify: () => {},
        style: MARK_STYLE,
        requestRender: () => {},
        close: (entry) => closed.push(entry),
        interrupt: () => {},
        paste: () => {},
        readClipboard: async () => null,
        leave: () => true,
        ...overrides,
      });
      return { view, chat, closed };
    }

    test("renders the chat rows with the cursor on the last line", () => {
      const { view } = mount(["one", "two"]);
      const rows = view.render(20);
      assert.equal(rows.length, 4, "the overlay fills the terminal");
      assert.match(
        text(rows)[1],
        /^\[t\]wo/,
        "the cursor starts on the last row",
      );
      assert.equal(rows[2].trim(), "");
    });

    test("the hardware cursor setting leaves the cursor cell to the terminal", () => {
      const off = mount(["one", "two"]);
      const painted = off.view.render(20);
      assert.doesNotMatch(painted.join(""), /\x1b_pi:/, "no marker by default");
      assert.match(text(painted)[1], /^\[t\]wo/, "the cell is painted");

      const on = mount(["one", "two"], { showHardwareCursor: () => true });
      const rows = on.view.render(20);
      const marked = rows.filter((row) => row.includes(CURSOR_MARKER));
      assert.equal(marked.length, 1, "one row carries the cursor marker");
      assert.match(
        plain(marked[0]),
        /^two/,
        "the marked cell keeps its colours",
      );
      assert.equal(
        visibleWidth(marked[0].slice(0, marked[0].indexOf(CURSOR_MARKER))),
        0,
        "the marker sits on the cursor cell",
      );
    });

    test("the query takes the hardware cursor while the box is up", () => {
      const { view } = mount(["one", "two", "one", "zzz"], {
        showHardwareCursor: () => true,
      });
      view.perform("searchForward");
      view.handleInput("o");
      const rows = view.render(20);
      assert.match(text(rows)[0], /^\[o\]ne/, "the preview keeps a drawn cell");
      const marked = rows.filter((row) => row.includes(CURSOR_MARKER));
      assert.equal(marked.length, 1, "the transcript cursor is not marked");
      assert.match(plain(marked[0]), /^│\/o /, "the query's cell is marked");
    });

    test("actions move the cursor and close the overlay", () => {
      const { view, closed } = mount(["one", "two"]);
      view.perform("up");
      assert.match(text(view.render(20))[0], /^\[o\]ne/);
      view.perform("close");
      assert.equal(closed.length, 1);
    });

    test("close leaves the reader and closeInsert leaves it asking for INSERT", () => {
      const closed = [];
      const { view } = mount(["one"], {
        close: (entry) => closed.push(entry),
      });
      view.perform("close");
      view.perform("closeInsert");
      view.perform("closeInsertAfter");
      assert.deepEqual(closed, ["normal", "insert", "append"]);
    });

    test("putAfter and putBefore hand the system clipboard to the prompt", async () => {
      const pasted = [];
      const { view } = mount(["alpha"], {
        readClipboard: async () => "copied elsewhere",
        paste: (register, after, count, cursor) =>
          pasted.push([register, after, count, cursor]),
      });
      view.perform("putAfter");
      view.perform("putBefore");
      view.perform("putAfter", 100);
      await tick();
      const elsewhere = { text: "copied elsewhere", shape: "char" };
      assert.deepEqual(pasted, [
        [elsewhere, true, 1, { row: 0, col: 0 }],
        [elsewhere, false, 1, { row: 0, col: 0 }],
        [elsewhere, true, 100, { row: 0, col: 0 }],
      ]);
    });

    test("a put waits for the yank's clipboard write before reading it", async () => {
      const pasted = [];
      let release;
      const written = new Promise((resolve) => {
        release = resolve;
      });
      let ready = false;
      const { view } = mount(["alpha"], {
        copy: async () => {
          await written;
          ready = true;
        },
        readClipboard: async () => (ready ? "alpha\n" : null),
        paste: (register, after, count, cursor) =>
          pasted.push([register, after, count, cursor]),
      });
      view.perform("yankLine");
      view.perform("putAfter");
      await tick();
      assert.deepEqual(pasted, [], "the read waits for the write");
      release();
      await tick();
      assert.deepEqual(pasted, [
        [{ text: "alpha\n", shape: "line" }, true, 1, { row: 0, col: 0 }],
      ]);
    });

    test("a put with an empty clipboard says so and keeps the reader open", async () => {
      const notices = [];
      const pasted = [];
      const { view, closed } = mount(["alpha"], {
        readClipboard: async () => null,
        paste: (...args) => pasted.push(args),
        notify: (text, level) => notices.push([text, level]),
      });
      view.perform("yankLine");
      view.perform("putAfter");
      await tick();
      assert.deepEqual(pasted, [], "an empty clipboard is not the last yank");
      assert.deepEqual(closed, []);
      assert.deepEqual(notices, [["Nothing to paste", "warning"]]);
    });

    test("a put with no clipboard to read falls back to the last yank", async () => {
      keepRegister("", "char");
      const pasted = [];
      const notices = [];
      const { view } = mount(["alpha"], {
        readClipboard: async () => undefined,
        paste: (text, after, count, cursor) =>
          pasted.push([text, after, count, cursor]),
        notify: (text, level) => notices.push([text, level]),
      });
      view.perform("putAfter");
      await tick();
      assert.deepEqual(notices, [["Nothing to paste", "warning"]]);
      assert.deepEqual(pasted, [], "no yank to fall back to either");

      view.perform("yankLine");
      view.perform("putAfter");
      view.perform("putBefore");
      await tick();
      const rows = { text: "alpha\n", shape: "line" };
      assert.deepEqual(pasted, [
        [rows, true, 1, { row: 0, col: 0 }],
        [rows, false, 1, { row: 0, col: 0 }],
      ]);
    });

    test("a put hands the prompt the shape its yank had", async () => {
      const pasted = [];
      const { view } = mount(["one", "two"], {
        readClipboard: async () => undefined,
        paste: (register) => pasted.push(register),
      });
      view.perform("fileStart");
      view.perform("selectBlock");
      view.perform("down");
      view.perform("right");
      view.perform("yank");
      view.perform("putAfter");
      await tick();
      assert.deepEqual(pasted, [{ text: "on\ntw", shape: "block" }]);
    });

    test("a clipboard read that fails is reported as a paste failure", async () => {
      const notices = [];
      const { view, closed } = mount(["alpha"], {
        readClipboard: async () => {
          throw new Error("no display");
        },
        notify: (text, level) => notices.push([text, level]),
      });
      view.perform("putAfter");
      await tick();
      assert.deepEqual(closed, []);
      assert.deepEqual(notices, [["Paste failed: no display", "error"]]);
    });

    test("quit and restart record what Pi should do, then close the reader", () => {
      const order = [];
      const { view } = mount(["one"], {
        close: () => order.push("close"),
        leave: (request) => order.push(request),
      });
      view.perform("quitForce");
      view.perform("restart", 9);
      assert.deepEqual(order, [
        { type: "quit", force: true },
        "close",
        { type: "restart", fresh: true, force: true },
        "close",
      ]);
    });

    test("interrupt aborts the response without closing the reader", () => {
      let interrupts = 0;
      const { view, closed } = mount(["one"], {
        interrupt: () => {
          interrupts += 1;
        },
      });
      view.perform("interrupt");
      assert.equal(interrupts, 1);
      assert.deepEqual(closed, []);
    });

    test("a quit or restart a running response blocks keeps the reader open", () => {
      const { view, closed } = mount(["one"], { leave: () => false });
      view.perform("quit");
      view.perform("restart");
      assert.deepEqual(closed, []);
    });

    test("yank copies the selection through the clipboard", async () => {
      const copied = [];
      const { view } = mount(["alpha"], {
        copy: async (text) => copied.push(text),
      });
      view.perform("select");
      view.perform("right");
      view.perform("right");
      view.perform("yank");
      await tick();
      assert.deepEqual(copied, ["alp"]);
    });

    test("the block object copies one thinking block or one response of an assistant message", async () => {
      const spacer = { render: () => [""] };
      const assistant = {
        setHideThinkingBlock() {},
        children: [
          {
            render: () => [],
            children: [
              spacer,
              { render: () => ["weighing it"] },
              spacer,
              { render: () => ["the answer", "and more"] },
            ],
          },
        ],
        render: () => ["", "weighing it", "", "the answer", "and more"],
      };
      const copied = [];
      const { view } = mount([assistant], {
        copy: async (text) => copied.push(text),
      });
      const copyBlock = () => {
        for (const token of [...tokensOf("yank"), ...objectTokens.innerBlock]) {
          view.handleInput(token);
        }
      };
      copyBlock();
      view.perform("up", 2);
      copyBlock();
      await tick();
      assert.deepEqual(copied, ["the answer\nand more\n", "weighing it\n"]);
    });

    test("a yank leaves Pi's left padding out of the copied text", async () => {
      const copied = [];
      const { view } = mount([" padded row"], {
        pad: 1,
        copy: async (text) => copied.push(text),
      });
      view.perform("yankLine");
      await tick();
      assert.deepEqual(copied, ["padded row\n"]);
    });

    test("a failing clipboard write is reported instead of thrown", async () => {
      const notices = [];
      const { view } = mount(["alpha"], {
        copy: async () => {
          throw new Error("no clipboard");
        },
        notify: (text, level) => notices.push([text, level]),
      });
      view.perform("yankLine");
      await tick();
      assert.deepEqual(notices, [["Copy failed: no clipboard", "error"]]);
    });

    test("openUri opens the link the chat drew under the cursor, not the label it shows", async () => {
      const opened = [];
      const drawn = `${hyperlink("https://example.com/x", "docs")} now`;
      const { view } = mount([block([drawn])], {
        open: async (target) => opened.push(target),
      });
      view.perform("openUri");
      await tick();
      assert.deepEqual(opened, [
        { type: "open-uri", uri: "https://example.com/x" },
      ]);
    });

    test("openUri hands the URI or path to the opener, and a failure is reported", async () => {
      const opened = [];
      const notices = [];
      const { view } = mount(["https://example.com/x"], {
        open: async (target) => opened.push(target),
        notify: (text, level) => notices.push([text, level]),
      });
      view.perform("openUri");
      await tick();
      assert.deepEqual(opened, [
        { type: "open-uri", uri: "https://example.com/x" },
      ]);
      assert.deepEqual(notices, []);

      const failing = mount(["https://example.com/x"], {
        open: async () => {
          throw new Error("no browser");
        },
        notify: (text, level) => notices.push([text, level]),
      });
      failing.view.perform("openUri");
      await tick();
      assert.deepEqual(notices, [["Open failed: no browser", "error"]]);
    });

    test("an operator with no target warns instead of doing nothing", () => {
      const notices = [];
      const { view } = mount([""], {
        notify: (text, level) => notices.push([text, level]),
      });
      view.handleInput("y");
      view.handleInput("f");
      view.handleInput("q");
      assert.deepEqual(notices, [["Nothing to yank", "warning"]]);
    });

    test("folding keeps the cursor where it was in the block", () => {
      const target = {
        expanded: false,
        setExpanded(next) {
          target.expanded = next;
        },
        render: () => (target.expanded ? ["b1", "b2", "b3"] : ["b1", "b2"]),
      };
      const notices = [];
      const { view } = mount([block(["a1", "a2"]), target], {
        fold: (folded, mode) => foldBlock(folded, mode, false),
        notify: (text, level) => notices.push([text, level]),
      });
      view.render(20);
      view.perform("toggleFold");
      const rows = view.render(20);
      assert.deepEqual(notices, [["Expanded block", "info"]]);
      assert.match(
        text(rows).join("\n"),
        /\[b\]2/,
        "the cursor keeps its row inside the block",
      );
      view.perform("toggleFold");
      assert.match(
        text(view.render(20)).join("\n"),
        /\[b\]2/,
        "and keeps it when the block folds back",
      );
    });

    test("a collapse that swallows the cursor's row leaves it in the block", () => {
      const target = {
        expanded: true,
        setExpanded(next) {
          target.expanded = next;
        },
        render: () => (target.expanded ? ["b1", "b2", "b3", "b4"] : ["b1"]),
      };
      const { view } = mount([block(["a1"]), target], {
        fold: (folded, mode) => foldBlock(folded, mode, false),
      });
      view.render(20);
      view.perform("fileStart");
      for (let step = 0; step < 3; step++) view.perform("down");
      assert.match(text(view.render(20)).join("\n"), /\[b\]3/);
      view.perform("closeFold");
      assert.match(
        text(view.render(20)).join("\n"),
        /\[b\]1/,
        "the cursor stops on the last row the block still draws",
      );
    });

    test("folding keeps the cursor's column", () => {
      const target = {
        expanded: false,
        setExpanded(next) {
          target.expanded = next;
        },
        render: () => (target.expanded ? ["bbbb cccc", "dddd"] : ["bbbb cccc"]),
      };
      const { view } = mount([block(["aa"]), target], {
        fold: (folded, mode) => foldBlock(folded, mode, false),
      });
      view.perform("lineEnd");
      view.perform("toggleFold");
      assert.match(
        text(view.render(20)).join("\n"),
        /bbbb ccc\[c\]/,
        "the cursor keeps its column on the row it kept",
      );
    });

    test("folding reaches a block Pi wrapped in a container", () => {
      const stacking = (children) => ({
        children,
        render: (width) => children.flatMap((child) => child.render(width)),
      });
      const target = {
        expanded: false,
        setExpanded(next) {
          target.expanded = next;
        },
        render: () => (target.expanded ? ["b1", "b2", "b3"] : ["b1", "b2"]),
      };
      const document = stacking([
        stacking([block(["pi header"])]),
        stacking([block(["a1", "a2"]), target]),
      ]);
      const notices = [];
      const { view } = mount([], {
        chat: () => document,
        fold: (folded, mode) => foldBlock(folded, mode, false),
        notify: (text) => notices.push(text),
      });
      view.render(20);
      assert.match(
        view
          .render(20)
          .map((row) => plain(row))
          .join("\n"),
        /\[b\]2/,
        "the reader starts on the last row, inside the wrapper",
      );
      view.perform("toggleFold");
      assert.deepEqual(notices, ["Expanded block"]);
      assert.match(
        view
          .render(20)
          .map((row) => plain(row))
          .join("\n"),
        /\[b\]2/,
        "the cursor stays on the row it was on",
      );
    });

    test("a row that folds nothing says nothing", () => {
      const notices = [];
      const { view } = mount(["a", "b"], {
        fold: () => null,
        notify: (text, level) => notices.push([text, level]),
      });
      view.perform("toggleFold");
      assert.deepEqual(notices, []);
    });

    test("zM and zR fold every block of the cursor's kind and keep the cursor in place", () => {
      const expandable = (...rows) => {
        const target = {
          expanded: true,
          setExpanded(next) {
            target.expanded = next;
          },
          render: () => (target.expanded ? rows : rows.slice(0, 1)),
        };
        return target;
      };
      const first = expandable("a1", "a2", "a3");
      const second = expandable("b1", "b2", "b3");
      const notices = [];
      const { view } = mount([first, second], {
        foldAll: (blocks, cursor, mode) =>
          foldAllBlocks(blocks, cursor, mode, false),
        notify: (text, level) => notices.push([text, level]),
      });
      view.render(20);
      view.perform("closeAllFolds");
      assert.deepEqual(notices, [["Collapsed blocks", "info"]]);
      assert.deepEqual([first.expanded, second.expanded], [false, false]);
      assert.match(
        text(view.render(20)).join("\n"),
        /\[b\]1/,
        "a collapse that swallows the cursor's row leaves it in the block",
      );
      view.perform("fileStart");
      view.perform("openAllFolds");
      assert.deepEqual(notices.at(-1), ["Expanded blocks", "info"]);
      assert.deepEqual([first.expanded, second.expanded], [true, true]);
      assert.match(
        text(view.render(20)).join("\n"),
        /\[a\]1/,
        "opening the blocks leaves the cursor on the row it was on",
      );
    });

    test("typing shows the search prompt in a box over the top rows", () => {
      const { view } = mount(["one", "two", "one", "zzz"]);
      view.perform("searchForward");
      view.handleInput("o");
      const rows = view.render(20).map((row) => plain(row));
      assert.equal(rows.length, 4, "the prompt costs no row of the transcript");
      assert.match(
        rows[0],
        /^\[o\]ne/,
        "the typing already moved the cursor to the first match",
      );
      assert.match(rows[1], /^┌─+┐$/, "the box starts below it");
      assert.match(rows[2], /^│\/o\[ \]/, "the query sits in the box");
      assert.match(rows[3], /^└─+┘$/);

      assert.match(
        plain(view.render(20)[2]),
        /1\/3/,
        "the box counts the matches as the query is typed",
      );

      view.handleInput("123456789012345678901");
      assert.match(plain(view.render(20)[2]), /No matches/);
      const long = plain(view.render(20)[2]);
      assert.match(
        plain(view.render(20)[0]),
        /^one/,
        "a query with no match leaves the cursor where it started",
      );
      assert.doesNotMatch(
        long,
        /^│\//,
        "a long query drops its head, not its end",
      );
      assert.match(long, /901\[/, "the end of the query keeps the cursor");
    });

    test("the match counter follows the preview steps", () => {
      const { view } = mount(["one two one", "zzz one"]);
      view.perform("fileStart");
      view.perform("searchForward");
      for (const char of "one") view.handleInput(char);
      const box = () => plain(view.render(20)[2]);
      assert.match(
        box(),
        /2\/3/,
        "the typing already sits on the second match",
      );
      view.handleInput("\x07");
      assert.match(box(), /3\/3/, "ctrl+g steps the preview forward");
      view.handleInput("\x07");
      assert.match(box(), /1\/3/, "stepping past the last match wraps");
      view.handleInput("\x14");
      assert.match(box(), /3\/3/, "ctrl+t steps it back");
    });

    test("the reader keeps the configured scrolloff", () => {
      const buffer = Array.from({ length: 30 }, (_, index) => `row ${index}`);
      const { view } = mount(buffer, { rows: () => 10, scrolloff: 3 });
      view.perform("fileStart");
      for (let step = 0; step < 7; step++) view.perform("down");
      const rows = text(view.render(20));
      assert.match(rows[0], /^row 1/, "the viewport started scrolling");
      assert.match(
        rows.join("\n"),
        /\[r\]ow 7/,
        "three rows stay below the cursor",
      );
      assert.equal(rows.length, 10, "the viewport is full");
    });

    test("the reader opens where the chat is scrolled, not at the end", () => {
      const buffer = Array.from({ length: 20 }, (_, index) => `row ${index}`);
      const synced = [];
      const { view } = mount(buffer, {
        rows: () => 5,
        sync: (top, following) => synced.push([top, following]),
        position: () => ({ top: 8, following: false }),
      });
      const rows = text(view.render(20));
      assert.match(rows[0], /^row 8/, "the viewport is the one it had");
      assert.match(
        rows[4],
        /^\[r\]ow 12/,
        "and the cursor sits at the end of it",
      );
      assert.deepEqual(
        synced.at(-1),
        [8, false],
        "opening the reader does not scroll the chat",
      );
    });

    test("entering with scrolloff keeps the viewport and does not scroll", () => {
      const buffer = Array.from({ length: 30 }, (_, index) => `row ${index}`);
      const { view } = mount(buffer, {
        rows: () => 8,
        scrolloff: 2,
        position: () => ({ top: 10, following: false }),
      });
      const opened = text(view.render(20));
      assert.match(opened[0], /^row 10/, "the chat's top row stays on top");
      assert.match(
        opened[5],
        /^\[r\]ow 15/,
        "the cursor sits at the end of the view, a margin clear of it",
      );
      view.perform("up");
      assert.match(
        text(view.render(20))[0],
        /^row 10/,
        "moving up from there scrolls nothing",
      );
    });

    test("zt and zb stop a scrolloff short of the edge", () => {
      const buffer = Array.from({ length: 30 }, (_, index) => `row ${index}`);
      const { view } = mount(buffer, { rows: () => 8, scrolloff: 2 });
      view.perform("fileStart");
      for (let step = 0; step < 10; step++) view.perform("down");

      view.perform("topLine");
      let rows = text(view.render(20));
      assert.match(rows[0], /^row 8/, "two rows stay above the cursor");
      assert.match(rows[2], /^\[r\]ow 10/);

      view.perform("bottomLine");
      rows = text(view.render(20));
      assert.match(rows[5], /^\[r\]ow 10/, "and two below it");
      assert.match(rows[7], /^row 12/);
    });

    test("a re-read leaves an explicit placement alone", () => {
      const buffer = Array.from({ length: 30 }, (_, index) => `row ${index}`);
      const { view } = mount(buffer, { rows: () => 8, scrolloff: 2 });
      view.perform("fileStart");
      for (let step = 0; step < 10; step++) view.perform("down");
      view.perform("topLine");
      const placed = text(view.render(20))[2];
      assert.match(placed, /^\[r\]ow 10/);
      assert.match(
        text(view.render(20))[2],
        /^\[r\]ow 10/,
        "and the next read does not push the margin back in",
      );
    });

    test("re-entering puts the cursor back as vim would", () => {
      const buffer = Array.from({ length: 30 }, (_, index) => `row ${index}`);
      let at = { top: 10, following: false };
      let remembered;
      const open = () => {
        const { view } = mount(buffer, {
          rows: () => 8,
          scrolloff: 2,
          position: () => at,
          lastCursor: () => remembered,
          close: (_entry, cursor) => {
            remembered = cursor;
          },
        });
        view.render(20);
        return view;
      };

      const first = open();
      first.perform("up");
      first.perform("up");
      first.perform("close");
      assert.deepEqual(
        remembered,
        { row: 13, col: 0 },
        "the cursor is remembered",
      );

      assert.match(
        text(open().render(20))[3],
        /^\[r\]ow 13/,
        "within the view, the cursor goes back where it was",
      );

      at = { top: 20, following: false };
      assert.match(
        text(open().render(20))[2],
        /^\[r\]ow 22/,
        "above the view, it lands a scrolloff below the top",
      );

      at = { top: 0, following: false };
      assert.match(
        text(open().render(20))[5],
        /^\[r\]ow 5/,
        "below the view, it lands a scrolloff above the bottom",
      );
    });

    test("a chat that was following still opens at its end", () => {
      const buffer = Array.from({ length: 20 }, (_, index) => `row ${index}`);
      const synced = [];
      const { view } = mount(buffer, {
        rows: () => 5,
        sync: (top, following) => synced.push([top, following]),
        position: () => ({ top: 15, following: true }),
      });
      const rows = text(view.render(20));
      assert.match(rows[4], /^\[r\]ow 19/, "the cursor sits on the last row");
      assert.deepEqual(synced.at(-1), [15, true]);
    });

    test("the reader keeps the chat's scroll view in step for the ruler", () => {
      const buffer = Array.from({ length: 10 }, (_, index) => `row ${index}`);
      const synced = [];
      const { view } = mount(buffer, {
        rows: () => 3,
        sync: (top, following) => synced.push([top, following]),
      });
      assert.deepEqual(synced.at(-1), [7, true], "opens following the end");
      view.perform("fileStart");
      assert.deepEqual(synced.at(-1), [0, false]);
      view.perform("halfPageDown");
      assert.deepEqual(synced.at(-1), [1, false]);
      view.perform("fileEnd");
      assert.deepEqual(synced.at(-1), [7, true]);
      const before = synced.length;
      view.perform("down");
      assert.equal(
        synced.length,
        before,
        "a move that scrolls nothing says nothing",
      );
    });

    test("the wheel scrolls the reader and the next frame shows the new top", () => {
      const { view } = mount(["a", "b", "c", "d", "e", "f"]);
      assert.match(view.render(20)[0], /^c/, "starts at the end of the chat");
      view.handleMouse({ type: "wheel", wheelDelta: -2 });
      assert.match(view.render(20)[0], /^a/, "two rows up");
    });

    test("a click puts the cursor on the cell under it", () => {
      const { view } = mount(["alpha", "bravo", "charlie"]);
      view.render(20);
      const click = { type: "click", button: "left" };
      view.handleMouse({ ...click, x: 2, y: 0 });
      assert.match(text(view.render(20))[0], /^al\[p\]ha/);
      view.handleMouse({ ...click, x: 12, y: 1 });
      assert.match(
        text(view.render(20))[1],
        /^brav\[o\]/,
        "past the row's end",
      );
    });

    test("a click drops Pi's left padding before counting columns", () => {
      const { view } = mount([" padded row"], { pad: 1 });
      view.render(20);
      view.handleMouse({ type: "click", button: "left", x: 2, y: 0 });
      assert.match(text(view.render(20))[0].trimEnd(), /^ p\[a\]dded row$/);
    });

    test("a click on the chat opens the reader on the cell it hit", () => {
      const { view } = mount(["alpha", "bravo", "charlie"], {
        startClick: { x: 2, y: 1 },
      });
      assert.match(text(view.render(20))[1], /^br\[a\]vo/);
    });

    test("a click moves the cursor only where no block takes it", () => {
      const offered = [];
      const { view } = mount(["alpha", "bravo", "charlie"], {
        offerClick: (event) => {
          offered.push(event.screenY);
          return event.screenY === 101 ? { handled: true } : undefined;
        },
      });
      view.render(20);
      view.perform("fileStart");
      const leftClick = { type: "click", button: "left", x: 0, screenX: 0 };
      view.handleMouse({ ...leftClick, y: 1, screenY: 101 });
      assert.match(
        text(view.render(20))[0],
        /^\[a\]lpha/,
        "a block took this click, so the cursor stays where it was",
      );
      view.handleMouse({ ...leftClick, x: 2, y: 2, screenY: 102 });
      assert.match(
        text(view.render(20))[2],
        /^ch\[a\]rlie/,
        "no block took this one, so the cursor moves under the pointer",
      );
      assert.deepEqual(
        offered,
        [101, 102],
        "every click is offered to the chat first, as the screen reported it",
      );
    });

    test("the clicked cell is read in the rows the chat shows", () => {
      const { view } = mount(["alpha", "bravo", "charlie", "delta"], {
        rows: () => 2,
        position: () => ({ top: 1, following: false }),
        startClick: { x: 0, y: 0 },
      });
      assert.match(
        text(view.render(20))[0],
        /^\[b\]ravo/,
        "the chat's own scroll offset moves the row, not the cursor's",
      );
    });

    test("clicks other than the left button are left alone", () => {
      const { view } = mount(["alpha", "bravo"]);
      view.render(20);
      assert.equal(
        view.handleMouse({ type: "click", button: "right", x: 0, y: 0 }),
        undefined,
      );
      assert.match(text(view.render(20))[1], /^\[b\]ravo/, "cursor stays");
    });

    test("live appends, removals and width changes invalidate the cached transcript", () => {
      const dynamic = {
        render: (width) => (width < 10 ? ["narrow", "wrap"] : ["wide"]),
      };
      const { view, chat } = mount([block(["one"]), dynamic]);
      assert.match(text(view.render(20))[1], /^\[w\]ide/);

      chat.children.push(block(["added"]));
      assert.match(text(view.render(20))[2], /^\[a\]dded/, "appended block");

      chat.children.pop();
      assert.match(text(view.render(20))[1], /^\[w\]ide/, "removed block");

      assert.match(
        text(view.render(8))[2],
        /^\[w\]rap/,
        "width change re-reads",
      );
    });

    test("text that arrives in one chunk types into the query", () => {
      /** The query line of a search opened on a fresh reader, after `chunks`. */
      const query = (...chunks) => {
        const { view } = mount(["你好 𠮷", "tail", "end", "more"]);
        view.perform("fileStart");
        view.perform("searchForward");
        for (const chunk of chunks) view.handleInput(chunk);
        return plain(view.render(20)[2]);
      };
      assert.match(
        query("你好"),
        /│\/你好/,
        "an IME commit of several characters",
      );
      assert.match(
        query("\x1b[200~你好\x1b[201~"),
        /│\/你好/,
        "a bracketed paste",
      );
      assert.match(
        query("\ud842", "\udfb7"),
        /│\/𠮷/,
        "the halves of a character the terminal split",
      );
      assert.doesNotMatch(
        query("\x1b[99X"),
        /99X/,
        "an escape sequence is a key",
      );
    });

    test("the live search counter updates when chat rows arrive mid-search", () => {
      const { view, chat } = mount(["alpha", "beta", "alpha", "tail"]);
      view.perform("fileStart");
      view.perform("searchForward");
      view.handleInput("a");
      view.handleInput("l");
      assert.match(plain(view.render(20)[2]), /2\/2/);
      chat.children.push(block(["alpha"]));
      assert.match(plain(view.render(20)[2]), /2\/3/);
    });
  });

  describe("marks finder", () => {
    /** A theme that paints nothing, so rendered columns read as plain text. */
    const PLAIN_THEME = {
      fg: (_color, text) => text,
      bg: (_color, text) => text,
      bold: (text) => text,
      inverse: (text) => text,
    };

    /** A finder over `marks`, with the mark it finishes on. */
    function finder(marks) {
      const chosen = [];
      const view = new MarksFinder(
        PLAIN_THEME,
        new KeybindingsManager(TUI_KEYBINDINGS),
        marks,
        (mark) => chosen.push(mark),
      );
      return { view, chosen };
    }

    const marks = new Map([
      [
        "a",
        {
          pos: { row: 0, col: 0 },
          text: "hello there",
          entry: null,
          offset: 0,
        },
      ],
      [
        "b",
        {
          pos: { row: 11, col: 3 },
          text: "another line",
          entry: null,
          offset: 0,
        },
      ],
    ]);

    /** The mark rows a finder draws, as a reader sees them. */
    const bodyOf = (view) =>
      view
        .render(40)
        .map(plain)
        .filter((row) => /\d+:\d+/.test(row));

    test("lists mark, line:col and text in aligned columns", () => {
      const { view } = finder(marks);
      const body = bodyOf(view);
      assert.equal(body.length, 2, "one row per mark and no other line");
      // The place column is right-aligned to the widest one, so the row text
      // starts in the same column on every row.
      assert.equal(
        body[0].indexOf("hello there"),
        body[1].indexOf("another line"),
      );
      assert.equal(
        body[0].indexOf("1:1") + "1:1".length,
        body[1].indexOf("12:4") + "12:4".length,
      );
      assert.match(body[0], /^\s*(›| ) a\s+1:1 hello there$/);
      assert.match(body[1], /^\s*(›| ) b\s+12:4 another line$/);
    });

    test("typing narrows the marks with fuzzy matching", () => {
      const { view } = finder(marks);
      for (const char of "ano") view.handleInput(char);
      const body = bodyOf(view);
      assert.equal(body.length, 1);
      assert.match(body[0], /another line/);
    });

    test("the query line has the readline keys of every other Pi finder", () => {
      const { view } = finder(marks);
      const type = (text) => {
        for (const char of text) view.handleInput(char);
      };
      type("another");
      assert.equal(bodyOf(view).length, 1, "typing narrows to one mark");
      view.handleInput("\x17"); // ctrl+w: delete the word before the cursor
      assert.equal(bodyOf(view).length, 2, "ctrl+w empties the query again");
      type("another");
      view.handleInput("\x01"); // ctrl+a: to the line start
      type("x");
      assert.equal(
        bodyOf(view).length,
        0,
        "the character went in at the start",
      );
      assert.match(view.render(40).map(plain).join("\n"), /> xanother/);
      view.handleInput("\x0b"); // ctrl+k: delete to the line end
      assert.equal(bodyOf(view).length, 0, "only the typed x is left");
      assert.match(view.render(40).map(plain).join("\n"), /^\s*> x$/m);
      view.handleInput("\x15"); // ctrl+u: delete to the line start
      assert.equal(bodyOf(view).length, 2);
    });

    test("confirm finishes with the selected mark and cancel reports none", () => {
      const first = finder(marks);
      first.view.render(40);
      first.view.handleInput("\r");
      assert.deepEqual(first.chosen, ["a"]);

      const cancelled = finder(marks);
      cancelled.view.handleInput("\x1b");
      assert.deepEqual(cancelled.chosen, [undefined]);
    });
  });

  describe("prompt editor", () => {
    const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
    const theme = { borderColor: (text) => text, selectList: {} };
    /** Row the prompt bar's top rule is drawn at in these tests' frame. */
    const BAR_ROW = 20;
    const SEP = "\u0000";

    /**
     * A TUI stand-in: the terminal, Pi's last layout frame with the editor's
     * container box in it, and the overlay stack the search box lands on.
     *
     * @param overlays - Overlays shown, which the tests read and hide.
     * @param editor - Holds the editor once it is built; the container holds it.
     * @param options - `columns` of the terminal, and `layout: false` for a TUI
     *   that keeps no layout frame, as Pi's plain renderer does not.
     */
    function tui(overlays, editor, options = {}) {
      const columns = options.columns ?? 80;
      // Pi draws the editor inside a container, and the frame carries the
      // container's box: the editor has no layout node of its own.
      const holder = {
        get children() {
          return editor.current === undefined ? [] : [editor.current];
        },
      };
      return {
        terminal: { rows: 24, columns },
        requestRender() {},
        /** The transcript's scroll view, which holds the chat a click lands on. */
        getPrimaryScrollView() {
          return options.chat === undefined
            ? undefined
            : { child: options.chat };
        },
        get currentLayout() {
          if (options.layout === false) return undefined;
          return {
            root: {
              component: { kind: "root" },
              rect: { x: 0, y: 0, width: columns, height: 24 },
              children: [
                {
                  component: holder,
                  rect: { x: 0, y: BAR_ROW, width: columns, height: 3 },
                  children: [],
                },
              ],
            },
          };
        },
        showOverlay(component, overlayOptions) {
          const overlay = {
            component,
            options: overlayOptions,
            hidden: false,
            hide() {
              overlay.hidden = true;
            },
          };
          overlays.push(overlay);
          return overlay;
        },
      };
    }

    /** The terminal bytes for one key token, as the editor decodes them. */
    function bytes(token) {
      if (token.length === 1) return token;
      if (token === "space") return " ";
      if (token === "escape") return "\x1b";
      if (token === "enter") return "\r";
      if (token === "shift+enter") return "\x1b[13;2u";
      if (token === "tab") return "\t";
      if (token === "backspace") return "\x7f";
      if (token === "delete") return "\x1b[3~";
      if (token === "home") return "\x1bOH";
      if (token === "end") return "\x1bOF";
      if (token === "up") return "\x1b[A";
      if (token === "down") return "\x1b[B";
      if (token.startsWith("ctrl+") && token.length === 6) {
        return String.fromCharCode(token[5].toUpperCase().charCodeAt(0) - 64);
      }
      if (token.startsWith("alt+")) {
        return `\x1b${bytes(token.slice(4))}`;
      }
      throw new Error(`test cannot send ${token}`);
    }

    /**
     * A prompt editor wrapped by the extension, with a real Pi editor behind
     * it and the host's clipboard, copy and notices recorded.
     */
    function open(options = {}) {
      keepRegister("", "char");
      const calls = {
        entered: 0,
        enteredAt: [],
        toPrompt: 0,
        copied: [],
        notified: [],
        left: [],
        interrupted: 0,
        clipboard: options.clipboard,
        overlays: [],
      };
      const ref = { current: undefined };
      const editor = new Editor(tui(calls.overlays, ref, options), theme);
      ref.current = editor;
      let factory = () => editor;
      const ui = {
        getEditorComponent: () => factory,
        setEditorComponent: (next) => {
          factory = next;
        },
      };
      const keys = options.keys ?? compilePrompt({}, {}, keybindings);
      installPromptEntry(
        ui,
        (at) => {
          calls.entered += 1;
          calls.enteredAt.push(at);
        },
        {
          keys,
          shiftwidth: options.shiftwidth,
          textwidth: options.textwidth,
          autowrap: options.autowrap,
          smartindent: options.smartindent,
          borderTop: options.borderTop,
          borderBottom: options.borderBottom,
          readClipboard: options.readClipboard ?? (async () => calls.clipboard),
          copy:
            options.copy ??
            (async (text) => {
              calls.copied.push(text);
            }),
          notify: (text, level) => {
            calls.notified.push([text, level]);
          },
          interrupt: () => {
            calls.interrupted += 1;
          },
          leave: (request) => {
            calls.left.push(request);
            return options.leave === undefined || options.leave(request);
          },
          toPrompt: () => {
            calls.toPrompt += 1;
          },
        },
      );
      const wrapped = factory();
      /**
       * The tokens bound to `action`, from the first of `maps` that binds it.
       *
       * @param maps - Mode maps to search, NORMAL and the selections by default.
       */
      const tokensFor = (action, maps = [keys.n, keys.x, keys.i]) => {
        for (const map of maps) {
          for (const [joined, owner] of map.actions) {
            if (owner.name === action) return joined.split(SEP);
          }
        }
        throw new Error(`no key is bound to ${action}`);
      };
      /** Press `action`'s keys, read from the mode map a state dispatches. */
      const pressIn = (maps, action) => {
        for (const token of tokensFor(action, maps)) {
          wrapped.handleInput(bytes(token));
        }
      };
      /** Press one key token, as one key of `action`'s sequence. */
      const tap = (token) => wrapped.handleInput(bytes(token));
      const press = (action, count) => {
        if (count !== undefined) {
          for (const digit of String(count)) wrapped.handleInput(digit);
        }
        pressIn([keys.n, keys.x], action);
      };
      const piPress = (binding) => {
        const [key] = keybindings.getKeys(binding);
        if (key === undefined) {
          throw new Error(`no Pi key is bound to ${binding}`);
        }
        wrapped.handleInput(bytes(key));
      };
      return {
        editor,
        wrapped,
        keys,
        calls,
        press,
        piPress,
        tokensFor,
        pressIn,
        tap,
        type: (text) => {
          for (const char of text) wrapped.handleInput(char);
        },
        leave: () => wrapped.handleInput("\x1b"),
        text: () => editor.getText(),
        cursor: () => editor.getCursor(),
      };
    }

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    test("insert mode stays Pi's own editor", () => {
      const at = open();
      at.type("alpha beta");
      at.piPress("tui.editor.deleteCharBackward");
      assert.equal(at.text(), "alpha bet");
      at.piPress("tui.editor.cursorLineEnd");
      at.type(" gamma");
      assert.equal(at.text(), "alpha bet gamma");
      assert.deepEqual(at.cursor(), { line: 0, col: 15 });
    });

    test("INSERT paints the bar's two borders, NORMAL keeps Pi's colour", () => {
      const top = (text) => `T${text}t`;
      const bottom = (text) => `B${text}b`;
      const at = open({ borderTop: top, borderBottom: bottom });
      const rule = "─".repeat(10);

      const inserted = at.editor.render(10);
      assert.equal(inserted[0], `T${rule}t`, "upper line");
      assert.equal(inserted.at(-1), `B${rule}b`, "lower line");

      at.leave();
      const normal = at.editor.render(10);
      assert.equal(normal[0], rule, "Pi's own colour is back");
      assert.equal(normal.at(-1), rule);
    });

    test("borderPaint reads a palette token, then a colour value", () => {
      const theme = {
        colors: { thinkingMedium: { kind: "rgb", r: 97, g: 133, b: 204 } },
        style: (text, { fg }) => `[${fg.r},${fg.g},${fg.b}]${text}`,
      };
      assert.equal(
        borderPaint(theme, "top", "thinkingMedium")("x"),
        "[97,133,204]x",
        "the theme's own medium-thinking colour",
      );
      assert.equal(
        borderPaint(theme, "top", "#0000ff")("x"),
        "[0,0,255]x",
        "a literal bypasses the palette",
      );
      assert.throws(
        () => borderPaint(theme, "bottom", "orange"),
        /vimify\.opts\.insertBorder\.bottom/,
        "an unknown token names the line",
      );
    });

    test("normal mode moves the caret with the reader's motions", () => {
      const at = open();
      at.type("one two\nthree four");
      at.leave();
      at.press("fileStart");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
      at.press("wordNext");
      assert.deepEqual(at.cursor(), { line: 0, col: 4 });
      at.press("lineEnd");
      assert.deepEqual(at.cursor(), { line: 0, col: 6 });
      at.press("down");
      assert.equal(at.cursor().line, 1);
      at.press("fileEnd");
      assert.deepEqual(at.cursor(), { line: 1, col: 0 });
      at.press("lineEnd");
      assert.deepEqual(at.cursor(), { line: 1, col: 9 });
      assert.equal(at.text(), "one two\nthree four", "moving never types");
    });

    test("the cancel key leaves INSERT for NORMAL, as escape does", () => {
      const at = open({ keys: readConfig({}).keys.prompt });
      at.type("alpha beta");
      const typed = at.cursor();
      at.pressIn([at.keys.i], "cancel");
      assert.deepEqual(
        at.cursor(),
        { line: typed.line, col: typed.col - 1 },
        "the caret steps back onto the previous character",
      );
      at.press("fileStart");
      assert.equal(
        at.text(),
        "alpha beta",
        "NORMAL runs the keys, so nothing types",
      );
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
    });

    test("the cancel key also leaves REPLACE for NORMAL", () => {
      const at = open({ keys: readConfig({}).keys.prompt });
      at.type("abc");
      at.leave();
      at.press("fileStart");
      at.press("replaceMode");
      at.type("X");
      at.pressIn([at.keys.i], "cancel");
      at.press("fileStart");
      assert.equal(at.text(), "Xbc");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
    });

    test("the cancel key twice interrupts from INSERT", () => {
      const at = open({ keys: readConfig({}).keys.prompt });
      at.type("alpha");
      at.pressIn([at.keys.i], "cancel");
      assert.equal(at.calls.interrupted, 0, "the first leaves INSERT");
      at.press("interrupt");
      assert.equal(at.calls.interrupted, 1);
      assert.equal(at.text(), "alpha");
    });

    /** INSERT's keys with `overrides` alone on each action they name. */
    const insertOn = (overrides) =>
      compileEditorKeys(
        { i: byKey(defaultsByName("prompt", "i"), overrides) },
        keybindings,
      ).i;

    test("a sequence bound in INSERT runs its action", () => {
      const keys = readConfig({
        vimify: {
          keys: {
            prompt: {
              i: byKey(defaultsByName("prompt", "i"), {
                cancel: "fd",
                toTranscript: "gj",
              }),
            },
          },
        },
      }).keys.prompt;
      const at = open({ keys });
      at.type("alpha");
      const [first, second] = at.tokensFor("cancel", [at.keys.i]);
      at.tap(first);
      assert.equal(at.text(), "alpha", "the sequence's first key is held");
      at.tap(second);
      assert.equal(at.text(), "alpha", "a sequence types nothing");
      assert.deepEqual(
        at.cursor(),
        { line: 0, col: 4 },
        "leaving steps back onto the previous character",
      );
      at.press("insertBefore");
      at.pressIn([at.keys.i], "toTranscript");
      assert.equal(at.calls.entered, 1, "the other sequence opened the reader");
      assert.equal(at.text(), "alpha", "opening the reader typed nothing");
    });

    test("keys held for a sequence type in INSERT mode unless one completes it", () => {
      const keys = compilePrompt();
      const at = open({ keys: { ...keys, i: insertOn({ cancel: "fgd" }) } });
      const tokens = at.tokensFor("cancel", [at.keys.i]);
      at.type("a");
      at.tap(tokens[0]);
      at.tap(tokens[1]);
      assert.equal(at.text(), "a", "the keys held so far never type");
      at.tap("3");
      assert.equal(at.text(), "afg3", "the held keys were text after all");
      at.wrapped.handleInput(tokens.map(bytes).join(""));
      assert.equal(at.text(), "afg3", "a chunk completes the sequence");
      at.press("fileStart");
      assert.deepEqual(
        at.cursor(),
        { line: 0, col: 0 },
        "the sequence left INSERT",
      );
    });

    test("an unmapped key still types past a held key", () => {
      const keys = compilePrompt();
      const at = open({ keys: { ...keys, i: insertOn({ cancel: "fd" }) } });
      const [first] = at.tokensFor("cancel", [at.keys.i]);
      at.type("a");
      at.tap(first);
      at.wrapped.handleInput("\x1b[200~hello\x1b[201~");
      assert.equal(at.text(), "afhello", "the held key typed before the paste");
    });

    test("a command key runs its command without leaving INSERT", () => {
      const keys = compilePrompt();
      const at = open({
        keys: {
          ...keys,
          i: insertOn({
            lineStart: "<home>",
            delete: "d",
            fileStart: "dw",
          }),
        },
      });
      at.type("one two");
      at.pressIn([at.keys.i], "lineStart");
      assert.equal(at.text(), "one two", "the motion typed nothing");
      at.pressIn([at.keys.i], "delete");
      at.press("wordNext");
      assert.equal(
        at.text(),
        "two",
        "the motion after the operator came from NORMAL",
      );
      at.type("2");
      assert.equal(at.text(), "2two", "INSERT typed on, and a digit is text");
    });

    test("a command's character argument is the key after it", () => {
      const keys = compilePrompt();
      const at = open({
        keys: {
          ...keys,
          i: insertOn({
            lineStart: "<home>",
            charNext: "<end>",
            replaceChar: "<delete>",
          }),
        },
      });
      at.type("abc");
      at.pressIn([at.keys.i], "lineStart");
      at.pressIn([at.keys.i], "charNext");
      at.type("c");
      assert.equal(at.text(), "abc", "a character argument never types");
      at.pressIn([at.keys.i], "replaceChar");
      at.type("X");
      assert.equal(
        at.text(),
        "abX",
        "the character replaced the one under the caret",
      );
    });

    test("an operator's doubled key comes from the INSERT table", () => {
      const keys = compilePrompt();
      const at = open({
        keys: { ...keys, i: insertOn({ delete: "<delete>" }) },
      });
      at.type("one\ntwo");
      const [key] = at.tokensFor("delete", [at.keys.i]);
      at.tap(key);
      at.tap(key);
      assert.equal(at.text(), "one", "the doubled operator covered its row");
      at.type("X");
      assert.equal(at.text(), "Xone", "INSERT went on at the row it left");
    });

    test("a command that leaves INSERT hands the keys to its mode", async () => {
      const keys = compilePrompt();
      const at = open({ keys: { ...keys, i: insertOn({ select: "<home>" }) } });
      at.type("alpha");
      at.pressIn([at.keys.i], "select");
      assert.deepEqual(
        at.cursor(),
        { line: 0, col: 4 },
        "the caret named a character again",
      );
      at.press("lineEnd");
      at.press("yank");
      await tick();
      assert.deepEqual(
        at.calls.copied,
        ["a"],
        "the selection's keys ran as NORMAL's",
      );
    });

    test("the repeat action bound in INSERT replays the last change once", () => {
      const keys = compilePrompt();
      const at = open({
        keys: { ...keys, i: insertOn({ repeatChange: "<home>" }) },
      });
      at.type("one");
      at.pressIn([at.keys.i], "cancel");
      at.press("fileStart");
      at.press("insertBefore");
      at.type("ab");
      at.pressIn([at.keys.i], "cancel");
      at.press("fileStart");
      at.press("insertBefore");
      at.pressIn([at.keys.i], "repeatChange");
      assert.equal(at.text(), "ababone", "the change replayed once");
      at.type("X");
      assert.equal(at.text(), "aXbabone", "INSERT typed on after the repeat");
    });

    test("a command that leaves INSERT keeps the insert for the repeat action", () => {
      const keys = compilePrompt();
      const at = open({ keys: { ...keys, i: insertOn({ select: "<home>" }) } });
      at.type("one");
      at.pressIn([at.keys.i], "cancel");
      at.press("insertLineEnd");
      at.type("XY");
      at.pressIn([at.keys.i], "select");
      at.press("cancel");
      assert.deepEqual(
        at.cursor(),
        { line: 0, col: 4 },
        "the caret is on the last typed character",
      );
      at.press("repeatChange");
      assert.equal(
        at.text(),
        "oneXYXY",
        "the insert the command ended repeats",
      );
    });

    test("a search started in INSERT keeps the change the repeat action repeats", () => {
      const keys = compilePrompt();
      const at = open({
        keys: { ...keys, i: insertOn({ searchForward: "<home>" }) },
      });
      at.type("foo bar foo");
      at.pressIn([at.keys.i], "cancel");
      at.press("insertLineEnd");
      at.pressIn([at.keys.i], "searchForward");
      at.type("bar");
      at.piPress("tui.input.submit");
      at.type("X");
      at.pressIn([at.keys.i], "cancel");
      assert.equal(at.text(), "foo Xbar foo");
      at.press("fileStart");
      at.press("repeatChange");
      assert.equal(
        at.text(),
        "foo Xbar fooX",
        "the repeat typed the insert, not the search",
      );
    });

    test("the interrupt key aborts in NORMAL and leaves a prompt selection instead", () => {
      const keys = readConfig({}).keys.prompt;
      const at = open({ keys });
      at.type("alpha");
      at.leave();
      at.press("interrupt");
      assert.equal(at.calls.interrupted, 1);
      assert.equal(at.text(), "alpha", "interrupting never edits");

      at.press("select");
      at.press("interrupt");
      assert.equal(
        at.calls.interrupted,
        1,
        "the selection leaves before interrupting",
      );
      at.press("interrupt");
      assert.equal(at.calls.interrupted, 2, "the next one interrupts again");
    });

    test("text objects take the prompt's own keys too", () => {
      const keys = compilePrompt({}, { innerWord: "qw" });
      const at = open({ keys });
      at.type("alpha beta");
      at.leave();
      at.press("fileStart");
      for (const key of ["d", "q", "w"]) at.wrapped.handleInput(key);
      assert.equal(at.text(), " beta");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
    });

    test("downOrNextPrompt and upOrPrevPrompt at the bar's edges bring Pi's prompt history", () => {
      const at = open();
      at.editor.addToHistory("older\nentry");
      at.editor.addToHistory("newest entry");
      at.type("draft text");
      at.leave();
      at.press("fileStart");
      at.press("upOrPrevPrompt");
      assert.equal(at.text(), "newest entry", "k on the first line recalls");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
      at.press("upOrPrevPrompt");
      assert.equal(at.text(), "older\nentry");
      at.press("upOrPrevPrompt");
      assert.equal(at.text(), "older\nentry", "the oldest entry is the last");
      at.press("downOrNextPrompt");
      assert.deepEqual(
        at.cursor(),
        { line: 1, col: 0 },
        "a line of the entry is a line to move to",
      );
      assert.equal(at.text(), "older\nentry");
      at.press("downOrNextPrompt");
      assert.equal(at.text(), "newest entry");
      at.press("downOrNextPrompt");
      assert.equal(at.text(), "draft text", "stepping on puts the draft back");
    });

    test("a line left to move to, or a count, keeps downOrNextPrompt and upOrPrevPrompt a motion", () => {
      const at = open();
      at.editor.addToHistory("older entry");
      at.type("one\ntwo");
      at.leave();
      at.press("fileStart");
      at.press("downOrNextPrompt");
      assert.deepEqual(at.cursor(), { line: 1, col: 0 });
      assert.equal(at.text(), "one\ntwo", "a line below is a line to move to");
      at.press("downOrNextPrompt", 2);
      assert.equal(at.text(), "one\ntwo", "a counted key never pages history");
      at.press("upOrPrevPrompt");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
    });

    test("quitting and restarting reach the host from the prompt too", () => {
      const at = open();
      at.type("draft");
      at.leave();
      at.press("quit");
      at.press("quitForce");
      at.press("restart");
      at.press("restart", 1);
      at.press("restart", 9);
      assert.deepEqual(at.calls.left, [
        { type: "quit", force: false },
        { type: "quit", force: true },
        { type: "restart", fresh: false, force: false },
        { type: "restart", fresh: true, force: false },
        { type: "restart", fresh: true, force: true },
      ]);
      assert.equal(at.text(), "draft", "leaving never edits the prompt");
    });

    test("a host that refuses to leave keeps the prompt working", () => {
      const at = open({ leave: () => false });
      at.type("draft");
      at.leave();
      at.press("quit");
      at.press("restart");
      assert.deepEqual(at.calls.left, [
        { type: "quit", force: false },
        { type: "restart", fresh: false, force: false },
      ]);
      at.press("fileStart");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
      assert.equal(at.text(), "draft");
    });

    test("submit submits in NORMAL while INSERT keeps Pi's tui.input.newLine", () => {
      const custom = new KeybindingsManager(TUI_KEYBINDINGS, {
        "tui.input.newLine": "enter",
        "tui.input.submit": [],
      });
      const previous = getKeybindings();
      setKeybindings(custom);
      try {
        const keys = compileEditorKeys({ n: { enter: "submit" } }, custom);
        const at = open({ keys });
        const submitted = [];
        at.editor.onSubmit = (text) => submitted.push(text);

        at.type("one");
        at.pressIn([keys.n], "submit");
        at.type("two");
        assert.equal(
          at.text(),
          "one\ntwo",
          "INSERT forwards the key to Pi's tui.input.newLine",
        );
        assert.deepEqual(submitted, []);

        at.leave();
        at.press("deleteChar");
        at.press("submit");
        assert.deepEqual(submitted, ["one\ntw"]);
        assert.equal(at.text(), "");
        assert.deepEqual(at.cursor(), { line: 0, col: 0 });

        // Still in NORMAL, and repeatChange keeps the edit rather than submit.
        at.editor.setText("abc");
        at.press("repeatChange");
        assert.equal(at.text(), "ab");
        assert.deepEqual(submitted, ["one\ntw"]);

        at.editor.disableSubmit = true;
        at.press("submit");
        assert.equal(at.text(), "ab", "disableSubmit blocks submission");
        assert.deepEqual(submitted, ["one\ntw"]);

        at.press("insertLineEnd");
        at.type("Z");
        assert.equal(at.text(), "abZ");
      } finally {
        setKeybindings(previous);
      }
    });

    test("followUp runs Pi's app.message.followUp handler across prompt modes", () => {
      const keys = compileEditorKeys(
        {
          i: { "ctrl+q": "submit", "alt+enter": "followUp" },
          n: { "alt+enter": "followUp" },
          x: { "alt+enter": "followUp" },
        },
        keybindings,
      );
      const at = open({ keys });
      const submitted = [];
      const followUps = [];
      at.editor.onSubmit = (text) => submitted.push(text);
      at.editor.actionHandlers = new Map([
        [
          "app.message.followUp",
          () => {
            const text = at.editor.getText().trim();
            if (text === "") return;
            followUps.push(text);
            at.editor.setText("");
          },
        ],
      ]);

      // In NORMAL, followUp invokes the handler, clears the bar and stays NORMAL.
      at.type("first");
      at.leave();
      at.press("followUp");
      assert.deepEqual(followUps, ["first"]);
      assert.equal(at.text(), "");
      at.press("insertBefore");

      // In INSERT, followUp and submit both keep INSERT active.
      at.type("second");
      at.pressIn([keys.i], "followUp");
      assert.deepEqual(followUps, ["first", "second"]);
      assert.equal(at.text(), "");
      at.type("third");
      at.pressIn([keys.i], "submit");
      assert.deepEqual(submitted, ["third"]);
      assert.equal(at.text(), "");
      at.type("fourth");
      assert.equal(at.text(), "fourth", "still typing in INSERT");

      // In Visual, followUp leaves Visual for NORMAL.
      at.leave();
      at.press("select");
      at.pressIn([keys.x], "followUp");
      assert.deepEqual(followUps, ["first", "second", "fourth"]);
      assert.equal(at.text(), "");
      at.press("insertBefore");
      at.type("fifth");
      assert.equal(at.text(), "fifth");
    });

    test("operators delete, change and yank with motions and objects", async () => {
      const at = open();
      at.type("alpha beta gamma");
      at.leave();
      at.press("fileStart");
      at.press("delete");
      at.press("wordNext");
      assert.equal(at.text(), "beta gamma");

      at.press("change");
      at.press("wordNext");
      at.type("delta");
      at.leave();
      assert.equal(at.text(), "delta gamma");

      at.press("fileStart");
      at.press("yank");
      at.press("wordNext");
      await tick();
      assert.deepEqual(
        at.calls.copied,
        ["alpha ", "beta", "delta "],
        "deletes, changes and yanks all reach the clipboard",
      );
    });

    test("the force motion makes an operator characterwise and inclusive", async () => {
      const at = open();
      at.type("abc\ndef");
      at.leave();
      at.press("fileStart");
      at.press("yank");
      at.press("select");
      at.press("down");
      await tick();
      assert.deepEqual(
        at.calls.copied,
        ["abc\nd"],
        "a forced line motion covers characters, not whole rows",
      );
    });

    test("the force motion includes the character it lands on", () => {
      const at = open();
      at.type("one two");
      at.leave();
      at.press("fileStart");
      at.press("delete");
      at.press("select");
      at.press("wordNext");
      assert.equal(at.text(), "wo");
    });

    test("counts repeat motions and operators", () => {
      const at = open();
      at.type("one two three four");
      at.leave();
      at.press("fileStart");
      at.press("wordNext", 2);
      assert.deepEqual(at.cursor(), { line: 0, col: 8 });
      at.press("delete");
      at.press("wordEnd", 2);
      assert.equal(at.text(), "one two ");
    });

    test("linewise edits work on whole rows", () => {
      const at = open();
      at.type("one\ntwo\nthree");
      at.leave();
      at.press("fileStart");
      at.press("delete");
      at.press("delete"); // the linewise sequence `dd`
      assert.equal(at.text(), "two\nthree");

      at.press("yank"); // `yy`, then put below
      at.press("yank");
      at.press("putAfter");
      return tick().then(() => {
        assert.equal(at.text(), "two\ntwo\nthree");
        assert.deepEqual(at.cursor(), { line: 1, col: 0 });
      });
    });

    test("the shifts are operators over motions and text objects", () => {
      const at = open();
      at.type("one\ntwo\n\nthree");
      at.leave();
      at.press("fileStart");
      at.type("=>j");
      assert.equal(at.text(), "  one\n  two\n\nthree");

      at.press("fileStart");
      at.type("<ip");
      assert.equal(
        at.text(),
        "one\ntwo\n\nthree",
        "`ip` covers the paragraph's own rows, not the blank line past it",
      );

      at.press("fileEnd");
      at.type(">ap");
      assert.equal(at.text(), "one\ntwo\n\n  three");

      at.press("repeatChange");
      assert.equal(
        at.text(),
        "one\ntwo\n\n    three",
        "`.` repeats the motion the shift covered",
      );
    });

    test("a count repeats the shift over that many rows", () => {
      const at = open();
      at.type("one\ntwo\nthree");
      at.leave();
      at.press("fileStart");
      at.press("indentLine", 2);
      assert.equal(at.text(), "  one\n  two\nthree");

      at.press("fileStart");
      at.press("outdentLine", 2);
      assert.equal(at.text(), "one\ntwo\nthree");
    });

    test("shiftwidth sets how far `>` and `<` move a row", () => {
      const at = open({ shiftwidth: 4 });
      at.type("one\ntwo");
      at.leave();
      at.press("fileStart");
      at.press("indentLine", 2);
      assert.equal(at.text(), "    one\n    two");

      at.press("fileStart");
      at.press("outdentLine", 2);
      assert.equal(at.text(), "one\ntwo");

      at.press("insertBefore");
      at.type("  ");
      at.leave();
      at.press("fileStart");
      at.press("outdentLine");
      assert.equal(
        at.text(),
        "one\ntwo",
        "a short indent loses the spaces it has, not a whole step",
      );
    });

    test("a shift with no range reports nothing to shift", () => {
      const at = open();
      at.type("one");
      at.leave();
      at.type(">fz");
      assert.equal(at.text(), "one");
      assert.deepEqual(
        at.calls.notified.map(([text]) => text),
        ["Nothing to indent"],
      );
    });

    test("visual selections delete, change and put", async () => {
      const at = open();
      at.type("one two three");
      at.leave();
      at.press("fileStart");
      at.press("select");
      at.press("lineEnd");
      at.press("delete");
      assert.equal(at.text(), "");

      at.press("insertBefore");
      at.type("four");
      at.leave();
      assert.equal(at.text(), "four");

      at.press("fileStart");
      at.press("select");
      at.press("lineEnd");
      at.press("putAfter");
      await tick();
      assert.equal(
        at.text(),
        "one two three",
        "the deleted selection became the register the put pastes",
      );
    });

    test("a Visual put replaces the selection and distinguishes the two puts", async () => {
      const setup = () => {
        const at = open({ clipboard: undefined });
        at.type("alpha beta");
        at.leave();
        at.press("fileStart");
        at.press("wordNext");
        at.press("yank");
        at.press("wordEnd");
        return at;
      };

      const before = setup();
      before.press("fileStart");
      before.press("select");
      before.press("wordEnd");
      before.press("putBefore");
      await tick();
      assert.equal(before.text(), "beta beta");
      before.press("fileStart");
      before.press("lineEnd");
      before.press("putAfter");
      await tick();
      assert.equal(
        before.text(),
        "beta betabeta",
        "P leaves the register it put from",
      );

      const after = setup();
      after.press("fileStart");
      after.press("select");
      after.press("wordEnd");
      after.press("putAfter");
      await tick();
      assert.equal(after.text(), "beta beta");
      after.press("fileStart");
      after.press("lineEnd");
      after.press("putAfter");
      await tick();
      assert.equal(
        after.text(),
        "beta betaalpha",
        "p keeps the text it replaced for the next put",
      );
    });

    test("a Visual put over the end of a line keeps the text before it", async () => {
      const put = async (action) => {
        const at = open({ clipboard: "ijkl" });
        at.type("abcd efgh");
        at.leave();
        at.press("fileStart");
        at.press("wordNext");
        at.press("select");
        at.press("wordEnd");
        at.press(action);
        await tick();
        return at.text();
      };
      assert.equal(await put("putBefore"), "abcd ijkl");
      assert.equal(
        await put("putAfter"),
        "abcd ijkl",
        "a Visual p replaces the selection from where it starts just as P does",
      );
    });

    test("a blockwise put replaces the rectangle on every row it covers", async () => {
      const put = async (clipboard) => {
        const at = open({ clipboard });
        at.type("abcd\nefgh\nijkl");
        at.leave();
        at.press("fileStart");
        at.press("right");
        at.press("selectBlock");
        at.press("down");
        at.press("right");
        at.press("putBefore");
        await tick();
        return at.text();
      };
      assert.equal(await put("XY"), "aXYd\neXYh\nijkl");
      assert.equal(
        await put("12\n"),
        "12\nad\neh\nijkl",
        "a register with rows lands once, at the rectangle's corner",
      );
    });

    test("a blockwise yank puts a row on each row from the cursor's column", async () => {
      const put = async (action) => {
        const copied = [];
        const at = open({
          readClipboard: async () => copied.at(-1),
          copy: async (text) => {
            copied.push(text);
          },
        });
        at.type("- one: abcd\n- two: efgh\n\n- apple: foo\n- grape: bar");
        at.leave();
        at.press("fileStart");
        at.press("right", 2);
        at.press("selectBlock");
        at.press("down");
        at.press("right", 2);
        at.press("yank");
        at.press("down", 3);
        at.press(action);
        await tick();
        return at.text();
      };
      assert.equal(
        await put("putBefore"),
        "- one: abcd\n- two: efgh\n\n- oneapple: foo\n- twogrape: bar",
      );
      assert.equal(
        await put("putAfter"),
        "- one: abcd\n- two: efgh\n\n- aonepple: foo\n- gtworape: bar",
        "p puts the block after the cursor's character",
      );
    });

    test("a blockwise delete leaves the block its put puts back", async () => {
      const at = open({ clipboard: undefined });
      at.type("abcd\nefgh\nijkl");
      at.leave();
      at.press("fileStart");
      at.press("right");
      at.press("selectBlock");
      at.press("down");
      at.press("right");
      at.press("delete");
      assert.equal(at.text(), "ad\neh\nijkl");
      at.press("putBefore");
      await tick();
      assert.equal(at.text(), "abcd\nefgh\nijkl");
    });

    test("a blockwise put over a block selection replaces the rows it covers", async () => {
      const put = async (rows) => {
        const at = open({ clipboard: undefined });
        at.type("one\ntwo\naaXXbb\nccXXdd");
        at.leave();
        at.press("fileStart");
        at.press("selectBlock");
        at.press("down");
        at.press("right", 2);
        at.press("yank");
        at.press("down", 2);
        at.press("right", 2);
        at.press("selectBlock");
        for (const action of rows) at.press(action);
        at.press("putBefore");
        await tick();
        return at.text();
      };
      assert.equal(await put(["down", "right"]), "one\ntwo\naaonebb\ncctwodd");
      assert.equal(
        await put(["right"]),
        "one\ntwo\naaonebb\ncctwoXXdd",
        "a register taller than the rectangle carries on down the rows after it",
      );
    });

    test("a counted blockwise put spreads the block across, its rows as wide as the block", async () => {
      const at = open({ clipboard: undefined });
      at.type("abcdef\nab\nabcdef");
      at.leave();
      at.press("fileStart");
      at.press("selectBlock");
      at.press("down", 2);
      at.press("right", 2);
      at.press("yank");
      at.press("putBefore", 2);
      await tick();
      assert.equal(at.text(), "abcabcabcdef\nab ab ab\nabcabcabcdef");
    });

    test("a linewise selection takes a block's rows as whole rows", async () => {
      const at = open({ clipboard: undefined });
      at.type("12\n34\naaXXXXbb\nccXXXXdd");
      at.leave();
      at.press("fileStart");
      at.press("selectBlock");
      at.press("down");
      at.press("right");
      at.press("yank");
      at.press("down", 2);
      at.press("selectLine");
      at.press("putBefore");
      await tick();
      assert.equal(at.text(), "12\n34\n12\n34\nccXXXXdd");
    });

    test("a blockwise put over a selection leaves the block it replaced for the next put", async () => {
      const copied = [];
      const at = open({
        readClipboard: async () => copied.at(-1),
        copy: async (text) => {
          copied.push(text);
        },
      });
      at.type("one\ntwo\naaXXbb\nccXXdd");
      at.leave();
      at.press("fileStart");
      at.press("selectBlock");
      at.press("down");
      at.press("right", 2);
      at.press("yank");
      at.press("down", 2);
      at.press("right", 2);
      at.press("selectBlock");
      at.press("down");
      at.press("right");
      at.press("putAfter");
      await tick();
      assert.equal(at.text(), "one\ntwo\naaonebb\ncctwodd");
      at.press("fileStart");
      at.press("putAfter");
      await tick();
      assert.equal(
        at.text(),
        "oXXne\ntXXwo\naaonebb\ncctwodd",
        "the rectangle p replaced puts back as a block",
      );
    });

    test("a block put pads the rows that fall short and adds the rows the buffer lacks", async () => {
      const at = open({ clipboard: undefined });
      at.type("abcdef\nghijkl\nmnopqr\nx");
      at.leave();
      at.press("fileStart");
      at.press("selectBlock");
      at.press("down", 2);
      at.press("right");
      at.press("yank");
      at.press("down", 2);
      at.press("right", 5);
      at.press("putBefore");
      await tick();
      assert.equal(at.text(), "abcdef\nghijkl\nmnopqabr\nx    gh\n     mn");
    });

    test("a put prefers the system clipboard and falls back to the register", async () => {
      const at = open({ clipboard: undefined });
      at.type("one two");
      at.leave();
      at.press("fileStart");
      at.press("yank");
      at.press("lineEnd");
      at.press("lineEnd");
      at.press("putAfter");
      await tick();
      assert.equal(at.text(), "one twoone two");

      const clipboard = open({ clipboard: "from system" });
      clipboard.type("one two");
      clipboard.leave();
      clipboard.press("fileStart");
      clipboard.press("yank");
      clipboard.press("lineEnd");
      clipboard.press("lineEnd");
      clipboard.press("putAfter");
      await tick();
      assert.equal(clipboard.text(), "one twofrom system");
    });

    test("a counted put repeats the text it puts", async () => {
      const chars = open({ clipboard: "x" });
      chars.type("ab");
      chars.leave();
      chars.press("fileStart");
      chars.press("lineEnd");
      chars.press("putAfter", 3);
      await tick();
      assert.equal(chars.text(), "abxxx");

      const rows = open({ clipboard: "row\n" });
      rows.type("tail");
      rows.leave();
      rows.press("fileStart");
      rows.press("putBefore", 2);
      await tick();
      assert.equal(rows.text(), "row\nrow\ntail");
    });

    test("a put updates the prompt height the page keys use", async () => {
      const rows = Array.from({ length: 30 }, (_, index) => `row ${index}`);
      const at = open({ clipboard: `${rows.join("\n")}\n` });
      at.type("tail");
      at.leave();
      at.press("fileStart");
      at.press("putAfter");
      await tick();
      // Pi's next frame lays the grown prompt out, and the page the motions
      // measure is the one that frame shows.
      at.editor.render(80);
      const page = at.editor.renderedVisibleLineCount;

      at.press("fileStart");
      at.press("halfPageDown");
      assert.equal(at.cursor().line, Math.floor(page / 2));
      at.press("fileStart");
      at.press("pageDown");
      assert.equal(at.cursor().line, page - 2);
    });

    test("undo and redo walk the edits", () => {
      const at = open();
      at.type("alpha beta");
      at.leave();
      at.press("fileStart");
      at.press("delete");
      at.press("wordNext");
      assert.equal(at.text(), "beta");
      at.press("undo");
      assert.equal(at.text(), "alpha beta");
      at.press("redo");
      assert.equal(at.text(), "beta");
    });

    test("block inserts put the typed text on every selected row", () => {
      const left = open();
      left.type("aa\nbb\ncc");
      left.leave();
      left.press("fileStart");
      left.press("selectBlock");
      left.press("down", 2);
      left.press("insertLineStart");
      left.type("X");
      left.leave();
      assert.equal(left.text(), "Xaa\nXbb\nXcc");

      const right = open();
      right.type("aa\nbb\ncc");
      right.leave();
      right.press("fileStart");
      right.press("selectBlock");
      right.press("down", 2);
      right.press("lineEnd");
      right.press("insertLineEnd");
      right.type("!");
      right.leave();
      assert.equal(right.text(), "aa!\nbb!\ncc!");
    });

    test("a block change replaces the rectangle on every selected row", () => {
      const replace = (action) => {
        const at = open();
        at.type("abcdef\nghijkl\nmnopqr");
        at.leave();
        at.press("fileStart");
        at.press("right", 2);
        at.press("selectBlock");
        at.press("down", 2);
        at.press("right");
        at.press(action);
        at.type("word");
        at.leave();
        return at.text();
      };
      const expected = "abwordef\nghwordkl\nmnwordqr";
      assert.equal(replace("substitute"), expected);
      assert.equal(
        replace("change"),
        expected,
        "c changes a block the way s does",
      );
    });

    test("undo and redo take a block change as one step", () => {
      const at = open();
      at.type("abcdef\nghijkl\nmnopqr");
      at.leave();
      at.press("fileStart");
      at.press("right", 2);
      at.press("selectBlock");
      at.press("down", 2);
      at.press("right");
      at.press("substitute");
      at.type("word");
      at.leave();
      assert.equal(at.text(), "abwordef\nghwordkl\nmnwordqr");
      at.press("undo");
      assert.equal(at.text(), "abcdef\nghijkl\nmnopqr");
      at.press("redo");
      assert.equal(at.text(), "abwordef\nghwordkl\nmnwordqr");
    });

    test("undo and redo take a block insert as one step", () => {
      const at = open();
      at.type("aa\nbb\ncc");
      at.leave();
      at.press("fileStart");
      at.press("selectBlock");
      at.press("down", 2);
      at.press("insertLineStart");
      at.type("XY");
      at.leave();
      assert.equal(at.text(), "XYaa\nXYbb\nXYcc");
      at.press("undo");
      assert.equal(at.text(), "aa\nbb\ncc");
      at.press("redo");
      assert.equal(at.text(), "XYaa\nXYbb\nXYcc");
    });

    test("a Visual replace changes every selected character", () => {
      const at = open();
      at.type("abcd");
      at.leave();
      at.press("fileStart");
      at.press("select");
      at.press("lineEnd");
      at.press("replaceChar");
      at.type("x");
      assert.equal(at.text(), "xxxx");
    });

    test("the reflow operator wraps the prose it covers to textwidth", () => {
      const at = open({ textwidth: 20 });
      at.type(`${"word ".repeat(30)}end`);
      at.leave();
      at.press("fileStart");
      at.press("reflow");
      at.press("lineEnd");
      const rows = at.text().split("\n");
      assert.ok(rows.length > 1);
      assert.ok(rows.every((row) => row.length <= 20));
      assert.equal(rows.join(" "), `${"word ".repeat(30)}end`.trim());
    });

    test("reflow hangs a list item's continuation rows under its text", () => {
      const at = open({ textwidth: 24 });
      at.type("- one two three four five six seven");
      at.leave();
      at.press("fileStart");
      at.press("reflow");
      at.press("lineEnd");
      assert.equal(at.text(), "- one two three four\n  five six seven");
    });

    test("reflow keeps an ordered list's marker and a task's checkbox", () => {
      const at = open({ textwidth: 30 });
      at.type("1. ordered item with a long body that wraps\n2. second item");
      at.leave();
      at.press("fileStart");
      at.press("reflow");
      at.press("fileEnd");
      assert.equal(
        at.text(),
        "1. ordered item with a long\n   body that wraps\n2. second item",
      );

      const task = open({ textwidth: 30 });
      task.type(
        "- [ ] task with a long body that should keep the checkbox aligned",
      );
      task.leave();
      task.press("fileStart");
      task.press("reflow");
      task.press("lineEnd");
      assert.equal(
        task.text(),
        "- [ ] task with a long body\n      that should keep the\n      checkbox aligned",
      );
    });

    test("reflow repeats a blockquote marker on every row", () => {
      const at = open({ textwidth: 30 });
      at.type(
        "> quoted words that wrap and keep the marker on each row of the quote",
      );
      at.leave();
      at.press("fileStart");
      at.press("reflow");
      at.press("lineEnd");
      assert.equal(
        at.text(),
        "> quoted words that wrap and\n> keep the marker on each row\n> of the quote",
      );
    });

    test("reflow never splits inline code, a link or a path with spaces", () => {
      const at = open({ textwidth: 30 });
      at.type(
        "- run `npm install --save some package` and read [the docs](https://example.com/a?b=c) about ./my notes file.md now",
      );
      at.leave();
      at.press("fileStart");
      at.press("reflow");
      at.press("lineEnd");
      assert.equal(
        at.text(),
        [
          "- run",
          "  `npm install --save some package`",
          "  and read",
          "  [the docs](https://example.com/a?b=c)",
          "  about ./my notes file.md now",
        ].join("\n"),
      );
    });

    test("reflow leaves headings, tables and fenced code blocks alone", () => {
      const at = open({ textwidth: 30 });
      at.type(
        "# A heading that is far too long to fit inside the configured width\nbody words here\n\n```js\nconst x = 1; // a line that is deliberately much longer than the width\n```\n| a | b |\n|---|---|",
      );
      at.leave();
      at.press("fileStart");
      at.press("reflow");
      at.press("fileEnd");
      assert.equal(
        at.text(),
        [
          "# A heading that is far too long to fit inside the configured width",
          "body words here",
          "",
          "```js",
          "const x = 1; // a line that is deliberately much longer than the width",
          "```",
          "| a | b |",
          "|---|---|",
        ].join("\n"),
      );
    });

    test("autowrap breaks INSERT rows at textwidth", () => {
      const at = open({ textwidth: 20, autowrap: true });
      at.type("one two three four five six");
      assert.equal(at.text(), "one two three four\nfive six");
    });

    test("autowrap keeps a list's hang and a quote's marker", () => {
      const list = open({ textwidth: 20, autowrap: true });
      list.type("- one two three four five six");
      assert.equal(list.text(), "- one two three four\n  five six");

      const quote = open({ textwidth: 20, autowrap: true });
      quote.type("> one two three four five six");
      assert.equal(quote.text(), "> one two three four\n> five six");
    });

    test("autowrap never splits inline code, a path or leaves a fence", () => {
      const code = open({ textwidth: 20, autowrap: true });
      code.type("run `one two three four five` now please");
      assert.equal(code.text(), "run\n`one two three four five`\nnow please");

      const file = open({ textwidth: 20, autowrap: true });
      file.type("open ./my notes file.md now please");
      assert.equal(file.text(), "open\n./my notes file.md\nnow please");

      const fence = open({ textwidth: 20, autowrap: true });
      const source =
        "```js\nconst x = 1; // this line is much longer than width\n```";
      fence.type(source);
      assert.equal(fence.text(), source);
    });

    test("smartindent aligns INSERT newlines under list, ordered and task items", () => {
      const unordered = open({ smartindent: true });
      unordered.type("  - item");
      unordered.piPress("tui.input.newLine");
      unordered.type("more");
      unordered.piPress("tui.input.newLine");
      unordered.type("again");
      assert.equal(unordered.text(), "  - item\n    more\n    again");

      const ordered = open({ smartindent: true });
      ordered.type("1234. first");
      ordered.piPress("tui.input.newLine");
      ordered.type("aligned");
      assert.equal(ordered.text(), "1234. first\n      aligned");

      const task = open({ smartindent: true });
      task.type("- [ ] todo");
      task.piPress("tui.input.newLine");
      task.type("detail");
      assert.equal(task.text(), "- [ ] todo\n      detail");
    });

    test("smartindent handles mid-line splits and leading-whitespace splits", () => {
      const mid = open({ smartindent: true });
      mid.type("- alpha beta");
      mid.leave();
      mid.press("fileStart");
      mid.press("wordNext");
      mid.press("wordEnd");
      mid.press("insertAfter");
      mid.piPress("tui.input.newLine");
      assert.equal(mid.text(), "- alpha\n  beta");
      assert.deepEqual(mid.cursor(), { line: 1, col: 2 });

      const lead = open({ smartindent: true });
      lead.type("    indented");
      lead.leave();
      lead.press("lineStart");
      lead.press("insertBefore");
      lead.piPress("tui.input.newLine");
      assert.equal(lead.text(), "\n    indented");
      assert.deepEqual(lead.cursor(), { line: 1, col: 4 });
    });

    test("smartindent snaps a blank line after a list to shiftwidth and strips untouched indent", () => {
      const at = open({ smartindent: true, shiftwidth: 4 });
      at.type("1234. ddd");
      at.piPress("tui.input.newLine");
      assert.equal(at.text(), "1234. ddd\n      ");
      at.piPress("tui.input.newLine");
      assert.equal(at.text(), "1234. ddd\n\n    ");
      at.type("eee");
      assert.equal(at.text(), "1234. ddd\n\n    eee");

      const stripped = open({ smartindent: true });
      stripped.type("- item");
      stripped.piPress("tui.input.newLine");
      stripped.leave();
      assert.equal(stripped.text(), "- item\n");
      assert.deepEqual(stripped.cursor(), { line: 1, col: 0 });
      stripped.press("undo");
      assert.equal(stripped.text(), "- item");
    });

    test("smartindent keeps plain indent in fences, skips blockquote markers, and ignores paste", () => {
      const fence = open({ smartindent: true });
      fence.type("  ```ts");
      fence.piPress("tui.input.newLine");
      fence.type("- not a list");
      fence.piPress("tui.input.newLine");
      fence.type("next");
      assert.equal(fence.text(), "  ```ts\n  - not a list\n  next");

      const quote = open({ smartindent: true });
      quote.type("> - quoted");
      quote.piPress("tui.input.newLine");
      quote.type("after");
      assert.equal(quote.text(), "> - quoted\nafter");

      const pasted = open({ smartindent: true });
      pasted.wrapped.handleInput("\x1b[200~- item\nraw\x1b[201~");
      assert.equal(pasted.text(), "- item\nraw");
    });

    test("smartindent applies to openBelow, openAbove, substituteLine, linewise change and repeat", () => {
      const at = open({ smartindent: true });
      at.type("- first");
      at.leave();
      at.press("openBelow");
      at.type("cont");
      at.leave();
      assert.equal(at.text(), "- first\n  cont");

      at.press("openBelow");
      at.leave();
      assert.equal(at.text(), "- first\n  cont\n");

      at.press("up");
      at.press("substituteLine");
      at.type("replaced");
      at.leave();
      assert.equal(at.text(), "- first\n  replaced\n");

      at.press("openAbove");
      at.type("between");
      at.leave();
      assert.equal(at.text(), "- first\n  between\n  replaced\n");

      const cc = open({ smartindent: true });
      cc.type("  - child");
      cc.leave();
      cc.press("change");
      cc.press("change");
      cc.type("updated");
      cc.leave();
      assert.equal(cc.text(), "  updated");

      const repeat = open({ smartindent: true });
      repeat.wrapped.insertTextAtCursor("- a\n12. b");
      repeat.leave();
      repeat.press("fileStart");
      repeat.press("openBelow");
      repeat.type("x");
      repeat.leave();
      repeat.press("down");
      repeat.press("repeatChange");
      assert.equal(repeat.text(), "- a\n  x\n12. b\n    x");

      const off = open({ smartindent: false });
      off.type("- item");
      off.piPress("tui.input.newLine");
      off.type("plain");
      off.leave();
      off.press("openBelow");
      off.type("plain2");
      off.leave();
      assert.equal(off.text(), "- item\nplain\nplain2");
    });

    test("the repeat action replays the last change and its typed text", () => {
      const at = open();
      at.type("one two three");
      at.leave();
      at.press("fileStart");
      at.press("change");
      at.press("wordNext");
      at.type("X");
      at.leave();
      assert.equal(at.text(), "X two three");
      at.press("wordNext");
      at.press("repeatChange");
      assert.equal(at.text(), "X X three");
    });

    test("the change list walks back and forward between edits", () => {
      const at = open();
      at.type("one two three");
      at.leave();
      at.press("fileStart");
      at.press("delete");
      at.press("wordNext");
      assert.equal(at.text(), "two three");
      at.press("wordNext");
      at.press("delete");
      at.press("wordNext");
      assert.equal(at.text(), "two ");
      at.press("changeOlder");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
      at.press("changeNewer");
      assert.deepEqual(at.cursor(), { line: 0, col: 3 });
    });

    test("INSERT remembers where it stopped for the next insert", () => {
      const at = open();
      at.type("alpha beta");
      at.leave();
      at.press("fileStart");
      at.press("wordNext");
      at.press("insertBefore");
      at.type("X");
      at.leave();
      at.press("fileStart");
      at.press("insertLast");
      at.type("Y");
      at.leave();
      assert.equal(at.text(), "alpha XYbeta");
    });

    test("the line-beginning insert goes before the indent", () => {
      const at = open();
      at.type("  alpha");
      at.leave();
      at.press("insertLineBeginning");
      at.type("X");
      at.leave();
      assert.equal(at.text(), "X  alpha");
    });

    test("screen-row motions follow a wrapped prompt line", () => {
      const at = open();
      at.type("abcdefghijklmnopqrstuvwxyz");
      at.leave();
      at.press("fileStart");
      at.wrapped.render(10);
      at.press("displayDown");
      assert.equal(at.cursor().line, 0);
      assert.ok(at.cursor().col > 0, "gj moves within the wrapped line");
      const down = at.cursor().col;
      at.press("displayUp");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
      at.press("displayDown");
      assert.equal(at.cursor().col, down);
      at.press("displayLineEnd");
      assert.ok(at.cursor().col < 25, "g$ stops at the end of its screen row");
    });

    test("g with an arrow key is the screen-row motion too", () => {
      const at = open();
      at.type("abcdefghijklmnopqrstuvwxyz");
      at.leave();
      at.press("fileStart");
      at.wrapped.render(10);
      at.wrapped.handleInput("g");
      at.wrapped.handleInput(bytes("down"));
      assert.equal(at.cursor().line, 0);
      assert.ok(at.cursor().col > 0, "g<Down> moves within the wrapped line");
      at.wrapped.handleInput("g");
      at.wrapped.handleInput(bytes("up"));
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
    });

    test("a search query keeps the spaces it types", () => {
      const at = open();
      at.type("alpha beta alpha beta");
      at.leave();
      at.press("fileStart");
      at.press("wordNext");
      at.press("searchForward");
      at.type("alpha beta");
      at.wrapped.handleInput("\r");
      assert.deepEqual(at.cursor(), { line: 0, col: 11 });
    });

    test("the word under the cursor searches the prompt", () => {
      const at = open();
      at.type("one two one");
      at.leave();
      at.press("fileStart");
      at.press("searchWordForward");
      assert.deepEqual(at.cursor(), { line: 0, col: 8 });
      at.press("searchNext");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 }, "it wraps");
    });

    test("a character delete fills the register a put reads", async () => {
      const at = open({ clipboard: null });
      at.type("abc");
      at.leave();
      at.press("fileStart");
      at.press("deleteChar");
      assert.equal(at.text(), "bc");
      await tick();
      assert.deepEqual(
        at.calls.copied,
        ["a"],
        "the delete reaches the clipboard",
      );
      at.press("putAfter");
      await tick();
      assert.equal(at.text(), "bac");
    });

    test("a put waits for the delete's clipboard write", async () => {
      let release;
      let clipboard = "old";
      const at = open({
        readClipboard: async () => clipboard,
        copy: (text) =>
          new Promise((resolve) => {
            release = () => {
              clipboard = text;
              resolve();
            };
          }),
      });
      at.type("abc");
      at.leave();
      at.press("fileStart");
      at.press("deleteChar");
      at.press("putAfter");
      await tick();
      assert.equal(at.text(), "bc", "the put has not read the old clipboard");
      release();
      await tick();
      assert.equal(at.text(), "bac");
    });

    test("a block delete keeps the rows outside the rectangle", () => {
      const at = open();
      at.type("abc\ndef\nghi");
      at.leave();
      at.press("fileStart");
      at.press("selectBlock");
      at.press("down", 2);
      at.press("right");
      at.press("delete");
      assert.equal(at.text(), "c\nf\ni");
    });

    test("Visual mode paints the cells its selection covers", () => {
      const at = open();
      at.type("abc");
      at.leave();
      at.press("fileStart");
      assert.doesNotMatch(at.wrapped.render(30).join("\n"), /\x1b\[48;5;\d+m/);
      at.press("select");
      at.press("right");
      const painted = at.wrapped.render(30).join("\n");
      assert.match(painted, /\x1b\[48;5;\d+m/);
      assert.match(painted, /\x1b\[49m/);
      at.press("cancel");
      assert.doesNotMatch(at.wrapped.render(30).join("\n"), /\x1b\[48;5;\d+m/);
    });

    test("search walks the prompt", () => {
      const at = open();
      at.type("one two one");
      at.leave();
      at.press("fileStart");
      at.press("searchForward");
      at.type("one");
      at.wrapped.handleInput("\r");
      assert.deepEqual(at.cursor(), { line: 0, col: 8 });
      at.press("searchNext");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 }, "it wraps");
    });

    test("text that arrives in one chunk types into the search box", () => {
      const at = open();
      at.type("你好 𠮷");
      at.leave();
      at.press("fileStart");
      at.press("searchForward");
      at.wrapped.handleInput("\x1b[200~你好\x1b[201~");
      const box = at.calls.overlays[0];
      assert.match(
        plain(box.component.render(box.options.width)[1]),
        /│\/你好/,
        "a bracketed paste types whole",
      );
      at.wrapped.handleInput("\r");
      assert.deepEqual(at.cursor(), { line: 0, col: 0 });
    });

    test("the query is drawn in a box just above the prompt bar", () => {
      const at = open();
      at.type("one two one");
      at.leave();
      at.press("fileStart");
      at.press("searchForward");
      at.type("one");
      const box = at.calls.overlays[0];
      assert.ok(box !== undefined, "the box is an overlay of its own");
      assert.equal(box.options.nonCapturing, true, "the bar keeps the keys");
      assert.equal(
        box.options.row,
        BAR_ROW - 3,
        "the three rows ending where the bar begins",
      );
      assert.equal(
        box.options.col,
        80 - 32 - 1,
        "at the terminal's right edge",
      );
      const rows = box.component.render(box.options.width).map(plain);
      assert.match(rows[0], /^┌─+┐$/);
      assert.match(rows[1], /│\/one/, "the query sits in the box");
      assert.match(rows[1], /2\/2/, "with the match count beside it");
      assert.match(rows[2], /^└─+┘$/);
      const bar = at.wrapped.render(80);
      assert.equal(bar.length, 3, "the bar keeps its rows");
      assert.equal(plain(bar[1]), "one two one", "and its text");
      at.wrapped.handleInput("\r");
      assert.equal(box.hidden, true, "the box goes with the query");
      at.press("searchBackward");
      const backward = at.calls.overlays[1];
      assert.match(
        plain(backward.component.render(backward.options.width)[1]),
        /│\?/,
        "`?` asks the other way",
      );
    });

    test("a TUI with no layout frame keeps the box in the bar", () => {
      const at = open({ layout: false });
      at.type("one two one");
      at.leave();
      at.press("fileStart");
      at.press("searchForward");
      at.type("one");
      assert.equal(at.calls.overlays.length, 0, "there is no overlay to place");
      const rows = at.wrapped.render(80).map(plain);
      assert.equal(rows.length, 3, "the bar keeps its height");
      assert.match(rows[0], /┌─+┐/, "the box top covers the bar's top rule");
      assert.match(rows[1], /│\/one/, "the query covers the text row");
      assert.match(rows[2], /└─+┘/, "the box bottom its bottom rule");
    });

    test("the prompt paints the matches the query has", () => {
      const at = open();
      at.type("one two one two");
      at.leave();
      at.press("fileStart");
      assert.doesNotMatch(at.wrapped.render(80).join("\n"), /\x1b\[4m/);
      at.press("searchForward");
      at.type("two");
      const painted = at.wrapped.render(80).join("\n");
      assert.match(
        painted,
        /\x1b\[4mtwo\x1b\[24m/,
        "a match away from the cursor is underlined",
      );
      at.press("cancel");
      assert.doesNotMatch(
        at.wrapped.render(80).join("\n"),
        /\x1b\[4m/,
        "cancelling the prompt takes the highlights away",
      );
    });

    test("a query with no match says so in the box", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      at.press("searchForward");
      at.type("zzz");
      const box = at.calls.overlays[0];
      const rows = box.component.render(box.options.width).map(plain);
      assert.match(rows[1], /│\/zzz/, "the query sits in the box");
      assert.match(rows[1], /No matches/);
    });

    test("the highlights come back when Pi's INSERT hands the text over", () => {
      const at = open();
      at.type("one two");
      at.leave();
      at.press("fileStart");
      at.press("searchForward");
      at.type("two");
      at.wrapped.handleInput("\r");
      at.press("insertBefore");
      at.type("X");
      assert.doesNotMatch(
        at.wrapped.render(30).join("\n"),
        /\x1b\[4m/,
        "INSERT moves the text without the prompt reading where",
      );
      at.leave();
      const painted = at.wrapped.render(30).join("\n");
      assert.match(painted, /\x1b\[4mtwo\x1b\[24m/, "NORMAL reads it back");
    });

    test("a scoped search counts only the matches inside the selection", () => {
      const at = open();
      at.type("one two one");
      at.leave();
      at.press("fileStart");
      at.press("select");
      at.press("wordNext");
      at.press("searchForwardWithinSelection");
      at.type("one");
      const box = at.calls.overlays[0];
      const rows = box.component.render(box.options.width).map(plain);
      assert.match(rows[1], /│\/one/, "the query sits in the box");
      assert.match(
        rows[1],
        /1\/1/,
        "the match past the selection is not counted",
      );
    });

    test("the prompt leaves NORMAL for the reader, never INSERT", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      assert.equal(at.calls.entered, 0, "the first leave only changes mode");
      at.wrapped.handleInput("\x1b");
      assert.equal(at.calls.entered, 1);
    });

    test("an entry key bound under INSERT leaves for the reader", () => {
      const keys = compilePrompt();
      const insert = compileEditorKeys(
        { i: { "ctrl+t": "toTranscript" } },
        keybindings,
      ).i;
      const at = open({ keys: { ...keys, i: insert } });
      at.type("alpha");
      at.pressIn([at.keys.i], "toTranscript");
      assert.equal(at.calls.entered, 1);
      assert.equal(at.text(), "alpha", "entering never types");
    });

    test("the entry key with a count drops it instead of entering", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      at.wrapped.handleInput("5");
      at.press("toTranscript");
      assert.equal(at.calls.entered, 0, "a held count keeps the cancel role");
    });

    test("a remapped reader key edits the prompt too", () => {
      const keys = compilePrompt({ right: "K" }, {}, keybindings);
      const at = open({ keys });
      at.type("alpha");
      at.leave();
      at.press("fileStart");
      at.press("right", 2);
      assert.deepEqual(at.cursor(), { line: 0, col: 2 });
      assert.equal(at.text(), "alpha", "the remapped motion never types");
      at.press("insertBefore");
      at.type("X");
      assert.equal(at.text(), "alXpha");
    });

    test("a key Pi handles does not leave NORMAL's state behind", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      at.wrapped.handleInput("\r");
      assert.equal(at.text(), "", "Pi submitted and cleared the prompt");
      at.press("insertBefore");
      at.type("X");
      at.leave();
      assert.equal(at.text(), "X");
    });

    test("insert mode accepts every Pi editor key", () => {
      const at = open();
      at.type("alpha beta");
      at.piPress("tui.editor.cursorLineStart");
      at.piPress("tui.editor.deleteWordForward");
      assert.equal(at.text(), " beta");
    });

    test("a plain editor keeps its typing and only loses the cursor while reading", () => {
      const seen = [];
      const editor = {
        handleInput: (data) => seen.push(data),
        insertTextAtCursor: () => {},
        getText: () => "",
        getCursor: () => ({ line: 0, col: 0 }),
        render: () => [`${CURSOR_MARKER}x${renderFakeCursor("y")}`],
      };
      let factory = () => editor;
      const ui = {
        getEditorComponent: () => factory,
        setEditorComponent: (next) => {
          factory = next;
        },
      };
      installPromptEntry(
        ui,
        () => {
          throw new Error("must not open");
        },
        { keys: compilePrompt({}, {}, keybindings) },
      );
      const wrapped = factory();
      wrapped.handleInput("x");
      assert.deepEqual(seen, ["x"]);
      setPromptCursor(true);
      try {
        assert.doesNotMatch(wrapped.render(20).join(""), /\x1b_pi:/);
      } finally {
        setPromptCursor(false);
      }
      assert.match(wrapped.render(20).join(""), /\x1b_pi:/);
    });

    test("the cursor is hidden while the reader is open", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      setPromptCursor(true);
      try {
        assert.doesNotMatch(at.wrapped.render(30).join(""), /\x1b_pi:/);
      } finally {
        setPromptCursor(false);
      }
      assert.match(at.wrapped.render(30).join(""), /\x1b_pi:/);
    });

    test("a click on the bar takes the cursor back from the reader", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      at.wrapped.render(30);
      const click = { type: "click", button: "left", x: 3, y: 1, width: 30 };
      at.wrapped.handleMouse(click);
      assert.equal(at.calls.toPrompt, 0, "the reader is not open");
      setPromptCursor(true);
      try {
        at.wrapped.handleMouse(click);
      } finally {
        setPromptCursor(false);
      }
      assert.equal(at.calls.toPrompt, 1, "the reader let go of the keyboard");
      assert.deepEqual(
        at.cursor(),
        { line: 0, col: 3 },
        "Pi put the caret where the click landed",
      );
    });

    test("the prompt hands the reader the screen cell a click hit", () => {
      const chat = { children: [] };
      const at = open({ chat });
      at.editor.focused = true;
      at.wrapped.render(30);
      chat.handleMouse({
        type: "click",
        button: "left",
        screenX: 7,
        screenY: 22,
      });
      assert.deepEqual(at.calls.enteredAt, [{ x: 7, y: 22 }]);
    });

    test("the chat takes left clicks only, and only while it has the keyboard", () => {
      const chat = { children: [] };
      const at = open({ chat });
      at.wrapped.render(30);
      const left = { type: "click", button: "left", screenX: 1, screenY: 21 };
      chat.handleMouse(left);
      assert.equal(
        at.calls.entered,
        0,
        "a dialog or an overlay has the keyboard",
      );
      at.editor.focused = true;
      chat.handleMouse({ ...left, type: "press" });
      chat.handleMouse({ ...left, button: "right" });
      assert.equal(at.calls.entered, 0, "only a left click moves the cursor");
      chat.handleMouse(left);
      assert.equal(at.calls.entered, 1);
    });

    test("a left click moves the cursor to the zone, folding nothing", () => {
      const seen = [];
      const chat = {
        children: [],
        handleMouse: (event) => {
          seen.push(event.type);
          return event.type === "click" ? { handled: true } : undefined;
        },
      };
      const at = open({ chat });
      at.editor.focused = true;
      at.wrapped.render(30);
      const left = { type: "click", button: "left", screenX: 3, screenY: 21 };
      chat.handleMouse({ ...left, type: "press" });
      assert.deepEqual(
        seen,
        ["press"],
        "Pi's own blocks still see the rest of the gesture",
      );
      chat.handleMouse(left);
      assert.deepEqual(at.calls.enteredAt, [{ x: 3, y: 21 }]);
      assert.deepEqual(
        seen,
        ["press"],
        "the block does not fold on this click",
      );
    });

    test("with the reader open a click is the block's, as it is without vimify", () => {
      const seen = [];
      const chat = {
        children: [],
        handleMouse: (event) => {
          seen.push(event.type);
          return { handled: true };
        },
      };
      const at = open({ chat });
      at.wrapped.render(30);
      setPromptCursor(true);
      try {
        at.editor.focused = true;
        chat.handleMouse({
          type: "click",
          button: "left",
          screenX: 3,
          screenY: 21,
        });
      } finally {
        setPromptCursor(false);
      }
      assert.deepEqual(seen, ["click"], "the block under the click took it");
      assert.equal(
        at.calls.entered,
        0,
        "the cursor is already in the transcript",
      );
    });

    test("a chat laid out after the first frame is patched on a later one", () => {
      const options = { chat: undefined };
      const at = open(options);
      at.wrapped.render(30);
      options.chat = { children: [] };
      at.wrapped.render(30);
      at.editor.focused = true;
      options.chat.handleMouse({
        type: "click",
        button: "left",
        screenX: 2,
        screenY: 21,
      });
      assert.deepEqual(at.calls.enteredAt, [{ x: 2, y: 21 }]);
    });

    test("enterInsert puts a NORMAL prompt back into INSERT", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      enterInsert();
      at.type("!");
      assert.equal(at.text(), "alph!a");
    });

    test("enterInsertAfter puts a NORMAL prompt into INSERT past the caret", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      enterInsertAfter();
      at.type("!");
      assert.equal(at.text(), "alpha!");
    });

    test("a put from the transcript lands in the prompt", () => {
      const at = open();
      at.type("alpha");
      at.leave();
      pasteIntoPrompt({ text: "one\ntwo\n", shape: "line" }, true);
      assert.equal(at.text(), "alpha\none\ntwo");
    });
  });

  describe("entry", () => {
    const chat = { render: () => [], children: [{ render: () => ["hello"] }] };
    const theme = { inverse: (text) => text, bg: (_color, text) => text };

    test("registers the commands and mounts the reader in a TUI", async () => {
      const agentDir = mkdtempSync(join(tmpdir(), "vimify-"));
      const previous = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const commands = new Map();
        const sent = [];
        const listeners = new Map();
        const on = (event, handler) => {
          const list = listeners.get(event) ?? [];
          list.push(handler);
          listeners.set(event, list);
          return () => {
            const current = listeners.get(event) ?? [];
            const index = current.indexOf(handler);
            if (index >= 0) current.splice(index, 1);
          };
        };
        const watching = () => (listeners.get("message_end") ?? []).length;
        vimify({
          registerCommand: (name, options) => commands.set(name, options),
          sendUserMessage: (content, options) => sent.push([content, options]),
          on,
        });
        assert.equal(
          (listeners.get("session_start") ?? []).length,
          1,
          "the prompt entry installs itself on session start",
        );
        const command = commands.get("vimify");
        assert.ok(command, "the command exists for hosts without a prompt");

        // Outside the TUI nothing opens.
        let mounts = 0;
        await command.handler("", {
          mode: "rpc",
          ui: {
            custom: () => {
              mounts += 1;
              return Promise.resolve(undefined);
            },
          },
        });
        assert.equal(mounts, 0);

        // In the TUI the overlay mounts over the chat only, paints it and closes.
        let component;
        let finish;
        let options;
        const scrolled = [];
        const scrollView = {
          child: chat,
          scrollTo: (top, options) => scrolled.push([top, options]),
        };
        const tui = {
          terminal: { rows: 6, columns: 30 },
          requestRender: () => {},
          getPrimaryScrollView: () => scrollView,
          getShowHardwareCursor: () => false,
          currentLayout: {
            root: {
              children: [
                {
                  rect: { x: 0, y: 1, width: 30, height: 4 },
                  scrollView,
                  // The transcript's own box, which its blocks count from.
                  children: [
                    {
                      component: chat,
                      rect: { x: 0, y: 1, width: 30, height: 4 },
                      children: [],
                    },
                  ],
                },
              ],
            },
          },
        };
        const opening = command.handler("", {
          mode: "tui",
          cwd: agentDir,
          ui: {
            custom: (factory, overlay) => {
              options = overlay;
              const mounted = new Promise((resolve) => {
                finish = resolve;
              });
              component = factory(
                tui,
                theme,
                new KeybindingsManager(TUI_KEYBINDINGS),
                finish,
              );
              return mounted;
            },
            notify: () => {},
          },
        });
        assert.ok(
          component instanceof ReaderView,
          "the overlay component is mounted",
        );
        assert.equal(watching(), 1, "live output is watched while open");
        assert.deepEqual(
          { overlay: options.overlay, ...options.overlayOptions },
          {
            overlay: true,
            anchor: "top-left",
            width: 30,
            maxHeight: 4,
            margin: { top: 1, right: 0, bottom: 1, left: 0 },
          },
          "the overlay covers the chat, not the prompt or the status line",
        );
        assert.equal(component.render(30).length, 4, "one row per chat row");
        assert.deepEqual(
          scrolled.at(-1),
          [0, { disableFollow: false }],
          "the chat's own scroll view follows the reader, for the footer's ruler",
        );

        // A click inside the reader is the block's, as it is without vimify: the
        // chat gets it in its own cells, and the cursor stays where it was.
        const clicks = [];
        chat.handleMouse = (event) => {
          clicks.push(event);
          return { handled: true };
        };
        component.handleMouse({
          type: "click",
          button: "left",
          x: 2,
          y: 0,
          screenX: 2,
          screenY: 3,
          width: 30,
          height: 4,
          shift: false,
          alt: false,
          ctrl: false,
        });
        delete chat.handleMouse;
        const click = clicks[0];
        assert.deepEqual(
          [click?.x, click?.y, click?.width, click?.height],
          [2, 2, 30, 4],
          "the click is retargeted into the chat's own rows",
        );
        component.perform("close");
        await opening;
        assert.equal(watching(), 0, "closing releases the listener");

        // The command opens the reader and then performs what it asked for.
        // `ZR` must call Pi's own reload, not send text to the model.
        const actions = [];
        const openAgain = () =>
          command.handler("", {
            mode: "tui",
            cwd: agentDir,
            isIdle: () => true,
            abort: () => actions.push("abort"),
            shutdown: () => actions.push("shutdown"),
            waitForIdle: async () => actions.push("wait"),
            reload: async () => actions.push("reload"),
            newSession: async () => actions.push("newSession"),
            ui: {
              custom: (factory) => {
                const mounted = new Promise((resolve) => {
                  finish = resolve;
                });
                component = factory(
                  tui,
                  theme,
                  new KeybindingsManager(TUI_KEYBINDINGS),
                  finish,
                );
                return mounted;
              },
              notify: () => {},
            },
          });
        const reloading = openAgain();
        component.perform("restart");
        await reloading;
        assert.deepEqual(actions, ["wait", "reload"]);

        const reloadingFresh = openAgain();
        component.perform("restart", 8);
        await reloadingFresh;
        assert.deepEqual(actions, ["wait", "reload", "wait", "newSession"]);

        const reloadingForced = openAgain();
        component.perform("restart", 9);
        await reloadingForced;
        assert.deepEqual(actions.slice(-3), ["abort", "wait", "newSession"]);

        const quitting = openAgain();
        component.perform("quitForce");
        await quitting;
        assert.deepEqual(actions.slice(-2), ["abort", "shutdown"]);

        assert.equal(commands.has("vimify-reload"), false, "no extra command");
      } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(agentDir, { recursive: true, force: true });
      }
    });

    test("the prompt's leave goes through the command, which has the context", async () => {
      const agentDir = mkdtempSync(join(tmpdir(), "vimify-"));
      const previous = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const commands = new Map();
        const sent = [];
        const listeners = new Map();
        vimify({
          registerCommand: (name, options) => commands.set(name, options),
          sendUserMessage: (content, options) => sent.push([content, options]),
          on: (event, handler) => {
            const list = listeners.get(event) ?? [];
            list.push(handler);
            listeners.set(event, list);
            return () => {};
          },
        });

        // The prompt editor the session start installs, with a real editor
        // behind it and a context whose idle state the leave checks read.
        const theme = {
          borderColor: (text) => text,
          selectList: {},
          colors: {
            thinkingMedium: { kind: "rgb", r: 97, g: 133, b: 204 },
          },
          style: (text) => text,
        };
        const editor = new Editor(
          { terminal: { rows: 24, columns: 80 }, requestRender: () => {} },
          theme,
        );
        let factory = () => editor;
        let idle = true;
        let pending = false;
        const notices = [];
        listeners.get("session_start")[0](
          { type: "session_start", reason: "startup" },
          {
            mode: "tui",
            cwd: agentDir,
            isIdle: () => idle,
            hasPendingMessages: () => pending,
            sessionManager: { getBranch: () => [] },
            ui: {
              theme,
              notify: (text, level) => notices.push([text, level]),
              getEditorComponent: () => factory,
              setEditorComponent: (next) => {
                factory = next;
              },
            },
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        const wrapped = factory();

        // The keys the session's own prompt keymap binds, not literal ones.
        const keys = compilePrompt(
          {},
          {},
          new KeybindingsManager(TUI_KEYBINDINGS),
        );
        const tokensFor = (action) => {
          for (const map of [keys.n, keys.x]) {
            for (const [joined, owner] of map.actions) {
              if (owner.name === action) return joined.split("\u0000");
            }
          }
          throw new Error(`no key is bound to ${action}`);
        };
        const press = (action) => {
          for (const token of tokensFor(action)) wrapped.handleInput(token);
        };

        wrapped.handleInput("\x1b");
        press("quit");
        assert.deepEqual(sent.at(-1), [
          "/vimify",
          { expandPromptTemplates: true },
        ]);

        // The command runs the request instead of opening the reader.
        const actions = [];
        await commands.get("vimify").handler("", {
          mode: "tui",
          cwd: agentDir,
          isIdle: () => true,
          abort: () => actions.push("abort"),
          shutdown: () => actions.push("shutdown"),
          waitForIdle: async () => actions.push("wait"),
          reload: async () => actions.push("reload"),
          newSession: async () => actions.push("newSession"),
          ui: {
            custom: () => {
              throw new Error("the reader must not open");
            },
            notify: () => {},
          },
        });
        assert.deepEqual(actions, ["shutdown"]);

        // A running response refuses the checked keys before anything is sent.
        idle = false;
        const before = sent.length;
        press("quit");
        assert.equal(sent.length, before, "a refused leave sends no command");
        assert.deepEqual(notices.at(-1), [
          "Wait for Pi to finish before quitting",
          "warning",
        ]);

        // A draft in the bar, and a message still queued, hold `ZZ` back too.
        idle = true;
        press("insertBefore");
        wrapped.handleInput("d");
        wrapped.handleInput("\x1b");
        press("quit");
        assert.equal(sent.length, before, "the draft is not thrown away");
        assert.deepEqual(notices.at(-1), [
          "Clear the prompt before quitting",
          "warning",
        ]);

        editor.setText("");
        pending = true;
        press("quit");
        assert.equal(sent.length, before, "the queued message is not lost");
        assert.deepEqual(notices.at(-1), [
          "Wait for Pi to run the queued messages before quitting",
          "warning",
        ]);

        // The forced keys discard both, as `ZQ` says they should.
        press("quitForce");
        assert.equal(sent.length, before + 1, "the forced quit still leaves");
      } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(agentDir, { recursive: true, force: true });
      }
    });

    test("marks and jumps survive a reload, and a branch switch keeps its own", async () => {
      const agentDir = mkdtempSync(join(tmpdir(), "vimify-"));
      const previous = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      try {
        const commands = new Map();
        const listeners = new Map();
        const appended = [];
        const on = (event, handler) => {
          const list = listeners.get(event) ?? [];
          list.push(handler);
          listeners.set(event, list);
          return () => {
            list.splice(list.indexOf(handler), 1);
          };
        };
        vimify({
          registerCommand: (name, options) => commands.set(name, options),
          on,
          appendEntry: (customType, data) =>
            appended.push({ type: "custom", customType, data }),
        });
        assert.equal(
          (listeners.get("session_tree") ?? []).length,
          1,
          "a branch switch re-reads the session",
        );

        const chat = {
          render: () => [],
          children: [{ render: () => ["hello", "world"] }],
        };
        const scrollView = { child: chat, scrollTo: () => {} };
        const tui = {
          terminal: { rows: 6, columns: 30 },
          requestRender: () => {},
          getPrimaryScrollView: () => scrollView,
          getShowHardwareCursor: () => false,
          currentLayout: {
            root: {
              children: [
                { rect: { x: 0, y: 1, width: 30, height: 4 }, scrollView },
              ],
            },
          },
        };
        const theme = {
          inverse: (text) => `<${text}>`,
          fg: (_color, text) => text,
          bg: (_color, text) => text,
          bold: (text) => text,
          underline: (text) => text,
        };
        const mounts = [];
        const notices = [];
        const context = (branch) => ({
          mode: "tui",
          cwd: agentDir,
          sessionManager: { getBranch: () => branch },
          ui: {
            theme: {
              colors: {
                thinkingMedium: { kind: "rgb", r: 97, g: 133, b: 204 },
              },
              style: (text) => text,
            },
            notify: (text, level) => notices.push([text, level]),
            custom: (factory) =>
              new Promise((resolve) => {
                mounts.push(
                  factory(
                    tui,
                    theme,
                    new KeybindingsManager(TUI_KEYBINDINGS),
                    resolve,
                  ),
                );
              }),
          },
        });
        const sessionStart = (branch, reason) =>
          listeners.get("session_start")[0](
            { type: "session_start", reason },
            context(branch),
          );

        // Jump to the top, mark it, then leave the reader.
        await sessionStart([], "startup");
        const reading = commands.get("vimify").handler("", context([]));
        mounts[0].perform("fileStart");
        mounts[0].perform("setMark");
        mounts[0].handleInput("a");
        const record = appended.at(-1);
        assert.equal(record.customType, "vimify-reader");
        assert.deepEqual(
          record.data.marks.map(({ char, row, col, text }) => ({
            char,
            row,
            col,
            text,
          })),
          [{ char: "a", row: 0, col: 0, text: "hello" }],
        );
        assert.deepEqual(
          record.data.jumps,
          [
            { row: 1, col: 0 },
            { row: 0, col: 0 },
          ],
          "the jump list went to the session too",
        );
        mounts[0].perform("close");
        await reading;

        // A reload reads the record back from its branch. The reader opens at
        // the end of the chat, off the jump list, so `jumpBackward` records that
        // cell and walks to the row the record kept, and `jumpForward` brings
        // the cursor back to where the reader opened.
        await sessionStart(appended, "reload");
        const resuming = commands.get("vimify").handler("", context(appended));
        const cursorRow = (mounted) =>
          mounted.render(30).findIndex((row) => row.includes("<"));
        mounts[1].perform("jumpBackward");
        assert.equal(cursorRow(mounts[1]), 0, "back to the row it kept");
        mounts[1].perform("jumpForward");
        assert.equal(
          cursorRow(mounts[1]),
          1,
          "forward to the row the reader opened on",
        );
        mounts[1].perform("close");
        await resuming;

        const choosing = commands.get("marks").handler("", context(appended));
        const rows = mounts[2].render(40).map((row) => row.trimEnd());
        assert.ok(
          rows.some((row) => row.includes("hello")),
          "the finder lists the mark the reload kept",
        );
        assert.ok(
          rows.some((row) => row.includes("1:1")),
          "the place is 1-based, as vim lists marks",
        );
        mounts[2].handleInput("\r");
        await new Promise((resolve) => setTimeout(resolve, 0));
        const reopened = mounts[3].render(30);
        assert.equal(
          reopened.findIndex((row) => row.includes("<")),
          0,
          "the reader opens with the cursor on the marked row",
        );
        mounts[3].perform("close");
        await choosing;

        // Another branch has no record of that mark.
        listeners.get("session_tree")[0](
          { type: "session_tree", newLeafId: null, oldLeafId: null },
          context([]),
        );
        await commands.get("marks").handler("", context([]));
        assert.deepEqual(notices.at(-1), [
          "No marks: press m<char> while reading",
          "warning",
        ]);
      } finally {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(agentDir, { recursive: true, force: true });
      }
    });
  });

  describe("soft wraps", () => {
    /**
     * A reader on rows joined by `breaks`, as the chat rendered them, with the
     * cursor where the test needs it.
     */
    const reader = (lines, breaks, cursor = { row: 0, col: 0 }) => ({
      ...createState(lines, { breaks, height: 12, follow: false }),
      cursor,
    });

    /** The last effect `actions` left, run one after the other. */
    const ran = (state, ...actions) => {
      let current = withViews(state, []);
      for (const action of actions) current = run(current, action);
      return current;
    };

    /** The text a run of actions copied. */
    const copied = (state, ...actions) => ran(state, ...actions).effect?.text;

    /** Send the character that answers a waiting mark key; characters are not bound. */
    const mark = (state, char) => hit(state, char, keymap).state;

    const PROSE = [
      "The quick brown fox",
      "jumps over the lazy dog",
      "and keeps running.",
      "A second line.",
    ];
    const PROSE_BREAKS = [" ", " ", "\n", "\n"];

    test("a yank to the end of a line puts the wrapped spaces back", () => {
      assert.equal(
        copied(reader(PROSE, PROSE_BREAKS), "yankToEnd"),
        "The quick brown fox jumps over the lazy dog and keeps running.",
      );
    });

    test("a selection across a wrap copies its prose as one run", () => {
      const from = { row: 1, col: PROSE[1].indexOf("lazy") };
      assert.equal(
        copied(reader(PROSE, PROSE_BREAKS, from), "select", "lineEnd", "yank"),
        "lazy dog and keeps running.",
      );
    });

    test("a linewise yank takes every row the line wrapped onto", () => {
      const yanked = ran(
        reader(PROSE, PROSE_BREAKS, { row: 1, col: 3 }),
        "yankLine",
      );
      assert.equal(
        yanked.effect.text,
        "The quick brown fox jumps over the lazy dog and keeps running.\n",
      );
      assert.equal(
        yanked.state.cursor.row,
        1,
        "the yank leaves the cursor where it was",
      );
    });

    test("down and up move by line, not by row", () => {
      const inside = reader(PROSE, PROSE_BREAKS, { row: 1, col: 5 });
      assert.deepEqual(
        ran(inside, "down").state.cursor,
        { row: 3, col: 5 },
        "the column carries over to the next line",
      );
      assert.deepEqual(
        ran(inside, "up").state.cursor,
        { row: 1, col: 5 },
        "up on the first line stays where it is",
      );
      const next = {
        ...reader(PROSE, PROSE_BREAKS, { row: 3, col: 8 }),
        wantCol: 50,
      };
      assert.deepEqual(
        ran(next, "up").state.cursor,
        { row: 2, col: 6 },
        "up lands on the row of the previous line that holds the column",
      );
    });

    test("lineStart and lineEnd reach the ends of the whole line", () => {
      const inside = reader(PROSE, PROSE_BREAKS, { row: 1, col: 5 });
      assert.deepEqual(ran(inside, "lineStart").state.cursor, {
        row: 0,
        col: 0,
      });
      const end = ran(inside, "lineEnd");
      assert.deepEqual(end.state.cursor, { row: 2, col: 17 });
      assert.deepEqual(
        ran(end.state, "down").state.cursor,
        { row: 3, col: 13 },
        "the column a line end asked for carries on to the next line",
      );
    });

    const IDENT = ["Call supercalifragilistic", "expialidocious now"];
    const IDENT_BREAKS = ["", " "];

    test("a counted word object carries on across a wrap", () => {
      const lines = ["one two", "three four"];
      const three = {
        start: { row: 0, col: 0 },
        end: { row: 1, col: 5 },
        linewise: false,
      };
      assert.deepEqual(
        textObject(lines, [" "], { row: 0, col: 0 }, "outer", "word", 3),
        three,
        "the count carries on over a wrap",
      );
      assert.deepEqual(
        textObject(lines, [], { row: 0, col: 0 }, "outer", "word", 3),
        three,
        "and over a line break",
      );
    });

    test("a word the renderer split is still one word", () => {
      const inside = reader(IDENT, IDENT_BREAKS, { row: 0, col: 5 });
      assert.deepEqual(
        ran(inside, "wordEnd").state.cursor,
        { row: 1, col: 13 },
        "the word ends where the identifier does, on the row it wrapped onto",
      );
      assert.deepEqual(
        ran(inside, "wordNext").state.cursor,
        { row: 1, col: 15 },
        "the motion skips the whole identifier",
      );
    });

    test("a character motion reaches a character on a later row of the line", () => {
      const found = runCharSearch(reader(IDENT, IDENT_BREAKS), "f", "x", 1, {
        row: 0,
        col: 0,
      });
      assert.deepEqual(found.hit?.pos, { row: 1, col: 1 });
    });

    test("a bracket motion finds a bracket on a wrapped part of the line", () => {
      const state = reader(["f(", "x)"], ["", "\n"]);
      assert.deepEqual(ran(state, "matchBracket").state.cursor, {
        row: 1,
        col: 1,
      });
    });

    test("left and right move through a wrap and stop at a line break", () => {
      const lines = ["abcdef", "ghij", "kl"];
      const breaks = ["", "\n", "\n"];
      assert.deepEqual(
        ran(reader(lines, breaks, { row: 0, col: 5 }), "right").state.cursor,
        { row: 1, col: 0 },
        "a wrap inside the word carries on to the row after",
      );
      assert.deepEqual(
        ran(reader(lines, breaks, { row: 1, col: 0 }), "left").state.cursor,
        { row: 0, col: 5 },
      );
      assert.deepEqual(
        ran(reader(lines, breaks, { row: 1, col: 3 }), "right").state.cursor,
        { row: 1, col: 3 },
        "a line break ends the motion",
      );
      assert.deepEqual(
        ran(reader(lines, breaks, { row: 2, col: 0 }), "left").state.cursor,
        { row: 2, col: 0 },
      );
    });

    test("a motion past the end of the buffer does not move", () => {
      const last = reader(PROSE, PROSE_BREAKS, { row: 3, col: 2 });
      assert.deepEqual(ran(last, "down").state.cursor, { row: 3, col: 2 });
      assert.deepEqual(ran(last, "displayDown").state.cursor, {
        row: 3,
        col: 2,
      });
      const first = reader(PROSE, PROSE_BREAKS, { row: 0, col: 2 });
      assert.deepEqual(ran(first, "up").state.cursor, { row: 0, col: 2 });
      assert.deepEqual(ran(first, "displayUp").state.cursor, {
        row: 0,
        col: 2,
      });
    });

    test("a line mark lands on the first non-blank of the whole line", () => {
      const lines = ["    an indented line", "that wrapped"];
      const marked = mark(
        ran(reader(lines, [" "], { row: 1, col: 3 }), "setMark").state,
        "a",
      );
      assert.deepEqual(mark(ran(marked, "jumpMarkLine").state, "a").cursor, {
        row: 0,
        col: 4,
      });
    });

    test("a sentence runs over a wrap inside a word", () => {
      const lines = ["Visit https://example.", "com/a/path today. Done."];
      assert.deepEqual(
        ran(reader(lines, ["", " ", "\n"]), "sentenceNext").state.cursor,
        { row: 1, col: 18 },
        "the next sentence starts after the period that ends this one",
      );
    });

    test("a word search in a line selection takes the whole line", () => {
      const state = ran(
        reader(PROSE, PROSE_BREAKS, { row: 1, col: 5 }),
        "selectLine",
      ).state;
      assert.equal(
        ran(state, "searchWordForward").state.searchQuery,
        "The quick brown fox jumps over the lazy dog and keeps running.",
      );
    });

    test("a URI or a path the renderer split opens whole", () => {
      const address = [
        "See https://example.com/a/very/l",
        "ong/path for details",
      ];
      assert.deepEqual(
        ran(reader(address, ["", " "], { row: 1, col: 2 }), "openUri").effect,
        {
          type: "open-uri",
          uri: "https://example.com/a/very/long/path",
        },
      );
      const file = ["Open src/very/long", "path.ts:42 now"];
      assert.deepEqual(
        ran(reader(file, ["", " "], { row: 1, col: 2 }), "openFile").effect,
        {
          type: "open-file",
          path: "src/very/longpath.ts",
          line: 42,
        },
      );
    });

    test("a search matches across a wrap and paints each row it covers", () => {
      const lines = ["alpha", "beta gamma"];
      const breaks = [" ", "\n"];
      assert.deepEqual(
        searchPositions(lines, breaks, compileSearch("alpha beta")),
        [{ row: 0, col: 0 }],
        "one match, starting on the first row",
      );
      const state = {
        ...reader(lines, breaks),
        searchQuery: "alpha beta",
        searchHighlight: true,
      };
      const rows = visibleSlice(state).rows;
      assert.deepEqual(rows[0].matches, [{ start: 0, end: 5 }]);
      assert.deepEqual(rows[1].matches, [{ start: 0, end: 4 }]);
      assert.deepEqual(
        ran(state, "searchNext").state.cursor,
        { row: 0, col: 0 },
        "the match is where the motion lands",
      );
    });

    test("a word search takes a word the renderer split whole", () => {
      const state = ran(
        reader(IDENT, IDENT_BREAKS, { row: 0, col: 5 }),
        "searchWordForward",
      );
      assert.equal(
        state.state.searchQuery,
        "supercalifragilisticexpialidocious",
      );
      assert.equal(
        searchCount(
          IDENT,
          { row: 1, col: 2 },
          state.state.searchQuery,
          false,
          true,
          IDENT_BREAKS,
        ).count,
        1,
      );
    });

    test("a display motion moves a row where a line motion moves a line", () => {
      const inside = reader(PROSE, PROSE_BREAKS, { row: 1, col: 5 });
      assert.deepEqual(ran(inside, "displayDown").state.cursor, {
        row: 2,
        col: 5,
      });
      assert.deepEqual(ran(inside, "down").state.cursor, { row: 3, col: 5 });
      assert.deepEqual(run(inside, "displayDown", 2).state.cursor, {
        row: 3,
        col: 5,
      });
      assert.deepEqual(ran(inside, "displayUp").state.cursor, {
        row: 0,
        col: 5,
      });
    });

    test("a display line start and end stay on their own row", () => {
      const inside = reader(PROSE, PROSE_BREAKS, { row: 1, col: 5 });
      assert.deepEqual(ran(inside, "displayLineStart").state.cursor, {
        row: 1,
        col: 0,
      });
      assert.deepEqual(ran(inside, "displayLineEnd").state.cursor, {
        row: 1,
        col: PROSE[1].length - 1,
      });
    });

    test("a linewise selection takes the whole line from wherever it starts", () => {
      const state = reader(PROSE, PROSE_BREAKS, { row: 1, col: 5 });
      const rows = visibleSlice(ran(state, "selectLine").state).rows;
      assert.deepEqual(
        rows.slice(0, 4).map((row) => row.selection),
        [
          { start: 0, end: PROSE[0].length },
          { start: 0, end: PROSE[1].length },
          { start: 0, end: PROSE[2].length },
          undefined,
        ],
        "every row the line wrapped onto is selected, and the next line is not",
      );
      assert.equal(
        copied(state, "selectLine", "yank"),
        "The quick brown fox jumps over the lazy dog and keeps running.\n",
      );
    });

    test("a linewise selection over rows takes the whole lines they belong to", () => {
      assert.equal(
        copied(
          reader(PROSE, PROSE_BREAKS, { row: 3, col: 0 }),
          "selectLine",
          "displayUp",
          "yank",
        ),
        "The quick brown fox jumps over the lazy dog and keeps running.\nA second line.\n",
      );
    });

    test("a buffer that names no breaks reads as one line per row", () => {
      assert.equal(
        copied(reader(PROSE.slice(0, 3), []), "yankToEnd"),
        PROSE[0],
      );
      assert.equal(
        copied(reader(PROSE.slice(0, 3), []), "yankLine"),
        `${PROSE[0]}\n`,
      );
    });
  });
});
