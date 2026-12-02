# Shared site browser and download recovery

This document records the Android browser policy for Norea 0.2: a persistent
shared site profile in the main process paired with bounded download recovery
and optional parallel VPN download workers (1–10 connections). It does not
change plugin permissions, source access ownership, or the requirement to keep
VPN traffic blocked when its requested tunnel is unavailable.

## Persistent shared site profile

All main-process Android site WebViews share WebView's persistent `Default`
profile: foreground source browsing, page extraction, resource fetches, manual
authentication, ordinary downloads, VPN URL tests, and single-worker VPN
downloads (`workerCount = 1`). The app UI keeps its own origin, so resetting
site data cannot erase task settings or the app's database.

Migration adopts the existing main-process shared site profile. It does not
merge cookie databases, delete legacy profile directories, or create a fresh
profile every time a source is opened.

A single main-process browser owner (`AndroidSiteBrowserOwner`) controls the
main process's `ProxyController` route. Independent tunnels may remain
available, but main-process browser requests use only one route at a time. A
visible manual browser holds its route until the user closes it. Queued native
browser operations support cancellation before dispatch.

Source ids remain part of bridge validation, capability checks, task leases,
and response routing. Sharing browser data is not permission for a plugin to
invoke another plugin's privileged host functions.

## Parallel VPN download workers

Android WebView `ProxyController` applies process-wide, and Android API 28+
forbids two processes from sharing one WebView data directory simultaneously.
To support concurrent VPN downloads while keeping the main process's shared
site profile intact:

- **Single-worker mode (`workerCount = 1`)**: runs in the main process via
  `AndroidVpnDownloadSharedWorkerService` and
  `AndroidVpnDownloadSharedWorkerActivity` (`sharedProfile = true`, slot 0). It
  reuses the main process's persistent shared site profile and serializes on
  the `"shared"` dispatch lane with foreground browsing.
- **Parallel mode (`workerCount = 2..10`, up to `MAX_VPN_DOWNLOAD_WORKERS = 10`)**:
  runs concurrent workers in dedicated processes (`:vpn_download_0` through
  `:vpn_download_9`) via `AndroidVpnDownloadWorker0..9Service` and
  `AndroidVpnDownloadWorker0..9Activity` (`sharedProfile = false`). Each worker
  process calls `WebView.setDataDirectorySuffix("norea_vpn_download_<slot>")`
  before creating any WebView so each slot owns its own `ProxyController` route
  and Chromium storage directory.
- **Shared-profile policy inside each worker**: inside each `:vpn_download_<slot>`
  process, all sources share that process's single persistent `Default` profile
  managed by its own `AndroidSiteBrowserOwner` and `AndroidBrowserEnvironment`
  (slot-scoped preferences `site-browser-session-vpn-<slot>` and
  `norea_shared_browser_environment_vpn_<slot>`). Every worker enforces the
  same browser environment (`X-Requested-With` suppression, GREASE-preserving
  User-Agent Client Hints, optional `rotateFingerprintOnVpnChange`), Service
  Worker and page network gating, crash-safe cookie expiry on VPN profile hash
  change, same-profile reconnect preservation, and worker-scoped
  `resetSiteData` for HTTP 403 recovery.
- **Cross-process proxy draining**: Rust-owned `LocalProxy` routers live in the
  main process. Before expiring cookies or switching routes, an isolated worker
  process asks the main process over Binder IPC (`VPN_WORKER_DRAIN_PROXY`) to
  invoke `AndroidSiteBrowserOwner.closeConnections(port)`, which validates that
  the port belongs to that worker slot before draining accepted sockets off the
  main thread.
- **Per-lane frontend dispatch**: `withSiteDispatch` serializes main-process
  queues and single-worker shared-profile requests on the `"shared"` lane,
  while each isolated parallel worker (`vpn:<slot>:<generation>`) gets its own
  serialized dispatch lane. Parallel workers run concurrently with each other
  and with foreground browsing while preserving strictly one active WebView
  request and transport-diagnostics window per VPN connection.
- **No cross-IP cookie copying**: each parallel worker leases a distinct VPN
  profile and IP address. Consistent with route-transition cookie expiry below,
  cookies are never copied across different VPN IPs or worker processes. Flows
  that depend on the foreground shared login session should use single-worker
  mode (`workerCount = 1`).

## Route transitions

The committed route identity is the VPN profile content hash, or an explicit
direct connection. An absent identity means connection preparation or recovery;
it must never be interpreted as permission to use a direct connection.

Releasing a worker closes the network gate and drains its route without committing
an intermediate foreground or direct route. The next foreground source command
or an explicit foreground route change prepares that route. An unchanged status
poll does not count as a foreground visit. This preserves the committed identity
when a new worker generation reconnects the same VPN profile.

Before changing routes, the owner blocks page and service-worker networking,
retires the previous documents, and drains accepted proxy sockets. It then
expires all cookies when the committed profile hash changes, waits for the
CookieManager callback, flushes the cookie store, configures the shared
environment, and applies the next proxy before reopening the gate.

The pending cookie reset and committed identity are persisted. A failed or
interrupted transition leaves network access blocked. Reconnecting the same
profile does not expire cookies or generate another environment. Explicit
transitions between VPN and direct connections count as route changes. A deletion
timeout cannot cancel WebView's pending mutation: the gate stays closed until the
actual completion callback arrives, and that late callback does not reopen it
automatically.

Cookie expiry intentionally includes login cookies. It does not clear
localStorage, IndexedDB, cache storage, or other origin data. Those can still
hold a site-issued identity, so cookie expiry alone is not a general remedy for
an HTTP 403.

## Optional environment rotation

Settings > Downloads contains an opt-in environment rotation setting, disabled
by default. While enabled, a real route change generates one persisted
environment. Every site WebView uses that environment until the next transition;
reloading a page, opening another source, or restarting the app does not
independently rotate it. Setting changes normally apply at the next real route
change, rather than changing the active session immediately.

The implementation uses the installed WebView engine version for a common
User-Agent and native User-Agent Client Hints (preserving Chromium's GREASE
brand entry), and suppresses WebView's automatic package-name
`X-Requested-With` header on site requests via the shared profile's custom
request header rule (with top-level navigation headers as fallback on older
WebView providers). Android source-specific User-Agent values do not
override this shared environment. When rotation is enabled, an Android device
preset supplies the model and WebGL vendor/renderer, with selected hardware
properties and reported screen dimensions. Individual
values may repeat between generations. A persisted random seed changes small
canvas readbacks and offline audio measurements consistently.

Canvas drawing data and large reader/chapter images are not rewritten. Live
audio playback and ordinary writable AudioBuffer semantics are preserved.
Language, timezone, locale formatting, engine version, and actual supported
APIs remain real so related signals do not contradict each other. This is not
complete fingerprint concealment: TLS behavior, fonts, supported APIs,
unmodified execution contexts, network address, and account/server history can
still identify an environment.

Document-start scripts and native UA metadata must both be supported by the
installed WebView provider. The UI prevents enabling an unsupported feature and
still lets the user turn off a previously saved enabled setting. If that setting
blocks startup, the error screen offers an explicit turn-off-and-retry action.
It changes only the fingerprint setting and reruns network preparation; the app
and automatic VPN recovery stay gated until preparation succeeds. If support was
lost, explicitly turning rotation off also discards the unsupported saved
environment without requiring a different VPN profile first.

## Download failure policy

The Downloads settings page owns recovery behavior and Android battery
optimization guidance. The Tasks page links to these settings, and a failure
notice links directly to the recovery controls.

| Failure | Available actions | Default |
| --- | --- | --- |
| HTTP 403 / access forbidden | Pause; retry current route; reset the affected site's browser data and retry | Pause |
| Transient network or server failure | Pause; retry; use the next unused VPN profile when this is a VPN job | Pause |
| HTTP 429 | Pause; retry after the configured delay or the longer server Retry-After | Pause |
| HTTP 404 | Skip; pause | Skip |

Retry budgets are bounded to 0–5 attempts, delays to 5–3600 seconds, and VPN
profile replacements to 0–3. The default is two retries, thirty seconds, and one
profile replacement when the corresponding automatic action is selected.

A site reset uses the owning browser process's native site-scoped browsing-data
deletion API (the main shared profile for foreground, ordinary, and
single-worker VPN downloads, or the owning worker process for parallel VPN
downloads). It clears the browser data covered by that operation and can sign
the user out. Inside a shared profile, the reset affects every source using
that site; it does not guarantee removal of every possible identifying signal.
It does not run merely because a 403 exists: the selected policy must authorize
it, the provider must support it, and the episode may consume at most one
reset. No VPN is required.

Existing failure holds are not released merely by changing a setting. New jobs
snapshot the current policy; explicit resume adopts changed settings and starts
a new bounded episode. Recovery saves its next retry time, consumed attempts,
used VPN profiles, and reset state before retrying. A storage failure pauses
rather than losing the budget and starting an unlimited loop. User pause,
cancellation, and storage holds take priority over automatic recovery.

A server-side account restriction or a remaining site identity can still return
403 after these steps. Exhausted or unsupported recovery pauses with its reason
instead of cycling through profiles indefinitely.

## Validation responsibilities

- Verify sharing through actual cookies and origin storage, not equal profile
  labels or copied cookie values.
- Verify same-profile reconnect, VPN-to-VPN, VPN-to-direct, interrupted reset,
  late network responses, and explicit user cancellation.
- Verify parallel multi-process workers (`:vpn_download_0..9`) running
  concurrently alongside single-worker shared-profile mode, including per-slot
  `WebView.setDataDirectorySuffix`, `X-Requested-With` suppression, per-slot
  environment rotation, cross-process proxy draining, and worker-scoped site
  data resets.
- Check both direct and VPN download failures, retry exhaustion, one site reset,
  process restart, and preservation of pre-existing queue and failure rows.
- Use the isolated debug package for destructive fixture and instrumentation
  tests. Do not reset the production package or its database for a test.

Windows retains its existing native profile behavior.
Site data reset and environment rotation are reported as unavailable there;
the general pause, retry, and skip policies remain available.
