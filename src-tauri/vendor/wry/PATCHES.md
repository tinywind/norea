# Norea patches to `wry` 0.58.2

Base crate archive: `wry-0.58.2.crate` from crates.io
SHA-256: `a9fadb3ce0a4ec6f7acddf364af8bbf14f5a1e532e5d5eed3b8141cdd3b3a774`

## Summary

1. **Fix Android `EVAL_CALLBACKS` leak for fire-and-forget evals and callback lock scope**:
   - Upstream `wry` 0.58.2 fixed destroyed-activity lookup in `get_webview` (`.get(&activity_id)?`) and switched `onEval` from `.get(&id)` to `.remove(&id)`, so the previous `get_webview` patch is retired.
   - However, upstream `MainPipe::handle_message` (`WebViewMessage::Eval`) still inserts a boxed closure into `EVAL_CALLBACKS` on every `eval()` even when `callback` is `None`, and upstream `onEval` still holds the `EVAL_CALLBACKS` mutex guard across the callback invocation in `if let Some(cb) = ...lock().unwrap().remove(&id) { cb(...); }` without cleaning up on null/unreadable JNI strings or failed `evalScript` JNI calls.
   - Fire-and-forget evaluations (`callback.is_none()` without the `tracing` feature) pass `NO_EVAL_CALLBACK_ID` (`-1`), skip `EVAL_CALLBACKS` insertion, and invoke `WebView.evaluateJavascript(script, null)` without allocating a Kotlin result callback or round-tripping through JNI `onEval`.
   - When a callback (or `tracing` span) is present, `onEval` removes the entry from `EVAL_CALLBACKS` and releases the mutex guard before running the callback, avoiding both leaks on null/unreadable JNI strings and re-entrant `eval()` deadlocks; failed `evalScript` JNI calls also clean up their registered callback immediately.

2. **Expose Android `clear_webview` and `recreate_webview` for render-process-gone recovery**:
   - `wry::clear_webview(activity_id)` clears the cached `ACTIVITY_PROXY` WebView reference before destroying a renderer-dead WebView so concurrent Rust `eval()` calls do not target a destroyed view.
   - `wry::recreate_webview(activity_id)` queues `WebViewMessage::CreateWebView` from the existing `WEBVIEW_ATTRIBUTES` for an active activity, allowing in-place `RustWebView` recovery after `WebViewClient.onRenderProcessGone` (including while background foreground-service tasks are running) without tearing down the activity or Rust handlers.
