package io.github.tinywind.norea

import android.content.Context
import android.content.ContextWrapper
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient

internal const val MAIN_WEB_VIEW_LOG_TAG = "NoreaWebView"

/**
 * Creates a minimal [WebViewClient] whose [WebViewClient.onRenderProcessGone] always returns `true`.
 *
 * Android WebView shares a single renderer process across WebViews in a process and fatally aborts
 * the host application if any associated WebView returns `false` from `onRenderProcessGone`.
 */
internal fun createRenderProcessSafeWebViewClient(
  tag: String,
  role: String,
  onGone: ((WebView, RenderProcessGoneDetail) -> Unit)? = null,
): WebViewClient = object : WebViewClient() {
  override fun onRenderProcessGone(
    view: WebView,
    detail: RenderProcessGoneDetail,
  ): Boolean {
    AppLog.w(
      tag,
      "$role WebView renderer gone didCrash=${detail.didCrash()} " +
        "priority=${detail.rendererPriorityAtExit()}",
    )
    onGone?.invoke(view, detail)
    return true
  }
}

/**
 * Reusable [WebViewClient] installed during WebView teardown so a concurrent renderer exit
 * before or during `destroy()` never falls back to the default `WebViewClient` (which returns `false`).
 */
internal val TEARDOWN_WEB_VIEW_CLIENT: WebViewClient =
  createRenderProcessSafeWebViewClient(
    tag = MAIN_WEB_VIEW_LOG_TAG,
    role = "teardown",
  )

/**
 * Entry point invoked by the patched `RustWebViewClient.onRenderProcessGone` override.
 * Always returns `true` so a renderer exit never aborts the entire app process.
 */
internal fun handleMainWebViewRenderProcessGone(
  view: WebView,
  detail: RenderProcessGoneDetail,
): Boolean {
  val activity = findMainActivity(view.context)
  if (activity != null) {
    return activity.onMainWebViewRenderProcessGone(view, detail)
  }
  AppLog.w(
    MAIN_WEB_VIEW_LOG_TAG,
    "Detached main WebView renderer gone didCrash=${detail.didCrash()} " +
      "priority=${detail.rendererPriorityAtExit()}",
  )
  runCatching {
    view.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
    (view.parent as? ViewGroup)?.removeView(view)
    view.destroy()
  }
  return true
}

private fun findMainActivity(context: Context?): MainActivity? {
  var current = context
  while (current != null) {
    if (current is MainActivity) return current
    current = (current as? ContextWrapper)?.baseContext
  }
  return null
}

internal sealed interface MainWebViewRecoveryDecision {
  data class DeferUntilResume(
    val budgetExhausted: Boolean,
    val recentCrashes: Int,
  ) : MainWebViewRecoveryDecision

  data class Schedule(
    val delayMs: Long,
    val attempt: Int,
  ) : MainWebViewRecoveryDecision
}

/**
 * Bounded recovery state machine for the main Tauri WebView after `onRenderProcessGone`.
 *
 * - Recovers automatically with progressive backoff while the activity is resumed or a
 *   foreground service requires the JS runtime.
 * - Defers recreation until `onResume` when idle in the background so the app does not
 *   fight Android's low-memory killer.
 * - Caps automatic attempts within a sliding window to prevent infinite crash loops while
 *   allowing bounded recovery after cooldown on a subsequent activity resume.
 */
internal class MainWebViewRenderRecoveryPolicy(
  private val windowMs: Long = DEFAULT_CRASH_WINDOW_MS,
  private val maxAttemptsInWindow: Int = DEFAULT_MAX_ATTEMPTS_IN_WINDOW,
  private val backoffDelaysMs: List<Long> = DEFAULT_BACKOFF_DELAYS_MS,
  private val resumeRetryCooldownMs: Long = DEFAULT_RESUME_RETRY_COOLDOWN_MS,
) {
  init {
    require(windowMs > 0L) { "Recovery window must be positive." }
    require(maxAttemptsInWindow > 0) { "Max attempts must be positive." }
    require(backoffDelaysMs.isNotEmpty()) { "Backoff delays must not be empty." }
    require(resumeRetryCooldownMs >= 0L) { "Resume retry cooldown must not be negative." }
  }

  private val recentCrashTimestamps = ArrayDeque<Long>()
  private var lastCrashAtMs: Long? = null
  var pendingOnResume: Boolean = false
    private set

  fun onRendererGone(
    nowMs: Long,
    activityResumed: Boolean,
    foregroundServiceActive: Boolean,
  ): MainWebViewRecoveryDecision {
    pruneExpired(nowMs)
    lastCrashAtMs = nowMs
    if (!activityResumed && !foregroundServiceActive) {
      pendingOnResume = true
      return MainWebViewRecoveryDecision.DeferUntilResume(
        budgetExhausted = false,
        recentCrashes = recentCrashTimestamps.size,
      )
    }
    if (recentCrashTimestamps.size >= maxAttemptsInWindow) {
      pendingOnResume = true
      return MainWebViewRecoveryDecision.DeferUntilResume(
        budgetExhausted = true,
        recentCrashes = recentCrashTimestamps.size,
      )
    }
    recentCrashTimestamps.addLast(nowMs)
    pendingOnResume = false
    val attempt = recentCrashTimestamps.size
    return MainWebViewRecoveryDecision.Schedule(
      delayMs = delayForAttempt(attempt),
      attempt = attempt,
    )
  }

  fun onActivityResumed(
    nowMs: Long,
    hasMainWebView: Boolean,
  ): MainWebViewRecoveryDecision.Schedule? {
    if (hasMainWebView || !pendingOnResume) return null
    pruneExpired(nowMs)
    val recoveringFromIdleDeferral = recentCrashTimestamps.isEmpty()
    if (recentCrashTimestamps.size >= maxAttemptsInWindow) {
      val lastCrash = lastCrashAtMs
      if (lastCrash != null && nowMs - lastCrash < resumeRetryCooldownMs) {
        return null
      }
      recentCrashTimestamps.clear()
    }
    recentCrashTimestamps.addLast(nowMs)
    pendingOnResume = false
    val attempt = recentCrashTimestamps.size
    val delayMs = if (recoveringFromIdleDeferral) 0L else delayForAttempt(attempt)
    return MainWebViewRecoveryDecision.Schedule(delayMs = delayMs, attempt = attempt)
  }

  fun deferRecoveryUntilResume() {
    pendingOnResume = true
  }

  fun onWebViewCreated() {
    pendingOnResume = false
  }

  private fun delayForAttempt(attempt: Int): Long =
    backoffDelaysMs[(attempt - 1).coerceIn(0, backoffDelaysMs.lastIndex)]

  private fun pruneExpired(nowMs: Long) {
    while (recentCrashTimestamps.isNotEmpty() && nowMs - recentCrashTimestamps.first() >= windowMs) {
      recentCrashTimestamps.removeFirst()
    }
  }

  companion object {
    const val DEFAULT_CRASH_WINDOW_MS = 60_000L
    const val DEFAULT_MAX_ATTEMPTS_IN_WINDOW = 3
    val DEFAULT_BACKOFF_DELAYS_MS = listOf(250L, 1_000L, 3_000L)
    const val DEFAULT_RESUME_RETRY_COOLDOWN_MS = 5_000L
  }
}
