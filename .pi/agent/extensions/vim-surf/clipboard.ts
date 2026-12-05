/**
 * The system clipboard: what `y` copies and what `p` pastes.
 *
 * Both directions are pi's own: writes through `copyToClipboard`, reads through
 * the same platform clipboard that writes to, so a Wayland copy reads back as
 * a Wayland paste; some terminals have no clipboard at all.
 */

import { spawn } from "node:child_process";

import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { getNativeClipboard } from "@earendil-works/pi-tui";

/** How long a clipboard command may run before the read gives up on it. */
const CLIPBOARD_TIMEOUT_MS = 5000;

/**
 * Read Windows' clipboard through `[Console]::Out.Write`: the pipeline would
 * encode the text with the console code page and end it with a newline of its
 * own, which a put would read as a row of its own.
 */
const WINDOWS_READ =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  "[Console]::Out.Write((Get-Clipboard -Raw))";

/** A clipboard reader: the command and its arguments. */
interface ClipboardCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * The clipboards the platform has, in the order pi's own copy tries them.
 * Wayland and X11 keep separate ones, and pi-tui's native helper reads only
 * X11, so under Wayland with XWayland a native read would find the stale X11
 * clipboard rather than the text `wl-copy` wrote. macOS and Windows copy
 * through their native helper first, so their commands stand in only for a
 * helper that does not load.
 */
function readerCommands(): readonly ClipboardCommand[] {
  const commands: ClipboardCommand[] = [];
  if (process.env.TERMUX_VERSION)
    commands.push({ command: "termux-clipboard-get", args: [] });
  switch (process.platform) {
    case "linux":
      if (process.env.WAYLAND_DISPLAY)
        commands.push({
          command: "wl-paste",
          args: ["--no-newline", "--type", "text"],
        });
      if (process.env.DISPLAY) {
        commands.push({
          command: "xclip",
          args: ["-selection", "clipboard", "-out"],
        });
        commands.push({ command: "xsel", args: ["--clipboard", "--output"] });
      }
      break;
    case "darwin":
      commands.push({ command: "pbpaste", args: [] });
      break;
    case "win32":
      commands.push({
        command: "powershell.exe",
        args: ["-NoProfile", "-Command", WINDOWS_READ],
      });
      break;
  }
  return commands;
}

/** The text a clipboard command prints; undefined when it is missing or fails. */
function runReader({
  command,
  args,
}: ClipboardCommand): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "ignore"],
      signal: AbortSignal.timeout(CLIPBOARD_TIMEOUT_MS),
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (text: string | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(text);
    };
    child.on("error", () => finish(undefined));
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", (code) =>
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined),
    );
  });
}

/** Put a text on the system clipboard. */
export function writeClipboard(text: string): Promise<void> {
  return copyToClipboard(text);
}

/**
 * A clipboard's text in the shape the buffer and its `FINAL_NEWLINE` hold:
 * `\r\n` and a lone `\r`, as another platform copies them, become `\n`.
 *
 * @returns The rows, null for an empty clipboard, and undefined for none.
 */
function bufferText(
  text: string | null | undefined,
): string | null | undefined {
  if (text === null || text === undefined) return text;
  const rows = text.replace(/\r\n?/g, "\n");
  return rows === "" ? null : rows;
}

/**
 * What the system clipboard holds, with `\n` rows, or undefined where there is
 * none to read.
 *
 * On macOS and Windows the native helper is the clipboard itself, and pi's own
 * copy writes through it first, so the read tries it first too. On Linux it
 * reads only X11, which under XWayland can hold a stale selection, so the
 * commands lead, and a headless or Termux host has no helper to fall back on.
 */
export async function readClipboard(): Promise<string | null | undefined> {
  const nativeFirst =
    process.platform === "darwin" || process.platform === "win32";
  if (nativeFirst) {
    const native = await getNativeClipboard()?.getText();
    if (native !== undefined) return bufferText(native);
  }
  for (const reader of readerCommands()) {
    const text = await runReader(reader);
    if (text !== undefined) return bufferText(text);
  }
  if (nativeFirst) return undefined;
  return bufferText(await getNativeClipboard()?.getText());
}
