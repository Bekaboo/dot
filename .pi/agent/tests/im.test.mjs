import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";

import inputMethod from "../extensions/im.ts";

/** How long a test waits for a spawned command to answer. */
const TIMEOUT_MS = 2000;

/** The interval between two looks at the log. */
const POLL_MS = 10;

/** How many unchanged looks end the wait for a log to settle. */
const STABLE_POLLS = 3;

/**
 * One input method backend: the command it drives, the status read that sees
 * a typing input method or an ASCII one, and the calls that take it off and
 * back into typing.
 */
const BACKENDS = [
  {
    name: "fcitx",
    command: "fcitx5-remote",
    typing: `if [ $# -eq 0 ]; then echo 2; fi`,
    ascii: `if [ $# -eq 0 ]; then echo 1; fi`,
    read: "fcitx5-remote",
    off: "fcitx5-remote -c",
    on: "fcitx5-remote -o",
  },
  {
    name: "macos-im-switch",
    command: "macos-im-switch",
    typing: `if [ "$1" = current ]; then echo com.apple.inputmethod.SCIM; fi`,
    ascii: `if [ "$1" = current ]; then echo com.apple.keylayout.ABC; fi`,
    read: "macos-im-switch current",
    off: "macos-im-switch set com.apple.keylayout.ABC",
    on: "macos-im-switch set com.apple.inputmethod.SCIM",
  },
  {
    name: "im-select",
    command: "im-select",
    typing: `if [ $# -eq 0 ]; then echo 2052; fi`,
    ascii: `if [ $# -eq 0 ]; then echo 1033; fi`,
    read: "im-select",
    off: "im-select 1033",
    on: "im-select 2052",
  },
];

/**
 * A temporary `PATH` holding stub input method commands, and the log of what
 * they were asked to do.
 *
 * @param t - The test whose end restores `PATH` and removes the directory.
 */
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-im-test-"));
  const path = process.env.PATH;
  const ssh = process.env.SSH_TTY;
  delete process.env.SSH_TTY;
  t.after(() => {
    process.env.PATH = path;
    if (ssh !== undefined) process.env.SSH_TTY = ssh;
    rmSync(root, { recursive: true, force: true });
  });

  let dir;
  let count = 0;
  return {
    /**
     * Put `name`, and nothing else, on `PATH`: the extension picks the backend
     * whose command it finds, so each backend needs a directory of its own.
     */
    stub(name, body = "") {
      dir = join(root, String(count++));
      mkdirSync(dir, { recursive: true });
      const file = join(dir, name);
      writeFileSync(
        file,
        [
          "#!/bin/sh",
          `echo "${name} $*" >> "${dir}/log"`,
          body,
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(file, 0o755);
      process.env.PATH = dir;
    },
    /** Every command the current stub was asked to run, in order. */
    log() {
      const logFile = join(dir, "log");
      if (!existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    },
    /** Install the extension over this sandbox's `PATH`. */
    install() {
      let changed;
      inputMethod({
        events: {
          emit: () => {},
          on: (_name, handler) => {
            changed = handler;
            return () => {};
          },
        },
        on: () => () => {},
      });
      return {
        /** Report a mode change, as pi-vimify emits it. */
        mode: (mode, previousMode) => changed({ mode, previousMode }),
      };
    },
  };
}

/**
 * Wait for the log to hold exactly `lines` and stay there. A status read is a
 * command of its own, so the wait also covers its answer reaching the
 * extension before the next mode change.
 */
async function expectLog(box, lines) {
  const wanted = JSON.stringify(lines);
  const deadline = Date.now() + TIMEOUT_MS;
  let stable = 0;
  while (Date.now() < deadline && stable < STABLE_POLLS) {
    stable = JSON.stringify(box.log()) === wanted ? stable + 1 : 0;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.deepEqual(box.log(), lines);
}

describe("im", () => {
  test("entering an input mode switches the input method on when the last one left it on", async (t) => {
    const box = sandbox(t);
    for (const backend of BACKENDS) {
      box.stub(backend.command, backend.typing);
      const pi = box.install();

      // ESC leaves INSERT for NORMAL: it saves the typing input method, then
      // takes it off. `i` restores what was saved.
      pi.mode("normal", "insert");
      const saved = [backend.read, backend.off];
      await expectLog(box, saved);
      pi.mode("insert", "normal");
      await expectLog(box, [...saved, backend.on]);
    }
  });

  test("entering an input mode leaves the input method off when the last one left it off", async (t) => {
    const box = sandbox(t);
    for (const backend of BACKENDS) {
      box.stub(backend.command, backend.ascii);
      const pi = box.install();

      pi.mode("normal", "insert");
      const saved = [backend.read, backend.off];
      await expectLog(box, saved);
      pi.mode("insert", "normal");
      await expectLog(box, saved);
    }
  });

  test("re-entering an input mode quickly restores typing", async (t) => {
    const box = sandbox(t);
    for (const backend of BACKENDS) {
      box.stub(backend.command, backend.typing);
      const pi = box.install();

      pi.mode("normal", "insert");
      pi.mode("insert", "normal");
      await expectLog(box, [backend.read, backend.off, backend.on]);
    }
  });

  test("entering a non-input mode always turns the input method off", async (t) => {
    const box = sandbox(t);
    for (const backend of BACKENDS) {
      box.stub(backend.command, backend.typing);
      const pi = box.install();

      // NORMAL to VISUAL, where the input method is off already.
      pi.mode("visual", "normal");
      await expectLog(box, [backend.off]);

      // INSERT to NORMAL, where it was typing: it is saved and taken off.
      pi.mode("normal", "insert");
      await expectLog(box, [backend.off, backend.read, backend.off]);
    }
  });
});
