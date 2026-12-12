import type { TUI } from "@earendil-works/pi-tui";
import type { CursorShape, CursorShapes } from "./config.ts";
import type { Mode } from "./state.ts";

/** DECSCUSR parameters; `default` hands the cursor back to the terminal. */
const SHAPE: Readonly<Record<CursorShape, number>> = {
  default: 0,
  block: 2,
  horizontal: 4,
  vertical: 6,
};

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
    if (applied !== undefined) tui.terminal.write(`\x1b[${SHAPE.default} q`);
    applied = undefined;
  }
  return {
    render(): string[] {
      if (!tui.getShowHardwareCursor()) {
        reset();
        return [];
      }
      const shape = shapes[MODE[mode()]] ?? "default";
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
