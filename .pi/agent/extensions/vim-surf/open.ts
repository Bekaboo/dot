/**
 * Opening what the cursor found: a URI or a path with the system's own handler,
 * and a file at its line in `$VISUAL`/`$EDITOR`.
 *
 * Everything here spawns, so the caller shows a thrown message; nothing in it
 * touches the reader's state.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { TUI } from "@earendil-works/pi-tui";

import type { OpenTarget } from "./state.ts";
import { isUri } from "./text.ts";

interface OpenDeps {
  cwd: string;
  home: string;
  tui: TUI;
}

/** Detached desktop opener; resolves once the process has started. */
function launch(command: string, args: string[]): Promise<void> {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", failed);
    child.once("spawn", () => {
      child.unref();
      done();
    });
  });
}

function opener(platform: string): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "open", args: [] };
  if (platform === "win32")
    return { command: "cmd", args: ["/c", "start", ""] };
  return { command: "xdg-open", args: [] };
}

/**
 * Hand `uri` to the platform's own handler, detached: a browser for a URL, the
 * default app for a file or a directory.
 */
async function openWithSystem(uri: string): Promise<void> {
  const app = opener(process.platform);
  await launch(app.command, [...app.args, uri]);
}

/** A `$VAR` or `${VAR}` in a path, which expands from the environment. */
const ENV_VAR = /\$(?:\{(\w+)\}|(\w+))/g;

/**
 * `~`, `$VAR` and `${VAR}` expanded: the first from `home`, the rest from the
 * environment. A variable the environment does not have stays as it is, so the
 * reader's "File not found" names what the transcript actually said.
 */
function expandTarget(path: string, home: string): string {
  const atHome = path === "~" || path.startsWith("~/");
  const rest = atHome ? path.replace(/^~\/?/, "") : path;
  const expanded = rest.replace(
    ENV_VAR,
    (text, braced, plain) => process.env[braced ?? plain] ?? text,
  );
  return atHome ? join(home, expanded) : expanded;
}

/** `~` and `$VARS` expand from the home directory and the environment; other paths resolve against Pi's cwd. */
export function resolveTarget(path: string, cwd: string, home: string): string {
  const expanded = expandTarget(path, home);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Run the editor in the foreground with the TUI stopped, then resume the reader. */
function runEditor(tui: TUI, command: string, args: string[]): void {
  tui.stop();
  try {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const reason =
        result.signal === null
          ? `exit ${result.status}`
          : `signal ${result.signal}`;
      throw new Error(reason);
    }
  } finally {
    tui.start();
    tui.requestRender(true);
  }
}

/**
 * Open what `gx` found, or the file `gf` found; throws with a message the reader shows.
 *
 * A URI is the system handler's own to read, so it goes as it stands: a browser
 * takes `https:`, `mailto:` and the rest, the desktop takes `file:`. A path
 * expands from `~` or Pi's cwd first and must exist, then the handler opens it
 * in its default app, as nvim's `gx` does.
 *
 * `gf`'s file goes to `$VISUAL`/`$EDITOR` when one is set, split on whitespace,
 * with the line as `+line`: the vi family's syntax. Editors that take
 * `path:line` instead are reached through a wrapper script in the variable.
 */
export async function openTarget(
  target: OpenTarget,
  deps: OpenDeps,
): Promise<void> {
  if (target.type === "open-uri") {
    if (isUri(target.uri)) {
      await openWithSystem(target.uri);
      return;
    }
    const path = resolveTarget(target.uri, deps.cwd, deps.home);
    if (!existsSync(path)) throw new Error(`File not found: ${target.uri}`);
    await openWithSystem(path);
    return;
  }
  const path = resolveTarget(target.path, deps.cwd, deps.home);
  if (!existsSync(path)) throw new Error(`File not found: ${target.path}`);
  const editor = (process.env.VISUAL || process.env.EDITOR || "").trim();
  if (editor !== "") {
    const [command, ...args] = editor.split(/\s+/);
    const at = target.line === undefined ? [] : [`+${target.line}`];
    runEditor(deps.tui, command, [...args, ...at, path]);
    return;
  }
  await openWithSystem(path);
}
