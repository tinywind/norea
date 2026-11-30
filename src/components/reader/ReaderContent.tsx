import { Box } from "@mantine/core";
import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type Ref,
} from "react";
import { useTranslation } from "../../i18n";
import { usePageActivity } from "../../lib/page-activity";
import {
  type ChapterMediaElementPatch,
  type ChapterMediaStorageContext,
} from "../../lib/chapter-media";
import {
  useReaderStore,
  type ReaderAppearanceSettings,
  type ReaderGeneralSettings,
  type ReaderScrollAnchor,
} from "../../store/reader";
import { ReaderSeekbars } from "./ReaderSeekbars";
import {
  prepareReaderDocument,
  type PreparedReaderDocument,
} from "./reader-document";
import { ReaderStatusOverlay } from "./ReaderStatusOverlay";
import {
  protectLocalReaderMediaCached,
  stopReaderMediaClick,
  stripLocalMediaFontFaces,
} from "./reader-content-media";
import { dispatchReaderScrollEvent } from "./reader-content-metrics";
import { useReaderAutoScroll } from "./use-reader-auto-scroll";
import { useReaderContentMedia } from "./use-reader-content-media";
import { useReaderContentStyle } from "./use-reader-content-style";
import { useReaderGestures } from "./use-reader-gestures";
import { useReaderLayoutRevision } from "./use-reader-layout-revision";
import {
  useReaderProgress,
  type ReaderSavedScrollAnchor,
} from "./use-reader-progress";
import { useReaderScrollLayout } from "./use-reader-scroll-layout";
import { useReaderWakeLock } from "./use-reader-wake-lock";

export interface ReaderContentHandle {
  completeIfAtEnd: (options?: { force?: boolean }) => boolean;
  patchMediaElements: (patches: ChapterMediaElementPatch[]) => void;
  scrollByPage: (direction: 1 | -1, source?: string) => void;
  scrollToStart: () => void;
}

export interface ReaderSettingsContract {
  appearance?: ReaderAppearanceSettings;
  general?: ReaderGeneralSettings;
}

export interface ReaderChromeContract {
  dismissible?: boolean;
  visible?: boolean;
  onToggle?: () => void;
}

export interface ReaderSeekbarContract {
  container?: HTMLElement | null;
  onActivity?: () => void;
  onActiveChange?: (active: boolean) => void;
}

export interface ReaderNavigationContract {
  onBoundaryPage?: (direction: 1 | -1) => void;
  onPageIndexChange?: (pageIndex: number) => void;
  onProgressChange?: (progress: number) => void;
}

export interface ReaderHtmlNavigationContract extends ReaderNavigationContract {
  onScrollAnchorChange?: (anchor: ReaderSavedScrollAnchor | null) => void;
}

export interface ReaderHtmlDocumentContract {
  contentKey?: number | string;
  html: string;
  preparedDocument?: PreparedReaderDocument;
  /** Keeps the actual next-chapter layout mounted without reading or interaction effects. */
  preparing?: boolean;
  initialProgress?: number;
  initialScrollAnchor?: ReaderScrollAnchor | null;
  localMediaContext?: ChapterMediaStorageContext;
  onMediaError?: (source: string | null) => void;
}

export interface ReaderViewportContract {
  height?: string;
  interactionBlocked?: boolean;
}

export interface ReaderContentProps {
  document: ReaderHtmlDocumentContract;
  settings?: ReaderSettingsContract;
  chrome?: ReaderChromeContract;
  seekbar?: ReaderSeekbarContract;
  navigation?: ReaderHtmlNavigationContract;
  viewport?: ReaderViewportContract;
}

const TWO_PAGE_MIN_COLUMN_WIDTH = 320;
function ReaderContentInner(
  props: ReaderContentProps,
  ref: Ref<ReaderContentHandle>,
) {
  const {
    document: documentProp,
    settings,
    chrome,
    seekbar,
    navigation,
    viewport,
  } = props;
  const {
    html,
    preparedDocument,
    preparing = false,
    contentKey,
    initialProgress = 0,
    initialScrollAnchor = null,
    localMediaContext,
    onMediaError,
  } = documentProp;
  const {
    appearance: appearanceSettings,
    general: generalSettings,
  } = settings ?? {};
  const {
    dismissible: chromeDismissible = false,
    visible: chromeVisible = true,
    onToggle: onToggleChrome,
  } = chrome ?? {};
  const {
    container: seekbarContainer = null,
    onActivity: onSeekbarActivity,
    onActiveChange: onSeekbarActiveChange,
  } = seekbar ?? {};
  const {
    onBoundaryPage,
    onPageIndexChange,
    onProgressChange,
    onScrollAnchorChange,
  } = navigation ?? {};
  const {
    height: requestedViewportHeight,
    interactionBlocked = false,
  } = viewport ?? {};
  const storedGeneral = useReaderStore((state) => state.general);
  const storedAppearance = useReaderStore((state) => state.appearance);
  const general = generalSettings ?? storedGeneral;
  const appearance = appearanceSettings ?? storedAppearance;
  const { t } = useTranslation();
  const readerScope = useId();
  const pageActive = usePageActivity();
  const interactive = pageActive && !preparing;
  useReaderWakeLock(interactive && general.keepScreenOn);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const completedForNavigationRef = useRef(false);
  const readerDocument = useMemo(
    () =>
      preparedDocument ?? prepareReaderDocument(html, general.bionicReading),
    [general.bionicReading, html, preparedDocument],
  );
  const renderedHtml = readerDocument.html;
  const virtualDocument = readerDocument.virtualDocument;
  const isPagedReader = general.pageReader;
  const layoutRevision = useReaderLayoutRevision(
    contentRef,
    renderedHtml,
    isPagedReader,
  );
  const displayStaticHtml = useMemo(
    () => stripLocalMediaFontFaces(virtualDocument.staticHtml),
    [virtualDocument.staticHtml],
  );
  const {
    viewportSize,
    activeVirtualRangeStart,
    activeVirtualRangeEnd,
    shouldVirtualizeScrollContent,
    segmentOffsets,
    virtualContentHeight,
    getActiveScrollNode,
    pageScrollAnimatingRef,
    nativeWheelActionLockedUntilRef,
    cancelPagedScrollAnimation,
    enforceScrollStepFloor,
    syncScrollVirtualRange,
    scrollByPage,
  } = useReaderScrollLayout({
    viewportRef,
    contentRef,
    isPagedReader,
    pageTransitionDuration: general.pageTransitionDuration,
    virtualDocument,
    completedForNavigationRef,
    onBoundaryPage: interactive ? onBoundaryPage : undefined,
  });
  useReaderAutoScroll(
    viewportRef,
    interactive && general.autoScroll && !isPagedReader,
    general.autoScrollInterval,
    general.autoScrollOffset,
  );
  const viewportHeight =
    requestedViewportHeight ??
    "calc(var(--norea-app-content-height) - 3.75rem)";
  const viewportWidth = viewportSize.width;
  const viewportHeightPx =
    viewportSize.height > 0
      ? viewportSize.height
      : typeof window !== "undefined"
        ? window.innerHeight
        : 0;
  const requestedPageColumnsPerSpread = general.twoPageReader ? 2 : 1;
  const {
    patchMediaElements,
    restoreMediaPatches,
    hasLocalMediaContext,
  } = useReaderContentMedia({
    contentKey,
    renderedHtml,
    localMediaContext,
    contentRef,
    activeVirtualRangeStart,
    activeVirtualRangeEnd,
    isPagedReader,
    onMediaError: interactive ? onMediaError : undefined,
  });
  const availablePageColumnsPerSpread = Math.max(
    1,
    Math.floor(viewportWidth / TWO_PAGE_MIN_COLUMN_WIDTH),
  );
  const pageColumnsPerSpread = isPagedReader
    ? Math.max(
        1,
        Math.min(requestedPageColumnsPerSpread, availablePageColumnsPerSpread),
      )
    : 1;
  const isMultiPageReader = isPagedReader && pageColumnsPerSpread > 1;
  const layoutRestoreKey = useMemo(
    () =>
      [
        contentKey ?? "",
        appearance.customCss,
        appearance.fontFamily,
        appearance.lineHeight,
        appearance.paddingHorizontal,
        appearance.paddingVertical,
        appearance.textSize,
        appearance.textAlign,
        general.removeExtraParagraphSpacing,
        isPagedReader ? layoutRevision : "",
        general.bionicReading,
        general.pageReader,
        general.htmlImagePagingMode,
        viewportSize.width,
        isPagedReader
          ? viewportSize.height
          : viewportSize.height > 0
            ? "measured"
            : "unmeasured",
        pageColumnsPerSpread,
      ].join("|"),
    [
      appearance.customCss,
      appearance.fontFamily,
      appearance.lineHeight,
      appearance.paddingHorizontal,
      appearance.paddingVertical,
      appearance.textSize,
      appearance.textAlign,
      general.removeExtraParagraphSpacing,
      layoutRevision,
      contentKey,
      general.bionicReading,
      general.pageReader,
      general.htmlImagePagingMode,
      isPagedReader,
      viewportSize.height,
      viewportSize.width,
      pageColumnsPerSpread,
    ],
  );

  const {
    progress,
    pageInfo,
    updateProgressFromScroll,
    completeIfAtEnd,
    seekToProgress,
    commitSeekProgress,
  } = useReaderProgress({
    contentKey,
    initialProgress,
    initialScrollAnchor,
    preparing,
    isPagedReader,
    layoutRestoreKey,
    virtualDocument,
    segmentOffsets,
    completedForNavigationRef,
    pageScrollAnimatingRef,
    contentRef,
    getActiveScrollNode,
    enforceScrollStepFloor,
    syncScrollVirtualRange,
    cancelPagedScrollAnimation,
    onProgressChange: interactive ? onProgressChange : undefined,
    onScrollAnchorChange: interactive ? onScrollAnchorChange : undefined,
    onPageIndexChange: interactive ? onPageIndexChange : undefined,
  });
  const positionLabel = isPagedReader
    ? t("reader.pageLabel", {
        current: pageInfo.current,
        total: pageInfo.total,
      })
    : `${Math.round(progress)}%`;
  useImperativeHandle(
    ref,
    () => ({
      completeIfAtEnd,
      patchMediaElements,
      scrollByPage,
      scrollToStart() {
        const node = getActiveScrollNode();
        if (!node) return;
        completedForNavigationRef.current = false;
        cancelPagedScrollAnimation();
        node.scrollTo({ top: 0, left: 0, behavior: "auto" });
        syncScrollVirtualRange(0, node.clientHeight);
        dispatchReaderScrollEvent(node);
      },
    }),
    [
      cancelPagedScrollAnimation,
      completeIfAtEnd,
      getActiveScrollNode,
      patchMediaElements,
      scrollByPage,
      syncScrollVirtualRange,
    ],
  );

  useEffect(() => {
    const content = contentRef.current;
    if (!interactive || !content || appearance.customJs.trim() === "") return;
    try {
      const run = new Function("container", appearance.customJs);
      run(content);
    } catch (error) {
      console.warn("[reader] custom JS failed", error);
    }
  }, [
    activeVirtualRangeEnd,
    activeVirtualRangeStart,
    appearance.customJs,
    interactive,
    isPagedReader,
    renderedHtml,
  ]);

  const {
    handleClick,
    handleMouseDown,
    handlePointerDown,
    handleWheel,
    handleTouchStart,
    handleTouchEnd,
  } = useReaderGestures({
    chromeDismissible,
    interactionBlocked: interactionBlocked || !interactive,
    isPagedReader,
    general,
    viewportRef,
    getActiveScrollNode,
    scrollByPage,
    onToggleChrome,
    nativeWheelActionLockedUntilRef,
  });

  const { contentBoxStyle, readerContentRuntimeCss } = useReaderContentStyle({
    appearance,
    viewportWidth,
    viewportHeightPx,
    pageColumnsPerSpread,
    isPagedReader,
    removeExtraParagraphSpacing: general.removeExtraParagraphSpacing,
  });
  // The hidden next chapter must not override the current viewport's generated CSS.
  const scopedRuntimeCss = useMemo(
    () => readerContentRuntimeCss.replace(
      /(^|\n)([ \t]*)(?=\.reader-)/g,
      `$1$2[data-reader-scope="${readerScope}"] `,
    ),
    [readerContentRuntimeCss, readerScope],
  );
  const viewportClassName = `reader-viewport ${
    isPagedReader ? "reader-viewport-paged" : "reader-viewport-scroll"
  }${isMultiPageReader ? " reader-viewport-multi-page reader-viewport-two-page" : ""}`;
  const normalizedVirtualRange = {
    start: Math.max(0, activeVirtualRangeStart),
    end: Math.min(virtualDocument.segments.length - 1, activeVirtualRangeEnd),
  };
  const visibleSegments =
    normalizedVirtualRange.end >= normalizedVirtualRange.start
      ? virtualDocument.segments.slice(
          normalizedVirtualRange.start,
          normalizedVirtualRange.end + 1,
        )
      : virtualDocument.segments.slice(
          0,
          Math.min(8, virtualDocument.segments.length),
        );
  const firstVisibleIndex = visibleSegments[0]?.index ?? 0;
  const lastVisibleIndex =
    visibleSegments[visibleSegments.length - 1]?.index ?? -1;
  const topSpacerHeight = segmentOffsets[firstVisibleIndex] ?? 0;
  const bottomSpacerHeight =
    lastVisibleIndex >= 0
      ? Math.max(
          0,
          virtualContentHeight - (segmentOffsets[lastVisibleIndex + 1] ?? 0),
        )
      : 0;
  const visibleSegmentsHtml = useMemo(
    () =>
      shouldVirtualizeScrollContent
        ? visibleSegments.map((segment) => segment.html).join("")
        : "",
    [
      firstVisibleIndex,
      lastVisibleIndex,
      shouldVirtualizeScrollContent,
      virtualDocument.segments,
    ],
  );
  const virtualSpacerStyle = useMemo(
    () =>
      ({
        "--norea-reader-bottom-spacer-height": `${bottomSpacerHeight}px`,
        "--norea-reader-content-height": `${virtualContentHeight}px`,
        "--norea-reader-top-spacer-height": `${topSpacerHeight}px`,
      }) as CSSProperties,
    [bottomSpacerHeight, topSpacerHeight, virtualContentHeight],
  );
  const scrollVirtualHtml = useMemo(() => {
    if (!shouldVirtualizeScrollContent) return "";
    return protectLocalReaderMediaCached(
      [
        displayStaticHtml,
        '<div data-norea-reader-virtual-canvas style="height:var(--norea-reader-content-height,0px);overflow-anchor:none;position:relative;width:100%">',
        '<div data-norea-reader-virtual-window style="left:0;overflow-anchor:none;position:absolute;right:0;top:var(--norea-reader-top-spacer-height,0px)">',
        visibleSegmentsHtml,
        "</div></div>",
      ].join(""),
      undefined,
      hasLocalMediaContext,
    );
  }, [
    displayStaticHtml,
    shouldVirtualizeScrollContent,
    hasLocalMediaContext,
    visibleSegmentsHtml,
  ]);
  const fullReaderHtml = useMemo(() => {
    if (shouldVirtualizeScrollContent) return "";
    return protectLocalReaderMediaCached(
      displayStaticHtml +
        virtualDocument.segments.map((segment) => segment.html).join(""),
      undefined,
      hasLocalMediaContext,
    );
  }, [
    displayStaticHtml,
    shouldVirtualizeScrollContent,
    hasLocalMediaContext,
    virtualDocument.segments,
  ]);
  const readerContentHtml = shouldVirtualizeScrollContent
    ? scrollVirtualHtml
    : fullReaderHtml;
  const readerContentInnerHtml = useMemo(
    () => ({ __html: readerContentHtml }),
    [readerContentHtml],
  );
  const readerContentStyle = useMemo<CSSProperties>(
    () =>
      shouldVirtualizeScrollContent
        ? { ...contentBoxStyle, ...virtualSpacerStyle }
        : contentBoxStyle,
    [contentBoxStyle, shouldVirtualizeScrollContent, virtualSpacerStyle],
  );

  useLayoutEffect(() => {
    restoreMediaPatches(readerContentHtml);
  }, [readerContentHtml, restoreMediaPatches]);

  return (
    <Box
      className="norea-reader-content-stage"
      aria-hidden={preparing || undefined}
      inert={preparing}
      data-reader-scope={readerScope}
      data-reader-content-key={contentKey}
      data-reader-preparing={preparing || undefined}
      style={{
        height: viewportHeight,
        background: appearance.backgroundColor,
        color: appearance.textColor,
        ...(preparing ? { position: "absolute", inset: 0, visibility: "hidden", pointerEvents: "none" } as const : {}),
      }}
    >
      <Box
        ref={viewportRef}
        className={viewportClassName}
        data-page-columns={isPagedReader ? pageColumnsPerSpread : undefined}
        data-paged-renderer={isPagedReader ? "columns" : undefined}
        onClickCapture={stopReaderMediaClick}
        onDoubleClickCapture={stopReaderMediaClick}
        onClick={handleClick}
        onMouseDown={handleMouseDown}
        onPointerDown={handlePointerDown}
        onScroll={preparing || isPagedReader ? undefined : updateProgressFromScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        style={{
          position: "relative",
          height: "100%",
          overflowX: "hidden",
          overflowY: isPagedReader ? "hidden" : "auto",
          overflowAnchor: "none",
          color: appearance.textColor,
          scrollBehavior: "auto",
        }}
      >
        <Box
          ref={contentRef}
          className={virtualDocument.contentClassName}
          data-image-paging={
            isPagedReader ? general.htmlImagePagingMode : undefined
          }
          dir={virtualDocument.contentDirection}
          lang={virtualDocument.contentLanguage}
          onScroll={preparing || !isPagedReader ? undefined : updateProgressFromScroll}
          style={readerContentStyle}
          dangerouslySetInnerHTML={readerContentInnerHtml}
        />
        <style>{scopedRuntimeCss}</style>
        {appearance.customCss.trim() ? (
          <style>{appearance.customCss}</style>
        ) : null}
      </Box>
      {!preparing ? <ReaderStatusOverlay
        showProgress={general.showScrollPercentage && !chromeVisible}
        showBatteryAndTime={general.showBatteryAndTime}
        progressLabel={positionLabel}
        textColor={appearance.textColor}
      /> : null}
      {!preparing ? <ReaderSeekbars
        container={seekbarContainer}
        label={t("reader.progressAria", { progress: Math.round(progress) })}
        onActivity={onSeekbarActivity}
        onActiveChange={onSeekbarActiveChange}
        onCommit={commitSeekProgress}
        onSeek={seekToProgress}
        positionLabel={positionLabel}
        progress={progress}
        showHorizontal={general.showSeekbar && !general.verticalSeekbar}
        showVertical={general.showSeekbar && general.verticalSeekbar}
        visible={chromeVisible}
      /> : null}
    </Box>
  );
}

export const ReaderContent = memo(forwardRef(ReaderContentInner));
