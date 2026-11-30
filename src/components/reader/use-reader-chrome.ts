import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
} from "react";
const FULL_PAGE_CHROME_HIDE_DELAY_MS = 5000;
const READER_ACTIVITY_THROTTLE_MS = 250;

interface ReaderChromeOptions {
  chapterId: number;
  fullPageReader: boolean;
  readerStateVisible: boolean;
  wideReader?: boolean;
}
export function useReaderChrome({
  chapterId,
  fullPageReader,
  readerStateVisible,
  wideReader = false,
}: ReaderChromeOptions) {
  const chromeHideTimerRef = useRef<number | null>(null);
  const focusInsideChromeRef = useRef(false);
  const seekbarActiveRef = useRef(false);
  const overlayOpenRef = useRef(false);
  const chromeVisibleRef = useRef(false);
  const lastReaderActivityAtRef = useRef(-READER_ACTIVITY_THROTTLE_MS);
  const [fullPageChromeVisible, setFullPageChromeVisible] = useState(false);
  const [readerSettingsOpen, setReaderSettingsOpen] = useState(false);
  const [chapterListOpen, setChapterListOpen] = useState(false);
  const chapterSheetOpen = chapterListOpen && !wideReader;
  const chromeAutoHide = fullPageReader && !readerStateVisible;
  const readerChromeVisible = !chromeAutoHide || fullPageChromeVisible;
  const overlayOpen = readerSettingsOpen || chapterSheetOpen;
  chromeVisibleRef.current = chromeAutoHide && fullPageChromeVisible;
  overlayOpenRef.current = overlayOpen;

  const clearChromeHideTimer = useCallback(() => {
    if (chromeHideTimerRef.current !== null) {
      window.clearTimeout(chromeHideTimerRef.current);
      chromeHideTimerRef.current = null;
    }
  }, []);

  const scheduleChromeHide = useCallback(() => {
    clearChromeHideTimer();
    if (!fullPageReader) return;
    chromeHideTimerRef.current = window.setTimeout(() => {
      chromeHideTimerRef.current = null;
      if (
        focusInsideChromeRef.current ||
        seekbarActiveRef.current ||
        overlayOpenRef.current
      ) {
        return;
      }
      setFullPageChromeVisible(false);
    }, FULL_PAGE_CHROME_HIDE_DELAY_MS);
  }, [clearChromeHideTimer, fullPageReader]);

  const hideReaderChrome = useCallback(() => {
    clearChromeHideTimer();
    setFullPageChromeVisible(false);
  }, [clearChromeHideTimer]);

  const handleReaderActivity = useCallback(() => {
    lastReaderActivityAtRef.current = performance.now();
    if (chromeVisibleRef.current) scheduleChromeHide();
  }, [scheduleChromeHide]);

  const handleFrequentReaderActivity = useCallback(() => {
    const now = performance.now();
    if (now - lastReaderActivityAtRef.current < READER_ACTIVITY_THROTTLE_MS) {
      return;
    }
    handleReaderActivity();
  }, [handleReaderActivity]);

  const handleReaderSeekbarActiveChange = useCallback(
    (active: boolean) => {
      seekbarActiveRef.current = active;
      if (!active && chromeVisibleRef.current) scheduleChromeHide();
    },
    [scheduleChromeHide],
  );

  const handleReaderMenuTap = useCallback(() => {
    if (readerStateVisible) return;
    if (!fullPageReader || readerSettingsOpen) {
      setReaderSettingsOpen(open => !open);
      return;
    }
    if (fullPageChromeVisible) {
      hideReaderChrome();
      return;
    }
    setFullPageChromeVisible(true);
    scheduleChromeHide();
  }, [
    readerStateVisible,
    fullPageReader,
    readerSettingsOpen,
    fullPageChromeVisible,
    hideReaderChrome,
    scheduleChromeHide,
  ]);

  const chromeFocusHandlers = {
    onFocus: () => {
      focusInsideChromeRef.current = true;
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      focusInsideChromeRef.current = false;
      if (chromeVisibleRef.current) scheduleChromeHide();
    },
  };

  const openReaderSettingsPanel = useCallback(() => {
    clearChromeHideTimer();
    setFullPageChromeVisible(true);
    setReaderSettingsOpen(true);
  }, [clearChromeHideTimer]);

  const closeReaderSettingsPanel = useCallback(() => {
    setReaderSettingsOpen(false);
  }, []);

  const openChapterList = useCallback(() => {
    if (wideReader) return;
    clearChromeHideTimer();
    setChapterListOpen(true);
  }, [clearChromeHideTimer, wideReader]);

  const closeChapterList = useCallback(() => {
    setChapterListOpen(false);
  }, []);

  const closeTopReaderOverlay = useCallback((): boolean => {
    if (chapterSheetOpen) {
      setChapterListOpen(false);
      return true;
    }
    if (readerSettingsOpen) {
      setReaderSettingsOpen(false);
      return true;
    }
    return false;
  }, [chapterSheetOpen, readerSettingsOpen]);

  useEffect(() => {
    if (wideReader) setChapterListOpen(false);
  }, [wideReader]);

  useEffect(() => {
    if (!overlayOpen && chromeVisibleRef.current) scheduleChromeHide();
  }, [overlayOpen, scheduleChromeHide]);

  useEffect(() => {
    clearChromeHideTimer();
    setFullPageChromeVisible(false);
    return clearChromeHideTimer;
  }, [chapterId, clearChromeHideTimer, fullPageReader]);

  return {
    readerChromeVisible,
    readerChromeDismissible: chromeAutoHide && readerChromeVisible,
    readerSettingsOpen,
    chapterListOpen: chapterSheetOpen,
    openReaderSettingsPanel,
    closeReaderSettingsPanel,
    openChapterList,
    closeChapterList,
    closeTopReaderOverlay,
    handleReaderMenuTap,
    hideReaderChrome,
    handleReaderActivity,
    handleFrequentReaderActivity,
    handleReaderSeekbarActiveChange,
    chromeFocusHandlers,
  };
}
