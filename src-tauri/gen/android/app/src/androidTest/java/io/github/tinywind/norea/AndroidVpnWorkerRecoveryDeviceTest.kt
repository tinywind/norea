package io.github.tinywind.norea

import android.app.ActivityManager
import android.app.Application
import android.app.ActivityOptions
import android.content.Intent
import android.content.Context
import android.os.Process
import android.os.SystemClock
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import androidx.webkit.WebViewCompat
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AndroidVpnWorkerRecoveryDeviceTest {
  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
  private val context get() = instrumentation.targetContext
  private lateinit var host: WebView
  private lateinit var workers: AndroidVpnDownloadWorkers
  private lateinit var session: BridgeSession
  private var requestSequence = 0

  private fun evaluate(script: String): String {
    val finished = CountDownLatch(1)
    var result: String? = null
    instrumentation.runOnMainSync {
      host.evaluateJavascript(script) { result = it; finished.countDown() }
    }
    assertTrue("The owned worker host did not answer", finished.await(5, TimeUnit.SECONDS))
    return checkNotNull(result)
  }

  private fun request(method: String, arguments: JSONObject): JSONObject {
    val id = "worker-recovery-${++requestSequence}"
    val payload = JSONObject(arguments.toString())
      .put("id", id)
      .put("method", method)
      .put("_bridge", JSONObject()
        .put("sessionToken", session.sessionToken)
        .put("capability", BridgeCapabilities.VPN_WORKER)
        .put("nonce", session.newNonce()))
    workers.request(payload.toString())
    val deadline = SystemClock.uptimeMillis() + 45_000
    while (SystemClock.uptimeMillis() < deadline) {
      val value = evaluate("window.__workerRecoveryResults[${JSONObject.quote(id)}] || null")
      if (value != "null") return JSONObject(value)
      Thread.sleep(25)
    }
    error("The worker did not answer $method")
  }

  @Test
  fun sharesTheMainProcessAndProfileWhileRejectingStaleOrConcurrentWorkerRoutes() {
    check(context.packageName == "io.github.tinywind.norea.debug") {
      "Shared worker route checks require the isolated debug application."
    }
    var activity: MainActivity? = null
    try {
      val owner = instrumentation.startActivitySync(
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        ActivityOptions.makeBasic().apply { launchDisplayId = 0 }.toBundle(),
      ) as MainActivity
      activity = owner
      val loaded = CountDownLatch(1)
      instrumentation.runOnMainSync {
        session = BridgeSession()
        val hostUrl = "https://tauri.localhost/worker-recovery-fixture"
        val hostHtml = """<!doctype html><script>
          window.__workerRecoveryResults = Object.create(null);
          window.__noreaAndroidScraperResolve = function(id, envelope) {
            window.__workerRecoveryResults[id] = JSON.parse(envelope);
          };
        </script>""".trimIndent()
        host = WebView(owner).apply {
          settings.javaScriptEnabled = true
          webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
              if (request.url.toString() == hostUrl) {
                WebResourceResponse("text/html", "UTF-8", hostHtml.byteInputStream())
              } else super.shouldInterceptRequest(view, request)

            override fun onPageFinished(view: WebView, url: String) {
              if (url == hostUrl) loaded.countDown()
            }
          }
          loadUrl(hostUrl)
        }
        owner.addContentView(host, ViewGroup.LayoutParams(1, 1))
        workers = AndroidVpnDownloadWorkers(owner, host, session) { true }
      }
      assertTrue("The owned worker host did not load", loaded.await(15, TimeUnit.SECONDS))
      val proxyPort = AndroidSiteBrowserDeviceFixture.foregroundPort()
      AndroidSiteBrowserDeviceFixture.configure(context, proxyPort)
      run {
        val configuration = JSONObject()
          .put("slot", 0).put("generation", 1L)
          .put("sourceId", "worker-recovery-fixture")
          .put("profileId", "worker-recovery-proxy")
          .put("proxyPort", proxyPort).put("profileHash", "a".repeat(64))
          .put("rotateFingerprintOnVpnChange", true)
          .put("sharedProfile", true)
        val configured = request("configureWorker", configuration)
        assertTrue("Initial worker configuration failed: $configured", configured.getBoolean("ok"))
        assertTrue(configured.getJSONObject("result").getBoolean("configured"))
        val service = checkNotNull(AndroidVpnWorkerProcess.service)
        assertEquals("Site workers must run in the browser-owner process", context.packageName, Application.getProcessName())
        instrumentation.runOnMainSync {
          val scraper = AndroidVpnDownloadWorkerService::class.java.getDeclaredField("scraper")
            .apply { isAccessible = true }.get(service) as AndroidScraperBridge
          assertTrue(scraper.showWorkerBrowser("worker-recovery-fixture", allowNewBrowser = true))
          val states = AndroidScraperBridge::class.java.getDeclaredField("queues")
            .apply { isAccessible = true }.get(scraper) as Map<*, *>
          val view = states.values.filterIsInstance<AndroidScraperState>().single { it.webView != null }.webView!!
          assertEquals(sharedSiteBrowserProfileName(), WebViewCompat.getProfile(view).name)
          scraper.releaseWorkerBrowser()
        }
        val cookieOrigin = "https://worker-reconnect-fixture.invalid/"
        val cookieSet = CountDownLatch(1)
        instrumentation.runOnMainSync {
          AndroidSiteBrowserOwner.cookieManager().setCookie(cookieOrigin, "worker_reconnect_qa=retained; Path=/; Secure") { cookieSet.countDown() }
        }
        assertTrue(cookieSet.await(10, TimeUnit.SECONDS))
        val environmentPreferences = context.getSharedPreferences("norea_shared_browser_environment", Context.MODE_PRIVATE)
        val originalEnvironment = environmentPreferences.getString("environment_v1", null)
        assertTrue("An enabled actual route change must create a browser environment", originalEnvironment != null)
        val healthy = request("ensureWorker", configuration)
        assertTrue(healthy.getBoolean("ok"))
        assertTrue("A ready worker must be reused", healthy.getBoolean("result"))
        assertSame(service, AndroidVpnWorkerProcess.service)

        val concurrent = JSONObject(configuration.toString()).put("slot", 1)
        assertFalse("A second browser route must not start", request("configureWorker", concurrent).getBoolean("ok"))
        assertSame(service, AndroidVpnWorkerProcess.service)

        val wrongSourceClose = request("closeWorker", JSONObject()
          .put("queue", "vpn:0:1").put("sourceId", "another-source"))
        assertFalse("A different source must not close the owned worker", wrongSourceClose.getBoolean("ok"))
        assertTrue("A rejected close must preserve recovery authority", request("ensureWorker", configuration).getBoolean("ok"))

        val staleRoutes = listOf(
          JSONObject(configuration.toString()).put("generation", 2L),
          JSONObject(configuration.toString()).put("sourceId", "another-source"),
          JSONObject(configuration.toString()).put("profileId", "another-profile"),
          JSONObject(configuration.toString()).put("profileHash", "b".repeat(64)),
          JSONObject(configuration.toString()).put("proxyPort", if (proxyPort == 65_535) 65_534 else proxyPort + 1),
        )
        for (stale in staleRoutes) {
          assertFalse("Recovery accepted a different route identity", request("ensureWorker", stale).getBoolean("ok"))
          assertSame("A rejected route must not replace the browser owner", service, AndroidVpnWorkerProcess.service)
        }
        val retained = request("ensureWorker", configuration)
        assertTrue(retained.getBoolean("ok"))
        assertTrue("Rejected identities must leave the owned worker ready", retained.getBoolean("result"))

        val replacement = JSONObject(configuration.toString()).put("generation", 2L)
        val reconfigured = request("configureWorker", replacement)
        assertTrue("The next explicit generation did not configure: $reconfigured", reconfigured.getBoolean("ok"))
        assertTrue(reconfigured.getJSONObject("result").getBoolean("configured"))
        assertFalse("An older generation must not recover over its replacement", request("ensureWorker", configuration).getBoolean("ok"))
        assertSame(service, AndroidVpnWorkerProcess.service)
        instrumentation.runOnMainSync {
          assertTrue("Same-profile worker reconnect must retain cookies",
            AndroidSiteBrowserOwner.cookieManager().getCookie(cookieOrigin).orEmpty().contains("worker_reconnect_qa=retained"))
        }
        assertTrue("Same-profile reconnect must retain its environment",
          originalEnvironment == environmentPreferences.getString("environment_v1", null))

        val closed = request("closeWorker", JSONObject()
          .put("queue", "vpn:0:2").put("sourceId", "worker-recovery-fixture"))
        assertTrue("The recovered worker did not close: $closed", closed.getBoolean("ok"))
        assertFalse("A closed route must not be resurrected", request("ensureWorker", replacement).getBoolean("ok"))
        instrumentation.runOnMainSync {
          assertFalse("Worker release must leave the browser quiesced until a real foreground operation",
            AndroidSiteBrowserOwner.canLoad(SITE_BROWSER_FOREGROUND_OWNER))
          assertTrue(AndroidSiteBrowserOwner.cookieManager().getCookie(cookieOrigin).orEmpty().contains("worker_reconnect_qa=retained"))
        }
        assertTrue(originalEnvironment == environmentPreferences.getString("environment_v1", null))
        // Re-reading an unchanged foreground status is not an actual browser visit.
        AndroidSiteBrowserOwner.configureForeground(context, JSONObject()
          .put("port", proxyPort).put("profileHash", JSONObject.NULL)
          .put("rotateFingerprintOnVpnChange", true))
        instrumentation.runOnMainSync {
          assertFalse(AndroidSiteBrowserOwner.canLoad(SITE_BROWSER_FOREGROUND_OWNER))
          assertTrue(AndroidSiteBrowserOwner.cookieManager().getCookie(cookieOrigin).orEmpty().contains("worker_reconnect_qa=retained"))
        }
        AndroidSiteBrowserDeviceFixture.prepareForeground()
        instrumentation.runOnMainSync {
          assertTrue(AndroidSiteBrowserOwner.canLoad(SITE_BROWSER_FOREGROUND_OWNER))
          assertFalse("The actual foreground route transition must expire the previous route's cookies",
            AndroidSiteBrowserOwner.cookieManager().getCookie(cookieOrigin).orEmpty().contains("worker_reconnect_qa="))
        }
        assertTrue("An actual foreground route change must rotate the enabled environment",
          originalEnvironment != environmentPreferences.getString("environment_v1", null))
      }
    } finally {
      instrumentation.runOnMainSync {
        if (this::workers.isInitialized) workers.destroy()
        if (this::host.isInitialized) {
          (host.parent as? ViewGroup)?.removeView(host)
          host.destroy()
        }
        activity?.finish()
      }
    }
  }

  @Test
  fun runsConcurrentIsolatedWorkersInDedicatedProcessesWithOwnProxyAndEnvironment() {
    check(context.packageName == "io.github.tinywind.norea.debug") {
      "Parallel worker process checks require the isolated debug application."
    }
    var activity: MainActivity? = null
    try {
      val owner = instrumentation.startActivitySync(
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        ActivityOptions.makeBasic().apply { launchDisplayId = 0 }.toBundle(),
      ) as MainActivity
      activity = owner
      val loaded = CountDownLatch(1)
      instrumentation.runOnMainSync {
        session = BridgeSession()
        val hostUrl = "https://tauri.localhost/worker-parallel-fixture"
        val hostHtml = """<!doctype html><script>
          window.__workerRecoveryResults = Object.create(null);
          window.__noreaAndroidScraperResolve = function(id, envelope) {
            window.__workerRecoveryResults[id] = JSON.parse(envelope);
          };
        </script>""".trimIndent()
        host = WebView(owner).apply {
          settings.javaScriptEnabled = true
          webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
              if (request.url.toString() == hostUrl) {
                WebResourceResponse("text/html", "UTF-8", hostHtml.byteInputStream())
              } else super.shouldInterceptRequest(view, request)

            override fun onPageFinished(view: WebView, url: String) {
              if (url == hostUrl) loaded.countDown()
            }
          }
          loadUrl(hostUrl)
        }
        owner.addContentView(host, ViewGroup.LayoutParams(1, 1))
        workers = AndroidVpnDownloadWorkers(owner, host, session) { true }
      }
      assertTrue("The parallel worker host did not load", loaded.await(15, TimeUnit.SECONDS))

      val capabilities = JSONObject(workers.capabilities())
      assertTrue(capabilities.getBoolean("supported"))
      assertTrue(capabilities.getBoolean("parallelSupported"))
      assertEquals(MAX_VPN_DOWNLOAD_WORKERS, capabilities.getInt("maxWorkers"))

      val proxyPort = AndroidSiteBrowserDeviceFixture.foregroundPort()
      AndroidSiteBrowserDeviceFixture.configure(context, proxyPort)
      val foregroundCookieOrigin = "https://foreground-shared-parallel-fixture.invalid/"
      val cookieSet = CountDownLatch(1)
      instrumentation.runOnMainSync {
        AndroidSiteBrowserOwner.cookieManager().setCookie(foregroundCookieOrigin, "fg_session=kept; Path=/; Secure") {
          cookieSet.countDown()
        }
      }
      assertTrue(cookieSet.await(10, TimeUnit.SECONDS))

      val slot0Config = JSONObject()
        .put("slot", 0).put("generation", 1L)
        .put("sourceId", "parallel-source-a")
        .put("profileId", "parallel-profile-a")
        .put("proxyPort", proxyPort).put("profileHash", "a".repeat(64))
        .put("rotateFingerprintOnVpnChange", true)
        .put("sharedProfile", false)
      val slot1Config = JSONObject()
        .put("slot", 1).put("generation", 1L)
        .put("sourceId", "parallel-source-b")
        .put("profileId", "parallel-profile-b")
        .put("proxyPort", proxyPort).put("profileHash", "b".repeat(64))
        .put("rotateFingerprintOnVpnChange", true)
        .put("sharedProfile", false)

      for (invalidSlot in listOf(-1, MAX_VPN_DOWNLOAD_WORKERS, Int.MAX_VALUE)) {
        val rejected = request("configureWorker", JSONObject(slot0Config.toString()).put("slot", invalidSlot))
        assertFalse("Out-of-range slot $invalidSlot must be rejected", rejected.getBoolean("ok"))
      }

      val configured0 = request("configureWorker", slot0Config)
      assertTrue("Isolated slot 0 configuration failed: $configured0", configured0.getBoolean("ok"))
      assertTrue(configured0.getJSONObject("result").getBoolean("configured"))

      val configured1 = request("configureWorker", slot1Config)
      assertTrue("Isolated slot 1 configuration failed: $configured1", configured1.getBoolean("ok"))
      assertTrue(configured1.getJSONObject("result").getBoolean("configured"))

      // Neither isolated worker runs in the main process, and the foreground shared profile stays active and untouched.
      assertNull("Isolated workers must not bind in the main process", AndroidVpnWorkerProcess.service)
      instrumentation.runOnMainSync {
        assertTrue("Foreground shared profile must remain loadable while isolated workers run",
          AndroidSiteBrowserOwner.canLoad(SITE_BROWSER_FOREGROUND_OWNER))
        assertTrue("Isolated workers must not disturb main-process shared cookies",
          AndroidSiteBrowserOwner.cookieManager().getCookie(foregroundCookieOrigin).orEmpty().contains("fg_session=kept"))
      }

      // Verify both dedicated worker processes are running with distinct PIDs and dedicated data directories.
      val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      val processes = manager.runningAppProcesses.orEmpty().associate { it.processName to it.pid }
      val pid0 = processes["${context.packageName}:vpn_download_0"]
      val pid1 = processes["${context.packageName}:vpn_download_1"]
      assertTrue("Expected :vpn_download_0 process to be running: ${processes.keys}", pid0 != null && pid0 != Process.myPid())
      assertTrue("Expected :vpn_download_1 process to be running: ${processes.keys}", pid1 != null && pid1 != Process.myPid())
      assertNotEquals("Each parallel worker must run in its own OS process", pid0, pid1)

      val dataDir = context.dataDir
      assertTrue(File(dataDir, "app_webview_${androidVpnWorkerDataDirectorySuffix(0)}").isDirectory)
      assertTrue(File(dataDir, "app_webview_${androidVpnWorkerDataDirectorySuffix(1)}").isDirectory)
      val sharedPrefsDir = File(dataDir, "shared_prefs")
      val slot0EnvFile = File(sharedPrefsDir, "${androidVpnWorkerEnvironmentPreferencesName(0)}.xml")
      val slot1EnvFile = File(sharedPrefsDir, "${androidVpnWorkerEnvironmentPreferencesName(1)}.xml")
      assertTrue("Slot 0 environment preferences missing", slot0EnvFile.isFile)
      assertTrue("Slot 1 environment preferences missing", slot1EnvFile.isFile)
      assertTrue(File(sharedPrefsDir, "${androidVpnWorkerSessionPreferencesName(0)}.xml").isFile)
      assertTrue(File(sharedPrefsDir, "${androidVpnWorkerSessionPreferencesName(1)}.xml").isFile)
      val originalSlot0Env = slot0EnvFile.readText()
      val originalSlot1Env = slot1EnvFile.readText()
      assertTrue(originalSlot0Env.contains("environment_v1"))
      assertTrue(originalSlot1Env.contains("environment_v1"))

      // ensureWorker reuses both active workers and rejects mismatched route identities.
      assertTrue(request("ensureWorker", slot0Config).getBoolean("result"))
      assertTrue(request("ensureWorker", slot1Config).getBoolean("result"))
      assertFalse(request("ensureWorker", JSONObject(slot0Config.toString()).put("profileHash", "f".repeat(64))).getBoolean("ok"))

      // Reconfiguring slot 0 to a new profile hash drains its old proxy through the main process and rotates only slot 0.
      val slot0Rotated = JSONObject(slot0Config.toString())
        .put("generation", 2L)
        .put("profileId", "parallel-profile-c")
        .put("profileHash", "c".repeat(64))
      val reconfigured0 = request("configureWorker", slot0Rotated)
      assertTrue("Slot 0 route transition failed: $reconfigured0", reconfigured0.getBoolean("ok"))
      assertNotEquals("Slot 0 environment must rotate on VPN profile hash change", originalSlot0Env, slot0EnvFile.readText())
      assertEquals("Slot 1 environment must stay untouched when slot 0 rotates", originalSlot1Env, slot1EnvFile.readText())

      // Closing both workers drains their proxies via main-process IPC without disturbing the foreground profile.
      val closed0 = request("closeWorker", JSONObject().put("queue", "vpn:0:2").put("sourceId", "parallel-source-a"))
      val closed1 = request("closeWorker", JSONObject().put("queue", "vpn:1:1").put("sourceId", "parallel-source-b"))
      assertTrue("Isolated slot 0 failed to close: $closed0", closed0.getBoolean("ok"))
      assertTrue("Isolated slot 1 failed to close: $closed1", closed1.getBoolean("ok"))

      instrumentation.runOnMainSync {
        assertTrue("Closing isolated workers must leave foreground shared profile active",
          AndroidSiteBrowserOwner.canLoad(SITE_BROWSER_FOREGROUND_OWNER))
        assertTrue(AndroidSiteBrowserOwner.cookieManager().getCookie(foregroundCookieOrigin).orEmpty().contains("fg_session=kept"))
      }
    } finally {
      instrumentation.runOnMainSync {
        if (this::workers.isInitialized) workers.destroy()
        if (this::host.isInitialized) {
          (host.parent as? ViewGroup)?.removeView(host)
          host.destroy()
        }
        activity?.finish()
      }
    }
  }
}
