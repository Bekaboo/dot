/**
 * Vim-ruler-style scroll position in the footer: Top / Bot / xx% / All.
 *
 * Replaces the built-in footer with a minimal one (cwd, git branch, model,
 * scroll position) and keeps extension statuses from ctx.ui.setStatus().
 *
 * With ruler showing scroll position, the scrollbar is redundant, so we
 * disable it with "fullscreenScrollbar": "hidden" in settings.json.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";

import {
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

/** Fixed column width for the scroll ruler's labels and percentages. */
const SCROLL_RULER_WIDTH = 3;

/** Runtime shape of the transcript ScrollView used by the ruler. */
type ScrollViewLike = {
  /** Number of lines scrolled past the top. */
  readonly scrollTop: number;
  /** Total number of rendered transcript lines. */
  readonly contentHeight: number;
  /** Number of transcript lines that fit in the viewport. */
  readonly viewportHeight: number;
  /** Whether the viewport is pinned to the newest output. */
  readonly isFollowingEnd: boolean;
};

/** Runtime-only TuiAltScreen members used to keep the footer cached output fresh. */
type RuntimeTui = TUI & {
  getPrimaryScrollView?: () => ScrollViewLike;
  requestViewRender?: () => void;
  currentLayout?: {
    renderCache?: Map<object, unknown>;
  };
};

/** Footer component contract expected by ctx.ui.setFooter(). */
type FooterComponent = {
  /** Release the branch-change subscription. */
  dispose(): void;
  /** Drop any cached render state (none here, so a no-op). */
  invalidate(): void;
  /**
   * Render the footer for one frame.
   *
   * @param width - Available terminal columns.
   * @returns One or two styled lines, each fitting within `width`.
   */
  render(width: number): string[];
};

/**
 * Read the fullscreen transcript's scroll view.
 *
 * `getPrimaryScrollView` exists on TuiAltScreen at runtime but is private in
 * the published typings, so it is feature-detected through a narrowed cast.
 *
 * @param tui - Active TUI instance passed to the footer factory.
 * @returns The transcript scroll view, or undefined when unavailable.
 */
function getTranscriptScroll(tui: TUI): ScrollViewLike | undefined {
  const runtimeTui = tui as RuntimeTui;
  return typeof runtimeTui.getPrimaryScrollView === "function"
    ? runtimeTui.getPrimaryScrollView()
    : undefined;
}

/**
 * Format the transcript scroll offset as a Vim-style ruler.
 *
 * @param scrollView - Transcript scroll view, or undefined when unavailable.
 * @returns `All` when everything fits, `Top` at the top, `Bot` at the end,
 *   `N%` in between, or an empty string when no scroll view is available.
 */
function formatScrollPosition(scrollView: ScrollViewLike | undefined): string {
  if (!scrollView) return "";

  const maxScrollTop = Math.max(
    0,
    scrollView.contentHeight - scrollView.viewportHeight,
  );
  if (maxScrollTop === 0) return "All";
  if (scrollView.scrollTop <= 0) return "Top";
  if (scrollView.isFollowingEnd || scrollView.scrollTop >= maxScrollTop) {
    return "Bot";
  }
  return `${Math.min(99, Math.round((scrollView.scrollTop / maxScrollTop) * 100))}%`;
}

/**
 * Render the status line contributed by ctx.ui.setStatus().
 *
 * @param theme - Active footer theme.
 * @param footerData - Provider exposing extension statuses.
 * @param width - Available terminal columns.
 * @returns A styled status line, or undefined when no statuses are set.
 */
function renderStatusLine(
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
  width: number,
): string | undefined {
  const statuses = [...footerData.getExtensionStatuses().values()];
  if (statuses.length === 0) return undefined;

  const text = statuses
    .map((status) => status.replace(/[\r\n\t]+/g, " ").trim())
    .join(" ");
  return truncateToWidth(theme.fg("dim", text), width);
}

/**
 * Build every footer line for the current frame.
 *
 * @param ctx - Session context with the working directory and live model.
 * @param theme - Active footer theme.
 * @param footerData - Provides git branch and extension statuses.
 * @param width - Available terminal columns.
 * @param scrollView - Transcript scroll view in fullscreen mode.
 * @returns The footer lines, main line first, status line second if present.
 */
function renderFooterLines(
  ctx: ExtensionContext,
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
  width: number,
  scrollView: ScrollViewLike | undefined,
): string[] {
  const branch = footerData.getGitBranch();
  const cwd = branch ? `${ctx.cwd} (${branch})` : ctx.cwd;
  const left = theme.fg("dim", cwd);

  const ruler = formatScrollPosition(scrollView);
  const model = theme.fg("dim", ctx.model?.id ?? "no-model");
  const right = ruler
    ? `${model}  ${theme.fg("accent", ruler.padStart(SCROLL_RULER_WIDTH))}`
    : model;

  const padding = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
  const lines = [truncateToWidth(left + " ".repeat(padding) + right, width)];

  const statusLine = renderStatusLine(theme, footerData, width);
  if (statusLine) lines.push(statusLine);
  return lines;
}

/**
 * Find the cached container that wraps the custom footer.
 *
 * @param cache - Layout render cache keyed by component.
 * @param footer - Footer component installed in the container.
 * @returns The container key, or undefined when the footer is not cached.
 */
function findFooterContainer(
  cache: Map<object, unknown>,
  footer: FooterComponent,
): object | undefined {
  for (const component of cache.keys()) {
    const children = (component as { children?: unknown }).children;
    if (Array.isArray(children) && children.includes(footer)) return component;
  }
  return undefined;
}

/**
 * Create the footer component installed through ctx.ui.setFooter().
 *
 * @param ctx - Session context with the working directory and live model.
 * @param tui - Active TUI instance.
 * @param theme - Active footer theme.
 * @param footerData - Provides git branch and extension statuses.
 * @returns Footer component that renders on every frame.
 */
function createFooter(
  ctx: ExtensionContext,
  tui: TUI,
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
): FooterComponent {
  const runtimeTui = tui as RuntimeTui;
  const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

  let footerContainer: object | undefined;
  let evictionQueued = false;
  let needsLayoutRefresh = false;
  let disposed = false;

  const evictFooterCache = () => {
    evictionQueued = false;
    const shouldRefresh = needsLayoutRefresh;
    needsLayoutRefresh = false;
    if (disposed || tui.mode !== "fullscreen") return;

    const cache = runtimeTui.currentLayout?.renderCache;
    if (cache) {
      if (!(footerContainer && cache.delete(footerContainer))) {
        footerContainer = findFooterContainer(cache, footer);
        if (footerContainer) cache.delete(footerContainer);
      }
    }
    if (shouldRefresh && runtimeTui.currentLayout) {
      runtimeTui.requestViewRender?.();
    }
  };

  const footer: FooterComponent = {
    dispose() {
      disposed = true;
      unsubscribe();
    },
    invalidate() {},
    render: (width) => {
      const fullscreen = tui.mode === "fullscreen";
      const scrollView = fullscreen ? getTranscriptScroll(tui) : undefined;
      if (fullscreen) {
        // Scrolling only redraws the viewport, so the layout cache reuses the
        // previous footer output. Evict just the footer container after the
        // frame completes to repaint the ruler without re-rendering the
        // transcript.
        if (!runtimeTui.currentLayout) needsLayoutRefresh = true;
        if (!evictionQueued) {
          evictionQueued = true;
          queueMicrotask(evictFooterCache);
        }
      }
      return renderFooterLines(ctx, theme, footerData, width, scrollView);
    },
  };
  return footer;
}

/**
 * Register the extension with Pi.
 *
 * @param pi - Extension API used to hook the session lifecycle.
 */
export default function vimRuler(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setFooter((tui, theme, footerData) =>
      createFooter(ctx, tui, theme, footerData),
    );
  });
}
