package io.github.tinywind.norea

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.plugin.PluginManager
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private val bridgeSession = BridgeSession()
  private val taskNotificationBridge by lazy {
    AndroidTaskNotificationBridge(
      this,
      { activityResumed },
      ::requestNotificationPermissionIfNeeded,
      ::resumeTaskWebViewsForBackgroundWork,
      ::releaseTaskWebViewsFromBackgroundWork,
    )
  }
  private val onBackgroundExecutionSuspended: () -> Unit = {
    mainWebView?.evaluateJavascript(
      "window.dispatchEvent(new Event('norea-background-execution-suspended'));",
      null,
    )
    taskNotificationBridge.suspendExecution()
  }
  private val onTaskNotificationAction: () -> Unit = {
    mainWebView?.post {
      mainWebView?.evaluateJavascript(
        "window.dispatchEvent(new Event('norea-task-notification-action'));",
        null,
      )
    }
  }
  private val windowVisibilityProbe by lazy {
    WindowVisibilityProbe(this, ::resumeTaskWebViewsForBackgroundWork)
  }
  private val mainHandler = Handler(Looper.getMainLooper())
  private val renderProcessRecovery = MainWebViewRenderRecoveryPolicy()
  private var pendingRecoveryRunnable: Runnable? = null
  private var androidScraperBridge: AndroidScraperBridge? = null
  private var androidVpnDownloadWorkers: AndroidVpnDownloadWorkers? = null
  private var scraperBackPressedCallback: OnBackPressedCallback? = null
  private var mainWebView: WebView? = null
  @Volatile
  private var activityResumed = false
  private var notificationPermissionRequested = false
  private var mainBackEvaluationGeneration = 0L
  private var mainBackEvaluationPending = false
  private var mainBackReplayPending = false
  @Volatile
  private var safeAreaInsetsJson = insetsJson(Insets.NONE)

  override fun onCreate(savedInstanceState: Bundle?) {
    AndroidAppLoggingBridge.register()
    AndroidNativeIo.attachActivity(this)
    RustlsPlatformVerifierBridge.init(applicationContext)
    AndroidNetworkState.start(applicationContext)
    AndroidPowerState.start(applicationContext)
    AndroidVpnUrlTestBridge.start(applicationContext)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    if (intent.action == Intent.ACTION_VIEW || intent.action == "org.chromium.arc.intent.action.VIEW") {
      PluginManager.onNewIntent(intent)
    }
    TaskBackgroundExecution.attach(onBackgroundExecutionSuspended)
    AndroidTaskNotificationActions.attach(onTaskNotificationAction)
    AndroidTaskNotificationActions.acceptActivityIntent(this, intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    AndroidTaskNotificationActions.acceptActivityIntent(this, intent)
  }

  override fun onContentChanged() {
    super.onContentChanged()
    if (windowVisibilityProbe.parent == null) {
      findViewById<ViewGroup>(android.R.id.content)?.addView(windowVisibilityProbe, 0, 0)
    }
  }

  override fun onPause() {
    AndroidActivityLifecycle.publish(id, false)
    activityResumed = false
    androidVpnDownloadWorkers?.onForegroundChanged()
    taskNotificationBridge.prepareBackgroundUploadAnchorIfNeeded()
    mainWebView?.evaluateJavascript(
      "window.dispatchEvent(new Event('norea-app-paused'));",
      null,
    )
    super.onPause()
    resumeTaskWebViewsForBackgroundWork()
  }

  override fun onResume() {
    super.onResume()
    AndroidNativeIo.attachActivity(this)
    AndroidActivityLifecycle.publish(id, true)
    activityResumed = true
    TaskBackgroundExecution.policy.foreground()
    taskNotificationBridge.clearPreemptiveAnchorIfIdle()
    if (mainWebView == null) {
      renderProcessRecovery.onActivityResumed(
        nowMs = SystemClock.elapsedRealtime(),
        hasMainWebView = false,
      )?.let(::scheduleMainWebViewRecovery)
    }
    mainWebView?.let { webView ->
      webView.resumeTimers()
      webView.onResume()
    }
    resumeTaskWebViewsForBackgroundWork()
    mainWebView?.post {
      mainWebView?.evaluateJavascript(
        "window.dispatchEvent(new Event('norea-app-resumed'));",
        null,
      )
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    cancelPendingMainWebViewRecovery()
    renderProcessRecovery.onWebViewCreated()
    resetMainBackEvaluation()
    mainWebView = webView
    androidScraperBridge?.destroy()
    val bridge = AndroidScraperBridge(webView, bridgeSession)
    androidScraperBridge = bridge
    androidVpnDownloadWorkers?.destroy()
    val vpnWorkers = AndroidVpnDownloadWorkers(this, webView, bridgeSession) { activityResumed }
    androidVpnDownloadWorkers = vpnWorkers
    if (taskNotificationBridge.isForegroundServiceActive && taskNotificationBridge.requiresScraperWebViews) {
      vpnWorkers.setBackgroundExecutionActive(true)
    }
    webView.addJavascriptInterface(AndroidBridgeInfoBridge(bridgeSession), "__NoreaAndroidBridge")
    webView.addJavascriptInterface(bridge, "__NoreaAndroidScraper")
    webView.addJavascriptInterface(AndroidSafeAreaBridge { safeAreaInsetsJson }, "__NoreaAndroidSafeArea")
    webView.addJavascriptInterface(taskNotificationBridge, "__NoreaAndroidTasks")
    webView.addJavascriptInterface(AndroidVpnProxyBridge(bridgeSession, applicationContext), "__NoreaAndroidVpn")
    webView.addJavascriptInterface(AndroidBatteryOptimizationBridge(this), "__NoreaAndroidBatteryOptimization")
    webView.addJavascriptInterface(AndroidAllFilesAccessBridge(this), "__NoreaAndroidAllFilesAccess")
    webView.addJavascriptInterface(vpnWorkers, "__NoreaAndroidVpnWorkers")
    webView.addJavascriptInterface(AndroidWindowMetricsBridge(this, webView), "__NoreaAndroidWindow")
    webView.settings.apply {
      allowContentAccess = false
      allowFileAccess = false
      setSupportZoom(false)
      builtInZoomControls = false
      displayZoomControls = false
      loadWithOverviewMode = false
      useWideViewPort = true
      textZoom = 100
    }
    webView.setInitialScale(100)
    installScraperBackHandler()

    ViewCompat.setOnApplyWindowInsetsListener(webView) { _, windowInsets ->
      val types = WindowInsetsCompat.Type.systemBars() or
        WindowInsetsCompat.Type.displayCutout()
      val insets = windowInsets.getInsets(types)
      // Edge-to-edge windows do not resize for the keyboard, so the page needs its height.
      val keyboard = maxOf(
        0,
        windowInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom - insets.bottom,
      )
      safeAreaInsetsJson = insetsJson(insets, keyboard)
      val script =
        "window.__noreaApplyAndroidSafeAreaInsets && window.__noreaApplyAndroidSafeAreaInsets($safeAreaInsetsJson);"
      webView.evaluateJavascript(
        script,
        null,
      )

      windowInsets
    }
    ViewCompat.requestApplyInsets(webView)
    if (taskNotificationBridge.isForegroundServiceActive) {
      resumeTaskWebViewsForBackgroundWork()
    }
  }

  internal fun onMainWebViewRenderProcessGone(
    view: WebView,
    detail: RenderProcessGoneDetail,
  ): Boolean {
    val isCurrent = view === mainWebView
    AppLog.w(
      MAIN_WEB_VIEW_LOG_TAG,
      "Main WebView renderer gone didCrash=${detail.didCrash()} " +
        "priority=${detail.rendererPriorityAtExit()} current=$isCurrent " +
        "resumed=$activityResumed fgsActive=${taskNotificationBridge.isForegroundServiceActive} " +
        "finishing=$isFinishing destroyed=$isDestroyed",
    )
    if (!isCurrent) {
      disposeDeadWebView(view)
      return true
    }

    cancelPendingMainWebViewRecovery()
    resetMainBackEvaluation()
    scraperBackPressedCallback?.remove()
    scraperBackPressedCallback = null
    mainWebView = null
    AndroidActivityLifecycle.clearWebView(id)
    androidScraperBridge?.destroy()
    androidScraperBridge = null
    androidVpnDownloadWorkers?.destroy()
    androidVpnDownloadWorkers = null
    disposeDeadWebView(view)

    if (isFinishing || isDestroyed) {
      return true
    }

    when (val decision = renderProcessRecovery.onRendererGone(
      nowMs = SystemClock.elapsedRealtime(),
      activityResumed = activityResumed,
      foregroundServiceActive = taskNotificationBridge.isForegroundServiceActive,
    )) {
      is MainWebViewRecoveryDecision.Schedule -> scheduleMainWebViewRecovery(decision)
      is MainWebViewRecoveryDecision.DeferUntilResume -> {
        if (decision.budgetExhausted) {
          AppLog.w(
            MAIN_WEB_VIEW_LOG_TAG,
            "Main WebView renderer exited ${decision.recentCrashes} times within recovery window; " +
              "pausing automatic recovery until activity resume",
          )
        } else {
          AppLog.d(
            MAIN_WEB_VIEW_LOG_TAG,
            "Deferring main WebView recovery until activity resume while idle in background",
          )
        }
      }
    }
    return true
  }

  private fun disposeDeadWebView(webView: WebView) {
    runCatching {
      webView.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
      webView.removeJavascriptInterface("__NoreaAndroidVpnWorkers")
      webView.removeJavascriptInterface("__NoreaAndroidTasks")
      webView.removeJavascriptInterface("__NoreaAndroidScraper")
      (webView.parent as? ViewGroup)?.removeView(webView)
      webView.destroy()
    }
  }

  private fun scheduleMainWebViewRecovery(decision: MainWebViewRecoveryDecision.Schedule) {
    cancelPendingMainWebViewRecovery()
    AppLog.w(
      MAIN_WEB_VIEW_LOG_TAG,
      "Scheduling main WebView recovery attempt=${decision.attempt} delayMs=${decision.delayMs}",
    )
    val runnable = Runnable {
      pendingRecoveryRunnable = null
      if (isFinishing || isDestroyed || mainWebView != null) return@Runnable
      if (!activityResumed && !taskNotificationBridge.isForegroundServiceActive) {
        renderProcessRecovery.deferRecoveryUntilResume()
        AppLog.d(
          MAIN_WEB_VIEW_LOG_TAG,
          "Activity paused before scheduled main WebView recovery; deferring until resume",
        )
        return@Runnable
      }
      if (!AndroidActivityLifecycle.recreateWebView(id)) {
        AppLog.w(
          MAIN_WEB_VIEW_LOG_TAG,
          "Could not queue main WebView recreation for activityId=$id",
        )
      }
    }
    pendingRecoveryRunnable = runnable
    if (decision.delayMs <= 0L) {
      mainHandler.post(runnable)
    } else {
      mainHandler.postDelayed(runnable, decision.delayMs)
    }
  }

  private fun cancelPendingMainWebViewRecovery() {
    pendingRecoveryRunnable?.let(mainHandler::removeCallbacks)
    pendingRecoveryRunnable = null
  }

  override fun onWebViewHistoryChanged(webView: WebView) {
    if (isDestroyed || isFinishing || webView !== mainWebView) return
    super.onWebViewHistoryChanged(webView)
  }

  override fun onDestroy() {
    cancelPendingMainWebViewRecovery()
    AndroidActivityLifecycle.publishDestruction(id, false)
    TaskBackgroundExecution.detach(onBackgroundExecutionSuspended)
    AndroidTaskNotificationActions.detach(onTaskNotificationAction)
    resetMainBackEvaluation()
    scraperBackPressedCallback?.remove()
    scraperBackPressedCallback = null
    androidScraperBridge?.destroy()
    androidScraperBridge = null
    androidVpnDownloadWorkers?.destroy()
    androidVpnDownloadWorkers = null
    taskNotificationBridge.destroy()
    val webView = mainWebView
    mainWebView = null
    webView?.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
    webView?.removeJavascriptInterface("__NoreaAndroidVpnWorkers")
    webView?.removeJavascriptInterface("__NoreaAndroidTasks")
    AndroidNativeIo.detachActivity(this)
    super.onDestroy()
    (webView?.parent as? ViewGroup)?.removeView(webView)
    webView?.destroy()
    AndroidActivityLifecycle.publishDestruction(id, true)
  }

  private fun installScraperBackHandler() {
    scraperBackPressedCallback?.remove()
    scraperBackPressedCallback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (androidScraperBridge?.handleBackPressed() == true) return
        if (handleMainWebViewBackPressed()) return
        dispatchUnhandledBackPressed()
      }
    }.also { callback ->
      // Register after Tauri creates its WebView so source-browser back wins.
      onBackPressedDispatcher.addCallback(this, callback)
    }
  }

  private fun handleMainWebViewBackPressed(): Boolean {
    val webView = mainWebView ?: return false
    if (mainAppPath(webView.url) == null) return false
    if (mainBackEvaluationPending) {
      mainBackReplayPending = true
      return true
    }

    mainBackEvaluationGeneration += 1
    val requestId = mainBackEvaluationGeneration
    mainBackEvaluationPending = true
    val requestedUrl = webView.url
    webView.evaluateJavascript(
      "(() => { try { return window.__NoreaAndroidBackNavigation?.handle() === true; } catch { return false; } })();",
    ) { handled ->
      finishMainBackEvaluation(
        requestId,
        webView,
        requestedUrl,
        handled == "true",
      )
    }
    return true
  }

  private fun finishMainBackEvaluation(
    requestId: Long,
    webView: WebView,
    requestedUrl: String?,
    handled: Boolean,
  ) {
    if (!mainBackEvaluationPending || mainBackEvaluationGeneration != requestId) return

    mainBackEvaluationPending = false
    val replayBackPressed = mainBackReplayPending
    mainBackReplayPending = false

    val requestStillTargetsCurrentPage =
      mainWebView === webView && webView.url == requestedUrl
    if (
      requestStillTargetsCurrentPage &&
      !handled &&
      !handleDefaultMainWebViewBackPressed(webView)
    ) {
      dispatchUnhandledBackPressed()
    }
    if (replayBackPressed) {
      webView.post {
        if (!isFinishing && !isDestroyed && mainWebView === webView) {
          if (!handleMainWebViewBackPressed()) {
            dispatchUnhandledBackPressed()
          }
        }
      }
    }
  }

  private fun resetMainBackEvaluation() {
    mainBackEvaluationPending = false
    mainBackEvaluationGeneration += 1
    mainBackReplayPending = false
  }

  private fun handleDefaultMainWebViewBackPressed(webView: WebView): Boolean {
    if (!webView.canGoBack()) return false
    webView.goBack()
    return true
  }

  private fun dispatchUnhandledBackPressed() {
    val callback = scraperBackPressedCallback ?: return
    callback.isEnabled = false
    try {
      onBackPressedDispatcher.onBackPressed()
    } finally {
      callback.isEnabled = true
    }
  }

  private fun resumeTaskWebViewsForBackgroundWork() {
    if (!taskNotificationBridge.isForegroundServiceActive) return
    mainWebView?.post {
      if (!taskNotificationBridge.isForegroundServiceActive) return@post
      mainWebView?.let { webView ->
        webView.resumeTimers()
        webView.onResume()
        syncBackgroundWorkWindowVisibility(webView, backgroundWorkActive = true)
      }
      if (taskNotificationBridge.requiresScraperWebViews) {
        androidScraperBridge?.resumeBackgroundWorkWebViews()
        androidVpnDownloadWorkers?.setBackgroundExecutionActive(true)
      } else {
        androidScraperBridge?.releaseBackgroundWorkWebViews()
        androidVpnDownloadWorkers?.setBackgroundExecutionActive(false)
      }
    }
  }

  private fun releaseTaskWebViewsFromBackgroundWork() {
    if (!taskNotificationBridge.isForegroundServiceActive) androidVpnDownloadWorkers?.setBackgroundExecutionActive(false)
    mainWebView?.post {
      if (taskNotificationBridge.isForegroundServiceActive) return@post
      mainWebView?.let { webView ->
        syncBackgroundWorkWindowVisibility(webView, backgroundWorkActive = false)
        if (!activityResumed) webView.onPause()
      }
      androidScraperBridge?.releaseBackgroundWorkWebViews()
    }
  }

  private fun mainAppPath(url: String?): String? {
    if (url.isNullOrBlank()) return null
    return runCatching {
      val parsed = Uri.parse(url)
      parsed.path?.takeIf { parsed.host == "tauri.localhost" }
    }.getOrNull()
  }

  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    AndroidNativeIo.onActivityResult(this, requestCode, resultCode, data)
  }

  private fun requestNotificationPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (notificationPermissionRequested) return
    if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
      PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    notificationPermissionRequested = true
    requestPermissions(
      arrayOf(Manifest.permission.POST_NOTIFICATIONS),
      REQUEST_POST_NOTIFICATIONS,
    )
  }

  companion object {
    private const val REQUEST_POST_NOTIFICATIONS = 1002

    private fun insetsJson(insets: Insets, keyboard: Int = 0): String {
      return JSONObject()
        .put("top", insets.top)
        .put("right", insets.right)
        .put("bottom", insets.bottom)
        .put("left", insets.left)
        .put("keyboard", keyboard)
        .toString()
    }
  }
}
