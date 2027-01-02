package io.github.tinywind.norea

import android.annotation.SuppressLint
import android.app.Activity
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Handler
import android.os.Looper
import io.github.tinywind.norea.AppLog as Log
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.CookieManagerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.io.IOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.roundToInt
import org.json.JSONObject

private const val BLANK_PAGE_URL = "about:blank"

internal fun deleteLegacyChapterPageCache(directory: File) {
  if (directory.exists() && !directory.deleteRecursively()) {
    throw IOException("Could not delete legacy chapter page cache: ${directory.absolutePath}")
  }
}

internal data class AndroidScraperSurfaceSize(
  val width: Int,
  val height: Int,
)

internal fun androidBackgroundScraperSurfaceSize(
  mainWidth: Int,
  mainHeight: Int,
  displayWidth: Int,
  displayHeight: Int,
): AndroidScraperSurfaceSize = AndroidScraperSurfaceSize(
  width = mainWidth.takeIf { it > 1 } ?: displayWidth.coerceAtLeast(1),
  height = mainHeight.takeIf { it > 1 } ?: displayHeight.coerceAtLeast(1),
)

internal fun androidScraperSurfaceIsForeground(
  browserVisible: Boolean,
  isImmediateWebView: Boolean,
  surfaceVisible: Boolean,
  alpha: Float,
  clickable: Boolean,
): Boolean =
  browserVisible && isImmediateWebView && surfaceVisible && alpha > 0f && clickable

internal fun androidBackgroundScraperSurfaceIsReady(width: Int, height: Int): Boolean =
  width > 1 && height > 1

internal fun androidScraperNeedsExplicitLayout(detachedContainer: Boolean, windowVisible: Boolean): Boolean =
  detachedContainer || !windowVisible

internal fun shouldCollapseAndroidScraperSurface(
  activeExtractId: String?,
  completedId: String,
  foreground: Boolean,
): Boolean = activeExtractId == completedId && !foreground

internal enum class SiteBrowserNavigationEvent {
  DOCUMENT_READY,
  PAGE_FINISHED,
}

internal fun shouldCompleteSiteBrowserNavigation(
  navigationStarted: Boolean,
  documentUrl: String,
  httpDocument: Boolean,
  event: SiteBrowserNavigationEvent,
): Boolean {
  if (!httpDocument) return false
  return when (event) {
    SiteBrowserNavigationEvent.DOCUMENT_READY -> navigationStarted
    SiteBrowserNavigationEvent.PAGE_FINISHED ->
      navigationStarted || !documentUrl.endsWith("/#norea-parked", ignoreCase = true)
  }
}

class AndroidScraperBridge(
  private val mainWebView: WebView,
  private val bridgeSession: BridgeSession,
  private val output: ((String, String) -> Unit)? = null,
  private val profileNamespace: String? = null,
  private val surfaceContainer: FrameLayout? = null,
  private val onBrowserHidden: (() -> Unit)? = null,
  private val commandAllowed: ((JSONObject) -> Boolean)? = null,
  private val appUrl: String? = null,
  private val browserOwnerId: String = SITE_BROWSER_FOREGROUND_OWNER,
) {
  private data class CssBounds(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
    val viewportWidth: Double,
    val viewportHeight: Double,
  )

  private data class PreparingCommand(val queue: String, var cancellation: String? = null)

  private data class NativeBounds(
    val x: Int,
    val y: Int,
    val width: Int,
    val height: Int,
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val parserExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "NoreaScraperBridgeParser").apply { isDaemon = true }
  }
  private val cacheCleanupExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "NoreaScraperBridgeCacheCleanup").apply { isDaemon = true }
  }
  private val legacyChapterPageCache =
    File(mainWebView.context.cacheDir, LEGACY_CHAPTER_PAGE_CACHE_DIRECTORY)
  private val scripts = AndroidScraperScripts(mainWebView.resources)
  private val queues = mutableMapOf(IMMEDIATE_EXECUTOR to AndroidScraperState(IMMEDIATE_EXECUTOR))
  private val vpnSession = AndroidScraperVpnSession(resetInitially = profileNamespace != null)
  private val preparingCommands = mutableMapOf<String, PreparingCommand>()
  private val vpnFreshFetches = mutableMapOf<String, Pair<String, String>>()
  private val vpnFreshNavigations = mutableMapOf<WebView, Pair<String, String>>()
  @Volatile
  private var closed = false
  private var browserVisible = false
  private var backgroundWorkActive = false
  private var bounds = CssBounds(0.0, 0.0, 1.0, 1.0, 1.0, 1.0)
  private val scriptAppUrl: String? get() = appUrl ?: mainWebView.url

  init {
    AndroidSiteBrowserOwner.register(this, browserOwnerId, mainWebView.context)
    if (profileNamespace == null) {
      runCatching {
        cacheCleanupExecutor.execute {
          runCatching { deleteLegacyChapterPageCache(legacyChapterPageCache) }
            .onFailure { error ->
              Log.w(TAG, "Could not remove legacy chapter page cache", error)
            }
        }
      }.onFailure { error ->
        Log.w(TAG, "Could not schedule legacy chapter page cache cleanup", error)
      }
    }
  }

  private fun cookieSummary(state: AndroidScraperState, url: String?): String {
    if (url.isNullOrBlank()) return "<none>"
    if (state.webView == null) return "<unavailable>"
    val cookieManager = profileCookieManager()
    val header = cookieManager.getCookie(url) ?: return "<empty>"
    val names = header.split(";")
      .mapNotNull { cookie -> cookie.substringBefore("=").trim().takeIf { it.isNotEmpty() } }
    return "count=${names.size} names=${names.joinToString(",")}"
  }

  private fun jsonKeysForLog(json: JSONObject?): String {
    if (json == null) return "<none>"
    val names = mutableListOf<String>()
    val keys = json.keys()
    while (keys.hasNext()) {
      names.add(keys.next())
    }
    return "count=${names.size} names=${names.joinToString(",")}"
  }

  private fun fetchInitForLog(init: JSONObject): String {
    val body = init.optString("body").takeIf { init.has("body") }
    return "method=${init.opt("method")} headers=${jsonKeysForLog(init.optJSONObject("headers"))} " +
      "bodyLength=${body?.length ?: 0}"
  }

  private fun logState(state: AndroidScraperState, message: String, url: String? = null) {
    requireMainThread()
    // Cookie summaries cost two synchronous cookie-store calls per line, so they
    // stay behind `setprop log.tag.NoreaScraper VERBOSE`.
    val cookies = if (profileNamespace == null && Log.isLoggable(TAG, Log.VERBOSE)) {
      " currentCookies=${cookieSummary(state, state.currentUrl)} " +
        "targetCookies=${cookieSummary(state, url)}"
    } else {
      ""
    }
    Log.d(
      TAG,
      singleLineLogMessage("[${state.key}] ${redactUrlsForLog(message)} busy=${state.busy} queue=${state.queue.size} " +
        "browserVisible=$browserVisible currentUrl=${urlForLog(state.currentUrl)} " +
        "knownQueues=${queues.keys.joinToString(",")} " +
        "webViews=${queues.values.count { it.webView != null }} " +
        "targetUrl=${urlForLog(url)}$cookies"),
    )
  }

  private fun fetchResultForLog(result: JSONObject, payloadLength: Int): String {
    val body = result.optString("body").takeIf { result.has("body") }
    val bodyBase64 = result.optString("bodyBase64").takeIf { result.has("bodyBase64") }
    return "success=${result.optBoolean("success", false)} " +
      "status=${result.opt("status")} statusText=${result.opt("statusText")} " +
      "finalUrl=${urlForLog(result.optString("finalUrl").takeIf { result.has("finalUrl") })} " +
      "headers=${jsonKeysForLog(result.optJSONObject("headers"))} " +
      "errorLength=${result.optString("error").length} bodyLength=${body?.length ?: 0} " +
      "bodyBase64Length=${bodyBase64?.length ?: 0} payloadLength=$payloadLength"
  }

  private fun envelopeForLog(envelope: JSONObject): String {
    val result = envelope.opt("result")
    if (result is JSONObject) {
      val body = result.optString("body").takeIf { result.has("body") }
      val bodyBase64 = result.optString("bodyBase64").takeIf { result.has("bodyBase64") }
      return "ok=${envelope.optBoolean("ok", false)} " +
        "status=${result.opt("status")} statusText=${result.opt("statusText")} " +
        "finalUrl=${urlForLog(result.optString("finalUrl").takeIf { result.has("finalUrl") })} " +
        "headers=${jsonKeysForLog(result.optJSONObject("headers"))} " +
        "errorLength=${envelope.optString("error").length} bodyLength=${body?.length ?: 0} " +
        "bodyBase64Length=${bodyBase64?.length ?: 0}"
    }
    return "ok=${envelope.optBoolean("ok", false)} errorLength=${envelope.optString("error").length} " +
      "resultType=${result?.javaClass?.name ?: "null"}"
  }

  @JavascriptInterface
  fun cancel(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CANCEL) { json ->
      val id = json.getString("id")
      val message = json.optString("message", "scraper: cancelled")
      cancelById(id, message)
    }
  }

  @JavascriptInterface
  fun cancelBackground(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CANCEL) { json ->
      val message = json.optString("message", "scraper: background work cancelled")
      val executor = executorFromPayload(json)
      preparingCommands.values.filter { it.queue == executor }.forEach { it.cancellation = message }
      val state = queueState(executor)
      cancelQueuedWhere(state, message) { true }
      cancelConcurrentFetches(state, message)
      if (state.busy) cancelActive(state, message)
    }
  }

  @JavascriptInterface
  fun clearCache(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CLEAR_CACHE) { json ->
      val id = json.getString("id")
      runCatching {
        cacheCleanupExecutor.execute {
          val cleanup = runCatching {
            deleteLegacyChapterPageCache(legacyChapterPageCache)
          }
          mainHandler.post {
            if (closed) return@post
            cleanup.fold(
              onSuccess = {
                mainWebView.clearCache(true)
                sendSuccess(id, true)
              },
              onFailure = { error ->
                sendError(id, "scraper: cache clear failed: ${error.message}")
              },
            )
          }
        }
      }.onFailure { error ->
        sendError(id, "scraper: cache clear failed: ${error.message}")
      }
    }
  }

  @JavascriptInterface
  fun canResetSiteData(): Boolean = AndroidSiteBrowserOwner.canResetSiteData()

  @JavascriptInterface
  fun canRotateFingerprint(): Boolean = AndroidBrowserEnvironment.isSupported()

  @JavascriptInterface
  fun resetSiteData(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CLEAR_COOKIES) { json ->
      val id = json.getString("id")
      AndroidSiteBrowserOwner.resetSiteData(json.getString("url")) { result ->
        result.fold(
          onSuccess = { sendSuccess(id, true) },
          onFailure = { sendError(id, "scraper: site data reset failed: ${it.message}") },
        )
      }
    }
  }

  @JavascriptInterface
  fun resetVpnSession(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CLEAR_COOKIES) { json ->
      val id = json.getString("id")
      AndroidSiteBrowserOwner.quiesceForeground { result ->
        result.fold(
          onSuccess = { sendSuccess(id, true) },
          onFailure = { sendError(id, "scraper: VPN session reset failed: ${it.message}") },
        )
      }
    }
  }

  internal fun hasActiveSiteWork(): Boolean = browserVisible || preparingCommands.isNotEmpty() || queues.values.any { state ->
    state.busy || state.activeAction != null || !state.queue.isEmpty() || state.concurrentFetches.isNotEmpty()
  }

  internal fun retireSiteDocuments(resetVpnSession: Boolean = true) {
    val wasVisible = browserVisible
    browserVisible = false
    queues.values.toList().forEach { state ->
      cancelQueuedWhere(state, "scraper: browser route changed") { true }
      clearTimeout(state)
      clearBackgroundScraperLayoutWait(state)
      clearExtractScript(state)
      state.activeAction?.id?.let { sendError(it, "scraper: browser route changed") }
      state.activeAction = null
      state.activeFetchId = null
      state.activeExtractId = null
      state.activeResultNonce = null
      cancelConcurrentFetches(state, "scraper: browser route changed")
      state.webView?.let { destroyScraperWebView(state, it, "browser route change") }
      state.fetchInFlight = false
      state.contextReady = false
      state.currentUrl = null
      state.pendingDocumentReady = null
      state.pendingChallengeUrl = null
      state.authenticationReturnQueue = null
      state.retainExtractDocument = false
      state.blankBeforeNextAction = false
      state.blankNavigationInProgress = false
      state.busy = false
    }
    vpnFreshFetches.clear()
    vpnFreshNavigations.clear()
    if (resetVpnSession) vpnSession.reset()
    if (wasVisible) emitSiteBrowserHidden()
  }

  @JavascriptInterface
  fun clearCookies(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CLEAR_COOKIES) { json ->
      val id = json.getString("id")
      val url = json.getString("url")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      val parsed = Uri.parse(url)
      if (
        parsed.scheme !in setOf("http", "https") ||
        parsed.host.isNullOrBlank()
      ) {
        sendError(id, "scraper: expected an HTTP(S) plugin url")
        return@parseCommand
      }
      val state = requestQueueState(executorFromPayload(json), sourceId)
      enqueue(
        state,
        AndroidScraperQueuedAction(
          id = id,
          sourceId = sourceId,
          priority = PRIORITY_USER,
          browserAction = false,
          run = { runClearCookies(it, json) },
        ),
      )
    }
  }

  @JavascriptInterface
  fun currentOrigin(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CURRENT_ORIGIN) { json ->
      val id = json.getString("id")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      val state = queueState(IMMEDIATE_EXECUTOR)
      val origin = state.webView
        ?.takeIf { webView ->
          browserVisible && state.sourceId == sourceId && isForegroundBrowser(webView)
        }
        ?.url
        ?.let { url -> runCatching { originUrl(Uri.parse(url)) }.getOrNull() }
      sendResult(
        id,
        JSONObject()
          .put("ok", true)
          .put("result", origin ?: JSONObject.NULL),
      )
    }
  }

  @JavascriptInterface
  fun currentUrl(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_CURRENT_URL) { json ->
      val id = json.getString("id")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      val state = queueState(IMMEDIATE_EXECUTOR)
      val url = state.webView
        ?.takeIf { webView ->
          browserVisible && state.sourceId == sourceId && isForegroundBrowser(webView)
        }
        ?.url
        ?.takeIf { url ->
          val parsed = Uri.parse(url)
          parsed.scheme in setOf("http", "https") &&
            !parsed.host.isNullOrBlank() && parsed.userInfo.isNullOrEmpty()
        }
      sendResult(
        id,
        JSONObject().put("ok", true).put("result", url ?: JSONObject.NULL),
      )
    }
  }

  @JavascriptInterface
  fun fetch(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_FETCH) { json ->
      val id = json.getString("id")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      val state = requestQueueState(executorFromPayload(json), sourceId)
      enqueue(
        state,
        AndroidScraperQueuedAction(
          id = id,
          sourceId = sourceId,
          priority = payloadPriority(json),
          browserAction = false,
          run = { state -> runAfterVpnSessionCleanup(state, json, ::runFetch) },
          fetchPayload = json,
        ),
      )
    }
  }

  @JavascriptInterface
  fun extract(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_EXTRACT) { json ->
      val id = json.getString("id")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      val state = requestQueueState(executorFromPayload(json), sourceId)
      enqueue(
        state,
        AndroidScraperQueuedAction(
          id = id,
          sourceId = sourceId,
          priority = payloadPriority(json),
          browserAction = false,
          run = { state -> runAfterVpnSessionCleanup(state, json, ::runExtract) },
        ),
      )
    }
  }

  @JavascriptInterface
  fun navigate(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_NAVIGATE) { json ->
      val id = json.getString("id")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      requestQueueState(IMMEDIATE_EXECUTOR, sourceId)
      if (!browserVisible && promoteScraperAuthentication(queues, sourceId)) {
        logState(queueState(IMMEDIATE_EXECUTOR), "show blocked worker for source authentication")
      }
      val state = queueState(IMMEDIATE_EXECUTOR)
      enqueue(
        state,
        AndroidScraperQueuedAction(
          id = id,
          sourceId = sourceId,
          priority = PRIORITY_INTERACTIVE,
          browserAction = true,
          run = { state -> runAfterVpnSessionCleanup(state, json, ::runNavigate) },
        ),
      )
    }
  }

  @JavascriptInterface
  fun setBounds(payload: String) {
    parseCommand(payload, BridgeCapabilities.SCRAPER_BOUNDS) { json ->
      bounds = CssBounds(
        x = json.optDouble("x", 0.0),
        y = json.optDouble("y", 0.0),
        width = json.optDouble("width", 1.0).coerceAtLeast(1.0),
        height = json.optDouble("height", 1.0).coerceAtLeast(1.0),
        viewportWidth = json.optDouble("viewportWidth", 1.0).coerceAtLeast(1.0),
        viewportHeight = json.optDouble("viewportHeight", 1.0).coerceAtLeast(1.0),
      )
      val id = json.optString("id")
      val sourceId = sourceIdFromPayload(json, id) ?: return@parseCommand
      val state = queueState(IMMEDIATE_EXECUTOR)
      state.userAgent = payloadUserAgent(json)
      if (browserVisible && state.sourceId == sourceId) showScraper()
    }
  }

  @JavascriptInterface
  fun hide() {
    mainHandler.post { hideScraper(emitHiddenEvent = false) }
  }

  fun destroy() {
    closed = true
    parserExecutor.shutdownNow()
    cacheCleanupExecutor.shutdownNow()
    val cleanup = Runnable {
      AndroidSiteBrowserOwner.unregister(this)
      preparingCommands.keys.toList().forEach { sendError(it, "scraper: browser bridge closed") }
      preparingCommands.clear()
      vpnFreshFetches.clear()
      vpnFreshNavigations.clear()
      vpnSession.reset()
      queues.values.forEach { state ->
        clearTimeout(state)
        state.webView?.let { webView ->
          destroyScraperWebView(state, webView, "bridge shutdown")
        }
        state.sourceId = null
        state.queue.clear()
        state.activeAction = null
        state.activeExtractId = null
        state.activeFetchId = null
        state.activeResultNonce = null
        state.blankBeforeNextAction = false
        state.blankNavigationInProgress = false
        state.busy = false
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      cleanup.run()
    } else {
      mainHandler.post(cleanup)
    }
  }

  fun resumeBackgroundWorkWebViews() {
    val resume = Runnable {
      backgroundWorkActive = true
      queues.values.forEach { state ->
        state.webView?.let { webView ->
          webView.resumeTimers()
          webView.onResume()
          syncBackgroundWorkWindowVisibility(webView, backgroundWorkActive = true)
          if (state.pendingSurfaceLayoutListener != null) {
            layoutHiddenScraperSurface(webView)
          }
        }
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      resume.run()
    } else {
      mainHandler.post(resume)
    }
  }

  fun releaseBackgroundWorkWebViews() {
    val release = Runnable {
      backgroundWorkActive = false
      queues.values.forEach { state ->
        state.webView?.let { webView ->
          syncBackgroundWorkWindowVisibility(webView, backgroundWorkActive = false)
        }
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      release.run()
    } else {
      mainHandler.post(release)
    }
  }

  internal fun showWorkerBrowser(sourceId: String, allowNewBrowser: Boolean = false): Boolean {
    requireMainThread()
    if (allowNewBrowser && queues.values.none { it.sourceId == sourceId }) {
      val state = queueState("pool:0")
      activateSource(state, sourceId)
      scraper(state)
    }
    if (!promoteScraperWorkerBrowser(queues, sourceId)) return false
    showScraper()
    return true
  }

  internal fun releaseWorkerBrowser() {
    requireMainThread()
    hideScraper(emitHiddenEvent = false)
    val state = queueState(IMMEDIATE_EXECUTOR)
    cancelQueuedWhere(state, "scraper: manual browser closed") { true }
    cancelConcurrentFetches(state, "scraper: manual browser closed")
    if (state.busy) cancelActive(state, "scraper: manual browser closed")
    restoreScraperAuthentication(queues)
  }

  internal fun layoutWorkerBrowser() {
    requireMainThread()
    if (browserVisible) showScraper()
  }

  internal fun suspendWorkerWork(manualOpen: Boolean) {
    requireMainThread()
    queues.values.forEach { state ->
      cancelQueuedWhere(state, "scraper: background execution stopped") { !manualOpen || !it.browserAction }
      cancelConcurrentFetches(state, "scraper: background execution stopped")
      if (state.activeAction?.let { !manualOpen || !it.browserAction } == true) cancelActive(state, "scraper: background execution stopped")
      if (!manualOpen) state.webView?.let { webView ->
        webView.stopLoading()
        webView.onPause()
        syncBackgroundWorkWindowVisibility(webView, backgroundWorkActive = false)
      }
    }
    if (!manualOpen) mainWebView.pauseTimers()
    backgroundWorkActive = false
  }

  internal fun afterPendingCommands(action: () -> Unit) {
    parserExecutor.execute { mainHandler.post { if (!closed) action() } }
  }

  private fun parseCommand(
    payload: String,
    capability: String,
    onParsed: (JSONObject) -> Unit,
  ) {
    if (closed) return
    runCatching {
      parserExecutor.execute {
        val parsed = runCatching {
          val json = JSONObject(payload)
          bridgeSession.validate(capability, bridgeAuthorityFields(json))
          json
        }
        val fallbackId = if (parsed.isFailure) requestIdForError(payload) else null
        mainHandler.post {
          if (closed) return@post
          parsed.fold(
            onSuccess = { json ->
              val failed: (Throwable) -> Unit = { error ->
                sendError(json.optString("id"), "scraper: ${error.message ?: "browser command failed"}")
              }
              val dispatch = {
                if (!closed) runCatching { onParsed(json) }.onFailure(failed)
                Unit
              }
              runCatching {
                if (commandAllowed != null) check(commandAllowed.invoke(json)) { "worker execution is no longer allowed" }
                if (capability in setOf(BridgeCapabilities.SCRAPER_FETCH, BridgeCapabilities.SCRAPER_EXTRACT, BridgeCapabilities.SCRAPER_NAVIGATE)) {
                  val id = json.getString("id")
                  preparingCommands[id] = PreparingCommand(executorFromPayload(json))
                  AndroidSiteBrowserOwner.prepareCommand(browserOwnerId) { result ->
                    val preparing = preparingCommands.remove(id)
                    if (preparing != null) {
                      val cancelled = preparing.cancellation
                      if (cancelled != null) sendError(id, cancelled)
                      else result.fold(onSuccess = { dispatch() }, onFailure = failed)
                    }
                  }
                } else dispatch()
              }.onFailure { error ->
                preparingCommands.remove(json.optString("id"))
                failed(error)
              }
            },
            onFailure = { error ->
              fallbackId?.let { id ->
                sendError(id, "scraper: ${error.message ?: error.toString()}")
              }
            },
          )
        }
      }
    }.onFailure { error ->
      requestIdForError(payload)?.let { id ->
        mainHandler.post {
          sendError(id, "scraper: ${error.message ?: error.toString()}")
        }
      }
    }
  }

  private fun requestIdForError(payload: String): String? =
    runCatching {
      JSONObject(payload).optString("id").trim().takeIf { it.isNotEmpty() }
    }.getOrNull()

  fun handleBackPressed(): Boolean {
    if (Looper.myLooper() != Looper.getMainLooper()) return false
    val state = queueState(IMMEDIATE_EXECUTOR)
    val webView = state.webView
    val hasPendingBrowserAction =
      state.activeAction?.browserAction == true || state.queue.hasBrowserAction
    if (
      !browserVisible &&
      (webView == null || !isForegroundBrowser(webView)) &&
      !hasPendingBrowserAction
    ) {
      return false
    }
    if (!browserVisible && hasPendingBrowserAction) {
      hideScraper()
      return true
    }
    if (webView == null) {
      hideScraper()
      return true
    }
    if (browserVisible && !isForegroundBrowser(webView)) {
      hideScraper()
      return true
    }
    webView.stopLoading()
    if (webView.canGoBack()) {
      webView.goBack()
      return true
    }
    hideScraper()
    return true
  }

  private fun isForegroundBrowser(webView: WebView): Boolean {
    return androidScraperSurfaceIsForeground(
      browserVisible = browserVisible,
      isImmediateWebView = queues[IMMEDIATE_EXECUTOR]?.webView === webView,
      surfaceVisible = webView.visibility == View.VISIBLE,
      alpha = webView.alpha,
      clickable = webView.isClickable,
    )
  }

  private fun executorFromPayload(payload: JSONObject): String {
    val value = payload.optString("queue", IMMEDIATE_EXECUTOR).trim()
    if (value == "mainForeground") return IMMEDIATE_EXECUTOR
    if (value == IMMEDIATE_EXECUTOR) return value
    if (Regex("^(pool|search):\\d+$").matches(value)) return value
    return IMMEDIATE_EXECUTOR
  }

  private fun sourceIdFromPayload(payload: JSONObject, requestId: String): String? {
    val sourceId = payload.optString("sourceId")
    val error = when {
      sourceId.trim().isEmpty() ->
        "scraper: source id is required for browser profile isolation"
      sourceId.toByteArray(Charsets.UTF_8).size > MAX_SOURCE_ID_BYTES ->
        "scraper: source id exceeds the 512-byte limit"
      else -> null
    }
    if (error != null) {
      if (requestId.isNotEmpty()) sendError(requestId, error)
      return null
    }
    return sourceId
  }

  private fun queueState(key: String): AndroidScraperState {
    requireMainThread()
    return queues.getOrPut(key) { AndroidScraperState(key) }
  }

  private fun requestQueueState(key: String, sourceId: String): AndroidScraperState {
    val foreground = queueState(IMMEDIATE_EXECUTOR)
    queueState(key)
    val resumesAuthenticatedSource = key != IMMEDIATE_EXECUTOR && foreground.sourceId == sourceId
    val replacesForegroundSource = key == IMMEDIATE_EXECUTOR && foreground.sourceId != sourceId
    if (!browserVisible && foreground.authenticationReturnQueue != null &&
      (resumesAuthenticatedSource || replacesForegroundSource || key == foreground.authenticationReturnQueue)) {
      check(restoreScraperAuthentication(queues, if (resumesAuthenticatedSource) key else null)) {
        "scraper: authentication browser is still in use"
      }
    }
    return queueState(key)
  }

  private fun enqueue(state: AndroidScraperState, action: AndroidScraperQueuedAction) {
    requireMainThread()
    logState(
      state,
      "enqueue id=${action.id} priority=${action.priority} browserAction=${action.browserAction}",
    )
    state.queue.enqueue(action)
    runNext(state)
    if (state.busy || state.concurrentFetches.isNotEmpty()) startConcurrentFetches(state)
  }

  private fun requireMainThread() {
    check(Looper.myLooper() == Looper.getMainLooper()) {
      "Android scraper state must be accessed on the main thread."
    }
  }

  private fun runNext(state: AndroidScraperState) {
    requireMainThread()
    if (closed) return
    if (
      !canStartQueuedAction(
        state.busy,
        state.blankBeforeNextAction,
        state.blankNavigationInProgress,
      ) || state.queue.isEmpty()
    ) {
      return
    }
    if (state.concurrentFetches.isNotEmpty()) {
      startConcurrentFetches(state)
      return
    }
    val action = state.queue.takeNext(
      browserExclusive = state.key == IMMEDIATE_EXECUTOR && browserVisible,
    ) ?: return
    state.busy = true
    state.activeAction = action
    logState(
      state,
      "runNext id=${action.id} priority=${action.priority} browserAction=${action.browserAction}",
    )
    try {
      activateSource(state, action.sourceId)
      action.run(state)
    } catch (error: Throwable) {
      vpnFreshFetches.remove(action.id)
      clearTimeout(state)
      clearBackgroundScraperLayoutWait(state)
      state.webView?.let { webView ->
        if (
          shouldCollapseAndroidScraperSurface(
            activeExtractId = state.activeExtractId,
            completedId = action.id,
            foreground = isForegroundBrowser(webView),
          )
        ) {
          collapseBackgroundScraperSurface(webView)
        }
      }
      state.activeFetchId = null
      state.activeExtractId = null
      state.activeResultNonce = null
      state.activeAction = null
      state.busy = false
      state.fetchInFlight = false
      sendError(action.id, "scraper: ${error.message ?: error.toString()}")
      runNextAfterPendingBlank(state)
    }
  }

  private fun canStartConcurrentFetch(
    state: AndroidScraperState,
    action: AndroidScraperQueuedAction,
  ): Boolean {
    val payload = action.fetchPayload ?: return false
    if (action.sourceId != state.sourceId) return false
    if (payloadUserAgent(payload) != state.userAgent) return false
    val url = payload.optString("url")
    val contextUrl = payload.optString("contextUrl").takeIf { it.isNotBlank() }
    if (isHttpUrl(url) && !vpnSession.isReady(action.sourceId, url)) return false
    if (contextUrl != null && isHttpUrl(contextUrl) && !vpnSession.isReady(action.sourceId, contextUrl)) return false
    val fetchContextUrl = fetchContextUrl(url, contextUrl) ?: return true
    return sameOrigin(state.currentUrl, fetchContextUrl)
  }

  // Plain fetches share the current document, so independent requests that
  // need no context navigation run side by side; navigation, extraction, and
  // parking stay exclusive until every in-flight fetch has settled.
  private fun startConcurrentFetches(state: AndroidScraperState) {
    requireMainThread()
    if (closed) return
    val webView = state.webView ?: return
    if (
      !canStartConcurrentScraperFetches(
        blankBeforeNextAction = state.blankBeforeNextAction,
        blankNavigationInProgress = state.blankNavigationInProgress,
        exclusiveActionActive = state.activeAction != null && !state.fetchInFlight,
        foregroundBrowser = state.key == IMMEDIATE_EXECUTOR && browserVisible,
      )
    ) {
      return
    }
    while (
      availableScraperFetchSlots(
        FETCH_CONCURRENCY,
        state.fetchInFlight,
        state.concurrentFetches.size,
      ) > 0
    ) {
      val action = state.queue.takeMatching { canStartConcurrentFetch(state, it) } ?: return
      runCatching { startConcurrentFetch(state, webView, action) }
        .onFailure { error ->
          state.concurrentFetches.remove(action.id)?.let { mainHandler.removeCallbacks(it.timeout) }
          sendError(action.id, "scraper: ${error.message ?: error.toString()}")
        }
    }
  }

  private fun startConcurrentFetch(
    state: AndroidScraperState,
    webView: WebView,
    action: AndroidScraperQueuedAction,
  ) {
    val payload = action.fetchPayload ?: return
    val id = action.id
    val url = payload.getString("url")
    val init = payload.optJSONObject("init") ?: JSONObject()
    val timeoutMs = payload.optLong("timeoutMs", 60_000L).coerceAtLeast(1L)
    val nonce = bridgeSession.newNonce()
    val timeout = Runnable {
      abortActiveFetch(state, id)
      finishConcurrentFetch(
        state,
        id,
        JSONObject()
          .put("ok", false)
          .put("error", redactUrlsForLog("scraper: browser fetch to $url timed out after ${timeoutMs}ms")),
      )
    }
    state.concurrentFetches[id] = AndroidScraperConcurrentFetch(nonce, timeout)
    mainHandler.postDelayed(timeout, timeoutMs)
    logState(state, "runFetch concurrent id=$id url=$url inFlight=${state.concurrentFetches.size}", url)
    val request = JSONObject()
      .put("url", url)
      .put("init", init)
    runFetchScript(state, webView, id, nonce, request)
  }

  private fun finishConcurrentFetch(state: AndroidScraperState, id: String, envelope: JSONObject) {
    val entry = state.concurrentFetches.remove(id) ?: return
    vpnFreshFetches.remove(id)
    mainHandler.removeCallbacks(entry.timeout)
    logState(state, "finish concurrent id=$id envelope=${envelopeForLog(envelope)}")
    sendResult(id, envelope)
    if (state.concurrentFetches.isEmpty() && !state.busy) {
      runNextAfterPendingBlank(state)
    } else {
      startConcurrentFetches(state)
    }
  }

  private fun cancelConcurrentFetches(state: AndroidScraperState, message: String) {
    for (id in state.concurrentFetches.keys.toList()) {
      abortActiveFetch(state, id)
      finishConcurrentFetch(
        state,
        id,
        JSONObject()
          .put("ok", false)
          .put("error", redactUrlsForLog(message)),
      )
    }
  }

  private fun runNextAfterPendingBlank(state: AndroidScraperState) {
    requireMainThread()
    if (state.busy) return
    if (state.blankBeforeNextAction) {
      loadBlankThenRunNext(state)
      return
    }
    runNext(state)
  }

  private fun activateSource(state: AndroidScraperState, sourceId: String) {
    requireMainThread()
    if (state.sourceId == sourceId) return
    state.webView?.let { existing ->
      logState(state, "switch source profile sourceId=$sourceId")
      destroyScraperWebView(state, existing, "source profile switch")
    }
    state.sourceId = sourceId
    state.pendingChallengeUrl = null
  }

  private fun payloadUserAgent(payload: JSONObject): String? {
    val requested =
      if (payload.isNull("userAgent")) "" else payload.optString("userAgent")
    return requested.trim().ifEmpty { mainWebView.settings.userAgentString }
  }

  private fun payloadPriority(payload: JSONObject): Int {
    return when (payload.optString("priority", "normal").lowercase()) {
      "interactive" -> PRIORITY_INTERACTIVE
      "user" -> PRIORITY_USER
      "deferred" -> PRIORITY_DEFERRED
      "background" -> PRIORITY_BACKGROUND
      else -> PRIORITY_NORMAL
    }
  }

  private fun profileCookieManager(): CookieManager = AndroidSiteBrowserOwner.cookieManager()

  private fun rendererStatusForLog(webView: WebView): String {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.GET_WEB_VIEW_RENDERER)) {
      return "renderer=unsupported"
    }
    val alive = runCatching { WebViewCompat.getWebViewRenderProcess(webView) != null }.getOrNull()
    return when (alive) {
      true -> "renderer=alive"
      false -> "renderer=missing"
      null -> "renderer=error"
    }
  }

  private fun destroyScraperWebView(
    state: AndroidScraperState,
    webView: WebView,
    reason: String,
  ) {
    vpnFreshNavigations.remove(webView)
    AndroidSiteBrowserOwner.unregisterView(webView)
    webView.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
    state.pendingSurfaceLayoutListener?.let(webView::removeOnLayoutChangeListener)
    state.pendingSurfaceLayoutListener = null
    state.pendingDocumentReady = null
    clearExtractScript(state)
    cancelConcurrentFetches(state, "scraper: webview closed during $reason")
    webView.stopLoading()
    AndroidSiteBrowserOwner.flushCookiesAsync()
    scraperContainer().removeView(webView)
    webView.destroy()
    if (state.webView === webView) {
      state.webView = null
      state.currentUrl = null
      state.documentStartScriptEnabled = false
    }
  }

  private fun scraper(state: AndroidScraperState): WebView {
    state.webView?.let { return it }
    val webView = createScraperWebView(state)
    state.webView = webView
    state.userAgent = webView.settings.userAgentString
    logState(state, "created default-profile scraper webview")
    return webView
  }

  // JavaScript is required for plugin-owned source fetches, anti-bot challenge
  // pages, and injected capture scripts; file and content URI access stay disabled.
  @SuppressLint("SetJavaScriptEnabled")
  private fun createScraperWebView(
    state: AndroidScraperState,
  ): WebView {
    state.sourceId
      ?: throw IllegalStateException("Source profile was not assigned before WebView creation")
    val webView = WebView(mainWebView.context)
    webView.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
    try {
      webView.settings.apply {
        allowContentAccess = false
        allowFileAccess = false
        javaScriptEnabled = true
        javaScriptCanOpenWindowsAutomatically = true
        domStorageEnabled = true
        databaseEnabled = true
        mediaPlaybackRequiresUserGesture = false
        // Capture scripts must keep running while their WebView is outside the visible viewport.
        offscreenPreRaster = true
        mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        setSupportZoom(false)
        builtInZoomControls = false
        displayZoomControls = false
        textZoom = 100
      }
      AndroidBrowserEnvironment.apply(webView)
      AndroidSiteBrowserOwner.registerView(webView, browserOwnerId)
      profileCookieManager().apply {
        setAcceptCookie(true)
        setAcceptThirdPartyCookies(webView, true)
      }

      webView.addJavascriptInterface(ResultBridge(this, state), "AndroidScraper")
      state.documentStartScriptEnabled =
        WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
      if (state.documentStartScriptEnabled) {
        WebViewCompat.addDocumentStartJavaScript(webView, scripts.init(scriptAppUrl), setOf("*"))
      }
      webView.webViewClient = makeClient(state, null)
      webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        webView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
      }
      webView.isClickable = false
      webView.isFocusable = false
      webView.isFocusableInTouchMode = false

      scraperContainer().addView(webView, hiddenLayoutParams())
      if (backgroundWorkActive) {
        if (surfaceContainer != null) {
          webView.resumeTimers()
          webView.onResume()
        }
        syncBackgroundWorkWindowVisibility(webView, backgroundWorkActive = true)
      }
      return webView
    } catch (error: Throwable) {
      AndroidSiteBrowserOwner.unregisterView(webView)
      webView.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
      (webView.parent as? ViewGroup)?.removeView(webView)
      webView.destroy()
      throw error
    }
  }

  private fun scraperContainer(): ViewGroup {
    surfaceContainer?.let { return it }
    val activity = mainWebView.context as? Activity
    return activity?.findViewById(android.R.id.content)
      ?: (mainWebView.parent as? ViewGroup)
      ?: throw IllegalStateException("Android scraper container is unavailable")
  }

  private fun hiddenLayoutParams(): FrameLayout.LayoutParams {
    return FrameLayout.LayoutParams(1, 1).apply {
      leftMargin = -10000
      topMargin = -10000
    }
  }

  private fun backgroundLayoutParams(): FrameLayout.LayoutParams {
    val metrics = mainWebView.resources.displayMetrics
    val size = androidBackgroundScraperSurfaceSize(
      mainWidth = mainWebView.width,
      mainHeight = mainWebView.height,
      displayWidth = metrics.widthPixels,
      displayHeight = metrics.heightPixels,
    )
    return FrameLayout.LayoutParams(size.width, size.height).apply {
      leftMargin = -10000
      topMargin = -10000
    }
  }

  private fun visibleLayoutParams(): FrameLayout.LayoutParams {
    if (surfaceContainer != null) {
      val metrics = mainWebView.resources.displayMetrics
      return FrameLayout.LayoutParams(
        surfaceContainer.width.takeIf { it > 1 } ?: metrics.widthPixels,
        surfaceContainer.height.takeIf { it > 1 } ?: metrics.heightPixels,
      )
    }
    val nativeBounds = nativeBounds()
    return FrameLayout.LayoutParams(nativeBounds.width, nativeBounds.height).apply {
      leftMargin = nativeBounds.x
      topMargin = nativeBounds.y
    }
  }

  private fun nativeBounds(): NativeBounds {
    val container = scraperContainer()
    val mainLocation = IntArray(2)
    val containerLocation = IntArray(2)
    mainWebView.getLocationInWindow(mainLocation)
    container.getLocationInWindow(containerLocation)

    val contentWidth =
      (mainWebView.width - mainWebView.paddingLeft - mainWebView.paddingRight).coerceAtLeast(1)
    val contentHeight =
      (mainWebView.height - mainWebView.paddingTop - mainWebView.paddingBottom).coerceAtLeast(1)
    val scaleX = contentWidth / bounds.viewportWidth
    val scaleY = contentHeight / bounds.viewportHeight
    val contentLeft = mainLocation[0] - containerLocation[0] + mainWebView.paddingLeft
    val contentTop = mainLocation[1] - containerLocation[1] + mainWebView.paddingTop

    return NativeBounds(
      x = contentLeft + (bounds.x * scaleX).roundToInt(),
      y = contentTop + (bounds.y * scaleY).roundToInt(),
      width = (bounds.width * scaleX).roundToInt().coerceAtLeast(1),
      height = (bounds.height * scaleY).roundToInt().coerceAtLeast(1),
    )
  }

  private fun showScraper() {
    val state = queueState(IMMEDIATE_EXECUTOR)
    logState(state, "showScraper before")
    val webView = scraper(state)
    val container = scraperContainer()
    browserVisible = true
    webView.settings.setSupportZoom(true)
    webView.settings.builtInZoomControls = true
    webView.layoutParams = visibleLayoutParams()
    webView.alpha = 1f
    webView.translationX = 0f
    webView.translationY = 0f
    webView.translationZ = 10_000f
    webView.elevation = 10_000f
    webView.visibility = View.VISIBLE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_AUTO
    }
    webView.isClickable = true
    webView.isFocusable = true
    webView.isFocusableInTouchMode = true
    container.bringChildToFront(webView)
    webView.bringToFront()
    webView.requestLayout()
    webView.invalidate()
    logState(state, "showScraper after")
  }

  private fun hideScraper(emitHiddenEvent: Boolean = true) {
    val state = queueState(IMMEDIATE_EXECUTOR)
    logState(state, "hideScraper before")
    cancelQueuedWhere(state, "scraper: site browser closed") { it.browserAction }
    when (foregroundBlankTiming(state.activeAction?.browserAction)) {
      ForegroundBlankTiming.BEFORE_NEXT_ACTION -> {
        if (state.authenticationReturnQueue == null) state.blankBeforeNextAction = true
        if (state.activeAction?.browserAction == true) {
          cancelActive(state, "scraper: site browser closed")
        }
      }
      ForegroundBlankTiming.AFTER_ACTIVE_ACTION -> {
        if (state.authenticationReturnQueue == null) state.blankBeforeNextAction = true
      }
    }
    hideScraperSurface(state)
    if (state.webView != null) AndroidSiteBrowserOwner.flushCookiesAsync()
    if (emitHiddenEvent) emitSiteBrowserHidden()
    logState(state, "hideScraper after")
    runNextAfterPendingBlank(state)
  }

  private fun hideScraperSurface(state: AndroidScraperState) {
    val webView = state.webView
    browserVisible = false
    if (webView == null) return
    webView.settings.setSupportZoom(false)
    webView.settings.builtInZoomControls = false
    webView.settings.useWideViewPort = false
    webView.layoutParams = hiddenLayoutParams()
    webView.alpha = 0f
    webView.translationX = -10000f
    webView.translationY = -10000f
    webView.translationZ = 0f
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    }
    webView.isClickable = false
    webView.isFocusable = false
    webView.isFocusableInTouchMode = false
    webView.requestLayout()
  }

  private fun clearBackgroundScraperLayoutWait(state: AndroidScraperState) {
    val listener = state.pendingSurfaceLayoutListener ?: return
    state.pendingSurfaceLayoutListener = null
    state.webView?.removeOnLayoutChangeListener(listener)
  }

  private fun layoutHiddenScraperSurface(webView: WebView) {
    if (!androidScraperNeedsExplicitLayout(
        detachedContainer = surfaceContainer != null && !surfaceContainer.isAttachedToWindow,
        windowVisible = scraperContainer().windowVisibility == View.VISIBLE,
      )) return
    // Hidden activity windows do not run layout passes, so waiting for a size
    // change would time out before navigation can reach the source or VPN.
    val layoutParams = webView.layoutParams as FrameLayout.LayoutParams
    webView.measure(
      View.MeasureSpec.makeMeasureSpec(layoutParams.width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(layoutParams.height, View.MeasureSpec.EXACTLY),
    )
    webView.layout(
      layoutParams.leftMargin,
      layoutParams.topMargin,
      layoutParams.leftMargin + layoutParams.width,
      layoutParams.topMargin + layoutParams.height,
    )
  }

  private fun showBackgroundScraperSurface(
    state: AndroidScraperState,
    webView: WebView,
    onReady: () -> Unit,
    layoutParams: FrameLayout.LayoutParams = backgroundLayoutParams(),
  ) {
    clearBackgroundScraperLayoutWait(state)
    webView.layoutParams = layoutParams
    webView.alpha = 1f
    webView.translationX = 0f
    webView.translationY = 0f
    webView.translationZ = 0f
    webView.elevation = 0f
    webView.visibility = View.VISIBLE
    webView.isClickable = false
    webView.isFocusable = false
    webView.isFocusableInTouchMode = false
    webView.requestLayout()
    webView.invalidate()
    layoutHiddenScraperSurface(webView)
    fun hasTargetSize(width: Int, height: Int): Boolean =
      androidBackgroundScraperSurfaceIsReady(width, height) &&
        width == layoutParams.width && height == layoutParams.height

    if (hasTargetSize(webView.width, webView.height)) {
      onReady()
      return
    }
    val listener = object : View.OnLayoutChangeListener {
      override fun onLayoutChange(
        view: View,
        left: Int,
        top: Int,
        right: Int,
        bottom: Int,
        oldLeft: Int,
        oldTop: Int,
        oldRight: Int,
        oldBottom: Int,
      ) {
        if (!hasTargetSize(right - left, bottom - top)) return
        view.removeOnLayoutChangeListener(this)
        if (state.pendingSurfaceLayoutListener === this) {
          state.pendingSurfaceLayoutListener = null
        }
        onReady()
      }
    }
    state.pendingSurfaceLayoutListener = listener
    webView.addOnLayoutChangeListener(listener)
  }

  private fun collapseBackgroundScraperSurface(webView: WebView) {
    webView.layoutParams = hiddenLayoutParams()
    webView.alpha = 0f
    webView.translationX = -10000f
    webView.translationY = -10000f
    webView.requestLayout()
  }

  private fun loadBlankThenRunNext(state: AndroidScraperState) {
    requireMainThread()
    if (state.busy || !state.blankBeforeNextAction || state.blankNavigationInProgress) return
    if (state.concurrentFetches.isNotEmpty()) return
    val webView = state.webView
    if (webView == null) {
      state.blankBeforeNextAction = false
      runNext(state)
      return
    }

    state.blankNavigationInProgress = true
    val parkingUrl = scraperParkingUrl(state.currentUrl)
    val expectedUrl = parkingUrl ?: BLANK_PAGE_URL
    webView.stopLoading()
    webView.webViewClient = makeClient(state) { finishedUrl ->
      if (!shouldCompleteBlankNavigation(
          blankNavigationInProgress = state.blankNavigationInProgress,
          isCurrentWebView = state.webView === webView,
          finishedUrl = finishedUrl,
          timeoutElapsed = false,
          expectedUrl = expectedUrl,
        )) {
        return@makeClient
      }
      finishBlankNavigation(state, webView, recreateWebView = false)
    }
    clearTimeout(state)
    val timeout = Runnable {
      if (!shouldCompleteBlankNavigation(
          blankNavigationInProgress = state.blankNavigationInProgress,
          isCurrentWebView = state.webView === webView,
          finishedUrl = null,
          timeoutElapsed = true,
        )) {
        return@Runnable
      }
      Log.w(
        TAG,
        singleLineLogMessage(
          "[${state.key}] blank navigation timed out (${rendererStatusForLog(webView)} " +
            "webViewUrl=${urlForLog(webView.url)}); recreating scraper WebView",
        ),
      )
      finishBlankNavigation(state, webView, recreateWebView = true)
    }
    state.activeTimeout = timeout
    mainHandler.postDelayed(timeout, BLANK_NAVIGATION_TIMEOUT_MS)
    if (parkingUrl != null) {
      logState(state, "park idle webview", parkingUrl)
      webView.loadDataWithBaseURL(parkingUrl, PARKED_PAGE_HTML, "text/html", "utf-8", parkingUrl)
    } else {
      webView.loadUrl(BLANK_PAGE_URL)
    }
  }

  private fun finishBlankNavigation(
    state: AndroidScraperState,
    webView: WebView,
    recreateWebView: Boolean,
  ) {
    clearTimeout(state)
    webView.webViewClient = makeClient(state, null)
    if (recreateWebView) {
      destroyScraperWebView(state, webView, "blank navigation timeout")
    }
    state.blankNavigationInProgress = false
    state.blankBeforeNextAction = false
    runNext(state)
  }

  private fun emitSiteBrowserHidden() {
    onBrowserHidden?.let { it(); return }
    mainWebView.evaluateJavascript(
      "window.dispatchEvent(new CustomEvent('norea-site-browser-hidden'));",
      null,
    )
  }

  private fun makeClient(
    state: AndroidScraperState,
    onStarted: ((String) -> Unit)? = null,
    onHttpErrorDocument: ((Int, String) -> Unit)? = null,
    onFinished: ((String) -> Unit)? = null,
  ): WebViewClient = object : WebViewClient() {
    private var mainFrameFailed = false
    private var pendingHttpErrorStartUrl: String? = null

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
      AndroidSiteBrowserOwner.interceptedResponse(browserOwnerId)

    private fun failNavigation(message: String, newHttpResponse: Boolean = false) {
      if (mainFrameFailed && !newHttpResponse) return
      mainFrameFailed = true
      state.contextReady = false
      state.pendingDocumentReady = null
      val id = state.activeFetchId ?: state.activeExtractId
        ?: state.activeAction?.takeIf { it.browserAction }?.id
      if (id != null) finishError(state, id, message)
    }

    override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
      if (state.webView !== view) return
      // Chromium can report the HTTP response before page-start at commit.
      // Consume that response's marker once; a later same-URL reload is a new
      // navigation and must be able to succeed.
      mainFrameFailed = pendingHttpErrorStartUrl == url.substringBefore("#")
      pendingHttpErrorStartUrl = null
      state.contextReady = false
      state.currentUrl = url
      logState(state, "pageStarted url=$url", url)
      if (!state.documentStartScriptEnabled) view.evaluateJavascript(scripts.init(scriptAppUrl), null)
      onStarted?.invoke(url)
    }

    override fun onPageFinished(view: WebView, url: String) {
      if (state.webView !== view) return
      if (mainFrameFailed) {
        // Also support the start -> HTTP error -> finish callback order.
        if (pendingHttpErrorStartUrl == url.substringBefore("#")) pendingHttpErrorStartUrl = null
        return
      }
      state.currentUrl = url
      state.contextReady = isHttpUrl(url)
      AndroidSiteBrowserOwner.flushCookiesAsync()
      recordVpnNavigationResponse(view, url)
      logState(state, "pageFinished url=$url", url)
      onFinished?.invoke(url)
    }

    override fun onReceivedHttpError(
      view: WebView,
      request: WebResourceRequest,
      errorResponse: WebResourceResponse,
    ) {
      if (
        state.webView !== view || !request.isForMainFrame ||
        errorResponse.statusCode < 400
      ) return
      if (
        WebViewFeature.isFeatureSupported(WebViewFeature.GET_WEB_VIEW_CLIENT) &&
        WebViewCompat.getWebViewClient(view) !== this
      ) return
      val url = request.url.toString()
      val status = errorResponse.statusCode
      // Do not discard a new page's HTTP error merely because the previous
      // displayed document failed: this response may precede its page-start.
      pendingHttpErrorStartUrl = url.substringBefore("#")
      // This attempt failed. A later in-page navigation must not mark its
      // original target VPN-fresh when the new document finishes loading.
      vpnFreshNavigations.remove(view)
      state.pendingChallengeUrl = url.takeIf(::isHttpUrl)
      Log.w(
        TAG,
        singleLineLogMessage(
          "[${state.key}] main document HTTP $status sourceId=${state.sourceId ?: "<none>"} " +
            "host=${request.url.host ?: "<none>"} url=${urlForLog(url)} " +
            "browserAction=${state.activeAction?.browserAction == true}",
        ),
      )
      if (onHttpErrorDocument != null && state.activeAction?.browserAction == true) {
        // An explicit browser open may display a verification/error response.
        // Keep this client failed so a late onPageFinished cannot turn that
        // response into a usable scraper context or mark it VPN-fresh.
        mainFrameFailed = true
        state.contextReady = false
        state.pendingDocumentReady = null
        onHttpErrorDocument(status, url)
      } else {
        // A new response must settle its acquisition even when the preceding
        // document failed and this response arrives before its own page-start.
        failNavigation("scraper: HTTP $status at $url", newHttpResponse = true)
      }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
      if (state.webView !== view || !request.isForMainFrame) return
      failNavigation("scraper: navigation failed (${error.errorCode}): ${error.description} at ${request.url}")
    }

    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
      handler.cancel()
      if (state.webView !== view) return
      if (error.url == view.url || error.url == state.currentUrl) {
        failNavigation("scraper: TLS certificate error ${error.primaryError} at ${error.url}")
      }
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      Log.w(
        TAG,
        singleLineLogMessage(
          "[${state.key}] scraper WebView renderer gone didCrash=${detail.didCrash()} " +
            "priority=${detail.rendererPriorityAtExit()} currentView=${state.webView === view}",
        ),
      )
      if (state.webView !== view) return true
      val reason = "scraper: browser renderer stopped (didCrash=${detail.didCrash()})"
      if (state.blankNavigationInProgress) {
        finishBlankNavigation(state, view, recreateWebView = true)
      } else {
        destroyScraperWebView(state, view, "renderer gone")
        val id = state.activeFetchId ?: state.activeExtractId ?: state.activeAction?.id
        if (id != null) {
          mainFrameFailed = true
          state.contextReady = false
          state.pendingDocumentReady = null
          finishError(state, id, reason)
        }
      }
      return true
    }
  }

  private fun runAfterVpnSessionCleanup(
    state: AndroidScraperState,
    payload: JSONObject,
    run: (AndroidScraperState, JSONObject) -> Unit,
  ) {
    val id = payload.getString("id")
    AndroidSiteBrowserOwner.requireCommand(browserOwnerId)
    val sourceId = checkNotNull(state.sourceId)
    val webView = scraper(state)
    val urls = listOf(payload.getString("url"), payload.optString("contextUrl"))
      .filter(::isHttpUrl).distinctBy(::androidVpnWorkerAppOrigin)

    fun prepare(index: Int) {
      if (closed || state.activeAction?.id != id || state.webView !== webView) return
      if (index == urls.size) {
        runCatching { run(state, payload) }.onFailure {
          finishError(state, id, "scraper: ${it.message ?: it.toString()}")
        }
        return
      }
      val url = urls[index]
      vpnSession.prepare(
        sourceId,
        url,
        cleanup = { done -> done(Result.success(Unit)) },
        ready = { result ->
          if (!closed && state.activeAction?.id == id && state.webView === webView) {
            result.fold(
              onSuccess = { prepare(index + 1) },
              onFailure = { finishError(state, id, "scraper: ${it.message ?: it.toString()}") },
            )
          }
        },
      )
    }
    prepare(0)
  }

  private fun runFetchScript(state: AndroidScraperState, webView: WebView, id: String, nonce: String, request: JSONObject) {
    val sourceId = checkNotNull(state.sourceId)
    val url = request.getString("url")
    val fresh = vpnSession.needsFreshResponse(sourceId, url)
    if (fresh) vpnFreshFetches[id] = sourceId to url
    webView.evaluateJavascript(scripts.fetch(id, nonce, request, fresh), null)
  }

  private fun loadScraperUrl(state: AndroidScraperState, webView: WebView, url: String) {
    val sourceId = checkNotNull(state.sourceId)
    val bypassCache = isHttpUrl(url) && vpnSession.needsFreshResponse(sourceId, url)
    if (bypassCache) {
      vpnFreshNavigations[webView] = sourceId to url
    }
    val headers = siteNavigationHeaders(url, bypassCache = bypassCache)
    if (headers.isNotEmpty()) {
      webView.loadUrl(url, headers)
    } else {
      webView.loadUrl(url)
    }
  }

  private fun recordVpnFetchResponse(id: String, result: JSONObject) {
    val (sourceId, url) = vpnFreshFetches.remove(id) ?: return
    vpnSession.recordFreshResponse(sourceId, url)
    result.optString("finalUrl").takeIf(::isHttpUrl)?.let { vpnSession.recordFreshResponse(sourceId, it) }
  }

  private fun recordVpnNavigationResponse(webView: WebView, url: String) {
    if (!isHttpUrl(url) || webView.url != url) return
    val (sourceId, requestedUrl) = vpnFreshNavigations.remove(webView) ?: return
    vpnSession.recordFreshResponse(sourceId, requestedUrl)
    vpnSession.recordFreshResponse(sourceId, url)
  }

  private fun runClearCookies(state: AndroidScraperState, payload: JSONObject) {
    val id = payload.getString("id")
    val url = payload.getString("url")
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.GET_COOKIE_INFO)) {
      finishError(
        state,
        id,
        "scraper: per-site cookie clearing requires an updated Android System WebView",
      )
      return
    }

    scraper(state)
    val cookieManager = profileCookieManager()
    val expiredHeaders = runCatching {
      CookieManagerCompat.getCookieInfo(cookieManager, url)
        .mapNotNull(::androidScraperCookieExpiration)
    }.getOrElse { error ->
      finishError(state, id, "scraper: read cookies: ${error.message ?: error.toString()}")
      return
    }
    if (expiredHeaders.isEmpty()) {
      finishSuccess(state, id, 0)
      return
    }

    setTimeout(state, id, 10_000L, "scraper: cookie clearing timed out")
    var remaining = expiredHeaders.size
    var deleted = 0
    var rejected = false
    expiredHeaders.forEach { header ->
      cookieManager.setCookie(url, header) { accepted ->
        if (closed || state.activeAction?.id != id) return@setCookie
        if (accepted) {
          deleted += 1
        } else {
          rejected = true
        }
        remaining -= 1
        if (remaining == 0) {
          val deletedCount = deleted
          val anyRejected = rejected
          AndroidSiteBrowserOwner.flushCookiesAsync {
            mainHandler.post {
              if (closed || state.activeAction?.id != id) return@post
              if (anyRejected) {
                finishError(state, id, "scraper: one or more cookies could not be deleted")
              } else {
                finishSuccess(state, id, deletedCount)
              }
            }
          }
        }
      }
    }
  }

  private fun runFetch(state: AndroidScraperState, payload: JSONObject) {
    val id = payload.getString("id")
    val url = payload.getString("url")
    val contextUrl = payload.optString("contextUrl").takeIf { it.isNotBlank() }
    val fetchContextUrl = fetchContextUrl(url, contextUrl)
    // A context derived from the request origin (cross-origin media such as a
    // cover CDN) only needs a same-origin document, not the origin's root page.
    val syntheticContext = fetchContextUrl != null && fetchContextUrl != contextUrl
    val init = payload.optJSONObject("init") ?: JSONObject()
    val timeoutMs = payload.optLong("timeoutMs", 60_000L).coerceAtLeast(1L)
    val webView = scraper(state)
    val resultNonce = bridgeSession.newNonce()
    state.activeFetchId = id
    state.activeResultNonce = resultNonce
    logState(
      state,
      "runFetch start id=$id url=$url contextUrl=$contextUrl fetchContextUrl=$fetchContextUrl timeoutMs=$timeoutMs init=${fetchInitForLog(init)}",
      url,
    )

    prepareContext(state, webView, id, fetchContextUrl, url, syntheticContext) { preparedFetchUrl ->
      if (state.activeFetchId != id) return@prepareContext
      val fetchUrl = fetchUrlAfterPreparedContext(url, preparedFetchUrl, init)
      logState(
        state,
        "runFetch prepared id=$id url=$url fetchContextUrl=$fetchContextUrl preparedFetchUrl=$preparedFetchUrl fetchUrl=$fetchUrl",
        fetchUrl,
      )
      setTimeout(
        state,
        id,
        timeoutMs,
        "scraper: browser fetch to $url timed out after ${timeoutMs}ms",
      )
      val request = JSONObject()
        .put("url", fetchUrl)
        .put("init", init)
      runFetchScript(state, webView, id, resultNonce, request)
      state.fetchInFlight = true
      startConcurrentFetches(state)
    }
  }

  private fun runExtract(state: AndroidScraperState, payload: JSONObject) {
    val id = payload.getString("id")
    val url = payload.getString("url")
    val beforeScript = payload.optString("beforeScript").takeIf { it.isNotEmpty() }
    val navigationScript = payload.optString("chapterNavigationScript")
    val timeoutMs = payload.optLong("timeoutMs", 30_000L)
    val resultNonce = beforeScript?.let { bridgeSession.newNonce() }
    val webView = scraper(state)
    // Request-provided JavaScript is admitted only through the embedder's
    // document-start API. URL fragments, window.name and page-side eval are not
    // execution channels.
    val useDocumentStartScript = beforeScript != null
    val targetUrl = url

    state.activeExtractId = id
    state.retainExtractDocument = navigationScript.isNotBlank()
    state.activeResultNonce = resultNonce
    logState(
      state,
      "runExtract start id=$id url=$url timeoutMs=$timeoutMs beforeScriptLength=${beforeScript?.length ?: 0} " +
        "documentStartScript=$useDocumentStartScript",
      url,
    )
    if (beforeScript != null && (!isHttpUrl(url) || !state.documentStartScriptEnabled)) {
      finishError(
        state,
        id,
        "webview_extract: beforeScript requires an up-to-date Android System WebView with document-start script support",
      )
      return
    }
    setTimeout(state, id, timeoutMs, "webview_extract: timeout after ${timeoutMs}ms", url)
    clearExtractScript(state)
    if (beforeScript != null) {
      val targetOrigin = checkNotNull(originUrl(Uri.parse(url)))
      state.activeExtractScript = WebViewCompat.addDocumentStartJavaScript(
        webView,
        scripts.extractStart(id, resultNonce.orEmpty(), beforeScript, scriptAppUrl, url),
        setOf(targetOrigin),
      )
    }
    val loadTarget = {
      if (state.activeExtractId == id && state.activeAction?.id == id) {
        runCatching {
          val reuseDocument = useDocumentStartScript && navigationScript.isNotBlank() &&
            state.contextReady && sameOrigin(state.currentUrl, url) &&
            !vpnSession.needsFreshResponse(checkNotNull(state.sourceId), url)
          logState(
            state,
            "runExtract navigate id=$id reuseDocument=$reuseDocument surface=${webView.width}x${webView.height}",
            targetUrl,
          )
          if (reuseDocument) {
            val prepareCapture = scripts.extractStart(
              id, resultNonce.orEmpty(), beforeScript.orEmpty(), scriptAppUrl, url,
            )
            webView.evaluateJavascript("($navigationScript)(function () { $prepareCapture })") { followed ->
              if (state.activeExtractId == id && followed == "true") logState(state, "followed chapter link id=$id", targetUrl)
              if (state.activeExtractId == id && followed != "true") loadScraperUrl(state, webView, targetUrl)
            }
          } else {
            loadScraperUrl(state, webView, targetUrl)
          }
        }
          .onFailure { error ->
            finishError(
              state,
              id,
              "webview_extract: navigation failed: ${error.message ?: error.toString()}",
            )
          }
      }
    }
    if (isForegroundBrowser(webView)) {
      loadTarget()
    } else {
      showBackgroundScraperSurface(state, webView, loadTarget)
    }
  }

  private fun runNavigate(state: AndroidScraperState, payload: JSONObject) {
    val id = payload.getString("id")
    val url = payload.getString("url")
    val timeoutMs = payload.optLong("timeoutMs", 30_000L).coerceAtLeast(1L)
    val webView = scraper(state)
    logState(
      state,
      "runNavigate start id=$id url=$url timeoutMs=$timeoutMs",
      url,
    )
    // The first handoff keeps the challenge's tab-local session. An explicit
    // address submission or retry must perform the requested navigation.
    val forceNavigation = payload.optBoolean("forceNavigation", false)
    if (!forceNavigation && state.pendingChallengeUrl != null && webView.url == url) {
      browserVisible = true
      showScraper()
      finishSuccess(state, id, true)
      return
    }
    state.pendingChallengeUrl = null
    hideScraperSurface(state)
    webView.stopLoading()
    webView.settings.apply {
      setSupportZoom(true)
      builtInZoomControls = true
      useWideViewPort = true
    }
    webView.setInitialScale(0)
    var navigationStarted = false
    // Reveal the site browser as soon as DOMContentLoaded fires instead of
    // keeping a loading cover up while third-party ads or heavy images finish.
    // onPageFinished remains the fallback for non-HTML or script-blocked pages.
    fun completeNavigation(documentUrl: String, event: SiteBrowserNavigationEvent) {
      if (state.activeAction?.id != id || state.webView !== webView) return
      if (!shouldCompleteSiteBrowserNavigation(
          navigationStarted = navigationStarted,
          documentUrl = documentUrl,
          httpDocument = isHttpUrl(documentUrl),
          event = event,
        )) {
        return
      }
      state.currentUrl = documentUrl
      state.contextReady = true
      state.pendingDocumentReady = null
      AndroidSiteBrowserOwner.flushCookiesAsync()
      recordVpnNavigationResponse(webView, documentUrl)
      webView.clearHistory()
      webView.webViewClient = makeClient(state, null)
      browserVisible = true
      logState(state, "runNavigate ready id=$id event=$event url=$documentUrl", documentUrl)
      finishSuccess(state, id, true)
    }
    state.pendingDocumentReady = { documentUrl ->
      completeNavigation(documentUrl, SiteBrowserNavigationEvent.DOCUMENT_READY)
    }
    webView.webViewClient = makeClient(
      state,
      onStarted = { navigationStarted = true },
      onHttpErrorDocument = { _, _ ->
        if (state.activeAction?.id == id) {
          // Show the response already being loaded; do not retry or replace
          // its client, tab session, cookies, or HTTP failure state.
          showScraper()
          finishSuccess(state, id, true)
        }
      },
      onFinished = { finishedUrl ->
        completeNavigation(finishedUrl, SiteBrowserNavigationEvent.PAGE_FINISHED)
      },
    )
    setTimeout(
      state,
      id,
      timeoutMs,
      "scraper: browser navigation to $url timed out after ${timeoutMs}ms",
    )
    // Load offscreen at the visible viewport size so the first page does not
    // inherit a zoom level calculated for the collapsed 1x1 scraper surface.
    showBackgroundScraperSurface(
      state,
      webView,
      onReady = {
        if (state.activeAction?.id == id) loadScraperUrl(state, webView, url)
      },
      layoutParams = visibleLayoutParams().apply {
        leftMargin = -10000
        topMargin = -10000
      },
    )
  }

  private fun prepareContext(
    state: AndroidScraperState,
    webView: WebView,
    id: String,
    contextUrl: String?,
    fallbackContextUrl: String?,
    syntheticContext: Boolean,
    ready: (String?) -> Unit,
  ) {
    if (contextUrl == null || (state.contextReady && sameOrigin(state.currentUrl, contextUrl))) {
      logState(
        state,
        "prepareContext skipped id=$id contextUrl=$contextUrl sameOrigin=${contextUrl != null}",
        contextUrl,
      )
      ready(null)
      return
    }
    logState(
      state,
      "prepareContext navigate id=$id contextUrl=$contextUrl synthetic=$syntheticContext",
      contextUrl,
    )

    // loadDataWithBaseURL can omit onPageStarted; identify its document so old callbacks stay rejected.
    val syntheticDocumentUrl = if (syntheticContext) {
      "${contextUrl.trimEnd('/')}/#norea-context-${bridgeSession.newNonce()}"
    } else null
    val navigation = AndroidScraperContextNavigation(contextUrl, fallbackContextUrl, syntheticDocumentUrl)
    val timeout = Runnable {
      if (navigation.finished) return@Runnable
      navigation.cancel()
      state.pendingDocumentReady = null
      webView.stopLoading()
      webView.webViewClient = makeClient(state, null)
      Log.w(
        TAG,
        singleLineLogMessage(
          "[${state.key}] prepareContext timeout id=$id synthetic=$syntheticContext " +
            "${rendererStatusForLog(webView)} contextUrl=${urlForLog(contextUrl)} " +
            "webViewUrl=${urlForLog(webView.url)}",
        ),
      )
      finishError(state, id, "scraper: timed out preparing fetch context $contextUrl")
    }
    state.activeTimeout = timeout
    mainHandler.postDelayed(timeout, 15_000L)
    // DOMContentLoaded prepares the browser session without waiting for ads or images.
    // onPageFinished is a fallback, but belongs to the navigation that emitted it.
    fun onContextDocument(documentUrl: String, event: String) {
      if (state.activeFetchId != id || state.webView !== webView) return
      when (val action = navigation.onDocumentReady(
        documentUrl,
        sameOriginAsContext = sameOrigin(documentUrl, contextUrl),
        httpDocument = isHttpUrl(documentUrl),
      )) {
        AndroidScraperContextAction.Wait -> Unit
        is AndroidScraperContextAction.Navigate -> {
          logState(
            state,
            "prepareContext fallback id=$id contextUrl=$contextUrl finishedUrl=$documentUrl fallbackUrl=${action.url} event=$event",
            action.url,
          )
          loadScraperUrl(state, webView, action.url)
        }
        is AndroidScraperContextAction.Ready -> {
          // A synthetic document can become ready without a page-start event, and the
          // concurrent fetches released below are matched against this document.
          state.currentUrl = action.documentUrl
          state.contextReady = true
          state.pendingDocumentReady = null
          clearTimeout(state)
          webView.webViewClient = makeClient(state, null)
          logState(
            state,
            "prepareContext ready id=$id contextUrl=$contextUrl finishedUrl=$documentUrl event=$event",
            documentUrl,
          )
          ready(action.fetchUrl)
        }
      }
    }
    state.pendingDocumentReady = { documentUrl -> onContextDocument(documentUrl, "documentReady") }
    webView.webViewClient = makeClient(
      state,
      onFinished = { finishedUrl -> onContextDocument(finishedUrl, "pageFinished") },
      onStarted = { navigation.onStarted() },
    )
    if (syntheticDocumentUrl != null) {
      webView.loadDataWithBaseURL(syntheticDocumentUrl, PARKED_PAGE_HTML, "text/html", "utf-8", syntheticDocumentUrl)
    } else {
      loadScraperUrl(state, webView, contextUrl)
    }
  }

  private fun fetchUrlAfterPreparedContext(
    url: String,
    preparedFetchUrl: String?,
    init: JSONObject,
  ): String {
    if (preparedFetchUrl == null || !isSafeFetchMethod(init) || !isHttpUrl(preparedFetchUrl)) {
      return url
    }
    return preparedFetchUrl
  }

  private fun isSafeFetchMethod(init: JSONObject): Boolean {
    val method = init.optString("method", "GET").ifBlank { "GET" }
    return method.equals("GET", ignoreCase = true) ||
      method.equals("HEAD", ignoreCase = true)
  }

  private fun setTimeout(
    state: AndroidScraperState,
    id: String,
    timeoutMs: Long,
    message: String,
    extractUrl: String? = null,
  ) {
    clearTimeout(state)
    val timeout = Runnable {
      // The extraction script runs only on the requested origin, so a site that moved to
      // another address can only time out; name both addresses so the source can be updated.
      val movedTo = extractUrl?.let { target ->
        state.currentUrl?.takeIf { isHttpUrl(it) && !sameOrigin(it, target) }?.let { originUrl(Uri.parse(it)) }
      }
      val timeoutMessage = if (movedTo != null) {
        "$message; the page moved to $movedTo, outside the source site ${originUrl(Uri.parse(extractUrl))}"
      } else {
        message
      }
      if (state.activeFetchId == id) abortActiveFetch(state, id)
      if (state.activeExtractId == id) {
        state.webView?.let { webView ->
          if (isForegroundBrowser(webView)) {
            webView.stopLoading()
          } else {
            destroyScraperWebView(state, webView, "extraction timeout")
          }
        }
      }
      if (
        state.activeAction?.id == id &&
        state.activeAction?.browserAction == true
      ) {
        state.webView?.webViewClient = makeClient(state, null)
        state.webView?.stopLoading()
        hideScraperSurface(state)
      }
      finishError(state, id, timeoutMessage)
    }
    state.activeTimeout = timeout
    mainHandler.postDelayed(timeout, timeoutMs)
  }

  private fun clearTimeout(state: AndroidScraperState) {
    state.activeTimeout?.let { mainHandler.removeCallbacks(it) }
    state.activeTimeout = null
  }

  private fun finishSuccess(state: AndroidScraperState, id: String, result: Any) {
    finish(
      state,
      id,
      JSONObject()
        .put("ok", true)
        .put("result", result),
    )
  }

  private fun finishError(state: AndroidScraperState, id: String, message: String) {
    val safeMessage = redactUrlsForLog(message)
    logState(state, "finishError id=$id message=$safeMessage")
    finish(
      state,
      id,
      JSONObject()
        .put("ok", false)
        .put("error", safeMessage),
    )
  }

  private fun cancelQueuedWhere(
    state: AndroidScraperState,
    message: String,
    shouldCancel: (AndroidScraperQueuedAction) -> Boolean,
  ) {
    state.queue.removeWhere(shouldCancel).forEach { action ->
      sendError(action.id, message)
    }
  }

  private fun cancelById(id: String, message: String) {
    preparingCommands[id]?.let { it.cancellation = message; return }
    for (state in queues.values) {
      val cancelled = state.queue.removeWhere { it.id == id }
      if (cancelled.isNotEmpty()) {
        cancelled.forEach { action -> sendError(action.id, message) }
        return
      }
      if (state.concurrentFetches.containsKey(id)) {
        abortActiveFetch(state, id)
        finishConcurrentFetch(
          state,
          id,
          JSONObject()
            .put("ok", false)
            .put("error", redactUrlsForLog(message)),
        )
        return
      }
      if (
        state.activeFetchId == id ||
        state.activeExtractId == id ||
        state.activeAction?.id == id
      ) {
        cancelActive(state, message)
        return
      }
    }
  }

  private fun cancelActive(state: AndroidScraperState, message: String) {
    val browserAction = state.activeAction?.browserAction == true
    val fetchId = state.activeFetchId
    val id = fetchId ?: state.activeExtractId ?: state.activeAction?.id
    if (fetchId != null) abortActiveFetch(state, fetchId)
    state.webView?.webViewClient = makeClient(state, null)
    state.webView?.stopLoading()
    if (browserAction && state.authenticationReturnQueue == null) state.blankBeforeNextAction = true
    if (id == null) {
      clearTimeout(state)
      state.pendingDocumentReady = null
      state.activeResultNonce = null
      state.activeAction = null
      state.busy = false
      state.fetchInFlight = false
      runNextAfterPendingBlank(state)
      return
    }
    finishError(state, id, message)
  }

  private fun abortActiveFetch(state: AndroidScraperState, id: String) {
    val quotedId = JSONObject.quote(id)
    state.webView?.evaluateJavascript(
      "window.__noreaAndroidFetchControllers && window.__noreaAndroidFetchControllers[$quotedId] && window.__noreaAndroidFetchControllers[$quotedId].abort();",
      null,
    )
  }

  private fun sendError(id: String, message: String) {
    val safeMessage = redactUrlsForLog(message)
    Log.d(TAG, "sendError id=$id message=$safeMessage")
    sendResult(
      id,
      JSONObject()
        .put("ok", false)
        .put("error", safeMessage),
    )
  }

  private fun sendSuccess(id: String, result: Any) {
    sendResult(
      id,
      JSONObject()
        .put("ok", true)
        .put("result", result),
    )
  }

  private fun finish(state: AndroidScraperState, id: String, envelope: JSONObject) {
    vpnFreshFetches.remove(id)
    clearTimeout(state)
    clearBackgroundScraperLayoutWait(state)
    state.pendingDocumentReady = null
    logState(state, "finish id=$id envelope=${envelopeForLog(envelope)}")
    state.webView?.let { webView ->
      if (state.activeExtractId == id) {
        clearExtractScript(state)
        webView.evaluateJavascript(scripts.clearExtractBridge, null)
      }
      if (
        shouldCollapseAndroidScraperSurface(
          activeExtractId = state.activeExtractId,
          completedId = id,
          foreground = isForegroundBrowser(webView),
        )
      ) {
        collapseBackgroundScraperSurface(webView)
      }
    }
    state.activeFetchId = null
    state.activeExtractId = null
    state.activeResultNonce = null
    state.activeAction = null
    state.fetchInFlight = false
    state.retainExtractDocument = false
    sendResult(id, envelope)
    state.busy = false
    runNextAfterPendingBlank(state)
  }

  private fun sendResult(id: String, envelope: JSONObject) {
    output?.let { it(id, envelope.toString()); return }
    val script =
      "window.__noreaAndroidScraperResolve(${JSONObject.quote(id)}, ${JSONObject.quote(envelope.toString())});"
    mainWebView.evaluateJavascript(script, null)
  }

  private fun parseFetchResult(
    state: AndroidScraperState,
    id: String,
    nonce: String,
    payload: String,
  ) {
    if (closed) return
    runCatching {
      parserExecutor.execute {
        val parsed = runCatching {
          val result = JSONObject(payload)
          Pair(result, fetchResultForLog(result, payload.length))
        }
        mainHandler.post {
          if (closed) return@post
          parsed.fold(
            onSuccess = { (result, summary) ->
              onFetchResult(state, id, nonce, result, summary)
            },
            onFailure = { error ->
              failFetchResult(state, id, "scraper: invalid browser fetch result: ${error.message}")
            },
          )
        }
      }
    }.onFailure { error ->
      mainHandler.post {
        failFetchResult(state, id, "scraper: invalid browser fetch result: ${error.message}")
      }
    }
  }

  private fun failFetchResult(state: AndroidScraperState, id: String, message: String) {
    if (state.activeFetchId == id) {
      finishError(state, id, message)
    } else if (state.concurrentFetches.containsKey(id)) {
      finishConcurrentFetch(
        state,
        id,
        JSONObject()
          .put("ok", false)
          .put("error", redactUrlsForLog(message)),
      )
    }
  }

  private fun onFetchResult(
    state: AndroidScraperState,
    id: String,
    nonce: String,
    result: JSONObject,
    logSummary: String,
  ) {
    state.concurrentFetches[id]?.let { entry ->
      if (nonce != entry.nonce) {
        failFetchResult(state, id, "scraper: browser result authority mismatch")
        return
      }
      logState(state, "onFetchResult concurrent id=$id $logSummary")
      if (!result.optBoolean("success", false)) {
        failFetchResult(state, id, result.optString("error", "unknown browser fetch error"))
        return
      }
      recordVpnFetchResponse(id, result)
      result.remove("success")
      finishConcurrentFetch(
        state,
        id,
        JSONObject()
          .put("ok", true)
          .put("result", result),
      )
      return
    }
    if (state.activeFetchId != id) return
    if (!isExpectedResultNonce(state, id, nonce)) return
    if (state.webView != null) AndroidSiteBrowserOwner.flushCookiesAsync()
    logState(state, "onFetchResult id=$id $logSummary")
    if (!result.optBoolean("success", false)) {
      finishError(state, id, result.optString("error", "unknown browser fetch error"))
      return
    }
    recordVpnFetchResponse(id, result)
    result.remove("success")
    finishSuccess(state, id, result)
  }

  private fun clearExtractScript(state: AndroidScraperState) {
    state.activeExtractScript?.remove()
    state.activeExtractScript = null
  }

  private fun onDocumentReady(state: AndroidScraperState, url: String) {
    if (closed) return
    val listener = state.pendingDocumentReady ?: return
    listener(url)
  }

  private fun onExtractResult(state: AndroidScraperState, id: String?, nonce: String?, payload: String) {
    val activeId = state.activeExtractId ?: return
    if (id != null && id != activeId) return
    if (!isExpectedResultNonce(state, activeId, nonce.orEmpty())) return
    state.webView?.let { webView ->
      AndroidSiteBrowserOwner.flushCookiesAsync()
      webView.url?.let { recordVpnNavigationResponse(webView, it) }
    }
    logState(state, "onExtractResult id=$activeId payloadLength=${payload.length}")
    clearTimeout(state)
    val result = runCatching { JSONObject(payload) }.getOrNull()
    state.pendingChallengeUrl = if (result?.optString("code") == "manual-action-required") {
      result.optJSONObject("challenge")?.optString("url")?.takeIf(::isHttpUrl)
    } else null
    if (!state.retainExtractDocument && state.pendingChallengeUrl == null &&
      state.authenticationReturnQueue == null) state.blankBeforeNextAction = true
    finishSuccess(state, activeId, payload)
  }

  private fun isExpectedResultNonce(state: AndroidScraperState, id: String, nonce: String): Boolean {
    val expected = state.activeResultNonce ?: return true
    if (nonce == expected) return true
    finishError(state, id, "scraper: browser result authority mismatch")
    return false
  }

  private class ResultBridge(
    private val owner: AndroidScraperBridge,
    private val state: AndroidScraperState,
  ) {
    @JavascriptInterface
    fun postFetchResult(id: String, payload: String) {
      owner.parseFetchResult(state, id, "", payload)
    }

    @JavascriptInterface
    fun postFetchResultWithNonce(id: String, nonce: String, payload: String) {
      owner.parseFetchResult(state, id, nonce, payload)
    }

    @JavascriptInterface
    fun postDocumentReady(url: String) {
      owner.mainHandler.post { owner.onDocumentReady(state, url) }
    }

    @JavascriptInterface
    fun postExtractResult(payload: String) {
      owner.mainHandler.post { owner.onExtractResult(state, null, null, payload) }
    }

    @JavascriptInterface
    fun postExtractResultWithNonce(id: String, nonce: String, payload: String) {
      owner.mainHandler.post { owner.onExtractResult(state, id, nonce, payload) }
    }
  }

  companion object {
    private const val TAG = SCRAPER_LOG_TAG
    private const val BLANK_NAVIGATION_TIMEOUT_MS = 5_000L
    private const val FETCH_CONCURRENCY = 4
    private const val IMMEDIATE_EXECUTOR = "immediate"
    private const val LEGACY_CHAPTER_PAGE_CACHE_DIRECTORY = "scraper-chapter-pages"
    private const val MAX_SOURCE_ID_BYTES = 512
    private const val PARKED_PAGE_HTML = "<!doctype html><head><link rel='icon' href='data:,'></head><body></body>"
    private const val PRIORITY_INTERACTIVE = 0
    private const val PRIORITY_USER = 1
    private const val PRIORITY_NORMAL = 2
    private const val PRIORITY_DEFERRED = 3
    private const val PRIORITY_BACKGROUND = 4
  }
}
