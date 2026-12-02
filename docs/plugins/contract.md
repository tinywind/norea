# Source Plugin Contract 0.2

Norea source plugins are JavaScript modules that export one object implementing
the 0.2 contract. The application owns plugin loading, browser execution,
chapter persistence, media archives, and download resumption.

## Identity and manifest

Every plugin and repository manifest entry must declare `apiVersion: "0.2"`.
The plugin's own `version` is independent from the host contract version.

```ts
interface PluginItem {
  apiVersion: "0.2";
  id: string;
  name: string;
  lang: string;
  version: string;
  url: string;
  iconUrl: string;
  installMode?: "single" | "multiSource";
}
```

The host rejects missing or different API versions, unsupported `installMode`
values (`"single"` | `"multiSource"`), and invalid `filters` or
`pluginInputs` / `pluginSettings` schemas before registering a plugin. `multiSource`
templates cannot be installed directly via file or single-step install and must be
instantiated as source instances. Source IDs must remain stable after release.

A repository entry is offered as an update only when its `version` is strictly
newer than the installed one under semver precedence, with any number of
numeric release parts and an optional leading `v`. When neither version is
semver-like, the strings are compared with numeric awareness. A lower or
unorderable version is shown as a different version and never updated
automatically. Source instances of a `multiSource` plugin update from that
template entry and keep their id, name, and inputs. An update stores the new
validated source before it replaces the running plugin, so a failed update
leaves the installed version working.

The app can list several repositories. The available catalog merges the
enabled ones, and when more than one lists a plugin id, the repository higher in
the list provides it. Each installed plugin records the repository it was
installed from, and updates come only from that repository. Another repository's
entry for the same id is shown as an alternative, and installing from it is an
explicit publisher switch. Plugins installed from a file have no publisher.
Automatic updates are off by default. When the user turns them on, the app
installs strictly newer versions from each plugin's publisher after the launch
index refresh; plugins without a publisher are never updated automatically.

## Chapter acquisition

Plugins describe how to acquire a chapter. They do not fetch ordinary chapter
pages and return parsed HTML.

```ts
type ChapterContentType = "html" | "text" | "markdown" | "pdf" | "epub";

type ChapterAcquisitionPlan =
  | {
      type: "page";
      url: string;
      contentSelector: string;
      readySelector?: string;
      excludeSelectors?: string[];
      rejectContentText?: string[];
      documentStartScript?: string;
      chapterLinkSelector?: string;
      interactions?: WebViewInteraction[];
      loadStrategy?: "selector" | "network-idle" | "scroll-to-end";
      cacheBust?: boolean;
      timeoutMs?: number;
    }
  | {
      type: "resource";
    };

type WebViewInteraction =
  | { type: "click"; selector: string; optional?: boolean; timeoutMs?: number }
  | {
      type: "type";
      selector: string;
      text: string;
      clear?: boolean;
      submit?: boolean;
      optional?: boolean;
      timeoutMs?: number;
    }
  | {
      type: "select";
      selector: string;
      value: string;
      optional?: boolean;
      timeoutMs?: number;
    }
  | { type: "waitFor"; selector: string; optional?: boolean; timeoutMs?: number };

interface Plugin {
  apiVersion: "0.2";
  getChapterAcquisitionPlan(
    chapterPath: string,
    contentType: ChapterContentType,
  ): ChapterAcquisitionPlan;
  getChapterResource?(
    chapterPath: string,
    contentType: ChapterContentType,
  ): Promise<ChapterResource>;
}
```

`getChapterAcquisitionPlan()` is synchronous and side-effect free. It may
decode an opaque chapter path and read configured plugin inputs, but it must
not perform network traffic, mutate storage, or start a purchase.

### Page plans

Use a page plan for normal HTML, text, Markdown, webtoon, and rendered novel
chapters. The URL must be absolute HTTP(S) and must preserve every
source-required query parameter, including signed URLs and access keys.

The host navigates its scraper WebView to `url`, injects
`documentStartScript` before source scripts, waits according to `loadStrategy`,
clones `contentSelector`, removes `excludeSelectors`, and normalizes lazy image
sources. `readySelector` defaults to `contentSelector`.

`rejectContentText` lists up to 16 exact strings of at most 256 characters.
When the text of the cleaned capture contains one of them, the acquisition fails
with `content-rejected` and nothing is stored. Use it for text a source puts in
place of the chapter when it refuses a session, such as a watermark on scrambled
decoy text. A rejection pauses that source's download queue like other
source-wide refusals; VPN downloads follow the transient-failure recovery policy.

The host does not override the browser's HTTP cache mode. Source responses
follow the cache and revalidation directives sent by the site. When
`cacheBust` is `true`, the host adds a unique `_norea_capture` query value for
each acquisition while preserving every source query parameter. Use it only
when a source embeds short-lived data in otherwise cacheable chapter HTML.
Required source query parameters still belong in `url`.

`documentStartScript` is intended for rendered content that is otherwise not
present in the light DOM. It may observe source API responses or open shadow
roots and place the final content under a stable synthetic selector. It must
not send a competing `ReactNativeWebView.postMessage()` result because the host
owns the capture envelope.

### Page interactions

`interactions` describes what a reader would do on the page before the content
is ready, such as opening a "show full chapter" toggle or selecting a chapter
sort order. The host performs the steps in order inside the rendered page after
the document is ready and before it waits for `readySelector`, applies
`loadStrategy`, and clones `contentSelector`.

Each step waits for its `selector` to appear, up to `timeoutMs` (default 10
seconds), then acts on the first match like a user would:

- `click` scrolls the element into view, dispatches the pointer and mouse
  event sequence, focuses it, and activates it.
- `type` focuses the field, optionally clears it, types `text` one character
  at a time with key and input events, and with `submit` presses Enter and
  submits the owning form.
- `select` picks the option whose value or text equals `value` and dispatches
  input and change events.
- `waitFor` only waits for the element.

A missing target fails the acquisition with `interaction-failed` unless the
step is `optional`. A step that navigates within the same origin continues the
sequence from the next step on the new document; the host does not replay
earlier steps. A navigation to a different origin ends the sequence and the
acquisition then fails with a timeout, because the host does not carry the
request into a foreign document. Content loaded asynchronously by a step is not detected by
`readySelector` alone, so follow such a step with `waitFor` on an element that
exists only after the load. The host dispatches DOM events, so pages see
`isTrusted: false`; interactions cannot solve a CAPTCHA or Cloudflare
challenge, and a `data-norea-manual-action` marker that appears during the
sequence still fails the acquisition with `manual-action-required`. The host
limits a plan to 32 steps.

When login, a challenge, acknowledgement, or paid gate needs user action, add
an element with `data-norea-manual-action`. The host fails the acquisition with
`manual-action-required` instead of storing the gate page. A purchase may be
triggered only when the user has enabled an explicit plugin input for that
action.

### Adjacent chapter navigation

`chapterLinkSelector` is an optional CSS selector for a source's previous/next
chapter anchors. When the executor still has a chapter page open, the host clicks
one visible, enabled anchor only if its HTTP(S) destination exactly matches the
requested chapter, including source query parameters. The host-owned
`_norea_capture` parameter is ignored for this comparison. Cross-origin links,
new-window links, downloads, missing links, and non-adjacent requests use normal
URL navigation. The host never clicks an unrelated next button to reach a target.

The host arms the new capture before clicking. This supports full document
navigation and pages that update their URL and content without reloading. For
these client-side navigations, `documentStartScript` runs in the existing document
before the click; it runs again at document start if the click loads a new one.
Windows and Android install request scripts through the native WebView
document-start API and restrict them to the exact requested HTTP(S) origin.
Executable plugin text is never transported in a URL fragment, `window.name`, or
a page-side `eval`. Android WebViews without document-start support fail the
capture explicitly instead of falling back to page-controlled code execution.
Plugins opting in must make that script repeatable, dispose earlier hooks, and
make `readySelector` identify content for the requested chapter. Old chapter
content must never satisfy readiness. The host waits for the requested URL and
ignores results from superseded captures. It uses the same executor and browser
session throughout, without driving another foreground source browser.

### Access challenges

The host also checks visible CAPTCHA and Cloudflare controls independently of
plugin markers, both while capturing a chapter and while Windows waits for an
extract result. A detected challenge immediately enters the manual verification
flow below. It must not become a network/VPN retry or trigger an automatic
challenge reload.

Use the exact marker `data-norea-manual-action="captcha"` for a CAPTCHA and
`data-norea-manual-action="cloudflare"` for a Cloudflare browser challenge.
Use `data-norea-manual-action="forbidden"` for an explicit HTTP 403 refusal.
The page capture failure may then include this additive envelope data:

```ts
type SourceAccessChallenge = {
  kind: "captcha" | "cloudflare" | "forbidden";
  url: string;
};

type ChapterCaptureFailureEnvelope =
  | {
      ok: false;
      code: "manual-action-required";
      error: string;
      challenge?: SourceAccessChallenge;
    }
  | {
      ok: false;
      code: Exclude<ChapterCaptureErrorCode, "manual-action-required">;
      error: string;
      challenge?: never;
    };
```

`challenge.url` must be an absolute HTTP(S) URL for the page where the
challenge was observed. The host accepts it only when its hostname matches the
trusted acquisition URL; otherwise the host uses the trusted URL. Credentials
embedded in a URL are rejected.

A typed CAPTCHA, Cloudflare challenge, or HTTP 403 refusal blocks source access for the source's
full task queue, including individual and batch chapter downloads, and keeps
source-dependent promises pending. Download queues, cooldowns, and challenge
blocks belong to a plugin id, even when multiple plugins use the same hostname.
Pausing, cancelling, or verifying one plugin does not affect another plugin's
queue. The configured concurrency limit still bounds active worker WebViews.
A chapter task may still reconcile
authoritative final content locally while blocked; doing so does not verify or
clear source access. The block survives an application restart. HTTP 403 always requires a manual
check before resuming. Download failures, including CAPTCHA and Cloudflare
challenges, hold the affected VPN range without rotating profiles. The notice
retains HTTP 403 when that is the cause.
Norea opens the
source in its session-owning browser so the user can complete the challenge,
then offers **Keep paused** and **Verify**. The verification browser uses the
same source profile as the queued task selected for verification, including when
multiple plugins share a hostname. Closing the browser keeps the source
paused in every loading phase; only **Verify** requests a source check. The
pending task's blocking loading overlay is hidden while the site browser is
open so it cannot intercept browser controls. The address bar allows HTTP(S)
navigation within the same source profile and keeps its scheduler task active.
It follows native redirects without replacing an unfinished address edit.
Android's foreground source WebView supports pinch zoom. Manual navigation to
another hostname does not enable verification for the blocked hostname.
An explicit Android site-browser navigation displays an HTTP error response's
own document so the user can inspect a refusal or complete a site-provided
verification step. Displaying that document does not turn its HTTP status into
a successful acquisition, mark the source response fresh, or release a queue
hold. The first browser handoff retains the existing document and source profile
without another request. An explicit address submission or Retry starts one new
navigation, even when the address still matches a retained HTTP error document.
It preserves the same WebView, cookies, and tab-local storage. Background fetch
and extraction still fail on a main-document HTTP error; DNS, connection, and
certificate failures remain navigation errors.
Verify runs one queued task as a canary and unblocks the source only after that
task explicitly confirms successful source access and completes. Chapter canaries
bypass final-content and partial-resume fast paths so verification performs a real
source acquisition. A repeated challenge or an unconfirmed canary leaves the queue
blocked.

Restart recovery persists the challenged source id and only the challenge URL
origin, because paths, query strings, and fragments may contain credentials or
short-lived proof tokens. Verification retries stay in that source's profile. When
a queued chapter download can safely rebuild its current trusted acquisition
URL, Norea validates that the rebuilt URL still belongs to the blocked hostname
before opening the browser. Generic source tasks whose exact request URL cannot
be reconstructed safely open the persisted origin instead. Their canary remains
subject to the block: if the challenge persists at a more specific URL, the
fresh challenge replaces the in-memory URL and a later manual attempt opens that
exact page. A hostname change does not migrate or clear a source-wide block
automatically; the source remains blocked and the verification action stays
disabled until a same-host canary is available. Only explicit confirmation
followed by full canary success clears either flow.

An untyped `data-norea-manual-action` marker remains a generic acquisition
failure and does not create a source-wide access block. Plugins identify the
challenge; they must not solve, bypass, or relay it. These optional failure
fields are additive, so the contract version remains 0.2.

The host snapshot and desktop scraper share the generic browser challenge
detector in `src/lib/plugins/browser-challenge-detector.js`. Source plugins
should rely on host challenge failures for ordinary CAPTCHA and Cloudflare
pages. They may add source-specific markers or capture checks for custom gates
and shadow-root content that the generic detector cannot observe.

HTTP responses and captured resources use `cf-mitigated: challenge` or actual
challenge-page markup to request manual verification. A generic
`/cdn-cgi/challenge-platform/` script or `cf-chl` token alone is insufficient:
Cloudflare also injects
[JavaScript Detections](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/javascript-detections/)
into ordinary content pages.

### Resource plans

Use a resource plan only when there is no navigable content page, such as:

- a documented connector API that returns content;
- a ZIP or other archive that must be decoded by the plugin;
- a first-class PDF or EPUB file.

The plugin must implement `getChapterResource()` when it returns a resource
plan.

```ts
type ChapterResource =
  | {
      type: "content";
      contentType: "html" | "text" | "markdown";
      content: string;
      baseUrl?: string;
    }
  | {
      type: "binary";
      contentType: "pdf" | "epub";
      mediaType: "application/pdf" | "application/epub+zip";
      bytes: ArrayBuffer | Uint8Array;
      filename?: string;
      byteLength?: number;
    };
```

The returned content type must match the chapter row. When re-downloading a
text or Markdown chapter that the host previously normalized to stored HTML,
the host may request `html`; the resource may retain its original `text` or
`markdown` type so the host can convert it again. `baseUrl`, when present,
must be an absolute HTTP(S) URL and is used only to resolve relative media and
prepare media transport. It does not change the source-access scope or the
trusted challenge URL. API 0.2 has no plugin-declared access-origin allowlist,
so a CDN that requires independent top-level manual verification is not
supported as a separate authentication scope. Binary resources must be
non-empty and their media type must match their chapter type.

## Host-owned page and media pipeline

For a page plan, the chapter task and its page capture use the task's assigned
scraper executor. The capture therefore shares the browser cookie jar,
challenge state, cache, cancellation signal, and foreground/background
scheduling rules with plugin browsing for that source id. On Android, all main-process site WebViews share one persistent browser profile,
including different source ids that use the same origin, manual authentication,
ordinary downloads, VPN URL tests, and single-worker VPN downloads
(`workerCount = 1`). The app UI's own origin remains separate. Source ids still
determine plugin permissions, task ownership, and cancellation, rather than
browser data isolation. Parallel VPN downloads (2–10 workers) run in dedicated
worker processes (`:vpn_download_0..9`), each with its own WebView data
directory suffix, process-wide proxy route, and shared-profile route and
environment lifecycle so parallel downloads run concurrently without blocking
foreground browsing. Windows retains its existing per-source WebView2 profile
behavior. See [Shared site browser](../shared-site-browser.md) for Android
route transitions, parallel worker processes, cookie expiry, and configurable
recovery.

Before asking a plugin for an acquisition plan or starting network traffic, the
host checks the resolved chapter directory for a final `content.*` file. An
existing final content file is authoritative: the host trusts it as downloaded,
reconciles the database metadata, and completes the task without validating the
file, comparing plugin versions, or requiring a manifest or media archive.
Missing or damaged media does not invalidate final chapter content. An
inaccessible storage location is an error, not evidence that the file is
missing.

When reconciling final HTML, the host also restores its media repair flag from
remote media references. This keeps the explicit media repair action available
for older downloads without invalidating their readable final content or
starting network requests. A valid `media.zip` may hold only the successfully
stored assets. The manifest remains incomplete until every declared asset is
stored; ZIP existence alone does not make a chapter available offline.

The host then:

1. converts text or Markdown to reader HTML and sanitizes captured content;
2. persists partial HTML as non-authoritative resume state before downloading
   remote media, without publishing it as final `content.*`;
3. records normalized asset URLs and local filenames in the chapter manifest;
4. materializes lazy image URLs in the page WebView so browser-owned responses
   exist for the captured content;
5. on Windows, consumes matching media response bodies captured by WebView2
   during the chapter navigation after the response stream settles;
6. when no captured body is available, performs a normal fetch in the
   page-owning source-profile WebView without falling back to app or host HTTP;
7. downloads missing assets through the assigned scraper WebView executor
   without an app-configurable resource slot limit;
8. updates the manifest after each completed asset and creates `media.zip`,
   including a partial archive when individual assets fail;
9. publishes final `content.*` only after the acquisition pipeline completes;
10. resumes incomplete work from stored partial HTML and the manifest without
    navigating the chapter page again.

Once final `content.*` exists, the incomplete-work resume path does not run.
Users can force a fresh download with the in-app chapter deletion action, or by
closing Norea and deleting the chapter's entire directory under `contents/`.
Deleting only `media.zip` or `manifest.json` does not request a fresh download
while final content remains.

An explicit media repair is not a download resume. For non-binary page and
resource plans, the host evaluates the plan again and reacquires the chapter
body before extracting media. Stored HTML and the manifest are used only to
reuse validated complete files; missing or incomplete files are downloaded.
Rendered binary PDF and EPUB content is repaired in place from its stored HTML.

If a background task is paused during one asset, the active request is allowed
to settle or is cancelled through the executor signal. A resumed foreground
task reuses the completed files recorded in the manifest.

## Plugin-owned traffic

Source browsing, search, novel parsing, update checks, and explicit resource
acquisition must use the sanctioned plugin fetch shims. Browser session state
belongs to the scraper WebView profile: on Windows, each source id owns an
isolated WebView2 profile shared across its foreground and worker executors so
different source ids do not share cookies, DOM storage, or browser cache; on
Android, all site WebViews share one persistent browser profile separated from
the app UI origin (see [Shared site browser](../shared-site-browser.md)).
Plugins must not copy cookies into a separate client or replace protected source
traffic with bare application HTTP.

Closing the foreground site browser hides its WebView instead of resetting its
browser profile. Reopening the same source and worker requests for that source
reuse the same persistent browser-owned user data. Android WebViews that must be
destroyed flush the shared site profile's cookies first, and a later site WebView
reopens that same persistent profile.

Before a plugin fetch runs, the host makes sure the executor WebView holds a
document on the request origin, normally by navigating to the plugin base URL
or to the request origin. The request starts as soon as that document has
parsed its HTML (`DOMContentLoaded`); the host does not wait for images, ads,
or other late resources. An idle executor WebView rests on an empty document at
its last origin rather than `about:blank`, so consecutive requests to one site
skip the context navigation. Plugins must not depend on the context page's
late-loading scripts having run before a fetch.

On Windows, browser sessions created by versions that used one shared scraper
profile are not copied into per-source profiles because the host cannot infer
which source owns shared cookies or DOM storage. Users may need to sign in once
per source after upgrading.

Ordinary page chapters must use a page plan even if a static HTTP parser would
appear simpler. This keeps challenge handling, logged-in sessions, rendered
content, and browser cache behavior consistent.

### Rendered source pages

Novel pages and listings that only render their data after user actions may
use `@libs/webView.webViewLoad()` instead of a plain fetch. It navigates the
task-owned scraper WebView and resolves with the page HTML, visible text,
final URL, and title.

```ts
webViewLoad(url, {
  interactions?: WebViewInteraction[];
  contentSelector?: string;
  beforeContentScript?: string;
  afterContentScript?: string;
  timeoutMs?: number;
}): Promise<{ html: string; text: string; url: string; title: string }>;
```

`interactions` uses the same steps and rules as a page plan and runs after the
document is ready. `afterContentScript` then runs in the page; a returned
promise is awaited. When `contentSelector` is set, the host waits for the first
matching element and returns its markup and text instead of the whole document.
The helper rejects with `interaction-failed` when a required step target never
appears and with `content-not-found` when `contentSelector` never matches, and
it preserves the structured `manual-action-required` challenge error. Neither
`beforeContentScript` nor `afterContentScript` may post its own WebView result.

### App-local plugin VPN

Windows and Android can route plugin-owned traffic through one app-local VPN
session. The user supplies one OpenVPN profile by importing an external `.ovpn`
file or selecting a public VPN Gate server, and the resulting local proxy is
shared by all source plugins. It is not configured per source. Norea does not
install a system VPN adapter or change operating-system routes, so ordinary
traffic from other applications is not automatically routed through it.

On Windows, the proxy is applied to both the main and scraper WebViews, and
per-source WebView2 profiles and their cookie, DOM storage, and browser cache
isolation remain unchanged. On Android, each WebView process applies its process-scoped proxy to every
WebView in that process: the main process shares one persistent site profile
across foreground browsing, manual authentication, ordinary downloads, URL
tests, and single-worker VPN downloads while the app UI origin stays separate,
and parallel VPN download workers (`:vpn_download_0..9`) each own a dedicated
process-scoped proxy and browser data directory (see
[Shared site browser](../shared-site-browser.md)). Chapter media acquisition
remains in the page-owning scraper WebView, so it follows the same proxy.
Android requires an installed System WebView that reports the `PROXY_OVERRIDE`
feature; startup remains blocked when the proxy override is unavailable.

When the VPN is disabled, sanctioned plugin traffic connects directly. While a
connection is starting, reconnecting, or stopping, or after an unexpected VPN
failure, plugin traffic fails closed instead of falling back to a direct
connection. Recoverable transport and userspace tunnel interruptions remain in
the active OpenVPN session while its core reconnects. Norea reports that state
as reconnecting, restores tunneled routing only after the replacement tunnel is
ready, and emits a short in-app toast after recovery. A user disconnect restores
direct access only after teardown completes and prevents stale recovery events
from reviving that session. When connected, plugin traffic is forwarded through
the OpenVPN tunnel. A failed connection or recovery attempt retains the user's
On setting and keeps the proxy blocked, including between recovery attempts.
Direct routing is restored only by an explicit disconnect or a profile action
that switches VPN use off. A server switch preserves blocked routing.
After three consecutive failed automatic reconnects to the same profile,
recovery applies another approved retained profile that no download worker
leases, preferring profiles that recently connected. When none remains, Norea
stops automatic reconnection, releases the profile to download workers, keeps
plugin traffic blocked and shows one notice that opens network settings. A user
connect, Off or a new network route resumes recovery.

While VPN use is On, host-mediated source fetches and page acquisition wait for
a confirmed connected tunnel before starting network work. Each readiness wait
has an abortable deadline, normally 120 seconds. An exhausted deadline stops the
affected download queue or VPN range until an
explicit resume. Download errors do not grant automatic retries or profile
rotation. Preserved queue records and partial media remain available for manual
recovery. Missing or unsupported VPN configuration also requires user action.

Offline download and repair tasks require complete media. Per-asset media
failures (including HTTP errors, timeouts, transient network errors, and empty
responses) skip only the failing resource, keep acquiring the remaining
resources in the chapter, archive all stored assets into a reusable partial
`media.zip`, and record a failed/incomplete chapter; remaining chapters in the
ordinary queue or VPN range may proceed unless any failing asset triggers a
source-access challenge, HTTP 403 refusal, HTTP 429 rate limit (including when
mixed with HTTP 404), or an explicit `notFoundAction: "pause"` hold. Missing
assets stay in the manifest, and partial packages are never marked complete. A
VPN range advances its checkpoint past a missing or incomplete-media chapter
without marking that chapter downloaded.

In an ordinary source queue, source-wide or environment errors stop the
affected queue immediately until an explicit resume: HTTP 401, 403, or 429
responses, source-access challenges, site-moved or manual-action-required
errors, network loss during acquisition, VPN unavailability, explicit recovery
holds, and real local storage failures. Other isolated single-chapter errors
(such as chapter-page timeouts, 5xx responses, plugin parsing failures, or
single-chapter metadata and media-verification mismatches) fail that chapter
and allow subsequent chapters in the source queue to continue until three
consecutive failures occur (`CONSECUTIVE_SOURCE_DOWNLOAD_FAILURE_LIMIT`), at
which point the source queue stops until an explicit resume; any completed
chapter or explicit resume resets the streak. In a VPN range, every
non-skippable download error stops the affected range until an explicit resume.
The notice preserves the redacted cause. Media requests run serially within
each executor; fatal media errors (cancellation, local storage failures,
source-access challenges / HTTP 403, VPN unavailability, device offline, or
non-404 content-server repair errors) stop further requests and preserve
reusable partial files. Content-server cache misses, incomplete-media repair
responses, and unreachable or failed server lookups or staging transfers fall
back to an installed source plugin when the work has a source path; server-only
works still propagate server errors. Genuine local filesystem or database I/O
failures stop all download queues and VPN ranges, including new work admission,
while single-chapter metadata mismatches and media-verification mismatches
without underlying storage I/O errors stay isolated to the failing chapter. The
native storage boundary tags actual file I/O failures as
`chapter-storage-failed`; remote HTTP, network, and malformed payload failures
keep their source error classification.

Ordinary source holds and the global storage hold persist across app restarts.
VPN plans preserve their failure reason, queued chapters, and checkpoint. Network
recovery, reopening the app, and bulk VPN run actions do not clear a failure hold.
Explicit queue resume restores preserved backend jobs before clearing the hold;
if restoration fails, both the hold and queued work remain. Failed chapters stay
available for a separate manual retry. Local-file import remains explicitly
best-effort. User cancellation is tagged separately from lifecycle suspension
and removes the cancelled chapter's persistent queue entry even while hidden.
Genuine process/lifecycle interruptions keep resumable work.

The renderer lifecycle retries a lost session with bounded backoff while the
renderer is running. Task activity keeps Android task WebViews running even when
progress notifications are off. Idle Android sessions are not guaranteed to
recover while the operating system blocks background networking or freezes or
suspends the app; foreground, network-online, and new source-work signals request
recovery when execution and network access resume. Native recoverable transport interruptions remain distinct from a new
connection attempt after a terminal session failure.

Proxied plugin destination hostnames are resolved inside the userspace VPN
network using a plain DNS server supplied by the tunnel. The OpenVPN profile's
remote server hostname is bootstrap control traffic and is resolved by the
device before the tunnel is available. Profiles without a usable in-tunnel DNS
server are rejected. Profiles that require DNS over HTTPS, DNS over TLS, or
DNSSEC validation are not supported. The connected VPN phase confirms that the
tunnel was established. A destination can still fail DNS resolution or connection
through that tunnel. These failures retain their scoped diagnostic cause while
the tunnel may remain connected; they do not mark the device's shared network
state offline or clear a download failure hold.

An imported profile must be one UTF-8 `.ovpn` file no larger than 1 MiB and
must contain a remote endpoint. Certificates, private keys, and other referenced
configuration must be inline. Includes, external configuration files, host
scripts or plugins, upstream proxy directives, TAP mode, external PKI, and
dynamic challenges are rejected. Connection credentials are supplied
separately from the stored profile. For a profile selected through the VPN Gate
finder, the native host recognizes Norea's reserved profile marker and supplies
VPN Gate's fixed public credential at connection time, including after an app
restart. That credential is not persisted separately.

Full-device backups include the active profile and the private retained-profile
vault in archive manifest version 2. The vault contains only exact, validated
VPN Gate profiles captured with an O approval. Restore requires matching profile
hashes, protocols, SQL approvals and timestamps, and preserves the vault capacity,
approval order and active selection. Native code handles the bytes; frontend
backup JSON contains only the file inventory and hashes. Portable metadata/file
backups remain unchanged and do not acquire this vault. Browser source cookies
and session-only VPN passwords are excluded from full-device snapshots.

Stop download-worker tunnels before replacing their profile files or database.
Native restore rejects remaining worker leases and never restores them as live
sessions. The range coordinator pauses unfinished restored plans before worker
allocation, retains their attempted-profile/checkpoint state, and resumes only on
an explicit request. Their frozen queue payloads survive device restore but are
excluded from ordinary native queue dispatch. Ordinary pending jobs are discarded.

DES-CBC and DES-EDE3-CBC data-channel ciphers are unsupported. Profile import and
connection reject these ciphers, including optional entries in negotiated lists,
with an error asking for AES. The native cipher backend rejects their handles as
well. Existing profile files and app data are preserved when validation fails.

The VPN Gate finder retrieves its catalog only from the fixed official
`https://www.vpngate.net/api/iphone/` endpoint. This is a direct app-owned
control request, not plugin-owned traffic, and it does not use the plugin VPN.
The catalog is cached in memory only. Proxy mirrors, batch downloads, profile
export, and persistent catalog storage are not supported. Public relay
availability and metadata can change between refresh and connection attempts.
Starting a catalog query clears the displayed server list. The user can stop
the app-side native query or close the finder, and a result that arrives from a
detached platform HTTP worker after cancellation is ignored. A catalog query
has a fixed wall-clock deadline and is not retried automatically.

The one-click apply-and-connect action first cancels an active connection
attempt or disconnects an established VPN, then applies the selected server and
connects. Plugin traffic remains fail-closed throughout this handoff; cancelling
the handoff or failing before a tunnel is established restores direct access.
Selecting another server supersedes the prior selection. The selected inline
profile replaces the current profile through the same validation and atomic
storage path as an externally imported `.ovpn`. Within that shared validation
boundary, the finder prioritizes compatibility with VPN Gate profiles and does
not add stricter finder-only server identity requirements. VPN Gate servers are
public relays operated by volunteers, so Norea makes no privacy, anonymity, or
security guarantee. The only finder-specific UI warning is a short
successful-connection toast noting that the relay may log traffic metadata.

App-owned and repository-owned requests, including update checks, remain on
their existing direct HTTP paths and do not use the plugin VPN. Because the
WebView proxy is shared inside the Norea process, any external request initiated
by a Norea WebView follows that proxy while it is active. This broader WebView
coverage prevents renderer-side plugin requests from silently escaping the
plugin route; it does not reclassify app or repository HTTP helpers as plugin
traffic.

Plugin source currently runs in the main renderer, which is not a strong
security boundary. These routing guarantees assume trusted, contract-compliant
plugins that use the host shims. A malicious renderer plugin that deliberately
invokes internal native IPC, including app-owned HTTP IPC, can bypass the
contract. App-local proxying must not be represented as containment for
arbitrary hostile plugin code.

The loopback proxy uses an ephemeral port but does not authenticate local peer
processes. Another local process that discovers that port could deliberately
connect to it. The app-local guarantee therefore covers routing and automatic
proxy configuration, not adversarial isolation from other software running on
the same device.

Android may revoke background execution (including the Android 15+ dataSync
foreground-service time budget). The service stops promptly on its timeout,
releases its wake lock, and suspends source execution without cancelling stored
work or repeatedly attempting an illegal service restart. A subsequent user
foreground visit resumes the suspended work independently of user queue pauses.
Explicit system force-stop is not bypassed; remaining jobs restore at the next
app launch. This is not an always-on idle VPN service.

## Shared plugin constants and settings schemas

The host sandbox provides canonical runtime constants and helpers on the
whitelisted `@libs/*` modules:

- `@libs/novelStatus`: `NovelStatus` (`"Ongoing"`, `"Completed"`, `"Cancelled"`, `"On Hiatus"`).
- `@libs/filterInputs`: `FilterTypes` (`"Text"`, `"Picker"`, `"Checkbox"`, `"Switch"`, `"XCheckbox"`). Every declared filter entry must use a valid `FilterTypes` discriminant, a non-empty `label`, matching default `value` type (`boolean` for `Switch`, `string` for `Text`/`Picker`, `string[]` for `Checkbox`, `{ include?, exclude? }` for `XCheckbox`), and an `options` array where required.
- `@libs/pluginInputs`: `inputs` / `pluginInputs`, `PluginInputTypes` (`"Text"`, `"Url"`, `"Password"`, `"Number"`, `"Switch"`, `"Select"`), and `PluginInstallModes` (`"single"`, `"multiSource"`). `Switch` inputs require a `boolean` default `value` when specified and must not declare `options`; `Select` inputs require a non-empty `options` array; textual inputs use `string` values.
- `@libs/webView`: `webViewFetch`, `webViewLoad`, `webViewNavigate`, `ChapterCaptureLoadStrategies`, `ChapterCaptureErrorCodes`, `SourceAccessChallengeKinds`, `SourceAccessErrorCodes`, and `WebViewInteractionTypes`.

## Required plugin surface

Besides chapter acquisition, a plugin implements:

```ts
interface Plugin {
  apiVersion: "0.2";
  id: string;
  name: string;
  lang: string;
  version: string;
  iconUrl: string;
  installMode?: "single" | "multiSource";
  filters?: Filters;
  pluginInputs?: PluginInputSchema;
  pluginSettings?: PluginInputSchema;
  getBaseUrl(): string;
  popularNovels(pageNo: number, options?: PluginPopularOptions): Promise<NovelItem[]>;
  searchNovels(searchTerm: string, pageNo: number): Promise<NovelItem[]>;
  parseNovel(novelPath: string): Promise<SourceNovel>;
  parseNovelSince(
    novelPath: string,
    sinceChapterNumber: number,
  ): Promise<SourceNovel>;
  getChapterAcquisitionPlan(
    chapterPath: string,
    contentType: ChapterContentType,
  ): ChapterAcquisitionPlan;
  getChapterResource?(
    chapterPath: string,
    contentType: ChapterContentType,
  ): Promise<ChapterResource>;
  resolveUrl?(path: string, isNovel?: boolean): string;
}
```

The optional `resolveUrl` returns an absolute URL for a source path. It must
preserve already absolute URLs; `isNovel` selects a novel-specific path prefix
when the source needs one. Without it, the host resolves paths against
`getBaseUrl()`. Cover storage accepts absolute HTTP(S) URLs directly so media
hosts are not accidentally prefixed with the source's base URL.

`ChapterItem.sourceChapterId` is an optional stable source ID independent of the
chapter order. It must be a nonempty string. A complete source refresh can use a
numeric ID to resolve a unique legacy `norea-folder:<id>` placeholder whose stored
number is outside the new catalog range. Exact source paths and placeholders at
the current chapter number take precedence. Ambiguous IDs are rejected.

A plugin that corrects already published chapter numbers must import the external
`@norea/host-capabilities` module and require its named
`sourceChapterNumberReconciliationVersion` export to equal `1` during module
initialization. The host returns a frozen capability object. Keep this module
external in the plugin bundle: older hosts reject the unknown module before
replacing an installed plugin. App version strings and optional item fields do
not provide that protection. Corrections require disjoint positive safe integer
number sets, at most 10000 mappings, and actual source paths of at most 4096
characters. Ordinary unchanged zero/fractional chapters remain supported.
This adds no source request.

`ChapterItem.chapterNumber` is a stable source-owned order key unique within a
novel. It must be a nonnegative decimal number; fractions are supported.
`ChapterItem.path` may be an absolute URL, relative path, or opaque
encoded payload. Secrets must remain in private plugin inputs or request init
objects and must not be written into paths or stored content.

`NovelItem.path` identifies a work within its plugin. The plugin must provide
a source-relative path such as `/novel/123456` or
`/webtoon/list?titleId=650305`, or an opaque plugin identifier. It must exclude
the source base URL. The app copies this value unchanged into work identity,
lookup, parsing, and metadata, preserving query strings, fragments, and encoding.
Plugins accept that same identifier in `parseNovel`, `parseNovelSince`, and
`parsePage`, and resolve source requests against their current `getBaseUrl()`.
Changing the source domain therefore keeps the work identity.
The requested item's path remains the stored identity; the `SourceNovel.path`
returned by parsing does not rename it.

`SourceNovel.novelId` is required from both `parseNovel` and `parseNovelSince`.
The plugin owns its stability and uniqueness within that plugin, including
case-insensitive filesystems. Return the site's work ID, or a plugin-owned
composite ID when one source needs multiple keys. The host stores it verbatim:
`contents/<pluginId>/<novelId>/<chapterNumber>/`. Work and chapter titles do not
participate in paths, and source paths remain separate. The ID must be a single
portable directory name of at most 240 UTF-8 bytes. Leading dots or spaces,
trailing dots or spaces, control characters, `<>:"/\\|?*`, Windows reserved
names, and `.tmp`, `.bak`, `.part`, `.partial`, or `.norea-sync-backup` suffixes
are invalid. The host rejects missing or unsafe IDs, collisions with another
source path, and changes to an existing work's ID. No host hash or sanitized
source-path fallback is generated.

`SourceNovel.status` is required from both `parseNovel` and `parseNovelSince` and
must be one of the `NovelStatus` constants from `@libs/novelStatus`
(`"Ongoing"`, `"Completed"`, `"On Hiatus"`, or `"Cancelled"`). The host rejects
missing or unrecognized status values; when a source does not publish a more
specific state, return `NovelStatus.Ongoing`. `SourceNovel.rating` is an optional finite number
from 0 to 5. The host stores both with the work metadata and rejects ratings
outside that range. A partial metadata refresh preserves an existing rating when
the source omits it; a full replacement clears an omitted rating.

## Example

```ts
class ExampleSource implements Plugin.PluginBase {
  apiVersion = Plugin.API_VERSION;

  getChapterAcquisitionPlan(
    chapterPath: string,
  ): Plugin.ChapterAcquisitionPlan {
    return {
      type: "page",
      url: new URL(chapterPath, this.getBaseUrl()).href,
      contentSelector: "article.chapter-content",
      excludeSelectors: [".advertisement"],
      loadStrategy: "network-idle",
    };
  }
}
```

For PDF chapters:

```ts
getChapterAcquisitionPlan(): Plugin.ChapterAcquisitionPlan {
  return { type: "resource" };
}

async getChapterResource(
  chapterPath: string,
): Promise<Plugin.ChapterResource> {
  const response = await fetchApi(chapterPath);
  const bytes = await response.arrayBuffer();
  return {
    type: "binary",
    contentType: "pdf",
    mediaType: "application/pdf",
    bytes,
    byteLength: bytes.byteLength,
  };
}
```
