package io.github.tinywind.norea

import android.content.Intent
import android.net.Uri
import android.os.Process
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AndroidWebViewRenderRecoveryDeviceTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
  private val context get() = instrumentation.targetContext

  private fun requireIsolatedApp() {
    check(context.packageName == "io.github.tinywind.norea.debug") {
      "These checks must run in the isolated debug application."
    }
  }

  private fun findMainWebView(activity: MainActivity): WebView? {
    fun find(view: View): WebView? {
      if (view is WebView && Uri.parse(view.url ?: "").host == "tauri.localhost") return view
      if (view is ViewGroup) {
        for (index in 0 until view.childCount) find(view.getChildAt(index))?.let { return it }
      }
      return null
    }
    var webView: WebView? = null
    instrumentation.runOnMainSync { webView = find(activity.window.decorView) }
    return webView
  }

  private fun awaitMainWebView(activity: MainActivity, excluding: WebView? = null): WebView {
    repeat(300) {
      val candidate = findMainWebView(activity)
      if (candidate != null && candidate !== excluding) return candidate
      Thread.sleep(50)
    }
    error("MainActivity did not receive a replacement main WebView")
  }

  private fun evaluate(webView: WebView, script: String): String? {
    val finished = CountDownLatch(1)
    var result: String? = null
    instrumentation.runOnMainSync {
      webView.evaluateJavascript(script) { result = it; finished.countDown() }
    }
    assertTrue("WebView did not answer evaluateJavascript", finished.await(5, TimeUnit.SECONDS))
    return result
  }

  private fun awaitFrontendAndIpc(webView: WebView) {
    repeat(300) {
      val ready = evaluate(
        webView,
        "Boolean(window.__TAURI_INTERNALS__ && document.readyState === 'complete' && document.querySelector('#root')?.childElementCount)",
      )
      if (ready == "true") {
        evaluate(
          webView,
          """
          window.__noreaRenderRecoveryCheck = 'pending';
          window.__TAURI_INTERNALS__.invoke('get_build_info')
            .then(info => { window.__noreaRenderRecoveryCheck = info && info.appVersion ? 'ok' : 'missing-info'; })
            .catch(error => { window.__noreaRenderRecoveryCheck = String(error); });
          """.trimIndent(),
        )
        repeat(100) {
          val status = evaluate(webView, "window.__noreaRenderRecoveryCheck")
          if (status != "\"pending\"") {
            assertEquals("\"ok\"", status)
            return
          }
          Thread.sleep(50)
        }
        error("IPC get_build_info did not settle on recovered WebView")
      }
      Thread.sleep(50)
    }
    error("Recovered WebView did not finish loading the frontend")
  }

  private fun triggerSharedRendererCrash(activity: MainActivity): Boolean {
    val siblingGone = CountDownLatch(1)
    val didCrashFlag = AtomicBoolean(false)
    var crashTrigger: WebView? = null
    try {
      instrumentation.runOnMainSync {
        val view = WebView(activity)
        crashTrigger = view
        view.webViewClient = createRenderProcessSafeWebViewClient(
          tag = "NoreaRenderTest",
          role = "crash-trigger",
        ) { deadView, detail: RenderProcessGoneDetail ->
          didCrashFlag.set(detail.didCrash())
          (deadView.parent as? ViewGroup)?.removeView(deadView)
          deadView.destroy()
          siblingGone.countDown()
        }
        activity.addContentView(view, ViewGroup.LayoutParams(1, 1))
        view.loadUrl("chrome://crash")
      }
      assertTrue("Shared renderer crash did not fire onRenderProcessGone", siblingGone.await(15, TimeUnit.SECONDS))
      return didCrashFlag.get()
    } finally {
      instrumentation.runOnMainSync {
        crashTrigger?.let { view ->
          view.webViewClient = TEARDOWN_WEB_VIEW_CLIENT
          (view.parent as? ViewGroup)?.removeView(view)
          view.destroy()
        }
      }
    }
  }

  @Test
  fun mainWebViewSurvivesAndRecoversFromSharedRendererCrash() {
    requireIsolatedApp()
    var activity: MainActivity? = null
    try {
      val initialPid = Process.myPid()
      activity = instrumentation.startActivitySync(
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
      ) as MainActivity

      val firstView = awaitMainWebView(activity)
      awaitFrontendAndIpc(firstView)

      // Trigger a real Chromium renderer process crash via chrome://crash on a sibling WebView.
      assertTrue("Expected renderer exit to report didCrash=true", triggerSharedRendererCrash(activity))
      assertEquals("App host process must survive shared renderer crash", initialPid, Process.myPid())

      val secondView = awaitMainWebView(activity, excluding = firstView)
      assertNotSame(firstView, secondView)
      awaitFrontendAndIpc(secondView)

      // Verify a second consecutive crash also recovers cleanly without crashing the host app.
      assertTrue("Expected second renderer exit to report didCrash=true", triggerSharedRendererCrash(activity))
      assertEquals("App host process must survive repeated renderer crash", initialPid, Process.myPid())

      val thirdView = awaitMainWebView(activity, excluding = secondView)
      assertNotSame(secondView, thirdView)
      awaitFrontendAndIpc(thirdView)
    } finally {
      instrumentation.runOnMainSync { activity?.finish() }
    }
  }
}
