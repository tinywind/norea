import {
  registerBeforeAppSuspend,
  subscribeAppLifecycle,
} from "../app-lifecycle";
import { setPendingReaderProgress } from "../tasks/sync-runtime";

export interface ReaderPendingProgressTracker {
  setPending: (pending: boolean) => void;
}

/**
 * Tracks a single reader progress owner's pending-save hint so sync runtime
 * ref-counting only increments/decrements on real transitions.
 */
export function createReaderPendingProgressTracker(): ReaderPendingProgressTracker {
  let hasPending = false;
  return {
    setPending(pending: boolean) {
      if (pending) {
        hasPending = true;
        setPendingReaderProgress(true);
        return;
      }
      if (!hasPending) return;
      hasPending = false;
      setPendingReaderProgress(false);
    },
  };
}

/**
 * Registers flush callbacks for app deactivation, pre-suspend flush phase, and
 * browser `pagehide`, returning a cleanup that tears down all three listeners.
 */
export function registerReaderProgressSuspendFlush(
  onFlush: () => void,
): () => void {
  const unsubscribeLifecycle = subscribeAppLifecycle((active) => {
    if (!active) onFlush();
  });
  const unregisterSuspend = registerBeforeAppSuspend(onFlush, "flush");
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onFlush);
  }
  return () => {
    unsubscribeLifecycle();
    unregisterSuspend();
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onFlush);
    }
  };
}
