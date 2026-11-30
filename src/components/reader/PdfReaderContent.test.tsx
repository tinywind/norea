import { readFileSync } from "node:fs";
import {
  Children,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { getDocument } from "pdfjs-dist";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReaderContentHandle } from "./ReaderContent";
import { clampPdfZoom, PdfReaderContent, stepPdfZoom } from "./PdfReaderContent";
import { ReaderStatusOverlay } from "./ReaderStatusOverlay";
import {
  READER_APPEARANCE_DEFAULTS,
  READER_GENERAL_DEFAULTS,
  type ReaderAppearanceSettings,
  type ReaderGeneralSettings,
} from "../../store/reader";

const hooks = vi.hoisted(() => ({
  cursor: 0,
  dirty: false,
  pageActive: true,
  values: [] as unknown[],
  pendingEffects: [] as Array<() => void>,
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  const sameDeps = (left: readonly unknown[] | undefined, right: readonly unknown[] | undefined) =>
    left !== undefined && right !== undefined &&
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const useMemo = (factory: () => unknown, deps: readonly unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.values[index] as { deps: readonly unknown[]; value: unknown } | undefined;
    if (previous && sameDeps(previous.deps, deps)) return previous.value;
    const value = factory();
    hooks.values[index] = { deps, value };
    return value;
  };
  return {
    ...react,
    useCallback: (callback: unknown, deps: readonly unknown[]) => useMemo(() => callback, deps),
    useMemo,
    useRef: (value: unknown) => {
      const index = hooks.cursor++;
      hooks.values[index] ??= { current: value };
      return hooks.values[index];
    },
    useState: (initial: unknown) => {
      const index = hooks.cursor++;
      if (!(index in hooks.values)) {
        hooks.values[index] = typeof initial === "function" ? initial() : initial;
      }
      return [hooks.values[index], (update: unknown) => {
        const next = typeof update === "function" ? update(hooks.values[index]) : update;
        if (!Object.is(next, hooks.values[index])) hooks.dirty = true;
        hooks.values[index] = next;
      }];
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = hooks.cursor++;
      const previous = hooks.values[index] as { deps?: readonly unknown[]; cleanup?: () => void } | undefined;
      if (previous && sameDeps(previous.deps, deps)) return;
      const next = { deps, cleanup: undefined as (() => void) | undefined };
      hooks.values[index] = next;
      hooks.pendingEffects.push(() => {
        previous?.cleanup?.();
        next.cleanup = effect() || undefined;
      });
    },
    useImperativeHandle: (ref: { current: unknown }, create: () => unknown) => {
      ref.current = create();
    },
  };
});
vi.mock("pdfjs-dist", () => ({
  getDocument: vi.fn(),
  GlobalWorkerOptions: {},
}));
vi.mock("../../i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("../../lib/page-activity", () => ({
  usePageActivity: () => hooks.pageActive,
}));
vi.mock("../../store/reader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../store/reader")>();
  return {
    ...actual,
    useReaderStore: (selector: (state: ReturnType<typeof actual.useReaderStore.getState>) => unknown) =>
      selector(actual.useReaderStore.getState()),
  };
});

interface ReaderNodeProps {
  action?: { label: string; onClick: () => void };
  children?: ReactNode;
  label?: string;
  className?: string;
  pageNumber?: number;
  progress?: number;
  ref?: { current: unknown };
  renderBounds?: { width: number; height: number };
  onScroll?: () => void;
  onSeek?: (progress: number) => void;
  onCommit?: () => void;
  onRenderError?: (error: unknown) => void;
  onRendered?: (page: number, height: number) => void;
}

function findNode(
  tree: ReactNode,
  match: (props: ReaderNodeProps) => boolean,
): ReactElement<ReaderNodeProps> | undefined {
  if (!isValidElement<ReaderNodeProps>(tree)) return undefined;
  if (match(tree.props)) return tree;
  for (const child of Children.toArray(tree.props.children)) {
    const found = findNode(child, match);
    if (found) return found;
  }
  return undefined;
}

function findNodeByType<P>(
  tree: ReactNode,
  type: unknown,
): ReactElement<P> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(tree)) return undefined;
  if (tree.type === type) return tree as ReactElement<P>;
  for (const child of Children.toArray(tree.props.children)) {
    const found = findNodeByType<P>(child, type);
    if (found) return found;
  }
  return undefined;
}

describe("PDF progress readiness", () => {
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    hooks.cursor = 0;
    hooks.dirty = false;
    hooks.pageActive = true;
    hooks.values = [];
    hooks.pendingEffects = [];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function mountReader({
    appearanceSettings,
    chromeVisible = true,
    dataUrl = "data:application/pdf,%25PDF-1.4",
    generalSettings,
    initialProgress = 0,
    pageActive = true,
    pageReader = false,
    onToggleChrome = vi.fn(),
  }: {
    appearanceSettings?: Partial<ReaderAppearanceSettings>;
    chromeVisible?: boolean;
    dataUrl?: string;
    generalSettings?: Partial<ReaderGeneralSettings>;
    initialProgress?: number;
    pageActive?: boolean;
    pageReader?: boolean;
    onToggleChrome?: () => void;
  } = {}) {
    hooks.pageActive = pageActive;
    let resolveDocument!: (document: { numPages: number }) => void;
    let rejectDocument!: (error: Error) => void;
    const documentPromise = new Promise<{ numPages: number }>((resolve, reject) => {
      resolveDocument = resolve;
      rejectDocument = reject;
    });
    vi.mocked(getDocument).mockReturnValue({
      promise: documentPromise,
      destroy: vi.fn(),
    } as unknown as ReturnType<typeof getDocument>);
    const frames: Array<() => void> = [];
    vi.stubGlobal("window", {
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (callback: () => void) => frames.push(callback),
      matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      getComputedStyle: () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0", paddingBottom: "0", columnGap: "16" }),
    });
    const viewport = {
      clientHeight: 300,
      clientWidth: 300,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 300 }),
      scrollHeight: 300,
      scrollWidth: 300,
      scrollTop: 0,
      scrollTo: ({ top }: { top: number }) => { viewport.scrollTop = top; },
      scrollBy: vi.fn(),
    };
    const pageWrap = { ...viewport };
    const ref = { current: null as ReaderContentHandle | null };
    const onProgressChange = vi.fn();
    const props: ComponentProps<typeof PdfReaderContent> = {
      document: {
        dataUrl,
        initialProgress,
      },
      settings: {
        appearance: appearanceSettings
          ? { ...READER_APPEARANCE_DEFAULTS, ...appearanceSettings }
          : undefined,
        general: { ...READER_GENERAL_DEFAULTS, pageReader, ...generalSettings },
      },
      chrome: {
        visible: chromeVisible,
        onToggle: onToggleChrome,
      },
      navigation: {
        onProgressChange,
      },
    };
    const renderComponent = (PdfReaderContent as unknown as {
      render: (props: ComponentProps<typeof PdfReaderContent>, ref: { current: ReaderContentHandle | null }) => ReactNode;
    }).render;
    let tree: ReactNode;
    const render = () => {
      for (let pass = 0; pass < 20; pass += 1) {
        hooks.cursor = 0;
        hooks.dirty = false;
        tree = renderComponent(props, ref);
        const viewportNode = findNode(tree, (node) => node.className?.startsWith("norea-pdf-reader-viewport") === true)!;
        viewportNode.props.ref!.current = viewport;
        const wrap = findNode(tree, (node) => node.className === "norea-pdf-reader-page-wrap")!;
        wrap.props.ref!.current = pageWrap;
        hooks.pendingEffects.splice(0).forEach((effect) => effect());
        frames.splice(0).forEach((frame) => frame());
        if (!hooks.dirty && frames.length === 0) return;
      }
      throw new Error("PDF reader did not settle.");
    };
    dispose = () => {
      for (const value of hooks.values) {
        if (value && typeof value === "object" && "cleanup" in value && typeof value.cleanup === "function") value.cleanup();
      }
      hooks.values = [];
    };
    render();
    const settle = async () => {
      await Promise.resolve();
      await Promise.resolve();
      render();
    };
    return {
      ref,
      viewport,
      pageWrap,
      onProgressChange,
      resolveDocument,
      rejectDocument,
      render,
      settle,
      page: (number = 1) => findNode(tree, (node) => node.pageNumber === number)!.props,
      retry: () => findNode(tree, (node) => node.action?.label === "common.retry")?.props.action,
      stateView: () =>
        findNode(tree, (node) => (node as { title?: string }).title === "reader.loadFailed")
          ?.props as { message?: string; title?: string } | undefined,
      seekbar: () => findNode(tree, (node) => typeof node.onSeek === "function")!.props,
      statusOverlay: () =>
        findNodeByType<ComponentProps<typeof ReaderStatusOverlay>>(
          tree,
          ReaderStatusOverlay,
        )?.props,
      button: (label: string) => findNode(tree, (node) => node.label === label || (node as { "aria-label"?: string })["aria-label"] === label)?.props as { disabled?: boolean; onClick: () => void } | undefined,
      viewportNode: () => findNode(tree, (node) => node.className?.startsWith("norea-pdf-reader-viewport") === true)!.props as Record<string, unknown>,
      scroll: () => findNode(tree, (node) => typeof node.onScroll === "function")!.props.onScroll!(),
    };
  }

  it.each([false, true])("does not complete an unrendered PDF (paged: %s)", async (pageReader) => {
    const reader = mountReader({ pageReader });
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    reader.scroll();
    reader.seekbar().onSeek!(100);
    reader.seekbar().onCommit!();
    expect(reader.ref.current!.completeIfAtEnd()).toBe(false);
    vi.advanceTimersByTime(400);
    dispose?.();
    expect(reader.onProgressChange).not.toHaveBeenCalled();
  });

  it("preserves saved progress after a document-load failure", async () => {
    const reader = mountReader({ initialProgress: 37 });
    reader.rejectDocument(new Error("Invalid PDF structure"));
    await reader.settle();
    reader.scroll();
    expect(reader.ref.current!.completeIfAtEnd()).toBe(false);
    expect(reader.seekbar().progress).toBe(37);
    vi.advanceTimersByTime(400);
    dispose?.();
    expect(reader.onProgressChange).not.toHaveBeenCalled();
  });

  it("offers Retry after a load failure and reopens at the saved progress", async () => {
    const reader = mountReader({ initialProgress: 37 });
    reader.rejectDocument(new Error("Invalid PDF structure"));
    await reader.settle();
    const retry = reader.retry();
    expect(retry).toBeDefined();
    vi.mocked(getDocument).mockReturnValue({
      promise: Promise.resolve({ numPages: 4 }),
      destroy: vi.fn(),
    } as unknown as ReturnType<typeof getDocument>);
    retry!.onClick();
    reader.render();
    await reader.settle();
    expect(getDocument).toHaveBeenCalledTimes(2);
    expect(reader.retry()).toBeUndefined();
    expect(reader.seekbar().progress).toBe(37);
  });

  it("passes a center tap on the page canvas through to the menu", async () => {
    class PageCanvas {
      closest(selector: string) { return selector.split(",").includes("canvas") ? this : null; }
    }
    vi.stubGlobal("Element", PageCanvas);
    const onToggleChrome = vi.fn();
    const reader = mountReader({ onToggleChrome });
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    const event = {
      target: new PageCanvas(), clientX: 150, clientY: 150,
      preventDefault: vi.fn(), stopPropagation: vi.fn(),
    };
    const viewport = reader.viewportNode();
    (viewport.onClickCapture as (event: unknown) => void)(event);
    expect(event.stopPropagation).not.toHaveBeenCalled();
    (viewport.onClick as (event: unknown) => void)(event);
    expect(onToggleChrome).toHaveBeenCalledOnce();
  });

  it("zooms the page box with the zoom controls and fits it again", async () => {
    const reader = mountReader();
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    expect(reader.page().renderBounds?.width).toBe(300);
    expect(reader.button("reader.pdfZoom.out")?.disabled).toBe(true);

    reader.button("reader.pdfZoom.in")!.onClick();
    reader.render();
    expect(reader.page().renderBounds?.width).toBe(375);
    expect(reader.viewportNode()["data-zoomed"]).toBe(true);

    reader.button("reader.pdfZoom.fit")!.onClick();
    reader.render();
    expect(reader.page().renderBounds?.width).toBe(300);
    expect(reader.viewportNode()["data-zoomed"]).toBe(false);
  });

  it.each([false, true])("keeps zoom relative to the viewport when the page expands (paged: %s)", async (pageReader) => {
    let resize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const reader = mountReader({ pageReader });
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    reader.button("reader.pdfZoom.in")!.onClick();
    reader.render();
    expect(reader.page().renderBounds?.width).toBe(375);

    reader.pageWrap.clientWidth = 375;
    resize();
    reader.render();
    expect(reader.page().renderBounds?.width).toBe(375);

    reader.viewport.clientWidth = 240;
    resize();
    reader.render();
    expect(reader.page().renderBounds?.width).toBe(300);
  });

  it("labels each PDF page with its position", async () => {
    const reader = mountReader();
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    expect(reader.page().label).toBe("reader.pdfPageLabel");
  });

  it("does not save 100% when a loaded document fails to render its page", async () => {
    const reader = mountReader();
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    reader.page().onRenderError!(new Error("Bad (uncompressed) XRef entry: 4R"));
    reader.render();
    reader.scroll();
    reader.seekbar().onSeek!(100);
    reader.seekbar().onCommit!();
    expect(reader.ref.current!.completeIfAtEnd()).toBe(false);
    expect(reader.seekbar().progress).toBe(0);
    vi.advanceTimersByTime(400);
    dispose?.();
    expect(reader.onProgressChange).not.toHaveBeenCalled();
  });

  it("cancels a pending completion save immediately on a render error", async () => {
    const reader = mountReader();
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    reader.page().onRendered!(1, 200);
    reader.render();
    expect(reader.seekbar().progress).toBe(100);
    expect(reader.onProgressChange).not.toHaveBeenCalled();
    reader.page().onRenderError!(new Error("Page rendering failed"));
    expect(reader.ref.current!.completeIfAtEnd()).toBe(false);
    vi.advanceTimersByTime(400);
    reader.render();
    expect(reader.seekbar().progress).toBe(0);
    dispose?.();
    expect(reader.onProgressChange).not.toHaveBeenCalled();
  });

  it.each([false, true])("allows completion after successful page rendering (paged: %s)", async (pageReader) => {
    const reader = mountReader({ pageReader });
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    reader.page().onRendered!(1, 200);
    reader.render();
    expect(reader.ref.current!.completeIfAtEnd()).toBe(true);
    expect(reader.onProgressChange).toHaveBeenLastCalledWith(100);
  });

  it("does not complete a virtualized final page that has not rendered", async () => {
    const reader = mountReader();
    reader.viewport.scrollHeight = 932;
    reader.resolveDocument({ numPages: 3 });
    await reader.settle();
    reader.page(1).onRendered!(1, 300);
    reader.page(2).onRendered!(2, 300);
    reader.render();
    reader.viewport.scrollTop = 632;
    reader.scroll();
    expect(reader.ref.current!.completeIfAtEnd()).toBe(false);
    vi.advanceTimersByTime(400);
    expect(reader.onProgressChange).not.toHaveBeenCalled();
  });

  it("forces completion for a loaded PDF even while re-rendering and does not flush stale progress on unmount", async () => {
    let resize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const reader = mountReader({ pageReader: true });
    reader.resolveDocument({ numPages: 2 });
    await reader.settle();
    reader.page().onRendered!(1, 200);
    reader.render();
    reader.viewport.clientWidth = 280;
    resize();
    reader.render();
    expect(reader.ref.current!.completeIfAtEnd()).toBe(false);
    expect(reader.ref.current!.completeIfAtEnd({ force: true })).toBe(true);
    expect(reader.onProgressChange).toHaveBeenCalledWith(100);
    dispose?.();
    expect(reader.onProgressChange.mock.calls.every(([progress]) => progress === 100)).toBe(true);
  });

  it("still refuses forced completion when the PDF failed to render", async () => {
    const reader = mountReader({ pageReader: true });
    reader.resolveDocument({ numPages: 1 });
    await reader.settle();
    reader.page().onRenderError!(new Error("Corrupt page"));
    reader.render();
    expect(reader.ref.current!.completeIfAtEnd({ force: true })).toBe(false);
    expect(reader.onProgressChange).not.toHaveBeenCalled();
  });

  it("localizes missing PDF content and invalid PDF data URLs", async () => {
    const missing = mountReader({ dataUrl: "" });
    await missing.settle();
    expect(missing.stateView()?.message).toBe("reader.pdfContentUnavailable");
    dispose?.();

    hooks.cursor = 0;
    hooks.dirty = false;
    hooks.values = [];
    hooks.pendingEffects = [];

    const invalid = mountReader({ dataUrl: "data:application/pdf-without-comma" });
    await invalid.settle();
    expect(invalid.stateView()?.message).toBe("reader.pdfInvalidData");
  });

  it("wires keepScreenOn, status overlay, and scroll-mode autoScroll in PDF reader", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({ release });
    vi.stubGlobal("navigator", { wakeLock: { request } });

    const reader = mountReader({
      appearanceSettings: { textColor: "#abcdef" },
      chromeVisible: false,
      generalSettings: {
        autoScroll: true,
        autoScrollInterval: 50,
        autoScrollOffset: 3,
        keepScreenOn: true,
        showBatteryAndTime: true,
        showScrollPercentage: true,
      },
      pageReader: false,
    });
    reader.resolveDocument({ numPages: 4 });
    await reader.settle();

    expect(request).toHaveBeenCalledWith("screen");
    expect(reader.statusOverlay()).toEqual({
      progressLabel: "reader.pageLabel",
      showBatteryAndTime: true,
      showProgress: true,
      textColor: "#abcdef",
    });

    vi.advanceTimersByTime(110);
    expect(reader.viewport.scrollBy).toHaveBeenCalledTimes(2);
    expect(reader.viewport.scrollBy).toHaveBeenCalledWith({
      top: 3,
      behavior: "auto",
    });

    dispose?.();
    expect(release).toHaveBeenCalledOnce();
  });

  it("skips wake lock and autoScroll when inactive or in paged PDF mode", async () => {
    const request = vi.fn().mockResolvedValue({ release: vi.fn() });
    vi.stubGlobal("navigator", { wakeLock: { request } });

    const paged = mountReader({
      chromeVisible: true,
      generalSettings: {
        autoScroll: true,
        autoScrollInterval: 50,
        autoScrollOffset: 2,
        keepScreenOn: true,
        showBatteryAndTime: false,
        showScrollPercentage: true,
      },
      pageReader: true,
    });
    paged.resolveDocument({ numPages: 2 });
    await paged.settle();
    vi.advanceTimersByTime(150);
    expect(paged.viewport.scrollBy).not.toHaveBeenCalled();
    expect(paged.statusOverlay()).toMatchObject({
      showProgress: false,
      showBatteryAndTime: false,
    });
    dispose?.();

    hooks.cursor = 0;
    hooks.dirty = false;
    hooks.values = [];
    hooks.pendingEffects = [];
    request.mockClear();

    const inactive = mountReader({
      generalSettings: {
        autoScroll: true,
        autoScrollInterval: 50,
        autoScrollOffset: 2,
        keepScreenOn: true,
      },
      pageActive: false,
      pageReader: false,
    });
    vi.advanceTimersByTime(150);
    expect(request).not.toHaveBeenCalled();
    expect(inactive.viewport.scrollBy).not.toHaveBeenCalled();
  });

  it("themes the PDF zoom overlay with reader chrome surface and ink tokens", () => {
    const css = readFileSync(
      new URL("../../styles/reader.css", import.meta.url),
      "utf8",
    );
    const zoomRule = /\.norea-pdf-reader-zoom \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(zoomRule).toContain(
      "background: var(--norea-reader-chrome-raised, var(--norea-color-surface-raised));",
    );
    expect(zoomRule).toContain(
      "color: var(--norea-reader-ink, var(--norea-color-ink));",
    );
    const zoomValue =
      /\.norea-pdf-reader-zoom-value \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(zoomValue).toContain(
      "color: var(--norea-reader-ink-muted, var(--norea-color-ink-muted));",
    );
    const zoomLevel =
      /\.norea-pdf-reader-zoom-level \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(zoomLevel).toContain(
      "color: var(--norea-reader-ink, var(--norea-color-ink));",
    );
  });
});

describe("PDF zoom steps", () => {
  it("steps through the zoom levels and stops at both ends", () => {
    expect(stepPdfZoom(1, 1)).toBe(1.25);
    expect(stepPdfZoom(1.25, 1)).toBe(1.5);
    expect(stepPdfZoom(3, 1)).toBe(3);
    expect(stepPdfZoom(1.25, -1)).toBe(1);
    expect(stepPdfZoom(1, -1)).toBe(1);
    expect(stepPdfZoom(1.7, -1)).toBe(1.5);
    expect(stepPdfZoom(1.7, 1)).toBe(2);
  });

  it("keeps a pinch inside the supported zoom range", () => {
    expect(clampPdfZoom(0.4)).toBe(1);
    expect(clampPdfZoom(1.736)).toBe(1.74);
    expect(clampPdfZoom(9)).toBe(3);
    expect(clampPdfZoom(Number.NaN)).toBe(1);
  });
});
