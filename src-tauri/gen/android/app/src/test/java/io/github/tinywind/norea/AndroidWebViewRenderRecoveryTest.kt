package io.github.tinywind.norea

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidWebViewRenderRecoveryTest {
  @Test
  fun schedulesProgressiveBackoffWhileResumed() {
    val policy = MainWebViewRenderRecoveryPolicy()

    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 250L, attempt = 1),
      policy.onRendererGone(nowMs = 1_000L, activityResumed = true, foregroundServiceActive = false),
    )
    assertFalse(policy.pendingOnResume)

    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 1_000L, attempt = 2),
      policy.onRendererGone(nowMs = 3_000L, activityResumed = true, foregroundServiceActive = false),
    )
    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 3_000L, attempt = 3),
      policy.onRendererGone(nowMs = 6_000L, activityResumed = true, foregroundServiceActive = false),
    )
    assertEquals(
      MainWebViewRecoveryDecision.DeferUntilResume(budgetExhausted = true, recentCrashes = 3),
      policy.onRendererGone(nowMs = 10_000L, activityResumed = true, foregroundServiceActive = false),
    )
    assertTrue(policy.pendingOnResume)
  }

  @Test
  fun recoversImmediatelyInBackgroundWhileForegroundServiceIsActive() {
    val policy = MainWebViewRenderRecoveryPolicy()

    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 250L, attempt = 1),
      policy.onRendererGone(nowMs = 5_000L, activityResumed = false, foregroundServiceActive = true),
    )
    assertFalse(policy.pendingOnResume)
  }

  @Test
  fun defersIdleBackgroundCrashUntilActivityResumes() {
    val policy = MainWebViewRenderRecoveryPolicy()

    assertEquals(
      MainWebViewRecoveryDecision.DeferUntilResume(budgetExhausted = false, recentCrashes = 0),
      policy.onRendererGone(nowMs = 5_000L, activityResumed = false, foregroundServiceActive = false),
    )
    assertTrue(policy.pendingOnResume)

    // Returning to the app when the WebView was deferred while idle recovers immediately.
    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 0L, attempt = 1),
      policy.onActivityResumed(nowMs = 6_000L, hasMainWebView = false),
    )
    assertFalse(policy.pendingOnResume)
    assertNull(policy.onActivityResumed(nowMs = 6_500L, hasMainWebView = false))
  }

  @Test
  fun enforcesCooldownBeforeRetryingExhaustedBudgetOnResume() {
    val policy = MainWebViewRenderRecoveryPolicy()

    policy.onRendererGone(nowMs = 1_000L, activityResumed = true, foregroundServiceActive = false)
    policy.onRendererGone(nowMs = 2_000L, activityResumed = true, foregroundServiceActive = false)
    policy.onRendererGone(nowMs = 3_000L, activityResumed = true, foregroundServiceActive = false)
    assertEquals(
      MainWebViewRecoveryDecision.DeferUntilResume(budgetExhausted = true, recentCrashes = 3),
      policy.onRendererGone(nowMs = 4_000L, activityResumed = true, foregroundServiceActive = false),
    )

    // Too soon after the last crash: cooldown prevents a resume-driven loop.
    assertNull(policy.onActivityResumed(nowMs = 8_999L, hasMainWebView = false))
    assertTrue(policy.pendingOnResume)

    // After cooldown expires, explicit resume grants a fresh bounded attempt.
    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 250L, attempt = 1),
      policy.onActivityResumed(nowMs = 9_000L, hasMainWebView = false),
    )
    assertFalse(policy.pendingOnResume)
  }

  @Test
  fun expiresOldCrashTimestampsOutsideSlidingWindow() {
    val policy = MainWebViewRenderRecoveryPolicy()

    policy.onRendererGone(nowMs = 1_000L, activityResumed = true, foregroundServiceActive = false)
    policy.onRendererGone(nowMs = 2_000L, activityResumed = true, foregroundServiceActive = false)
    policy.onRendererGone(nowMs = 3_000L, activityResumed = true, foregroundServiceActive = false)

    // After the 60s window elapses, previous crashes age out cleanly.
    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 250L, attempt = 1),
      policy.onRendererGone(nowMs = 64_000L, activityResumed = true, foregroundServiceActive = false),
    )
  }

  @Test
  fun deferredScheduledRecoveryResumesWhenActivityReturnsAndClearsOnCreate() {
    val policy = MainWebViewRenderRecoveryPolicy()

    policy.onRendererGone(nowMs = 1_000L, activityResumed = true, foregroundServiceActive = false)
    policy.deferRecoveryUntilResume()
    assertTrue(policy.pendingOnResume)

    assertNull(policy.onActivityResumed(nowMs = 2_000L, hasMainWebView = true))
    assertEquals(
      MainWebViewRecoveryDecision.Schedule(delayMs = 1_000L, attempt = 2),
      policy.onActivityResumed(nowMs = 2_000L, hasMainWebView = false),
    )

    policy.deferRecoveryUntilResume()
    policy.onWebViewCreated()
    assertFalse(policy.pendingOnResume)
    assertNull(policy.onActivityResumed(nowMs = 3_000L, hasMainWebView = false))
  }

  @Test
  fun productionSourcesNeverAttachBareDefaultWebViewClient() {
    val sourceDir = File("src/main/java/io/github/tinywind/norea")
    assertTrue("Expected Android source directory at ${sourceDir.absolutePath}", sourceDir.isDirectory)

    val bareClientRegex = Regex("""=\s*WebViewClient\s*\(\s*\)""")
    val offenders = sourceDir.listFiles()
      .orEmpty()
      .filter { it.isFile && it.extension == "kt" }
      .filter { bareClientRegex.containsMatchIn(it.readText()) }
      .map { it.name }

    assertEquals(
      "Production Android sources must not assign bare WebViewClient() (returns false on render process exit)",
      emptyList<String>(),
      offenders,
    )
  }

  @Test
  fun vendoredRustWebViewClientTemplateMatchesGradlePatchTargets() {
    val templateFile = File("../../../vendor/wry/src/android/kotlin/RustWebViewClient.kt")
    assertTrue("Expected vendored RustWebViewClient template at ${templateFile.absolutePath}", templateFile.isFile)
    val template = templateFile.readText()

    val cacheControlTarget =
      "                if (response.responseHeaders != null) {\n" +
        "                    response.responseHeaders[\"Cache-Control\"] = \"no-store\"\n" +
        "                } else {"
    val onReceivedErrorTarget =
      "        } else {\n" +
        "            super.onReceivedError(view, request, error)\n" +
        "        }\n" +
        "    }\n"

    assertTrue("Cache-Control patch anchor missing in RustWebViewClient.kt", template.contains(cacheControlTarget))
    assertTrue("onReceivedError patch anchor missing in RustWebViewClient.kt", template.contains(onReceivedErrorTarget))
  }
}
