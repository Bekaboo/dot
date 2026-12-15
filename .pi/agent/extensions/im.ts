/**
 * Switch the input method with pi-vimify's modes: use input method in insert
 * or replace mode and turns it off in normal and visual mode
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** pi-vimify's modes, as `vimify:ModeChanged` names them. */
type Mode =
  | "normal"
  | "insert"
  | "replace"
  | "search"
  | "visual"
  | "visual-line"
  | "visual-block";

/** The modes a key press types into, which want the input method typing CJK. */
const TYPING_MODES: ReadonlySet<Mode> = new Set<Mode>([
  "insert",
  "replace",
  "search",
]);

/** What the extension drives: the input method of the machine Pi runs on. */
interface Backend {
  /** Put the input method back into its CJK, typing state. */
  on(): Promise<void>;
  /** Take the input method back to ASCII. */
  off(): Promise<void>;
  /** Whether the input method types CJK now; undefined when it cannot say. */
  active(): Promise<boolean | undefined>;
}

/** Run a command for its effect, keeping a failure quiet: no backend is fatal. */
function run(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile(command, [...args], () => resolve());
  });
}

/** Run a command and read its output, or undefined when it fails. */
function read(
  command: string,
  args: readonly string[],
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, [...args], { encoding: "utf8" }, (error, stdout) =>
      resolve(error === null ? stdout.trim() : undefined),
    );
  });
}

/**
 * Whether `name` is a command on `PATH`. Windows commands carry an extension,
 * so each `PATHEXT` suffix is tried there; elsewhere the name is the file.
 */
function hasCommand(name: string): boolean {
  const suffixes =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE") : "";
  const files = suffixes.split(";").map((suffix) => name + suffix);
  const dirs = (process.env.PATH ?? "").split(delimiter);
  return dirs.some(
    (dir) => dir !== "" && files.some((file) => existsSync(join(dir, file))),
  );
}

/** fcitx5 or fcitx: `fcitx5-remote` reads `2` for a typing input method. */
function fcitxBackend(command: string): Backend {
  return {
    on: () => run(command, ["-o"]),
    off: () => run(command, ["-c"]),
    active: async () => {
      const status = await read(command, []);
      return status === undefined ? undefined : status === "2";
    },
  };
}

/**
 * A backend that gives the input method back by naming it: the status read
 * prints the source in use, and `on`/`off` name the typing one seen there, or
 * the ASCII one, back. `macos-im-switch` takes a `set`, `im-select` no verb.
 *
 * @param command - The command that reads and sets the source.
 * @param ascii - The source that types ASCII.
 * @param statusArgs - Arguments that read the source in use.
 * @param setArgs - Arguments that set the given source.
 */
function sourceBackend(
  command: string,
  ascii: string,
  statusArgs: readonly string[],
  setArgs: (source: string) => readonly string[],
): Backend {
  // The typing source, learnt from the first status read that saw one.
  let typing: string | undefined;
  return {
    on: async () => {
      if (typing !== undefined) await run(command, setArgs(typing));
    },
    off: () => run(command, setArgs(ascii)),
    active: async () => {
      const current = await read(command, statusArgs);
      if (current === undefined || current === "") return undefined;
      if (current === ascii) return false;
      typing = current;
      return true;
    },
  };
}

/** The first input method backend this machine has, or undefined when none. */
function detectBackend(): Backend | undefined {
  for (const command of ["fcitx5-remote", "fcitx-remote"]) {
    if (hasCommand(command)) return fcitxBackend(command);
  }
  if (hasCommand("macos-im-switch")) {
    const ascii = process.env.PI_IM_ASCII_SOURCE ?? "com.apple.keylayout.ABC";
    return sourceBackend("macos-im-switch", ascii, ["current"], (source) => [
      "set",
      source,
    ]);
  }
  if (hasCommand("im-select")) {
    const english = process.env.PI_IM_ENGLISH_LOCALE ?? "1033";
    return sourceBackend("im-select", english, [], (source) => [source]);
  }
  return undefined;
}

/** The input method's state across mode changes. */
class InputMethod {
  private readonly backend: Backend;
  /** Whether the input method typed CJK when a typing mode was last left. */
  private typing = false;
  /** Serializes mode changes so status reads settle before mode commands. */
  private pending: Promise<void> = Promise.resolve();

  constructor(backend: Backend) {
    this.backend = backend;
  }

  /** Follow a mode change, saving or restoring the input method as it goes. */
  handle(mode: Mode, previous: Mode): void {
    const typing = TYPING_MODES.has(mode);
    if (TYPING_MODES.has(previous) && !typing) {
      this.enqueue(async () => {
        const active = await this.backend.active();
        if (active !== undefined) this.typing = active;
        await this.backend.off();
      });
      return;
    }
    if (!typing) {
      this.enqueue(() => this.backend.off());
      return;
    }
    this.enqueue(async () => {
      if (this.typing) await this.backend.on();
    });
  }

  /** Take the input method back to ASCII, as leaving Pi does. */
  off(): void {
    void this.backend.off();
  }

  /** Queue a mode change after earlier transitions settle. */
  private enqueue(step: () => void | Promise<void>): void {
    this.pending = this.pending.then(step);
  }
}

/**
 * Register the input method's mode switching with Pi.
 *
 * @param pi - Extension API whose event bus carries pi-vimify's mode changes.
 */
export default function inputMethod(pi: ExtensionAPI): void {
  // Over SSH the input method belongs to the client's terminal, which the
  // command here could not reach.
  if (process.env.SSH_TTY !== undefined) return;

  const backend = detectBackend();
  if (backend === undefined) return;

  const im = new InputMethod(backend);
  pi.events.on("vimify:ModeChanged", (data) => {
    const { mode, previousMode } = data as {
      mode: Mode;
      previousMode: Mode;
    };
    im.handle(mode, previousMode);
  });
  pi.on("session_shutdown", () => im.off());
}
