import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  setKeybindings,
  TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import stanza from "../extensions/stanza.ts";
import { compileEditorKeys } from "../extensions/vimify/config.ts";
import { installPromptEntry } from "../extensions/vimify/prompt-editor.ts";

const identity = (text) => text;
const theme = {
  borderColor: identity,
  selectList: {
    selectedPrefix: identity,
    selectedText: identity,
    description: identity,
    scrollInfo: identity,
    noMatch: identity,
  },
};
const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} };
const keybindings = new KeybindingsManager(
  {
    ...TUI_KEYBINDINGS,
    "app.message.copy": { defaultKeys: "ctrl+x", description: "Copy message" },
  },
  { "tui.input.submit": "ctrl+s" },
);

setKeybindings(keybindings);

/** Send the configured Ctrl-letter submit binding as its terminal control byte. */
function submit(editor) {
  const key = keybindings.getKeys("tui.input.submit")[0];
  editor.handleInput(
    String.fromCharCode(key.at(-1).toUpperCase().charCodeAt(0) - 64),
  );
}

/** Install stanza through the session hook and capture submitted prompts. */
function setup(text, previous, wrap) {
  const hooks = new Map();
  stanza({ on: (name, handler) => hooks.set(name, handler) });
  let factory = previous;
  const ui = {
    getEditorComponent: () => factory,
    setEditorComponent: (next) => {
      factory = next;
    },
  };
  hooks.get("session_start")({}, { mode: "tui", ui });
  wrap?.(ui);
  const editor = factory(tui, theme, keybindings);
  const submitted = [];
  editor.onSubmit = (prompt) => submitted.push(prompt);
  editor.setText(text);
  return { editor, submitted };
}

describe("stanza", () => {
  test("single-line prompts submit normally, including visually wrapped lines", () => {
    const prompt = "word ".repeat(30).trim();
    const { editor, submitted } = setup(prompt);
    editor.render(20);
    submit(editor);
    assert.deepEqual(submitted, [prompt]);
    assert.equal(editor.getText(), "");
  });

  test("multiline submission requires two trailing blank lines", () => {
    const { editor, submitted } = setup("first\nsecond");
    submit(editor);
    assert.equal(editor.getText(), "first\nsecond\n");
    assert.deepEqual(submitted, []);
    submit(editor);
    assert.equal(editor.getText(), "first\nsecond\n\n");
    assert.deepEqual(submitted, []);
    submit(editor);
    assert.deepEqual(submitted, ["first\nsecond"]);
    assert.equal(editor.getText(), "");
  });

  test("two trailing blank lines submit only from the last line", () => {
    const { editor, submitted } = setup("first\nsecond\n\n");
    editor.handleInput("\x1b[A");
    submit(editor);
    assert.equal(editor.getText(), "first\nsecond\n\n\n");
    assert.deepEqual(submitted, []);
  });

  test("indentation-only trailing lines count as blank", () => {
    const { editor, submitted } = setup("first\nsecond\n  \n  ");
    submit(editor);
    assert.deepEqual(submitted, ["first\nsecond"]);
  });

  test("collapsed multiline pastes still require two trailing blank lines", () => {
    const prompt = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const { editor, submitted } = setup("");
    editor.handleInput(`\x1b[200~${prompt}\x1b[201~`);
    assert.equal(editor.getExpandedText(), prompt);
    submit(editor);
    assert.equal(editor.getExpandedText(), `${prompt}\n`);
    assert.deepEqual(submitted, []);
    submit(editor);
    assert.equal(editor.getExpandedText(), `${prompt}\n\n`);
    assert.deepEqual(submitted, []);
    submit(editor);
    assert.deepEqual(submitted, [prompt]);
  });

  test("a newline inside a chunked bracketed paste remains paste content", () => {
    const { editor, submitted } = setup("first\nsecond");
    editor.handleInput("\x1b[200~");
    editor.handleInput("\n");
    editor.handleInput("tail\x1b[201~");
    assert.equal(editor.getExpandedText(), "first\nsecond\ntail");
    assert.deepEqual(submitted, []);
  });

  test("vimify forwards multiline submission in both Insert and Normal mode", () => {
    for (const normal of [false, true]) {
      const { editor, submitted } = setup("first\nsecond", undefined, (ui) => {
        installPromptEntry(ui, () => {}, {
          keys: compileEditorKeys({}, keybindings),
          smartindent: true,
          readClipboard: async () => "",
          copy: async () => {},
          notify() {},
          interrupt() {},
          leave: () => true,
          toPrompt() {},
        });
      });
      if (normal) editor.handleInput("\x1b");
      submit(editor);
      assert.deepEqual(submitted, []);
      const prompt = editor.getText();
      assert.equal(prompt.split("\n").length, 3);

      if (normal) {
        editor.handleInput("G");
        editor.handleInput("A");
        submit(editor);
        editor.handleInput("\x1b");
      }
      submit(editor);
      assert.deepEqual(submitted, []);
      assert.ok(editor.getText().endsWith("\n\n"));
      submit(editor);
      assert.deepEqual(submitted, [prompt.trim()]);
      assert.equal(editor.getText(), "");
    }
  });

  test("the existing editor and its app shortcuts are preserved", () => {
    let existing;
    let copied = 0;
    const { editor, submitted } = setup("first\nsecond", (...args) => {
      existing = new CustomEditor(...args);
      existing.onAction("app.message.copy", () => copied++);
      return existing;
    });
    assert.equal(editor, existing);
    editor.handleInput("\x18");
    assert.equal(copied, 1);
    editor.handleInput("\n");
    assert.equal(editor.getText(), "first\nsecond\n");
    assert.deepEqual(submitted, []);
  });
});
