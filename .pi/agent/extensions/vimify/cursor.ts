import type { TUI } from "@earendil-works/pi-tui";
import type { CursorShape, CursorShapes } from "./config.ts";
import type { Mode } from "./state.ts";

const SHAPE = { block: 2, horizontal: 4, vertical: 6 } as const;
const MODE = {
  normal: "n",
  visual: "x",
  "visual-line": "x",
  "visual-block": "x",
  replace: "r",
  insert: "i",
  search: "f",
} as const;

/** A zero-row widget synchronizes the terminal cursor even when Pi removes the prompt to show a selector. */
export function cursorWidget(tui: TUI, shapes: CursorShapes, mode: () => Mode) {
  let applied: CursorShape | undefined;
  let invalidated = false;
  function reset() {
    if (applied !== undefined) tui.terminal.write("\x1b[0 q");
    applied = undefined;
  }
  return {
    render(): string[] {
      if (!tui.getShowHardwareCursor()) {
        reset();
        return [];
      }
      const shape = shapes[MODE[mode()]];
      if (invalidated || applied !== shape)
        tui.terminal.write(`\x1b[${SHAPE[shape]} q`);
      invalidated = false;
      applied = shape;
      return [];
    },
    invalidate() {
      invalidated = true;
    },
    dispose: reset,
  };
}
