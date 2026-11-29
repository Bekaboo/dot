import assert from "node:assert/strict";
import { join } from "node:path";
import test, { describe } from "node:test";

import {
  canonicalKeyId,
  codeBlockAt,
  compileKeys,
  createState,
  DEFAULT_KEYS,
  DEFAULT_OPEN,
  DEFAULT_STYLE,
  fileAt,
  findChat,
  handleKey,
  loadConfig,
  normalizeKey,
  paintRows,
  paragraphBackward,
  paragraphForward,
  parseKeySpec,
  plain,
  readChat,
  readConfig,
  resolveKeys,
  SurfView,
  scrollBy,
  setHeight,
  setLines,
  toggleBlock,
  urlAt,
  visibleSlice,
  wordBackward,
  wordEnd,
  wordForward,
} from "../extensions/vim-surf.ts";

const keymap = compileKeys();

/**
 * Press key tokens in order.
 *
 * @param state - Reader state to start from.
 * @param tokens - Key tokens, as `normalizeKey` would produce them.
 */
function press(state, ...tokens) {
  return tokens.reduce(
    (current, token) => handleKey(current, token, keymap).state,
    state,
  );
}

const lines = ["hello there", "answer one here", "", "question two", "tail"];
const lineMeta = [0, 1, 1, 2, 2];
const userMessages = [true, false, true];

/** A reader on the fixture buffer, following from the last row. */
function open(height = 3) {
  return createState(lines, { lineMeta, userMessages, height });
}

describe("text", () => {
  test("w stops at the start of the next word, and an empty row is its own stop", () => {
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

  test("e stops on the last character of the word", () => {
    const buffer = ["foo bar", "baz"];
    assert.deepEqual(wordEnd(buffer, { row: 0, col: 0 }), { row: 0, col: 2 });
    assert.deepEqual(wordEnd(buffer, { row: 0, col: 2 }), { row: 0, col: 6 });
    assert.deepEqual(wordEnd(buffer, { row: 0, col: 6 }), { row: 1, col: 2 });
  });

  test("b stops at the start of the word before", () => {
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
});

describe("blocks and references", () => {
  test("a fenced block is found from any of its rows, without the fences", () => {
    const buffer = ["text", "```ts", "const a = 1;", "```", "after"];
    assert.equal(codeBlockAt(buffer, 2), "const a = 1;");
    assert.equal(
      codeBlockAt(buffer, 1),
      "const a = 1;",
      "the fence row counts as inside",
    );
    assert.equal(codeBlockAt(buffer, 0), null);
    assert.equal(codeBlockAt(["```", "open ended"], 1), "open ended");
    assert.equal(codeBlockAt(["~~~", "x", "~~~"], 1), "x");
  });

  test("a URL is found under the cursor and loses the punctuation after it", () => {
    const line =
      "see https://example.com/a?b=1, and (https://example.com/b) too";
    assert.equal(urlAt(line, 6), "https://example.com/a?b=1");
    assert.equal(urlAt(line, 0), null);
    assert.equal(
      urlAt(line, line.indexOf("(https") + 1),
      "https://example.com/b",
    );
  });

  test("a file reference keeps its line number and ignores URLs and plain words", () => {
    assert.deepEqual(fileAt("src/core.ts:42:7", 3), {
      path: "src/core.ts",
      line: 42,
    });
    assert.deepEqual(fileAt("see `src/core.ts` now", 6), {
      path: "src/core.ts",
    });
    assert.deepEqual(fileAt("~/notes.md", 2), { path: "~/notes.md" });
    assert.equal(fileAt("https://example.com/x.ts", 8), null);
    assert.equal(fileAt("hello world", 2), null);
    assert.equal(fileAt("src/core.ts 42", 13), null, "a space has no file");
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
    assert.deepEqual(parseKeySpec("y."), ["y", "."]);
    assert.equal(parseKeySpec("ctrl+ctrl+d"), undefined);
  });

  test("key ids normalize modifier order and named-key spelling", () => {
    assert.equal(canonicalKeyId("shift+ctrl+p"), "ctrl+shift+p");
    assert.equal(canonicalKeyId("alt+pageup"), "alt+pageUp");
    assert.equal(canonicalKeyId("return"), "enter");
    assert.equal(canonicalKeyId("nope"), undefined);
    assert.equal(canonicalKeyId("cmd+a"), undefined);
  });

  test("the defaults cover every action with vim's own keys", () => {
    assert.deepEqual(DEFAULT_KEYS.down, ["j", "down"]);
    assert.deepEqual(resolveKeys(keymap, [], "j"), {
      action: "down",
      pending: [],
    });
    assert.deepEqual(resolveKeys(keymap, [], "i"), {
      action: "close",
      pending: [],
    });
    assert.deepEqual(resolveKeys(keymap, [], "escape"), {
      action: "cancel",
      pending: [],
    });
  });

  test("a sequence waits for its last key and then runs one action", () => {
    assert.deepEqual(resolveKeys(keymap, [], "g"), { pending: ["g"] });
    assert.deepEqual(resolveKeys(keymap, ["g"], "g"), {
      action: "fileStart",
      pending: [],
    });
    assert.deepEqual(resolveKeys(keymap, [], "]"), { pending: ["]"] });
    assert.deepEqual(resolveKeys(keymap, ["]"], "]"), {
      action: "messageNext",
      pending: [],
    });
  });

  test("a false start drops the held keys and the new key starts over", () => {
    assert.deepEqual(resolveKeys(keymap, ["g"], "j"), {
      action: "down",
      pending: [],
    });
    assert.deepEqual(resolveKeys(keymap, ["g"], "z"), { pending: [] });
  });

  test("settings replace only the actions they name", () => {
    const custom = compileKeys({ down: ["ctrl+n"] });
    assert.deepEqual(resolveKeys(custom, [], "ctrl+n"), {
      action: "down",
      pending: [],
    });
    assert.deepEqual(resolveKeys(custom, [], "j"), { pending: [] });
    assert.deepEqual(resolveKeys(custom, [], "k"), {
      action: "up",
      pending: [],
    });
  });

  test("an empty list disables the action; strings and lists both work", () => {
    const custom = compileKeys({
      down: [],
      up: "ctrl+p",
      fileStart: ["gg", "Z"],
    });
    assert.deepEqual(resolveKeys(custom, [], "j"), { pending: [] });
    assert.deepEqual(resolveKeys(custom, [], "ctrl+p"), {
      action: "up",
      pending: [],
    });
    assert.deepEqual(resolveKeys(custom, [], "Z"), {
      action: "fileStart",
      pending: [],
    });
  });

  test("a bad setting fails loudly and names the property", () => {
    assert.throws(
      () => compileKeys({ downn: "j" }),
      /vimSurf\.keys\.downn: not an action/,
    );
    assert.throws(
      () => compileKeys({ down: "ctrl+ctrl+j" }),
      /vimSurf\.keys\.down: .* is not a key/,
    );
    assert.throws(
      () => compileKeys({ down: 7 }),
      /vimSurf\.keys\.down: expected a key/,
    );
    assert.throws(
      () => compileKeys({ down: "k" }),
      /vimSurf\.keys\.up: "k" is already bound to down/,
    );
  });

  test("raw input becomes tokens, including arrows, control keys and pasted text", () => {
    assert.deepEqual(normalizeKey("j"), ["j"]);
    assert.deepEqual(normalizeKey(" "), ["space"]);
    assert.deepEqual(normalizeKey("\x1b[A"), ["up"]);
    assert.deepEqual(normalizeKey("\x04"), ["ctrl+d"]);
    assert.deepEqual(normalizeKey("\x1b"), ["escape"]);
    assert.deepEqual(normalizeKey("hi there"), [
      "h",
      "i",
      "space",
      "t",
      "h",
      "e",
      "r",
      "e",
    ]);
    assert.deepEqual(normalizeKey("\x1b[1;5A", { parseKey: () => "ctrl+up" }), [
      "ctrl+up",
    ]);
    assert.deepEqual(
      normalizeKey("\x1b[106u", { decodePrintable: () => "j" }),
      ["j"],
    );
  });
});

describe("config", () => {
  test("without vimSurf settings the defaults apply", () => {
    const config = readConfig({});
    assert.deepEqual(config.open, [DEFAULT_OPEN]);
    assert.deepEqual(resolveKeys(config.keys, [], "j"), {
      action: "down",
      pending: [],
    });
  });

  test("open takes one key id or a list; an empty list leaves only /surf", () => {
    assert.deepEqual(readConfig({ vimSurf: { open: "alt+s" } }).open, [
      "alt+s",
    ]);
    assert.deepEqual(
      readConfig({ vimSurf: { open: ["alt+a", "ctrl+v"] } }).open,
      ["alt+a", "ctrl+v"],
    );
    assert.deepEqual(readConfig({ vimSurf: { open: [] } }).open, []);
  });

  test("vimSurf.keys replaces the default keys of the actions it names", () => {
    const config = readConfig({
      vimSurf: { keys: { down: ["ctrl+n"], up: [], fileStart: "Z" } },
    });
    assert.deepEqual(resolveKeys(config.keys, [], "ctrl+n"), {
      action: "down",
      pending: [],
    });
    assert.deepEqual(resolveKeys(config.keys, [], "k"), { pending: [] });
    assert.deepEqual(resolveKeys(config.keys, [], "Z"), {
      action: "fileStart",
      pending: [],
    });
    assert.deepEqual(resolveKeys(config.keys, [], "i"), {
      action: "close",
      pending: [],
    });
  });

  test("bad settings fail loudly, naming the property", () => {
    assert.throws(
      () => readConfig({ vimSurf: { open: "nope+" } }),
      /vimSurf\.open/,
    );
    assert.throws(
      () => readConfig({ vimSurf: "alt+a" }),
      /vimSurf must be an object/,
    );
    assert.throws(
      () => readConfig({ vimSurf: { keys: { jump: "j" } } }),
      /vimSurf\.keys\.jump: not an action/,
    );
  });

  test("loadConfig reads settings.json from the agent directory", () => {
    const path = join("/agent", "settings.json");
    const read = (file) =>
      file === path
        ? JSON.stringify({ vimSurf: { open: "alt+s" } })
        : undefined;
    assert.deepEqual(loadConfig("/agent", read).open, ["alt+s"]);
    assert.deepEqual(loadConfig("/other", read).open, [DEFAULT_OPEN]);
    assert.throws(
      () => loadConfig("/agent", () => "{ nope"),
      /settings\.json is not valid JSON/,
    );
  });
});

describe("core", () => {
  test("opens on the last row and follows live output", () => {
    const state = open();
    assert.equal(state.cursor.row, 4);
    assert.equal(state.top, 2);
    assert.equal(state.following, true);
  });

  test("j and k move by a row and remember the column", () => {
    const state = press(open(5), "g", "g", "l", "l", "l", "l", "l");
    assert.deepEqual(state.cursor, { row: 0, col: 5 });
    const down = press(state, "j");
    assert.deepEqual(down.cursor, { row: 1, col: 5 });
    const clamped = press(down, "j");
    assert.deepEqual(clamped.cursor, { row: 2, col: 0 });
    assert.deepEqual(press(clamped, "k").cursor, { row: 1, col: 5 });
  });

  test("h, l, 0 and $ stay on the row", () => {
    const state = open(2);
    assert.deepEqual(press(state, "0").cursor, { row: 4, col: 0 });
    assert.deepEqual(press(state, "0", "l", "l").cursor, { row: 4, col: 2 });
    assert.deepEqual(press(state, "0", "h").cursor, { row: 4, col: 0 });
    assert.deepEqual(press(state, "$").cursor, { row: 4, col: 3 });
    assert.deepEqual(press(state, "$", "l").cursor, { row: 4, col: 3 });
  });

  test("w, b and e walk words", () => {
    const top = press(open(), "g", "g");
    assert.deepEqual(press(top, "w").cursor, { row: 0, col: 6 });
    assert.deepEqual(press(top, "w", "w").cursor, { row: 1, col: 0 });
    assert.deepEqual(press(top, "e").cursor, { row: 0, col: 4 });
    assert.deepEqual(press(top, "w", "w", "b").cursor, { row: 0, col: 6 });
    assert.deepEqual(press(top, "w", "b").cursor, { row: 0, col: 0 });
  });

  test("gg goes to the top and G to the last row, following again", () => {
    const top = press(open(), "g", "g");
    assert.deepEqual(top.cursor, { row: 0, col: 0 });
    assert.equal(top.following, false);
    const bottom = press(top, "G");
    assert.deepEqual(bottom.cursor, { row: 4, col: 0 });
    assert.equal(bottom.following, true);
  });

  test("ctrl+d and ctrl+u move by half a page", () => {
    const long = Array.from({ length: 30 }, (_, index) => `line ${index}`);
    const state = createState(long, { height: 10, follow: false });
    assert.deepEqual([state.cursor.row, state.top], [0, 0]);
    const down = press(state, "ctrl+d");
    assert.deepEqual([down.cursor.row, down.top], [5, 5]);
    const up = press(down, "ctrl+u");
    assert.deepEqual([up.cursor.row, up.top], [0, 0]);
    assert.equal(press(state, "ctrl+u").cursor.row, 0);
  });

  test("} and { jump between the blank rows that separate blocks", () => {
    const top = press(open(5), "g", "g");
    assert.deepEqual(press(top, "}").cursor, { row: 2, col: 0 });
    assert.deepEqual(press(top, "}", "}").cursor, { row: 4, col: 0 });
    assert.deepEqual(press(top, "}", "}", "{").cursor, { row: 2, col: 0 });
    assert.deepEqual(press(top, "{").cursor, { row: 0, col: 0 });
  });

  test("]] and [[ move between the messages the user sent", () => {
    const top = press(open(), "g", "g");
    assert.deepEqual(press(top, "]").cursor, { row: 0, col: 0 });
    assert.deepEqual(press(top, "]", "]").cursor, { row: 3, col: 0 });
    assert.deepEqual(press(top, "]", "]", "]", "]").cursor, { row: 4, col: 0 });
    assert.deepEqual(press(top, "]", "]", "[", "[").cursor, { row: 0, col: 0 });
    assert.deepEqual(press(top, "[", "[").cursor, { row: 0, col: 0 });
  });

  test("i closes, and Esc closes too after cancelling held keys", () => {
    assert.deepEqual(handleKey(open(), "i", keymap).effect, { type: "close" });
    assert.deepEqual(handleKey(open(), "escape", keymap).effect, {
      type: "close",
    });
    const held = handleKey(open(), "g", keymap).state;
    assert.equal(held.pending.length, 1);
    assert.deepEqual(handleKey(held, "escape", keymap).effect, {
      type: "close",
    });
  });

  test("the wheel scrolls without moving a visible cursor, and follows at the end", () => {
    const state = press(open(3), "g", "g", "j", "j");
    assert.deepEqual([state.cursor.row, state.top], [2, 0]);
    const scrolled = scrollBy(state, 1);
    assert.equal(scrolled.top, 1);
    assert.equal(scrolled.cursor.row, 2);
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
    const scrolled = press(open(2), "g", "g");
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
    const slice = visibleSlice(press(open(2), "g", "g"));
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

  test("v selects characters and y copies them, leaving the cursor at the start", () => {
    const state = press(
      createState(["alpha beta"], { height: 2 }),
      "v",
      "l",
      "l",
    );
    assert.equal(state.mode, "visual");
    const copied = handleKey(state, "y", keymap);
    assert.deepEqual(copied.effect, { type: "copy", text: "alp" });
    assert.equal(copied.state.mode, "normal");
    assert.equal(copied.state.anchor, null);
    assert.deepEqual(copied.state.cursor, { row: 0, col: 0 });
  });

  test("V copies whole rows", () => {
    const state = press(
      createState(["one", "two", "three"], { height: 3, follow: false }),
      "V",
      "j",
    );
    const copied = handleKey(state, "y", keymap);
    assert.deepEqual(copied.effect, { type: "copy", text: "one\ntwo" });
    assert.deepEqual(copied.state.cursor, { row: 0, col: 0 });
  });

  test("Y copies to the end of the row and yy the whole row", () => {
    const state = press(createState(["alpha beta"], { height: 2 }), "l", "l");
    assert.deepEqual(handleKey(state, "Y", keymap).effect, {
      type: "copy",
      text: "pha beta",
    });
    const half = handleKey(state, "y", keymap).state;
    assert.deepEqual(half.pending, ["y"], "y waits for yy");
    assert.deepEqual(handleKey(half, "y", keymap).effect, {
      type: "copy",
      text: "alpha beta",
    });
  });

  test("o swaps the two ends of the selection", () => {
    const state = press(
      createState(["alpha beta"], { height: 2 }),
      "v",
      "l",
      "l",
    );
    const swapped = press(state, "o");
    assert.deepEqual(swapped.cursor, { row: 0, col: 0 });
    assert.deepEqual(swapped.anchor, { row: 0, col: 2 });
    assert.deepEqual(handleKey(swapped, "y", keymap).effect, {
      type: "copy",
      text: "alp",
    });
    assert.deepEqual(press(state, "O").cursor, { row: 0, col: 0 });
  });

  test("Esc leaves the selection without closing; i still closes", () => {
    const state = press(createState(["a"], { height: 2 }), "v");
    const left = handleKey(state, "escape", keymap);
    assert.equal(left.effect, undefined);
    assert.equal(left.state.mode, "normal");
    assert.deepEqual(handleKey(state, "i", keymap).effect, { type: "close" });
  });

  test("the slice carries the selected columns of every row", () => {
    const state = press(
      createState(["abc", "def"], { height: 3, follow: false }),
      "v",
      "j",
      "l",
    );
    assert.deepEqual(
      visibleSlice(state).rows.map((row) => row.selection),
      [
        { start: 0, end: 3 },
        { start: 0, end: 2 },
      ],
    );
  });

  test("y. copies the code block under the cursor, or says there is none", () => {
    const buffer = ["```js", "let a = 1;", "```", "text"];
    const state = createState(buffer, { height: 4, follow: false });
    const inside = press(state, "j");
    assert.deepEqual(handleKey(press(inside, "y"), ".", keymap).effect, {
      type: "copy",
      text: "let a = 1;",
    });
    const outside = press(state, "j", "j", "j");
    assert.deepEqual(handleKey(press(outside, "y"), ".", keymap).effect, {
      type: "notice",
      text: "No code block",
    });
  });

  test("gx opens the URL under the cursor, and says when there is none", () => {
    const state = createState(["see https://example.com/x now"], { height: 2 });
    const onUrl = press(state, "l", "l", "l", "l");
    assert.deepEqual(handleKey(press(onUrl, "g"), "x", keymap).effect, {
      type: "open-url",
      url: "https://example.com/x",
    });
    assert.deepEqual(handleKey(press(state, "0", "g"), "x", keymap).effect, {
      type: "notice",
      text: "No URL under cursor",
    });
  });

  test("gf and ]f open the file under the cursor at its line", () => {
    const state = createState(["at src/core.ts:42 here"], { height: 2 });
    const hit = press(state, "l", "l", "l");
    const expected = { type: "open-file", path: "src/core.ts", line: 42 };
    assert.deepEqual(handleKey(press(hit, "g"), "f", keymap).effect, expected);
    assert.deepEqual(handleKey(press(hit, "]"), "f", keymap).effect, expected);
    assert.deepEqual(handleKey(press(state, "0", "g"), "f", keymap).effect, {
      type: "notice",
      text: "No file under cursor",
    });
  });

  test("Esc leaves search without moving; enter jumps to the first match", () => {
    const top = press(open(5), "g", "g");
    const typing = press(top, "/", "t", "a", "i", "l");
    assert.equal(typing.mode, "search");
    assert.equal(typing.searchInput, "tail");
    const left = press(typing, "escape");
    assert.equal(left.mode, "normal");
    assert.deepEqual(left.cursor, { row: 0, col: 0 });
    const found = press(typing, "enter");
    assert.equal(found.mode, "normal");
    assert.equal(found.searchQuery, "tail");
    assert.deepEqual(found.cursor, { row: 4, col: 0 });
  });

  test("n and N repeat the search in both directions and wrap around", () => {
    const buffer = ["alpha beta", "gamma alpha"];
    const start = createState(buffer, { height: 2 });
    const found = press(start, "/", "a", "l", "p", "h", "a", "enter");
    assert.deepEqual(
      found.cursor,
      { row: 1, col: 6 },
      "the next match, not the one under the cursor",
    );
    assert.deepEqual(
      press(found, "n").cursor,
      { row: 0, col: 0 },
      "wraps to the top",
    );
    assert.deepEqual(press(found, "n", "n").cursor, { row: 1, col: 6 });
    assert.deepEqual(
      press(found, "N").cursor,
      { row: 0, col: 0 },
      "N goes the other way",
    );
    assert.deepEqual(press(found, "N", "N").cursor, { row: 1, col: 6 });
  });

  test("an uppercase query is case-sensitive", () => {
    const state = press(
      open(5),
      "g",
      "g",
      "?",
      "H",
      "E",
      "L",
      "L",
      "O",
      "enter",
    );
    assert.deepEqual(state.cursor, { row: 0, col: 0 });
    assert.deepEqual(state.searchQuery, "HELLO");
    assert.deepEqual(press(state, "n").cursor, { row: 0, col: 0 });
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

  test("rows keep their message and chat child; spacers join the message before them", () => {
    const chat = container([
      userBlock(["you said"]),
      text([""]),
      text(["answer", "more"]),
    ]);
    const transcript = readChat(chat, 80);
    assert.deepEqual(transcript.lines, ["you said", "", "answer", "more"]);
    assert.deepEqual(transcript.meta, [0, 0, 1, 1]);
    assert.deepEqual(transcript.user, [true, false]);
    assert.deepEqual(transcript.child, [0, 1, 2, 2]);
  });

  test("blank rows join the message before them", () => {
    const chat = container([userBlock(["a"]), text(["", ""]), text(["b"])]);
    const transcript = readChat(chat, 80);
    assert.deepEqual(transcript.lines, ["a", "", "", "b"]);
    assert.deepEqual(transcript.meta, [0, 0, 0, 1]);
  });

  test("toggleBlock flips a block's own expanded state, or says it cannot", () => {
    const block = expandable(["x"], false);
    const chat = container([block, text([])]);
    assert.equal(toggleBlock(chat, 0), "expanded");
    assert.equal(block.expanded, true);
    assert.equal(toggleBlock(chat, 0), "collapsed");
    assert.equal(toggleBlock(chat, 1), null);
    assert.equal(toggleBlock(chat, 9), null);
  });

  test("plain drops CSI colors, OSC links and APC markers, and the right padding", () => {
    assert.equal(plain("\x1b[38;5;2mgreen\x1b[0m  "), "green");
    assert.equal(
      plain("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"),
      "link",
    );
    assert.equal(plain("\x1b_apc\x1b\\text"), "text");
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
  const paint = (text, cursorCol, width) =>
    paintRows(
      {
        top: 0,
        total: 1,
        rows: [
          {
            row: 0,
            text,
            matches: [],
            ...(cursorCol === undefined ? {} : { cursorCol }),
          },
        ],
      },
      width,
      1,
      DEFAULT_STYLE,
    )[0];

  test("the cursor cell is inverted and the row is padded to the width", () => {
    assert.equal(paint("abc", 1, 5), "a\x1b[7mb\x1b[27mc  ");
    assert.equal(paint("abc", 0, 3), "\x1b[7ma\x1b[27mbc");
  });

  test("a cursor on the end of the row draws an inverted space", () => {
    assert.equal(paint("abc", 3, 5), "abc\x1b[7m \x1b[27m ");
    assert.equal(paint("", 0, 2), "\x1b[7m \x1b[27m ");
  });

  test("pi-tui widths decide the layout, tabs count 3 columns", () => {
    assert.equal(paint("\tab", undefined, 5), "   ab");
    assert.equal(paint("漢字", undefined, 4), "漢字");
    assert.equal(paint("漢字", undefined, 3), "漢 ");
    assert.equal(paint("abcdef", undefined, 4), "abcd");
  });

  test("a combining mark stays in one cell", () => {
    const e = "e\u0301";
    assert.equal(paint(`a${e}b`, 1, 3), `a\x1b[7m${e}\x1b[27mb`);
  });

  test("search matches are underlined", () => {
    const slice = {
      top: 0,
      total: 1,
      rows: [
        {
          row: 0,
          text: "a match and match",
          matches: [
            { start: 2, end: 7 },
            { start: 12, end: 17 },
          ],
        },
      ],
    };
    assert.equal(
      paintRows(slice, 17, 1, DEFAULT_STYLE)[0].split("\x1b[4m").length - 1,
      2,
    );
  });

  test("the selection is drawn as a band", () => {
    const slice = {
      top: 0,
      total: 1,
      rows: [
        { row: 0, text: "abc", selection: { start: 0, end: 2 }, matches: [] },
      ],
    };
    assert.equal(
      paintRows(slice, 3, 1, DEFAULT_STYLE)[0],
      "\x1b[48;5;236mab\x1b[49mc",
    );
  });

  test("blank rows fill the height", () => {
    assert.deepEqual(
      paintRows({ top: 0, total: 0, rows: [] }, 3, 2, DEFAULT_STYLE),
      ["   ", "   "],
    );
  });
});

describe("view", () => {
  const block = (rendered) => ({ render: () => rendered });

  /** One macrotask, enough for a resolved clipboard or opener promise. */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  /**
   * Mount the overlay on a fake chat.
   *
   * @param rendered - Lines of one chat block.
   */
  function mount(rendered, overrides = {}) {
    const chat = { render: () => [], children: [block(rendered)] };
    const closed = [];
    const view = new SurfView({
      rows: () => 4,
      columns: () => 20,
      chat: () => chat,
      keymap,
      normalize: (data) => normalizeKey(data),
      copy: async () => {},
      notify: () => {},
      requestRender: () => {},
      close: () => closed.push(true),
      ...overrides,
    });
    return { view, closed };
  }

  test("renders the chat rows with the cursor on the last line", () => {
    const { view } = mount(["one", "two"]);
    const rows = view.render(20);
    assert.equal(
      rows.length,
      3,
      "two rows of chat and the padding to the view height",
    );
    assert.match(
      rows[1],
      /\x1b\[7mt\x1b\[27mwo/,
      "the cursor starts on the last row",
    );
    assert.equal(rows[2].trim(), "");
  });

  test("keys move the cursor and close the overlay", () => {
    const { view, closed } = mount(["one", "two"]);
    view.handleInput("k");
    assert.match(view.render(20)[0], /\x1b\[7mo\x1b\[27mne/);
    view.handleInput("i");
    assert.equal(closed.length, 1);
  });

  test("y copies the selection through the clipboard", async () => {
    const copied = [];
    const { view } = mount(["alpha"], {
      copy: async (text) => copied.push(text),
    });
    view.handleInput("vlly");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(copied, ["alp"]);
  });

  test("a failing clipboard write is reported instead of thrown", async () => {
    const notices = [];
    const { view } = mount(["alpha"], {
      copy: async () => {
        throw new Error("no clipboard");
      },
      notify: (text, level) => notices.push([text, level]),
    });
    view.handleInput("vlly");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(notices, [["Copy failed: no clipboard", "error"]]);
  });

  test("gx hands the URL to the opener, and a failure is reported", async () => {
    const opened = [];
    const notices = [];
    const { view } = mount(["https://example.com/x"], {
      open: async (target) => opened.push(target),
      notify: (text, level) => notices.push([text, level]),
    });
    view.handleInput("gx");
    await tick();
    assert.deepEqual(opened, [
      { type: "open-url", url: "https://example.com/x" },
    ]);
    assert.deepEqual(notices, []);

    const failing = mount(["https://example.com/x"], {
      open: async () => {
        throw new Error("no browser");
      },
      notify: (text, level) => notices.push([text, level]),
    });
    failing.view.handleInput("gx");
    await tick();
    assert.deepEqual(notices, [["Open failed: no browser", "error"]]);
  });

  test("a key with no target warns instead of doing nothing", () => {
    const notices = [];
    const { view } = mount(["nothing here"], {
      notify: (text, level) => notices.push([text, level]),
    });
    view.handleInput("y.");
    assert.deepEqual(notices, [["No code block", "warning"]]);
  });

  test("the search prompt takes the last row while typing", () => {
    const { view } = mount(["one", "two", "one"]);
    view.handleInput("/");
    view.handleInput("o");
    const rows = view.render(20);
    assert.equal(rows.length, 3, "two transcript rows and the prompt");
    assert.match(rows[2], /^\/o\x1b\[7m /);
  });

  test("the wheel scrolls the reader and the next frame shows the new top", () => {
    const { view } = mount(["a", "b", "c", "d", "e", "f"]);
    assert.match(view.render(20)[0], /^d/, "starts at the end of the chat");
    view.handleMouse({ type: "wheel", wheelDelta: -2 });
    assert.match(view.render(20)[0], /^b/, "two rows up");
  });
});
