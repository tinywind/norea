import { useEffect } from "react";
import { useDevUpdatesStore } from "../../store/dev-updates";
import { isAppActive, subscribeAppLifecycle } from "../app-lifecycle";
import { isNetworkOnline, useNetworkStore } from "../network";
import { isTauriRuntime } from "../tauri-runtime";
import {
  DEV_UPDATE_CHECK_INTERVAL_MS,
  initializeDevUpdates,
  runAutomaticDevUpdateCheckIfDue,
} from "./dev-update-service";

/**
 * Hydrates any staged dev build at launch and checks GitHub hourly when
 * automatic dev build tracking is enabled (at launch, on foreground resume,
 * when returning online, and on an hourly timer while active).
 */
export function useAutomaticDevUpdates(): void {
  const autoTrackAndDownload = useDevUpdatesStore(
    (state) => state.autoTrackAndDownload,
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void initializeDevUpdates().catch((error: unknown) => {
      console.warn("[dev-updates] initialization failed", error);
    });
  }, []);

  useEffect(() => {
    if (!isTauriRuntime() || !autoTrackAndDownload) return;
    const check = () => {
      if (!isAppActive() || !isNetworkOnline()) return;
      void runAutomaticDevUpdateCheckIfDue().catch((error: unknown) => {
        console.warn("[dev-updates] automatic check failed", error);
      });
    };
    check();
    const unsubscribeLifecycle = subscribeAppLifecycle((active) => {
      if (active) check();
    });
    const unsubscribeNetwork = useNetworkStore.subscribe((state, previous) => {
      if (state.connectivity === "online" && previous.connectivity !== "online") {
        check();
      }
    });
    const timer = window.setInterval(check, DEV_UPDATE_CHECK_INTERVAL_MS);
    return () => {
      unsubscribeLifecycle();
      unsubscribeNetwork();
      window.clearInterval(timer);
    };
  }, [autoTrackAndDownload]);
}
