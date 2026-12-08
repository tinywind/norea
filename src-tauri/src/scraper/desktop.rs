//! Desktop implementation of the scraper commands; see the parent module docs.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
#[cfg(target_os = "windows")]
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::{webview::PageLoadEvent, LogicalPosition, LogicalSize, Rect, Webview, WebviewBuilder};
use tauri::{AppHandle, Url};
use tauri::{Manager, WebviewUrl};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use tokio::time::timeout;
#[cfg(target_os = "windows")]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2Profile2, ICoreWebView2_13, ICoreWebView2_2,
    COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE,
};
#[cfg(target_os = "windows")]
use webview2_com::{
    take_pwstr, AddScriptToExecuteOnDocumentCreatedCompletedHandler,
    ClearBrowsingDataCompletedHandler, CoTaskMemPWSTR, GetCookiesCompletedHandler,
};
#[cfg(target_os = "windows")]
use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};

use super::scripts::{
    build_webview_fetch_cancel_script, build_webview_fetch_cleanup_script,
    build_webview_fetch_poll_script, build_webview_fetch_start_script, SCRAPER_INIT_SCRIPT,
};
use super::{CapturedResourceHandleResult, FetchInit, FetchResult};

const SCRAPER_LABEL: &str = "scraper";
const SCRAPER_BLANK_URL: &str = "about:blank";
const SCRAPER_HIDE_BLANK_TIMEOUT: Duration = Duration::from_secs(5);
const EXTRACT_RESULT_HASH_MARKER: &str = "#__norea_result__=";

/// Local HTML file served by Vite (dev) / bundled in dist/ (prod).
/// Using `WebviewUrl::App` gives the scraper a stable Tauri-served
/// origin so any IPC the page does (none today, but future-proof)
/// passes Tauri's Origin handshake.
const SCRAPER_HOMEPAGE_PATH: &str = "scraper.html";
static FETCH_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Static result bridge injected at scraper webview creation. Request-provided
/// executable code is never read from URL fragments or `window.name`. On Windows
/// a per-request WebView2 document-start script is registered through the native
/// API; other desktop platforms transport only an opaque request id.

type ScraperWebview = Webview<tauri::Wry>;

#[derive(Clone, Debug)]
struct ScraperEntry {
    label: String,
    source_id: String,
    user_agent: Option<String>,
}

struct PendingNavigation {
    request_id: u64,
    requested_url: String,
    started: bool,
    sender: oneshot::Sender<String>,
}

/// Lazily-created scraper WebViews keyed by scraper executor id.
#[derive(Default)]
pub struct ScraperState {
    executor_locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    webviews: Mutex<HashMap<String, ScraperEntry>>,
    visible_key: Mutex<Option<String>>,
    /// Last URL the visible site browser navigated to, for diagnostics.
    last_navigated: Mutex<Option<String>>,
    /// Pending fetch-completion waiters keyed by request id. The in-page fetch
    /// script navigates to the result sentinel (intercepted in `on_navigation`)
    /// to wake the awaiting request, replacing the per-request poll loop.
    pending_completions: Mutex<HashMap<String, oneshot::Sender<()>>>,
    /// Active site-browser navigation waiter for each executor. Page-load
    /// callbacks complete the waiter only after a navigation started while it
    /// was registered, so a late finish from the initial scraper page cannot
    /// satisfy a later request.
    pending_navigations: Mutex<HashMap<String, PendingNavigation>>,
    /// Monotonic cancellation generation per executor. A request snapshots the
    /// generation before waiting for the executor lock and rejects itself if a
    /// cancellation advanced it while queued or in flight.
    cancel_generations: Mutex<HashMap<String, Arc<AtomicU64>>>,
    captured_resources: Arc<crate::webview_resource_capture::CapturedResourceStore>,
    vpn_generation: AtomicU64,
    #[cfg(target_os = "windows")]
    vpn_profile_generations: Mutex<HashMap<String, Arc<AsyncMutex<u64>>>>,
    #[cfg(target_os = "windows")]
    resource_capture_handlers: Mutex<HashSet<String>>,
}

const HIDDEN_SIZE: f64 = 1.0;
const HIDDEN_POSITION: f64 = -10_000.0;
const BACKGROUND_RENDER_WIDTH: f64 = 1280.0;
const BACKGROUND_RENDER_HEIGHT: f64 = 900.0;
const SCRAPER_SENTINEL_HOST: &str = "norea.localhost";
const SCRAPER_RESULT_PATH_PREFIX: &str = "/__norea_scraper_result__/";
const IMMEDIATE_EXECUTOR: &str = "immediate";
const RESOURCE_CAPTURE_QUIET_PERIOD: Duration = Duration::from_millis(750);
const SCRAPER_COOKIE_CLEAR_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(target_os = "windows")]
const SCRAPER_CACHE_CLEAR_TIMEOUT: Duration = Duration::from_secs(30);
const SOURCE_PROFILE_DIRECTORY_NAME_LENGTH: usize = 64;

fn log_windows_scraper_event(message: &str) {
    if cfg!(target_os = "windows") {
        log::trace!("[scraper:windows] {message}");
    }
}

/// Parse the fetch-completion sentinel a page navigates to when its browser
/// fetch settles, returning the request id it carries. The sentinel is
/// intercepted (and cancelled) in `on_navigation`, so it never actually leaves
/// the source document.
fn scraper_result_request_id(url: &Url) -> Option<String> {
    if url.scheme() == "https"
        && url.host_str() == Some(SCRAPER_SENTINEL_HOST)
        && url.path().starts_with(SCRAPER_RESULT_PATH_PREFIX)
    {
        let encoded = url.path().strip_prefix(SCRAPER_RESULT_PATH_PREFIX)?;
        return decode_uri_component(encoded).ok();
    }
    None
}

fn register_completion(state: &ScraperState, request_id: &str) -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel();
    state
        .pending_completions
        .lock()
        .expect("scraper pending completions mutex")
        .insert(request_id.to_string(), tx);
    rx
}

fn fire_completion(state: &ScraperState, request_id: &str) {
    let sender = state
        .pending_completions
        .lock()
        .expect("scraper pending completions mutex")
        .remove(request_id);
    if let Some(tx) = sender {
        let _ = tx.send(());
    }
}

/// Removes a pending completion waiter on every exit path of the awaiting
/// request (success, error, timeout, early return) so a missed signal cannot
/// leak a map entry.
struct CompletionGuard<'a> {
    state: &'a ScraperState,
    request_id: String,
}

impl Drop for CompletionGuard<'_> {
    fn drop(&mut self) {
        self.state
            .pending_completions
            .lock()
            .expect("scraper pending completions mutex")
            .remove(&self.request_id);
    }
}

fn register_navigation(
    state: &ScraperState,
    executor: &str,
    request_id: u64,
    requested_url: &str,
) -> oneshot::Receiver<String> {
    let (tx, rx) = oneshot::channel();
    state
        .pending_navigations
        .lock()
        .expect("scraper pending navigations mutex")
        .insert(
            executor.to_string(),
            PendingNavigation {
                request_id,
                requested_url: requested_url.to_string(),
                started: false,
                sender: tx,
            },
        );
    rx
}

fn record_navigation_page_load(
    state: &ScraperState,
    executor: &str,
    event: PageLoadEvent,
    url: &Url,
) {
    let completion = {
        let mut pending = state
            .pending_navigations
            .lock()
            .expect("scraper pending navigations mutex");
        match event {
            PageLoadEvent::Started => {
                let Some(navigation) = pending.get_mut(executor) else {
                    return;
                };
                if navigation.requested_url == SCRAPER_BLANK_URL
                    && url.as_str() != SCRAPER_BLANK_URL
                {
                    return;
                }
                navigation.started = true;
                let requested_url = scraper_url_for_log(&navigation.requested_url);
                let event_url = scraper_url_for_log(url.as_str());
                log::trace!(
                    "[scraper:navigate] page started executor={executor} request_id={} requested_url={requested_url} event_url={event_url}",
                    navigation.request_id,
                );
                None
            }
            PageLoadEvent::Finished => pending
                .get(executor)
                .is_some_and(|navigation| {
                    navigation.started
                        && (navigation.requested_url != SCRAPER_BLANK_URL
                            || url.as_str() == SCRAPER_BLANK_URL)
                })
                .then(|| pending.remove(executor))
                .flatten(),
        }
    };
    if let Some(navigation) = completion {
        let requested_url = scraper_url_for_log(&navigation.requested_url);
        let final_url = scraper_url_for_log(url.as_str());
        log::trace!(
            "[scraper:navigate] page finished executor={executor} request_id={} requested_url={requested_url} final_url={final_url}",
            navigation.request_id,
        );
        let _ = navigation.sender.send(url.to_string());
    }
}

async fn wait_for_hidden_blank_page(completion: oneshot::Receiver<String>) -> Result<(), String> {
    match timeout(SCRAPER_HIDE_BLANK_TIMEOUT, completion).await {
        Ok(Ok(url)) if url == SCRAPER_BLANK_URL => Ok(()),
        Ok(Ok(url)) => Err(format!(
            "scraper_hide: blank navigation finished at {}",
            scraper_url_for_log(&url)
        )),
        Ok(Err(_)) => Err("scraper_hide: blank page-load completion dropped".to_string()),
        Err(_) => Err(format!(
            "scraper_hide: blank navigation timed out after {}ms",
            SCRAPER_HIDE_BLANK_TIMEOUT.as_millis()
        )),
    }
}

struct NavigationGuard<'a> {
    state: &'a ScraperState,
    executor: String,
    request_id: u64,
}

impl Drop for NavigationGuard<'_> {
    fn drop(&mut self) {
        let mut pending = self
            .state
            .pending_navigations
            .lock()
            .expect("scraper pending navigations mutex");
        if pending
            .get(&self.executor)
            .is_some_and(|navigation| navigation.request_id == self.request_id)
        {
            pending.remove(&self.executor);
        }
    }
}

fn normalize_user_agent(user_agent: Option<String>) -> Option<String> {
    user_agent.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn normalize_source_id(source_id: Option<&str>) -> Result<String, String> {
    let source_id = source_id.unwrap_or_default();
    if source_id.trim().is_empty() {
        return Err("scraper: source id is required for browser profile isolation".to_string());
    }
    if source_id.len() > 512 {
        return Err("scraper: source id exceeds the 512-byte limit".to_string());
    }
    Ok(source_id.to_string())
}

fn source_profile_key(source_id: &str) -> String {
    Sha256::digest(source_id.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn source_profiles_data_directory(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|err| format!("scraper: resolve app data directory: {err}"))?
        .join("scraper-profiles"))
}

fn source_profile_data_directory(app: &AppHandle, source_id: &str) -> Result<PathBuf, String> {
    Ok(source_profiles_data_directory(app)?.join(source_profile_key(source_id)))
}

fn is_source_profile_directory_name(name: &OsStr) -> bool {
    name.to_str().is_some_and(|name| {
        name.len() == SOURCE_PROFILE_DIRECTORY_NAME_LENGTH
            && name
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    })
}

fn source_profile_directories(root: &Path) -> Result<Vec<PathBuf>, String> {
    let root_metadata = match fs::symlink_metadata(root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(format!(
                "scraper_clear_cache: inspect profile root '{}': {error}",
                root.display()
            ));
        }
    };
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(format!(
            "scraper_clear_cache: profile root is not a normal directory: '{}'",
            root.display()
        ));
    }

    let entries = fs::read_dir(root).map_err(|error| {
        format!(
            "scraper_clear_cache: read profile root '{}': {error}",
            root.display()
        )
    })?;
    let mut profiles = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| {
            format!(
                "scraper_clear_cache: read profile entry in '{}': {error}",
                root.display()
            )
        })?;
        if !is_source_profile_directory_name(&entry.file_name()) {
            continue;
        }
        let file_type = entry.file_type().map_err(|error| {
            format!(
                "scraper_clear_cache: inspect profile entry '{}': {error}",
                entry.path().display()
            )
        })?;
        if !file_type.is_symlink() && file_type.is_dir() {
            profiles.push(entry.path());
        }
    }
    profiles.sort_unstable();
    Ok(profiles)
}

fn normalize_scraper_executor(queue: Option<&str>) -> Result<String, String> {
    let executor = queue.unwrap_or(IMMEDIATE_EXECUTOR);
    if executor == "mainForeground" {
        return Ok(IMMEDIATE_EXECUTOR.to_string());
    }
    if executor == IMMEDIATE_EXECUTOR {
        return Ok(executor.to_string());
    }
    if let Some(index) = executor
        .strip_prefix("pool:")
        .or_else(|| executor.strip_prefix("search:"))
    {
        if !index.is_empty() && index.chars().all(|c| c.is_ascii_digit()) {
            return Ok(executor.to_string());
        }
    }
    Err(format!("scraper: unknown executor '{executor}'"))
}

fn scraper_executor_lock(state: &ScraperState, executor: &str) -> Arc<AsyncMutex<()>> {
    let mut locks = state
        .executor_locks
        .lock()
        .expect("scraper executor locks mutex");
    locks
        .entry(executor.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

fn scraper_executor_cancel_generation(state: &ScraperState, executor: &str) -> Arc<AtomicU64> {
    let mut generations = state
        .cancel_generations
        .lock()
        .expect("scraper cancel generations mutex");
    generations
        .entry(executor.to_string())
        .or_insert_with(|| Arc::new(AtomicU64::new(0)))
        .clone()
}

fn ensure_executor_generation(
    generation: &AtomicU64,
    expected: u64,
    operation: &str,
    executor: &str,
) -> Result<(), String> {
    if generation.load(Ordering::Acquire) != expected {
        return Err(format!(
            "scraper:{operation}: Request cancelled for executor {executor}"
        ));
    }
    Ok(())
}

fn ensure_executor_not_visible_browser(
    state: &ScraperState,
    operation: &str,
    executor: &str,
) -> Result<(), String> {
    let is_visible_browser = state
        .visible_key
        .lock()
        .expect("scraper visible_key mutex")
        .as_deref()
        == Some(executor);
    if is_visible_browser {
        return Err(format!(
            "scraper:{operation}: site browser is still visible on executor {executor}"
        ));
    }
    Ok(())
}

async fn wait_for_navigation_completion(
    mut completion: oneshot::Receiver<String>,
    generation: &AtomicU64,
    expected_generation: u64,
    executor: &str,
    wait: Duration,
) -> Result<String, String> {
    let started = Instant::now();
    loop {
        ensure_executor_generation(generation, expected_generation, "navigate", executor)?;
        let remaining = wait.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err(format!(
                "scraper_navigate: timeout after {}ms",
                wait.as_millis()
            ));
        }
        tokio::select! {
            result = &mut completion => {
                ensure_executor_generation(
                    generation,
                    expected_generation,
                    "navigate",
                    executor,
                )?;
                return result.map_err(|_| {
                    "scraper_navigate: page-load completion dropped".to_string()
                });
            }
            _ = tokio::time::sleep(remaining.min(Duration::from_millis(100))) => {}
        }
    }
}

fn stop_scraper_loading(scraper: &ScraperWebview) {
    let _ = scraper.eval(
        r#"(function () {
  try { window.stop(); } catch (error) {}
})();"#
            .to_string(),
    );
}

fn scraper_label_from_key(key: &str) -> String {
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    format!("{SCRAPER_LABEL}-{:016x}", hasher.finish())
}

fn scraper_initialization_script(app_url: Option<&Url>) -> String {
    let app_origin_json =
        serde_json::json!(app_url.map(|url| url.origin().ascii_serialization())).to_string();
    SCRAPER_INIT_SCRIPT.replace("__NOREA_APP_ORIGIN_JSON__", &app_origin_json)
}

async fn scraper_handle_for_key(
    app: &AppHandle,
    state: &ScraperState,
    key: &str,
    source_id: &str,
    user_agent: Option<&str>,
) -> Result<ScraperWebview, String> {
    let scraper = create_scraper_handle_for_key(app, state, key, source_id, user_agent)?;
    #[cfg(target_os = "windows")]
    reset_windows_vpn_profile_if_needed(&scraper, state, source_id).await?;
    Ok(scraper)
}

fn create_scraper_handle_for_key(
    app: &AppHandle,
    state: &ScraperState,
    key: &str,
    source_id: &str,
    user_agent: Option<&str>,
) -> Result<ScraperWebview, String> {
    let existing_entry = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .get(key)
        .cloned();
    if let Some(existing_entry) = existing_entry {
        if existing_entry.source_id != source_id {
            close_scraper_webview_for_key(app, state, key, "source profile switch", false)?;
        } else {
            if existing_entry.user_agent.as_deref() != user_agent {
                log::warn!(
                    "[scraper] queue {key} already has a WebView user agent; keeping the existing queue WebView"
                );
            }
            if let Some(webview) = app.get_webview(&existing_entry.label) {
                log_windows_scraper_event("handle_for_key registered webview found");
                return Ok(webview);
            }
            log_windows_scraper_event("handle_for_key registered webview missing");
            state
                .webviews
                .lock()
                .expect("scraper webviews mutex")
                .remove(key);
            #[cfg(target_os = "windows")]
            state
                .resource_capture_handlers
                .lock()
                .expect("scraper resource capture handlers mutex")
                .remove(key);
        }
    }

    let label = scraper_label_from_key(&format!("{key}:{}", source_profile_key(source_id)));
    log::trace!("[scraper] handle_for_key computed key={key} label={label}");
    if let Some(webview) = app.get_webview(&label) {
        log_windows_scraper_event("handle_for_key unregistered webview found");
        state
            .webviews
            .lock()
            .expect("scraper webviews mutex")
            .insert(
                key.to_string(),
                ScraperEntry {
                    label,
                    source_id: source_id.to_string(),
                    user_agent: user_agent.map(str::to_string),
                },
            );
        return Ok(webview);
    }

    log_windows_scraper_event("handle_for_key get main window");
    let main_window = app
        .get_window("main")
        .ok_or_else(|| "scraper: main window missing".to_string())?;
    log_windows_scraper_event("handle_for_key build child webview");
    let app_for_navigation = app.clone();
    #[cfg(target_os = "windows")]
    let key_for_navigation = key.to_string();
    #[cfg(target_os = "windows")]
    let source_id_for_navigation = source_id.to_string();
    let app_for_page_load = app.clone();
    let key_for_page_load = key.to_string();
    let initialization_script = scraper_initialization_script(app.config().build.dev_url.as_ref());
    let data_directory = source_profile_data_directory(app, source_id)?;
    #[cfg(target_os = "windows")]
    if let Err(error) =
        crate::webview_resource_capture::remove_legacy_chapter_page_cache(&data_directory)
    {
        log::warn!("[scraper] legacy chapter page cache cleanup skipped: {error}");
    }
    let mut builder = WebviewBuilder::new(
        label.clone(),
        WebviewUrl::App(PathBuf::from(SCRAPER_HOMEPAGE_PATH)),
    )
    .focused(false)
    .on_navigation(move |url| {
        if let Some(request_id) = scraper_result_request_id(url) {
            let state = app_for_navigation.state::<ScraperState>();
            fire_completion(&state, &request_id);
            return false;
        }
        #[cfg(target_os = "windows")]
        {
            let state = app_for_navigation.state::<ScraperState>();
            begin_visible_user_navigation_resource_capture(
                &state,
                &key_for_navigation,
                &source_id_for_navigation,
            );
        }
        true
    })
    .on_page_load(move |_webview, payload| {
        let state = app_for_page_load.state::<ScraperState>();
        record_navigation_page_load(&state, &key_for_page_load, payload.event(), payload.url());
    })
    .initialization_script(initialization_script)
    .data_directory(data_directory);
    #[cfg(target_os = "windows")]
    {
        let vpn = app.state::<crate::plugin_vpn::PluginVpnState>();
        let browser_args = crate::plugin_vpn::windows_webview_browser_args(None, vpn.proxy_port())?;
        builder = builder.additional_browser_args(&browser_args);
    }
    if let Some(user_agent) = user_agent {
        builder = builder.user_agent(user_agent);
    }
    log_windows_scraper_event("handle_for_key add_child start");
    let webview = match main_window.add_child(
        builder,
        LogicalPosition::new(HIDDEN_POSITION, HIDDEN_POSITION),
        LogicalSize::new(HIDDEN_SIZE, HIDDEN_SIZE),
    ) {
        Ok(webview) => webview,
        Err(err) => {
            if let Some(webview) = app.get_webview(&label) {
                log::warn!(
                    "[scraper] add_child raced with an existing WebView for {key}; reusing label {label}: {err}"
                );
                state
                    .webviews
                    .lock()
                    .expect("scraper webviews mutex")
                    .insert(
                        key.to_string(),
                        ScraperEntry {
                            label,
                            source_id: source_id.to_string(),
                            user_agent: user_agent.map(str::to_string),
                        },
                    );
                return Ok(webview);
            }
            return Err(format!("scraper: add_child for {key}: {err}"));
        }
    };
    log_windows_scraper_event("handle_for_key add_child complete");
    webview
        .hide()
        .map_err(|err| format!("scraper: hide after init for {key}: {err}"))?;
    log_windows_scraper_event("handle_for_key initial hide complete");
    state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .insert(
            key.to_string(),
            ScraperEntry {
                label,
                source_id: source_id.to_string(),
                user_agent: user_agent.map(str::to_string),
            },
        );
    log_windows_scraper_event("handle_for_key registered new webview");
    Ok(webview)
}

fn begin_navigation_resource_capture(state: &ScraperState, executor: &str, source_id: &str) -> u64 {
    state
        .captured_resources
        .register_source(executor, source_id);
    state.captured_resources.begin(executor)
}

#[cfg(any(target_os = "windows", test))]
fn begin_visible_user_navigation_resource_capture(
    state: &ScraperState,
    executor: &str,
    source_id: &str,
) -> Option<u64> {
    let is_visible = state
        .visible_key
        .lock()
        .expect("scraper visible_key mutex")
        .as_deref()
        == Some(executor);
    if !is_visible
        || state
            .pending_navigations
            .lock()
            .expect("scraper pending navigations mutex")
            .contains_key(executor)
    {
        return None;
    }
    Some(begin_navigation_resource_capture(
        state, executor, source_id,
    ))
}

#[cfg(target_os = "windows")]
async fn ensure_resource_capture_handler(
    scraper: &ScraperWebview,
    state: &ScraperState,
    executor: &str,
    source_id: &str,
) -> Result<(), String> {
    state
        .captured_resources
        .register_source(executor, source_id);
    if state
        .resource_capture_handlers
        .lock()
        .expect("scraper resource capture handlers mutex")
        .contains(executor)
    {
        return Ok(());
    }
    crate::webview_resource_capture::install_windows_capture(
        scraper,
        executor.to_string(),
        source_id.to_string(),
        Arc::clone(&state.captured_resources),
    )
    .await?;
    state
        .resource_capture_handlers
        .lock()
        .expect("scraper resource capture handlers mutex")
        .insert(executor.to_string());
    Ok(())
}

fn hide_scraper_surface_for_key(
    app: &AppHandle,
    state: &ScraperState,
    key: &str,
) -> Result<bool, String> {
    let mut hidden = false;
    if let Some(webview) = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .get(key)
        .cloned()
        .and_then(|entry| app.get_webview(&entry.label))
    {
        hide_scraper_webview(&webview)?;
        hidden = true;
    }
    Ok(hidden)
}

fn close_scraper_webview_for_key(
    app: &AppHandle,
    state: &ScraperState,
    key: &str,
    reason: &str,
    preserve_captured_resources: bool,
) -> Result<bool, String> {
    {
        let mut visible_key = state.visible_key.lock().expect("scraper visible_key mutex");
        if visible_key.as_deref() == Some(key) {
            *visible_key = None;
        }
    }
    let entry = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .get(key)
        .cloned();
    let webview = entry
        .as_ref()
        .and_then(|entry| app.get_webview(&entry.label));
    if let Some(webview) = &webview {
        webview
            .close()
            .map_err(|err| format!("scraper: close {reason} for {key}: {err}"))?;
    }
    state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .remove(key);
    if !preserve_captured_resources {
        state.captured_resources.clear(key);
    }
    #[cfg(target_os = "windows")]
    state
        .resource_capture_handlers
        .lock()
        .expect("scraper resource capture handlers mutex")
        .remove(key);
    Ok(webview.is_some())
}

fn set_webview_bounds(
    webview: &ScraperWebview,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    context: &str,
) -> Result<(), String> {
    if cfg!(target_os = "windows") {
        log::trace!(
            "[scraper:windows] set_webview_bounds context={context} x={x} y={y} width={width} height={height}"
        );
    }
    webview
        .set_bounds(Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(width, height).into(),
        })
        .map_err(|err| format!("scraper: set {context} bounds: {err}"))
}

fn hide_scraper_webview(webview: &ScraperWebview) -> Result<(), String> {
    log_windows_scraper_event("hide_scraper_webview start");
    set_webview_bounds(
        webview,
        HIDDEN_POSITION,
        HIDDEN_POSITION,
        HIDDEN_SIZE,
        HIDDEN_SIZE,
        "browser",
    )?;
    webview
        .hide()
        .map_err(|err| format!("scraper: hide: {err}"))?;
    log_windows_scraper_event("hide_scraper_webview complete");
    Ok(())
}

fn show_scraper_webview_for_background_render(webview: &ScraperWebview) -> Result<(), String> {
    log_windows_scraper_event("show_scraper_webview_for_background_render start");
    set_webview_bounds(
        webview,
        HIDDEN_POSITION,
        HIDDEN_POSITION,
        BACKGROUND_RENDER_WIDTH,
        BACKGROUND_RENDER_HEIGHT,
        "background",
    )?;
    webview
        .show()
        .map_err(|err| format!("scraper: show background render surface: {err}"))?;
    log_windows_scraper_event("show_scraper_webview_for_background_render complete");
    Ok(())
}

/// Verify the main window exists. Site scraper WebViews are created
/// lazily per plugin site when fetch or browsing needs them.
pub fn init_scraper(app: &AppHandle) -> Result<(), String> {
    app.get_window("main")
        .ok_or_else(|| "scraper: main window missing at setup".to_string())?;
    Ok(())
}

/// Manually open the scraper webview's devtools.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn scraper_open_devtools(app: AppHandle) -> Result<(), String> {
    let state = app.state::<ScraperState>();
    let visible_key = state
        .visible_key
        .lock()
        .expect("scraper visible_key mutex")
        .clone();
    let label = visible_key
        .as_ref()
        .and_then(|key| {
            state
                .webviews
                .lock()
                .expect("scraper webviews mutex")
                .get(key)
                .map(|entry| entry.label.clone())
        })
        .or_else(|| {
            state
                .webviews
                .lock()
                .expect("scraper webviews mutex")
                .values()
                .next()
                .map(|entry| entry.label.clone())
        })
        .ok_or_else(|| "scraper: no webview available for devtools".to_string())?;
    let scraper = app
        .get_webview(&label)
        .ok_or_else(|| format!("scraper: webview '{label}' missing"))?;
    scraper.open_devtools();
    Ok(())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub fn scraper_open_devtools(_app: AppHandle) -> Result<(), String> {
    Err("devtools only available in debug builds".to_string())
}

/// Reposition and resize the scraper child WebView inside the React overlay.
#[tauri::command]
pub async fn scraper_set_bounds(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    source_id: Option<String>,
    user_agent: Option<String>,
) -> Result<(), String> {
    let user_agent = normalize_user_agent(user_agent);
    let source_id = normalize_source_id(source_id.as_deref())?;
    if cfg!(target_os = "windows") {
        let url_for_log = scraper_url_for_log(&url);
        log::trace!(
            "[scraper:windows] scraper_set_bounds start url={url_for_log} x={x} y={y} width={width} height={height}"
        );
    }
    let executor_lock = scraper_executor_lock(&state, IMMEDIATE_EXECUTOR);
    let _executor_guard = executor_lock.lock().await;
    let key = IMMEDIATE_EXECUTOR.to_string();
    let scraper = scraper_handle_for_key(
        &app,
        &state,
        IMMEDIATE_EXECUTOR,
        &source_id,
        user_agent.as_deref(),
    )
    .await?;
    #[cfg(target_os = "windows")]
    {
        ensure_resource_capture_handler(&scraper, &state, IMMEDIATE_EXECUTOR, &source_id).await?;
        state.captured_resources.begin_or_resume(IMMEDIATE_EXECUTOR);
    }
    let previous_key = state
        .visible_key
        .lock()
        .expect("scraper visible_key mutex")
        .clone();
    if previous_key.as_deref() != Some(key.as_str()) {
        if let Some(previous_key) = previous_key {
            if let Some(previous) = state
                .webviews
                .lock()
                .expect("scraper webviews mutex")
                .get(&previous_key)
                .cloned()
                .and_then(|entry| app.get_webview(&entry.label))
            {
                hide_scraper_webview(&previous)?;
            }
        }
    }
    let safe_x = x.max(0.0);
    let safe_y = y.max(0.0);
    let safe_w = width.max(HIDDEN_SIZE);
    let safe_h = height.max(HIDDEN_SIZE);
    scraper
        .show()
        .map_err(|err| format!("scraper: show: {err}"))?;
    log_windows_scraper_event("scraper_set_bounds show complete");
    set_webview_bounds(&scraper, safe_x, safe_y, safe_w, safe_h, "browser")?;
    *state.visible_key.lock().expect("scraper visible_key mutex") = Some(key);
    log_windows_scraper_event("scraper_set_bounds complete");
    Ok(())
}

/// Collapse and hide the scraper when the modal closes.
#[tauri::command]
pub async fn scraper_hide(app: AppHandle) -> Result<(), String> {
    log_windows_scraper_event("scraper_hide start");
    let state = app.state::<ScraperState>();
    let visible_key = state
        .visible_key
        .lock()
        .expect("scraper visible_key mutex")
        .clone();
    let Some(visible_key) = visible_key else {
        log_windows_scraper_event("scraper_hide skipped: no visible key");
        return Ok(());
    };
    let executor_lock = scraper_executor_lock(&state, &visible_key);
    let _executor_guard = executor_lock.lock().await;
    let is_still_visible = {
        let mut current_key = state.visible_key.lock().expect("scraper visible_key mutex");
        if current_key.as_deref() == Some(visible_key.as_str()) {
            *current_key = None;
            true
        } else {
            false
        }
    };
    if !is_still_visible {
        log_windows_scraper_event("scraper_hide skipped: visible key changed");
        return Ok(());
    }
    state.captured_resources.stop(&visible_key);
    let webview = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .get(&visible_key)
        .cloned()
        .and_then(|entry| app.get_webview(&entry.label));
    *state
        .last_navigated
        .lock()
        .expect("scraper last_navigated mutex") = None;
    if !hide_scraper_surface_for_key(&app, &state, &visible_key)? {
        log_windows_scraper_event("scraper_hide skipped: visible webview missing");
    }
    if let Some(webview) = webview {
        stop_scraper_loading(&webview);
        let blank_url = Url::parse(SCRAPER_BLANK_URL)
            .map_err(|error| format!("scraper_hide: parse blank url: {error}"))?;
        let request_id = FETCH_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let completion = register_navigation(&state, &visible_key, request_id, SCRAPER_BLANK_URL);
        let _navigation_guard = NavigationGuard {
            state: state.inner(),
            executor: visible_key.clone(),
            request_id,
        };
        if let Err(error) = webview
            .navigate(blank_url)
            .map_err(|error| format!("scraper_hide: navigate to blank page: {error}"))
        {
            close_scraper_webview_for_key(
                &app,
                &state,
                &visible_key,
                "after blank navigation failure",
                true,
            )?;
            return Err(error);
        }
        if let Err(error) = wait_for_hidden_blank_page(completion).await {
            stop_scraper_loading(&webview);
            close_scraper_webview_for_key(
                &app,
                &state,
                &visible_key,
                "after blank navigation wait failure",
                true,
            )?;
            return Err(error);
        }
    }
    log_windows_scraper_event("scraper_hide complete");
    Ok(())
}

fn browser_http_origin(url: &Url) -> Option<String> {
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

fn scraper_url_for_log(_value: &str) -> String {
    // Never derive log output from an address. Request and queue identifiers in
    // adjacent fields provide correlation without retaining host, path, query,
    // fragment, credentials, malformed input, or a reversible digest.
    "<redacted-url>".to_string()
}

fn redact_urls_for_log(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut remaining = value;

    loop {
        let start = remaining.char_indices().find_map(|(index, _)| {
            let candidate = &remaining[index..];
            ["http://", "https://"]
                .into_iter()
                .any(|prefix| {
                    candidate
                        .get(..prefix.len())
                        .is_some_and(|value| value.eq_ignore_ascii_case(prefix))
                })
                .then_some(index)
        });
        let Some(start) = start else {
            output.push_str(remaining);
            break;
        };

        output.push_str(&remaining[..start]);
        let candidate = &remaining[start..];
        let end = candidate
            .char_indices()
            .skip(1)
            .find_map(|(index, character)| {
                (character.is_whitespace()
                    || matches!(character, '"' | '\'' | '<' | '>' | ')' | ']' | '}'))
                .then_some(index)
            })
            .unwrap_or(candidate.len());
        output.push_str(&scraper_url_for_log(&candidate[..end]));
        remaining = &candidate[end..];
    }

    output
}

/// Return the visible native WebView's current HTTP(S) origin.
#[tauri::command]
pub fn scraper_current_origin(
    app: AppHandle,
    source_id: Option<String>,
) -> Result<Option<String>, String> {
    Ok(scraper_current_url(app, source_id)?
        .and_then(|url| Url::parse(&url).ok())
        .and_then(|url| browser_http_origin(&url)))
}

/// Return the visible native WebView's current HTTP(S) address.
#[tauri::command]
pub fn scraper_current_url(
    app: AppHandle,
    source_id: Option<String>,
) -> Result<Option<String>, String> {
    let source_id = normalize_source_id(source_id.as_deref())?;
    let state = app.state::<ScraperState>();
    let visible_key = state
        .visible_key
        .lock()
        .expect("scraper visible_key mutex")
        .clone();
    let Some(visible_key) = visible_key else {
        return Ok(None);
    };
    let Some(entry) = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .get(&visible_key)
        .cloned()
    else {
        return Ok(None);
    };
    if entry.source_id != source_id {
        return Ok(None);
    }
    let Some(scraper) = app.get_webview(&entry.label) else {
        return Ok(None);
    };
    let url = scraper
        .url()
        .map_err(|err| format!("scraper_current_url: read current url: {err}"))?;
    Ok(browser_http_origin(&url).map(|_| url.to_string()))
}

/// Await completion of one WebView2 profile disk-cache clear operation.
#[cfg(any(target_os = "windows", test))]
async fn await_cache_clear_completion(
    receiver: oneshot::Receiver<Result<(), String>>,
    wait: Duration,
) -> Result<(), String> {
    timeout(wait, receiver)
        .await
        .map_err(|_| "scraper_clear_cache: WebView2 callback timed out".to_string())?
        .map_err(|_| "scraper_clear_cache: WebView2 callback dropped".to_string())?
}

#[cfg(target_os = "windows")]
async fn clear_windows_disk_cache(webview: &ScraperWebview) -> Result<(), String> {
    let (sender, receiver) = oneshot::channel::<Result<(), String>>();
    let sender = Arc::new(Mutex::new(Some(sender)));
    let sender_for_start = Arc::clone(&sender);

    webview
        .with_webview(move |platform_webview| {
            let sender_for_callback = Arc::clone(&sender_for_start);
            let start_result = (|| -> windows::core::Result<()> {
                let core = unsafe { platform_webview.controller().CoreWebView2()? };
                let core = core.cast::<ICoreWebView2_13>()?;
                let profile = unsafe { core.Profile()? }.cast::<ICoreWebView2Profile2>()?;
                let handler =
                    ClearBrowsingDataCompletedHandler::create(Box::new(move |error_code| {
                        let result = error_code.map_err(|error| {
                            format!(
                                "scraper_clear_cache: WebView2 disk cache callback failed: {error}"
                            )
                        });
                        if let Ok(mut sender) = sender_for_callback.lock() {
                            if let Some(sender) = sender.take() {
                                let _ = sender.send(result);
                            }
                        }
                        Ok(())
                    }));
                unsafe {
                    profile
                        .ClearBrowsingData(COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE, &handler)?;
                }
                Ok(())
            })();
            if let Err(error) = start_result {
                if let Ok(mut sender) = sender_for_start.lock() {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(Err(format!(
                            "scraper_clear_cache: start WebView2 disk cache clear: {error}"
                        )));
                    }
                }
            }
        })
        .map_err(|error| format!("scraper_clear_cache: dispatch WebView2 cache clear: {error}"))?;

    await_cache_clear_completion(receiver, SCRAPER_CACHE_CLEAR_TIMEOUT).await
}

#[cfg(target_os = "windows")]
fn temporary_cache_clear_webview(
    app: &AppHandle,
    data_directory: &Path,
) -> Result<ScraperWebview, String> {
    let main_window = app
        .get_window("main")
        .ok_or_else(|| "scraper_clear_cache: main window missing".to_string())?;
    let blank_url = Url::parse("about:blank")
        .map_err(|error| format!("scraper_clear_cache: parse blank url: {error}"))?;
    let label = format!(
        "{SCRAPER_LABEL}-cache-clear-{}",
        FETCH_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    );
    let vpn = app.state::<crate::plugin_vpn::PluginVpnState>();
    let browser_args = crate::plugin_vpn::windows_webview_browser_args(None, vpn.proxy_port())?;
    let builder = WebviewBuilder::new(label, WebviewUrl::External(blank_url))
        .focused(false)
        .data_directory(data_directory.to_path_buf())
        .additional_browser_args(&browser_args);
    let webview = main_window
        .add_child(
            builder,
            LogicalPosition::new(HIDDEN_POSITION, HIDDEN_POSITION),
            LogicalSize::new(HIDDEN_SIZE, HIDDEN_SIZE),
        )
        .map_err(|error| {
            format!(
                "scraper_clear_cache: create temporary WebView for '{}': {error}",
                data_directory.display()
            )
        })?;
    if let Err(error) = webview.hide() {
        let _ = webview.close();
        return Err(format!(
            "scraper_clear_cache: hide temporary WebView for '{}': {error}",
            data_directory.display()
        ));
    }
    Ok(webview)
}

#[cfg(target_os = "windows")]
async fn clear_windows_source_profile_cache(
    app: &AppHandle,
    data_directory: &Path,
    live_webview: Option<ScraperWebview>,
) -> Result<(), String> {
    let temporary = live_webview.is_none();
    let webview = match live_webview {
        Some(webview) => webview,
        None => temporary_cache_clear_webview(app, data_directory)?,
    };
    let clear_result = clear_windows_disk_cache(&webview).await;
    let close_result = if temporary {
        webview.close().map_err(|error| {
            format!(
                "scraper_clear_cache: close temporary WebView for '{}': {error}",
                data_directory.display()
            )
        })
    } else {
        Ok(())
    };
    match (clear_result, close_result) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(clear_error), Ok(())) => Err(clear_error),
        (Ok(()), Err(close_error)) => Err(close_error),
        (Err(clear_error), Err(close_error)) => Err(format!("{clear_error}; {close_error}")),
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn scraper_clear_cache(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
) -> Result<(), String> {
    let profile_root = source_profiles_data_directory(&app)?;
    let mut errors = Vec::new();
    let mut executor_keys = state
        .executor_locks
        .lock()
        .expect("scraper executor locks mutex")
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    executor_keys.extend(
        state
            .webviews
            .lock()
            .expect("scraper webviews mutex")
            .keys()
            .cloned(),
    );
    executor_keys.sort_unstable();
    executor_keys.dedup();
    let executor_locks = executor_keys
        .iter()
        .map(|key| scraper_executor_lock(&state, key))
        .collect::<Vec<_>>();
    let mut _executor_guards = Vec::with_capacity(executor_locks.len());
    for lock in executor_locks {
        _executor_guards.push(lock.lock_owned().await);
    }
    let live_keys = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    for key in live_keys {
        state.captured_resources.stop(&key);
        if let Err(error) =
            close_scraper_webview_for_key(&app, &state, &key, "for cache clear", true)
        {
            errors.push(error);
        }
    }
    let profiles = match source_profile_directories(&profile_root) {
        Ok(profiles) => profiles,
        Err(error) => {
            errors.push(error);
            Vec::new()
        }
    };
    for profile in &profiles {
        if let Err(error) = clear_windows_source_profile_cache(&app, profile, None).await {
            errors.push(error);
        }
        if let Err(error) =
            crate::webview_resource_capture::remove_legacy_chapter_page_cache(profile)
        {
            errors.push(error);
        }
    }
    state.captured_resources.clear_all();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn scraper_clear_cache(
    _app: AppHandle,
    _state: tauri::State<'_, ScraperState>,
) -> Result<(), String> {
    Err("scraper_clear_cache is only available on Windows".to_string())
}

#[cfg(any(target_os = "windows", test))]
fn is_vpn_challenge_cookie(name: &str) -> bool {
    matches!(
        name,
        "cf_clearance" | "__cf_bm" | "__cfwaitingroom" | "_cfuvid"
    ) || name.starts_with("cf_chl_")
        || name.starts_with("__cf_chl_")
}

#[cfg(any(target_os = "windows", test))]
fn invalidate_vpn_session(state: &ScraperState) -> Vec<String> {
    state.vpn_generation.fetch_add(1, Ordering::AcqRel);
    for generation in state
        .cancel_generations
        .lock()
        .expect("scraper cancel generations mutex")
        .values()
    {
        generation.fetch_add(1, Ordering::AcqRel);
    }
    state.captured_resources.clear_all();
    state
        .pending_navigations
        .lock()
        .expect("scraper pending navigations mutex")
        .clear();
    state
        .pending_completions
        .lock()
        .expect("scraper pending completions mutex")
        .clear();
    *state
        .last_navigated
        .lock()
        .expect("scraper last_navigated mutex") = None;
    state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .keys()
        .cloned()
        .collect()
}

#[cfg(target_os = "windows")]
async fn reset_windows_vpn_profile_if_needed(
    scraper: &ScraperWebview,
    state: &ScraperState,
    source_id: &str,
) -> Result<(), String> {
    let profile = state
        .vpn_profile_generations
        .lock()
        .expect("scraper VPN profile generations mutex")
        .entry(source_id.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(0)))
        .clone();
    let mut applied = profile.lock().await;
    let generation = state.vpn_generation.load(Ordering::Acquire);
    if *applied == generation {
        return Ok(());
    }
    clear_windows_cookies(scraper, None, true).await?;
    clear_windows_disk_cache(scraper).await?;
    *applied = generation;
    Ok(())
}

/// Discard the previous VPN route page and challenge state while preserving source logins.
#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn scraper_reset_vpn_session(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
) -> Result<(), String> {
    let executors = invalidate_vpn_session(&state);
    for executor in executors {
        if let Some(scraper) = state
            .webviews
            .lock()
            .expect("scraper webviews mutex")
            .get(&executor)
            .and_then(|entry| app.get_webview(&entry.label))
        {
            stop_scraper_loading(&scraper);
        }
        let lock = scraper_executor_lock(&state, &executor);
        let _guard = timeout(SCRAPER_CACHE_CLEAR_TIMEOUT, lock.lock())
            .await
            .map_err(|_| format!("scraper_reset_vpn_session: executor {executor} did not stop"))?;
        let entry = state
            .webviews
            .lock()
            .expect("scraper webviews mutex")
            .get(&executor)
            .cloned();
        if let Some(scraper) = entry.and_then(|entry| app.get_webview(&entry.label)) {
            hide_scraper_webview(&scraper)?;
            let request_id = FETCH_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let completion = register_navigation(&state, &executor, request_id, SCRAPER_BLANK_URL);
            let _navigation_guard = NavigationGuard {
                state: state.inner(),
                executor: executor.clone(),
                request_id,
            };
            let blank = Url::parse(SCRAPER_BLANK_URL).map_err(|error| error.to_string())?;
            scraper
                .navigate(blank)
                .map_err(|error| format!("scraper_reset_vpn_session: navigate blank: {error}"))?;
            wait_for_hidden_blank_page(completion).await?;
        }
        let mut visible = state.visible_key.lock().expect("scraper visible_key mutex");
        if visible.as_deref() == Some(executor.as_str()) {
            *visible = None;
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn scraper_reset_vpn_session(
    _app: AppHandle,
    _state: tauri::State<'_, ScraperState>,
) -> Result<(), String> {
    Err("scraper_reset_vpn_session is only available on Windows".to_string())
}

/// Delete cookies available to one plugin URL from its isolated scraper profile.
#[cfg(any(target_os = "windows", test))]
async fn await_cookie_clear_completion(
    receiver: oneshot::Receiver<Result<usize, String>>,
    wait: Duration,
) -> Result<usize, String> {
    timeout(wait, receiver)
        .await
        .map_err(|_| "scraper_clear_cookies: WebView2 cookie callback timed out".to_string())?
        .map_err(|_| "scraper_clear_cookies: WebView2 cookie callback dropped".to_string())?
}

#[cfg(target_os = "windows")]
async fn clear_windows_cookies(
    webview: &ScraperWebview,
    url: Option<&Url>,
    challenge_only: bool,
) -> Result<usize, String> {
    let (sender, receiver) = oneshot::channel::<Result<usize, String>>();
    let sender = Arc::new(Mutex::new(Some(sender)));
    let sender_for_start = Arc::clone(&sender);
    let uri = HSTRING::from(url.map(Url::as_str).unwrap_or(""));

    webview
        .with_webview(move |platform_webview| {
            let sender_for_callback = Arc::clone(&sender_for_start);
            let start_result = (|| -> windows::core::Result<()> {
                let core = unsafe { platform_webview.controller().CoreWebView2()? };
                let core = core.cast::<ICoreWebView2_2>()?;
                let cookie_manager = unsafe { core.CookieManager()? };
                let callback_cookie_manager = cookie_manager.clone();
                let handler = GetCookiesCompletedHandler::create(Box::new(
                    move |error_code, cookies| {
                        let result = (|| -> Result<usize, String> {
                            error_code.map_err(|error| {
                                format!(
                                    "scraper_clear_cookies: WebView2 cookie query failed: {error}"
                                )
                            })?;
                            let cookies = cookies.ok_or_else(|| {
                                "scraper_clear_cookies: WebView2 returned no cookie list"
                                    .to_string()
                            })?;
                            let mut count = 0;
                            let mut removed = 0;
                            unsafe {
                                cookies.Count(&mut count).map_err(|error| {
                                    format!(
                                        "scraper_clear_cookies: read WebView2 cookie count: {error}"
                                    )
                                })?;
                                for index in 0..count {
                                    let cookie =
                                        cookies.GetValueAtIndex(index).map_err(|error| {
                                            format!(
                                                "scraper_clear_cookies: read WebView2 cookie: {error}"
                                            )
                                        })?;
                                    if challenge_only {
                                        let mut name = PWSTR::null();
                                        cookie.Name(&mut name).map_err(|error| {
                                            format!("scraper_reset_vpn_session: read cookie name: {error}")
                                        })?;
                                        if !is_vpn_challenge_cookie(&take_pwstr(name)) {
                                            continue;
                                        }
                                    }
                                    callback_cookie_manager
                                        .DeleteCookie(&cookie)
                                        .map_err(|error| {
                                            format!(
                                                "scraper_clear_cookies: delete WebView2 cookie: {error}"
                                            )
                                        })?;
                                    removed += 1;
                                }
                            }
                            Ok(removed)
                        })();
                        if let Ok(mut sender) = sender_for_callback.lock() {
                            if let Some(sender) = sender.take() {
                                let _ = sender.send(result);
                            }
                        }
                        Ok(())
                    },
                ));
                unsafe {
                    cookie_manager.GetCookies(PCWSTR::from_raw(uri.as_ptr()), &handler)?;
                }
                Ok(())
            })();
            if let Err(error) = start_result {
                if let Ok(mut sender) = sender_for_start.lock() {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(Err(format!(
                            "scraper_clear_cookies: start WebView2 cookie query: {error}"
                        )));
                    }
                }
            }
        })
        .map_err(|error| format!("scraper_clear_cookies: dispatch WebView2 query: {error}"))?;

    await_cookie_clear_completion(receiver, SCRAPER_COOKIE_CLEAR_TIMEOUT).await
}

#[tauri::command]
pub async fn scraper_clear_cookies(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    url: String,
    source_id: Option<String>,
    user_agent: Option<String>,
    queue: Option<String>,
) -> Result<usize, String> {
    let url_for_log = scraper_url_for_log(&url);
    let parsed: Url = url
        .parse()
        .map_err(|err| format!("scraper_clear_cookies: invalid url '{url_for_log}': {err}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(format!(
            "scraper_clear_cookies: expected an HTTP(S) plugin url, got '{url_for_log}'"
        ));
    }

    let source_id = normalize_source_id(source_id.as_deref())?;
    let queue = normalize_scraper_executor(queue.as_deref())?;
    let executor_lock = scraper_executor_lock(&state, &queue);
    let _executor_guard = timeout(SCRAPER_COOKIE_CLEAR_TIMEOUT, executor_lock.lock())
        .await
        .map_err(|_| "scraper_clear_cookies: scraper executor lock timed out".to_string())?;

    let user_agent = normalize_user_agent(user_agent);
    let scraper =
        scraper_handle_for_key(&app, &state, &queue, &source_id, user_agent.as_deref()).await?;

    #[cfg(target_os = "windows")]
    {
        clear_windows_cookies(&scraper, Some(&parsed), false).await
    }

    #[cfg(not(target_os = "windows"))]
    {
        let cookies = scraper.cookies_for_url(parsed).map_err(|err| {
            format!("scraper_clear_cookies: read cookies for '{url_for_log}': {err}")
        })?;
        let count = cookies.len();
        for cookie in cookies {
            scraper.delete_cookie(cookie).map_err(|err| {
                format!("scraper_clear_cookies: delete cookie for '{url_for_log}': {err}")
            })?;
        }
        Ok(count)
    }
}

/// Navigate the scraper Webview to `url`. Used by the in-app site
/// browser overlay so the user can log in / clear CF / interact
/// before sending plugin scrape requests.
#[tauri::command]
pub async fn scraper_navigate(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    url: String,
    source_id: Option<String>,
    user_agent: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<(), String> {
    let user_agent = normalize_user_agent(user_agent);
    let source_id = normalize_source_id(source_id.as_deref())?;
    let request_timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000).max(1));
    let request_started = Instant::now();
    let generation = scraper_executor_cancel_generation(&state, IMMEDIATE_EXECUTOR);
    let expected_generation = generation.load(Ordering::Acquire);
    let url_for_log = scraper_url_for_log(&url);
    if cfg!(target_os = "windows") {
        log::trace!(
            "[scraper:windows] scraper_navigate start url={url_for_log} timeout_ms={} ",
            request_timeout.as_millis(),
        );
    }
    let executor_lock = scraper_executor_lock(&state, IMMEDIATE_EXECUTOR);
    let _executor_guard = timeout(request_timeout, executor_lock.lock())
        .await
        .map_err(|_| {
            format!(
                "scraper_navigate: timeout waiting for executor after {}ms",
                request_timeout.as_millis()
            )
        })?;
    ensure_executor_generation(
        &generation,
        expected_generation,
        "navigate",
        IMMEDIATE_EXECUTOR,
    )?;
    let scraper = scraper_handle_for_key(
        &app,
        &state,
        IMMEDIATE_EXECUTOR,
        &source_id,
        user_agent.as_deref(),
    )
    .await?;
    #[cfg(target_os = "windows")]
    {
        ensure_resource_capture_handler(&scraper, &state, IMMEDIATE_EXECUTOR, &source_id).await?;
        begin_navigation_resource_capture(&state, IMMEDIATE_EXECUTOR, &source_id);
    }
    let parsed: Url = url
        .parse()
        .map_err(|err| format!("scraper_navigate: invalid url '{url_for_log}': {err}"))?;

    let ready_budget = request_timeout
        .saturating_sub(request_started.elapsed())
        .min(Duration::from_secs(5));
    if ready_budget.is_zero()
        || !wait_for_scraper_bridge_ready(
            &scraper,
            "navigate",
            ready_budget,
            &generation,
            expected_generation,
            IMMEDIATE_EXECUTOR,
        )
        .await?
    {
        stop_scraper_loading(&scraper);
        return Err(format!(
            "scraper_navigate: scraper bridge was not ready within {}ms",
            request_timeout.as_millis()
        ));
    }
    ensure_executor_generation(
        &generation,
        expected_generation,
        "navigate",
        IMMEDIATE_EXECUTOR,
    )?;

    let request_id = FETCH_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let completion = register_navigation(&state, IMMEDIATE_EXECUTOR, request_id, &url);
    let _navigation_guard = NavigationGuard {
        state: state.inner(),
        executor: IMMEDIATE_EXECUTOR.to_string(),
        request_id,
    };
    if let Err(err) = scraper.navigate(parsed) {
        return Err(format!(
            "scraper_navigate: {}",
            redact_urls_for_log(&err.to_string())
        ));
    }

    let remaining = request_timeout.saturating_sub(request_started.elapsed());
    let final_url = match wait_for_navigation_completion(
        completion,
        &generation,
        expected_generation,
        IMMEDIATE_EXECUTOR,
        remaining,
    )
    .await
    {
        Ok(final_url) => final_url,
        Err(err) => {
            stop_scraper_loading(&scraper);
            return Err(err);
        }
    };
    ensure_executor_generation(
        &generation,
        expected_generation,
        "navigate",
        IMMEDIATE_EXECUTOR,
    )?;
    let ready_budget = request_timeout.saturating_sub(request_started.elapsed());
    let document_ready = if ready_budget.is_zero() {
        false
    } else {
        timeout(ready_budget, document_is_ready(&scraper))
            .await
            .unwrap_or(false)
    };
    if !document_ready {
        stop_scraper_loading(&scraper);
        return Err(format!(
            "scraper_navigate: page finished without a ready document: {}",
            scraper_url_for_log(&final_url)
        ));
    }
    *state
        .last_navigated
        .lock()
        .expect("scraper last_navigated mutex") = Some(final_url);
    log_windows_scraper_event("scraper_navigate complete");
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebviewFetchScriptResult {
    ok: bool,
    status: Option<u16>,
    status_text: Option<String>,
    body_base64: Option<String>,
    headers: Option<HashMap<String, String>>,
    final_url: Option<String>,
    error: Option<String>,
}

async fn eval_json<T: DeserializeOwned>(
    scraper: &ScraperWebview,
    script: String,
) -> Result<T, String> {
    let (tx, rx) = oneshot::channel::<String>();
    let sender = Arc::new(Mutex::new(Some(tx)));
    let sender_for_callback = Arc::clone(&sender);

    scraper
        .eval_with_callback(script, move |payload| {
            if let Ok(mut guard) = sender_for_callback.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(payload);
                }
            }
        })
        .map_err(|err| format!("scraper: eval browser fetch script: {err}"))?;

    let payload = timeout(Duration::from_secs(5), rx)
        .await
        .map_err(|_| "scraper: eval browser fetch script timed out".to_string())?
        .map_err(|_| "scraper: eval browser fetch callback dropped".to_string())?;

    match serde_json::from_str::<T>(&payload) {
        Ok(value) => Ok(value),
        Err(first_err) => {
            let inner = serde_json::from_str::<String>(&payload)
                .map_err(|_| format!("scraper: eval returned invalid JSON: {first_err}"))?;
            serde_json::from_str::<T>(&inner)
                .map_err(|err| format!("scraper: eval returned invalid nested JSON: {err}"))
        }
    }
}

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

#[cfg(target_os = "windows")]
fn scraper_current_url_for_log(_scraper: &ScraperWebview) -> String {
    "<native_url_read_disabled_on_windows>".to_string()
}

#[cfg(not(target_os = "windows"))]
fn scraper_current_url_for_log(scraper: &ScraperWebview) -> String {
    scraper
        .url()
        .map(|url| scraper_url_for_log(url.as_str()))
        .unwrap_or_else(|err| format!("<unavailable: {err}>"))
}

fn fetch_init_for_log(init: &Option<FetchInit>) -> String {
    let Some(init) = init else {
        return "none".to_string();
    };
    let header_names: Vec<&String> = init
        .headers
        .as_ref()
        .map(|headers| headers.keys().collect())
        .unwrap_or_default();
    format!(
        "method={:?} header_names={:?} body_len={}",
        init.method.as_deref(),
        header_names,
        init.body.as_ref().map(|body| body.len()).unwrap_or(0)
    )
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);

    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);

        output.push(TABLE[(first >> 2) as usize] as char);
        output.push(TABLE[(((first & 0b0000_0011) << 4) | (second >> 4)) as usize] as char);
        if chunk.len() > 1 {
            output.push(TABLE[(((second & 0b0000_1111) << 2) | (third >> 6)) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(TABLE[(third & 0b0011_1111) as usize] as char);
        } else {
            output.push('=');
        }
    }

    output
}

#[cfg(any(test, target_os = "windows"))]
fn decode_base64(value: &str) -> Option<Vec<u8>> {
    fn sextet(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let bytes = value.as_bytes();
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut decoded = Vec::with_capacity(bytes.len() / 4 * 3);
    for (index, chunk) in bytes.chunks_exact(4).enumerate() {
        let last = index + 1 == bytes.len() / 4;
        let first = sextet(chunk[0])?;
        let second = sextet(chunk[1])?;
        decoded.push((first << 2) | (second >> 4));
        if chunk[2] == b'=' {
            if !last || chunk[3] != b'=' {
                return None;
            }
            continue;
        }
        let third = sextet(chunk[2])?;
        decoded.push((second << 4) | (third >> 2));
        if chunk[3] == b'=' {
            if !last {
                return None;
            }
            continue;
        }
        let fourth = sextet(chunk[3])?;
        decoded.push((third << 6) | fourth);
    }
    Some(decoded)
}

fn log_scraper_cookies(
    _scraper: &ScraperWebview,
    _queue: &str,
    _context: &str,
    _urls: Vec<(&'static str, String)>,
) {
}

async fn document_is_ready(scraper: &ScraperWebview) -> bool {
    let ready = eval_json::<String>(
        scraper,
        r#"(function () { return document.readyState || "loading"; })()"#.to_string(),
    )
    .await;
    matches!(ready.as_deref(), Ok("interactive" | "complete"))
}

async fn scraper_bridge_is_ready(scraper: &ScraperWebview) -> bool {
    let ready = eval_json::<bool>(
        scraper,
        r#"(function () {
  return !!(window.ReactNativeWebView &&
    typeof window.ReactNativeWebView.postMessage === "function");
})()"#
            .to_string(),
    )
    .await;
    ready.unwrap_or(false)
}

/// Exponential backoff for the readiness/challenge poll loops, capped so a long
/// wait emits far fewer main-thread evals than a fixed short interval.
fn next_poll_backoff(current: Duration, cap: Duration) -> Duration {
    (current * 2).min(cap)
}

async fn wait_for_scraper_bridge_ready(
    scraper: &ScraperWebview,
    operation: &str,
    timeout: Duration,
    generation: &AtomicU64,
    expected_generation: u64,
    executor: &str,
) -> Result<bool, String> {
    let started = Instant::now();
    let mut poll_interval = Duration::from_millis(100);
    let max_poll_interval = Duration::from_millis(500);

    while started.elapsed() < timeout {
        ensure_executor_generation(generation, expected_generation, operation, executor)?;
        if scraper_bridge_is_ready(scraper).await {
            return Ok(true);
        }
        ensure_executor_generation(generation, expected_generation, operation, executor)?;
        tokio::time::sleep(poll_interval).await;
        poll_interval = next_poll_backoff(poll_interval, max_poll_interval);
    }

    log::debug!("[scraper:{operation}] bridge readiness wait timed out");
    Ok(false)
}

const BROWSER_CHALLENGE_DETECTOR_SCRIPT: &str =
    include_str!("../../../src/lib/plugins/browser-challenge-detector.js");

async fn document_browser_challenge(scraper: &ScraperWebview) -> Option<String> {
    eval_json::<Option<String>>(
        scraper,
        format!("(function () {{ var detect = {BROWSER_CHALLENGE_DETECTOR_SCRIPT}; return detect(); }})()"),
    )
    .await
    .ok()
    .flatten()
}

fn browser_challenge_envelope(kind: &str, url: &str) -> String {
    serde_json::json!({
        "ok": false,
        "code": "manual-action-required",
        "error": "The source page requires manual action.",
        "challenge": {
            "kind": kind,
            "url": url,
        },
    })
    .to_string()
}

fn browser_challenge_url(scraper: &ScraperWebview, fallback: &str) -> String {
    let url = scraper
        .url()
        .map(|url| url.to_string())
        .unwrap_or_else(|_| fallback.to_string());
    clean_challenge_url(&url)
}

fn clean_challenge_url(value: &str) -> String {
    let Ok(mut url) = Url::parse(value) else {
        return value.to_string();
    };
    if url
        .fragment()
        .is_some_and(|fragment| fragment.starts_with("__norea_result__="))
    {
        url.set_fragment(None);
    }
    url.to_string()
}

fn origin_url(url: &Url) -> String {
    let host = url.host_str().unwrap_or("local");
    match url.port() {
        Some(port) => format!("{}://{}:{}/", url.scheme(), host, port),
        None => format!("{}://{}/", url.scheme(), host),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScraperContextDocument {
    url: String,
    ready: bool,
    time_origin: f64,
}

impl ScraperContextDocument {
    fn ready_url(&self) -> Option<Url> {
        let url = Url::parse(&self.url).ok()?;
        (self.ready && matches!(url.scheme(), "http" | "https")).then_some(url)
    }

    fn ready_url_after_navigation(&self, previous_time_origin: f64) -> Option<Url> {
        if self.time_origin == previous_time_origin {
            return None;
        }
        self.ready_url()
    }
}

#[derive(Debug, PartialEq)]
enum FetchContextAction {
    Wait,
    Navigate(Url),
    Ready(Option<String>),
}

struct FetchContextNavigation {
    context_url: Url,
    request_url: Url,
    previous_document_time_origin: f64,
    fallback_attempted: bool,
}

impl FetchContextNavigation {
    fn on_document(&mut self, document: &ScraperContextDocument) -> FetchContextAction {
        // Navigate is asynchronous; the previous ready document must not start a fetch
        // that the pending navigation would immediately discard.
        let Some(document_url) =
            document.ready_url_after_navigation(self.previous_document_time_origin)
        else {
            return FetchContextAction::Wait;
        };
        if same_origin(&document_url, &self.context_url) {
            return FetchContextAction::Ready(None);
        }
        if !self.fallback_attempted && self.request_url != self.context_url {
            self.fallback_attempted = true;
            self.previous_document_time_origin = document.time_origin;
            return FetchContextAction::Navigate(self.request_url.clone());
        }
        FetchContextAction::Ready(Some(document_url.to_string()))
    }
}

async fn scraper_context_document(
    scraper: &ScraperWebview,
) -> Result<Option<ScraperContextDocument>, String> {
    eval_json(
        scraper,
        r#"(function () {
  return {
    url: location.href,
    ready: document.readyState === "interactive" || document.readyState === "complete",
    timeOrigin: performance.timeOrigin
  };
})()"#
            .to_string(),
    )
    .await
}

fn fetch_url_after_prepared_context<'a>(
    url: &'a str,
    prepared_url: Option<&'a str>,
    init: &FetchInit,
) -> &'a str {
    let method = init.method.as_deref().unwrap_or("GET");
    if method.is_empty()
        || method.eq_ignore_ascii_case("GET")
        || method.eq_ignore_ascii_case("HEAD")
    {
        prepared_url.unwrap_or(url)
    } else {
        url
    }
}

fn prepare_fetch_redirect_headers(url: &str, fetch_url: &str, init: &mut FetchInit) {
    let (Ok(original), Ok(prepared)) = (Url::parse(url), Url::parse(fetch_url)) else {
        return;
    };
    if same_origin(&original, &prepared) {
        return;
    }
    // Match browser fetch redirects when context navigation selected the final URL.
    if let Some(headers) = init.headers.as_mut() {
        headers.retain(|name, _| !name.eq_ignore_ascii_case("authorization"));
    }
}

async fn prepare_fetch_context(
    scraper: &ScraperWebview,
    context_url: Option<&str>,
    request_url: &str,
    generation: &AtomicU64,
    expected_generation: u64,
    executor: &str,
) -> Result<Option<String>, String> {
    ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
    let Some(context_url) = context_url else {
        return Ok(None);
    };
    let context_url_for_log = scraper_url_for_log(context_url);
    let context_url = Url::parse(context_url).map_err(|err| {
        format!("scraper: invalid fetch context url '{context_url_for_log}': {err}")
    })?;
    let request_url = Url::parse(request_url)
        .map_err(|err| format!("scraper: invalid fetch request url: {err}"))?;
    let started = Instant::now();
    let deadline = Duration::from_secs(15);
    let mut poll_interval = Duration::from_millis(150);
    let document = loop {
        ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
        if let Some(document) = scraper_context_document(scraper).await? {
            break document;
        }
        if started.elapsed() >= deadline {
            return Err(format!(
                "scraper: timed out preparing fetch context {context_url_for_log}"
            ));
        }
        tokio::time::sleep(poll_interval).await;
        poll_interval = next_poll_backoff(poll_interval, Duration::from_millis(750));
    };
    if document
        .ready_url()
        .is_some_and(|url| same_origin(&url, &context_url))
    {
        return Ok(None);
    }

    let mut navigation = FetchContextNavigation {
        context_url: context_url.clone(),
        request_url,
        previous_document_time_origin: document.time_origin,
        fallback_attempted: false,
    };
    ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
    log::debug!("[scraper:fetch] prepare context navigate url={context_url_for_log}");
    scraper.navigate(context_url).map_err(|err| {
        format!(
            "scraper: navigate fetch context: {}",
            redact_urls_for_log(&err.to_string())
        )
    })?;

    poll_interval = Duration::from_millis(150);
    while started.elapsed() < deadline {
        ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
        tokio::time::sleep(poll_interval).await;
        poll_interval = next_poll_backoff(poll_interval, Duration::from_millis(750));
        let Some(document) = scraper_context_document(scraper).await? else {
            continue;
        };
        ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
        match navigation.on_document(&document) {
            FetchContextAction::Wait => {}
            FetchContextAction::Navigate(url) => {
                log::debug!(
                    "[scraper:fetch] prepare context fallback url={}",
                    scraper_url_for_log(url.as_str())
                );
                scraper.navigate(url).map_err(|err| {
                    format!(
                        "scraper: navigate fetch fallback: {}",
                        redact_urls_for_log(&err.to_string())
                    )
                })?;
            }
            FetchContextAction::Ready(fetch_url) => {
                log::debug!(
                    "[scraper:fetch] prepare context ready url={}",
                    scraper_url_for_log(&document.url)
                );
                return Ok(fetch_url);
            }
        }
    }
    Err(format!(
        "scraper: timed out preparing fetch context {context_url_for_log}"
    ))
}

fn same_document_url_without_fragment(current: &str, target: &Url) -> bool {
    let Ok(mut current) = Url::parse(current) else {
        return false;
    };
    let mut target = target.clone();
    current.set_fragment(None);
    target.set_fragment(None);
    current == target
}

fn reload_prepared_extract_target(target: &Url) -> bool {
    matches!(target.scheme(), "http" | "https")
}

fn navigate_prepared_extract_target(scraper: &ScraperWebview, target: &Url) -> tauri::Result<()> {
    if reload_prepared_extract_target(target) {
        scraper.reload()
    } else {
        scraper.navigate(target.clone())
    }
}

async fn prepare_extract_context(
    scraper: &ScraperWebview,
    target: &Url,
    generation: &AtomicU64,
    expected_generation: u64,
    executor: &str,
) -> Result<Url, String> {
    ensure_executor_generation(generation, expected_generation, "extract", executor)?;
    clear_webview_extract_result(scraper, None);
    if !reload_prepared_extract_target(target) {
        return Ok(target.clone());
    }
    let context_url_for_log = scraper_url_for_log(target.as_str());
    let started = Instant::now();
    let deadline = Duration::from_secs(15);
    let mut poll_interval = Duration::from_millis(150);
    let previous_document = loop {
        ensure_executor_generation(generation, expected_generation, "extract", executor)?;
        if let Some(document) = scraper_context_document(scraper).await? {
            break document;
        }
        if started.elapsed() >= deadline {
            return Err(format!(
                "scraper: timed out preparing extract context {context_url_for_log}"
            ));
        }
        tokio::time::sleep(poll_interval).await;
        poll_interval = next_poll_backoff(poll_interval, Duration::from_millis(750));
    };

    // This extra chapter navigation resolves redirects before installing the hook.
    // Cross-site redirects can clear window.name, so extraction reloads the final URL.
    ensure_executor_generation(generation, expected_generation, "extract", executor)?;
    log::debug!("[scraper:extract] prepare context navigate url={context_url_for_log}");
    let navigation = if same_document_url_without_fragment(&previous_document.url, target) {
        if previous_document.url != target.as_str() {
            let target_json = serde_json::to_string(target.as_str())
                .map_err(|err| format!("scraper: serialize extract context URL: {err}"))?;
            let _: bool = eval_json(
                scraper,
                format!(
                    "(function () {{ history.replaceState(history.state, '', {target_json}); return true; }})()"
                ),
            )
            .await?;
            ensure_executor_generation(generation, expected_generation, "extract", executor)?;
        }
        scraper.reload()
    } else {
        scraper.navigate(target.clone())
    };
    navigation.map_err(|err| {
        format!(
            "scraper: navigate extract context: {}",
            redact_urls_for_log(&err.to_string())
        )
    })?;

    poll_interval = Duration::from_millis(150);
    while started.elapsed() < deadline {
        ensure_executor_generation(generation, expected_generation, "extract", executor)?;
        tokio::time::sleep(poll_interval).await;
        poll_interval = next_poll_backoff(poll_interval, Duration::from_millis(750));
        let Some(document) = scraper_context_document(scraper).await? else {
            continue;
        };
        let Some(ready_url) = document.ready_url_after_navigation(previous_document.time_origin)
        else {
            continue;
        };
        if document_browser_challenge(scraper).await.is_some() {
            return Ok(ready_url);
        }
        ensure_executor_generation(generation, expected_generation, "extract", executor)?;
        log::debug!(
            "[scraper:extract] prepare context ready url={}",
            scraper_url_for_log(ready_url.as_str())
        );
        return Ok(ready_url);
    }
    Err(format!(
        "scraper: timed out preparing extract context {context_url_for_log}"
    ))
}

fn fetch_context_urls(
    url: &str,
    context_url: Option<&str>,
    init: Option<&FetchInit>,
) -> Result<Vec<String>, String> {
    let url_for_log = scraper_url_for_log(url);
    let request_url: Url = url
        .parse()
        .map_err(|err| format!("scraper: invalid fetch url '{url_for_log}': {err}"))?;
    if let Some(context_url) = context_url {
        let parsed_context_url: Url = context_url.parse().map_err(|err| {
            format!(
                "scraper: invalid context url '{}': {err}",
                scraper_url_for_log(context_url)
            )
        })?;
        if same_origin(&request_url, &parsed_context_url) {
            return Ok(vec![context_url.to_string()]);
        }
    }
    let mut contexts = vec![origin_url(&request_url)];
    let method = init
        .and_then(|init| init.method.as_deref())
        .unwrap_or("GET");
    // API and image hosts may have no usable root document. Keep the request's
    // own origin available before falling back to a cross-origin source page.
    if (method.is_empty()
        || method.eq_ignore_ascii_case("GET")
        || method.eq_ignore_ascii_case("HEAD"))
        && request_url.as_str() != contexts[0]
    {
        contexts.push(request_url.to_string());
    }
    if let Some(context_url) = context_url {
        if !contexts.iter().any(|candidate| candidate == context_url) {
            contexts.push(context_url.to_string());
        }
    }
    Ok(contexts)
}

fn clear_webview_extract_result_marker(scraper: &ScraperWebview, current_url: &str) {
    let Some((clean_url, _result)) = current_url.split_once(EXTRACT_RESULT_HASH_MARKER) else {
        return;
    };
    let Ok(clean_url_json) = serde_json::to_string(clean_url) else {
        return;
    };
    let script = format!(
        r#"(function () {{
  try {{
    history.replaceState(null, "", {clean_url_json});
  }} catch (error) {{}}
}})();"#
    );
    let _ = scraper.eval(script);
}

async fn take_webview_extract_result(scraper: &ScraperWebview, request_id: &str) -> Option<String> {
    let request_id_json = serde_json::to_string(request_id).ok()?;
    eval_json::<Option<String>>(
        scraper,
        format!(
            r#"(function () {{
  if (window.__noreaExtractRequestId !== {request_id_json}) return null;
  if (typeof window.__noreaExtractResult !== "string") return null;
  var result = window.__noreaExtractResult;
  window.__noreaExtractResult = null;
  return result;
}})()"#
        ),
    )
    .await
    .ok()
    .flatten()
}

fn extract_document_start_script(
    before_script: Option<&str>,
    request_id: &str,
    target_origin: &str,
    app_origin: Option<&str>,
) -> Result<String, String> {
    let request_id_json = serde_json::to_string(request_id)
        .map_err(|err| format!("webview_extract: serialize extract request id: {err}"))?;
    let target_origin_json = serde_json::to_string(target_origin)
        .map_err(|err| format!("webview_extract: serialize target origin: {err}"))?;
    let app_origin_json = serde_json::to_string(&app_origin)
        .map_err(|err| format!("webview_extract: serialize app origin: {err}"))?;
    let before_script = before_script.unwrap_or_default();
    Ok(format!(
        r##"(function () {{
  if (window.top !== window) return;
  var targetOrigin = {target_origin_json};
  var appOrigin = {app_origin_json};
  var protectedHost = /^(?:tauri|asset|norea-media)\.localhost$/i.test(location.hostname);
  if (!/^https?:$/.test(location.protocol) || protectedHost ||
      location.origin !== targetOrigin || (appOrigin && location.origin === appOrigin)) return;
  window.__noreaExtractRequestId = {request_id_json};
  window.__noreaExtractResult = null;
  window.ReactNativeWebView = window.ReactNativeWebView || {{}};
  window.ReactNativeWebView.postMessage = function (payload) {{
    try {{
      window.__noreaExtractResult = String(payload);
      var encoded = encodeURIComponent(String(payload));
      var marker = "{EXTRACT_RESULT_HASH_MARKER}" + encoded;
      try {{ history.replaceState(null, "", location.pathname + location.search + marker); }}
      catch (error) {{ location.hash = marker; }}
      location.href = "https://norea.localhost/__norea_scraper_result__/" +
        encodeURIComponent({request_id_json});
    }} catch (error) {{}}
  }};
  try {{
    {before_script}
  }} catch (error) {{
    try {{
      window.ReactNativeWebView.postMessage(JSON.stringify({{
        ok: false,
        error: "before-script error: " + ((error && error.message) || String(error))
      }}));
    }} catch (ignored) {{}}
  }}
}})();"##
    ))
}

#[cfg(target_os = "windows")]
fn remove_webview2_document_script(
    core: &ICoreWebView2,
    script_id: &str,
) -> windows::core::Result<()> {
    let script_id = CoTaskMemPWSTR::from(script_id);
    unsafe {
        core.RemoveScriptToExecuteOnDocumentCreated(*script_id.as_ref().as_pcwstr())?;
    }
    Ok(())
}

#[cfg(target_os = "windows")]
struct ExtractDocumentScriptGuard {
    webview: ScraperWebview,
    script_id: Option<String>,
}

#[cfg(target_os = "windows")]
impl Drop for ExtractDocumentScriptGuard {
    fn drop(&mut self) {
        let Some(script_id) = self.script_id.take() else {
            return;
        };
        let result = self.webview.with_webview(move |platform_webview| {
            let remove = (|| -> windows::core::Result<()> {
                let core = unsafe { platform_webview.controller().CoreWebView2()? };
                remove_webview2_document_script(&core, &script_id)
            })();
            if let Err(error) = remove {
                log::warn!("[scraper:extract] remove WebView2 document-start script: {error}");
            }
        });
        if let Err(error) = result {
            log::warn!("[scraper:extract] dispatch document-start script removal: {error}");
        }
    }
}

#[cfg(not(target_os = "windows"))]
struct ExtractDocumentScriptGuard;

struct ExtractDocumentScript {
    guard: ExtractDocumentScriptGuard,
    existing_document_script: String,
    activation_script: String,
}

#[cfg(target_os = "windows")]
async fn install_webview_extract_before_script(
    scraper: &ScraperWebview,
    before_script: Option<&str>,
    request_id: &str,
    target_origin: &str,
    app_origin: Option<&str>,
) -> Result<ExtractDocumentScript, String> {
    let document_script =
        extract_document_start_script(before_script, request_id, target_origin, app_origin)?;
    let existing_document_script = document_script.clone();
    let (sender, receiver) = oneshot::channel::<Result<String, String>>();
    let sender = Arc::new(Mutex::new(Some(sender)));
    let sender_for_start = Arc::clone(&sender);
    scraper
        .with_webview(move |platform_webview| {
            let sender_for_callback = Arc::clone(&sender_for_start);
            let start_result = (|| -> windows::core::Result<()> {
                let core = unsafe { platform_webview.controller().CoreWebView2()? };
                let core_for_callback = core.clone();
                let handler = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(
                    Box::new(move |error_code, script_id| {
                        let result = error_code.map(|_| script_id).map_err(|error| {
                            format!(
                                "webview_extract: WebView2 document-start callback failed: {error}"
                            )
                        });
                        let undelivered = match sender_for_callback.lock() {
                            Ok(mut slot) => match slot.take() {
                                Some(sender) => sender.send(result).err(),
                                None => Some(result),
                            },
                            Err(_) => Some(result),
                        };
                        if let Some(Ok(script_id)) = undelivered {
                            let _ = remove_webview2_document_script(&core_for_callback, &script_id);
                        }
                        Ok(())
                    }),
                );
                let javascript = CoTaskMemPWSTR::from(document_script.as_str());
                unsafe {
                    core.AddScriptToExecuteOnDocumentCreated(
                        *javascript.as_ref().as_pcwstr(),
                        &handler,
                    )?;
                }
                Ok(())
            })();
            if let Err(error) = start_result {
                if let Ok(mut sender) = sender_for_start.lock() {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(Err(format!(
                            "webview_extract: install WebView2 document-start script: {error}"
                        )));
                    }
                }
            }
        })
        .map_err(|error| format!("webview_extract: dispatch document-start script: {error}"))?;
    let script_id = timeout(Duration::from_secs(5), receiver)
        .await
        .map_err(|_| "webview_extract: WebView2 document-start callback timed out".to_string())?
        .map_err(|_| "webview_extract: WebView2 document-start callback dropped".to_string())??;
    Ok(ExtractDocumentScript {
        guard: ExtractDocumentScriptGuard {
            webview: scraper.clone(),
            script_id: Some(script_id),
        },
        existing_document_script,
        activation_script: String::new(),
    })
}

#[cfg(not(target_os = "windows"))]
async fn install_webview_extract_before_script(
    _scraper: &ScraperWebview,
    before_script: Option<&str>,
    request_id: &str,
    _target_origin: &str,
    _app_origin: Option<&str>,
) -> Result<ExtractDocumentScript, String> {
    if before_script.is_some() {
        return Err(
            "webview_extract: secure beforeScript injection is currently available on Windows and Android only"
                .to_string(),
        );
    }
    let request_id_json = serde_json::to_string(request_id)
        .map_err(|err| format!("webview_extract: serialize extract request id: {err}"))?;
    let activation_script = format!(
        r#"try {{ window.__noreaExtractResult = null; window.__noreaExtractRequestId = {request_id_json}; window.name = "__norea_request__=" + encodeURIComponent({request_id_json}); }} catch (error) {{}}"#,
    );
    Ok(ExtractDocumentScript {
        guard: ExtractDocumentScriptGuard,
        existing_document_script: activation_script.clone(),
        activation_script,
    })
}

fn clear_webview_extract_result(scraper: &ScraperWebview, current_url: Option<&str>) {
    let _ = scraper.eval(format!(
        r#"(function () {{
  try {{ window.__noreaExtractResult = null; }} catch (error) {{}}
  try {{ window.__noreaExtractRequestId = null; }} catch (error) {{}}
  try {{ window.__noreaChapterCaptureRunId = null; window.__noreaChapterLinkTargetUrl = null; }} catch (error) {{}}
  try {{
    if (window.__noreaChapterCaptureObserver) window.__noreaChapterCaptureObserver.disconnect();
    window.__noreaChapterCaptureObserver = null;
  }} catch (error) {{}}
  try {{
    if ((window.name || "").indexOf("__norea_request__=") === 0) {{
      window.name = "";
    }}
  }} catch (error) {{}}
  try {{
    if ((location.hash || "").indexOf('{EXTRACT_RESULT_HASH_MARKER}') === 0) {{
      history.replaceState(null, "", location.pathname + location.search);
    }}
  }} catch (error) {{}}
}})()"#,
    ));
    if let Some(current_url) = current_url {
        clear_webview_extract_result_marker(scraper, current_url);
    }
}

/// Issue an HTTP request through the scraper WebView's own browser
/// `fetch()`, preserving Cloudflare/browser-network behavior.
async fn webview_fetch_with_ready_scraper(
    scraper: &ScraperWebview,
    state: &ScraperState,
    url: String,
    init: Option<FetchInit>,
    context_url: Option<String>,
    timeout_ms: Option<u64>,
    generation: &AtomicU64,
    expected_generation: u64,
    executor: &str,
) -> Result<FetchResult, String> {
    let url_for_log = scraper_url_for_log(&url);
    let _: Url = url
        .parse()
        .map_err(|err| format!("scraper: invalid url '{url_for_log}': {err}"))?;
    let prepared_url = prepare_fetch_context(
        scraper,
        context_url.as_deref(),
        &url,
        generation,
        expected_generation,
        executor,
    )
    .await?;
    ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
    let configured_timeout = Duration::from_millis(timeout_ms.unwrap_or(60_000).max(1));
    let mut init = init.unwrap_or_default();
    let fetch_url = fetch_url_after_prepared_context(&url, prepared_url.as_deref(), &init);
    prepare_fetch_redirect_headers(&url, fetch_url, &mut init);
    let request_id = format!("fetch-{}", FETCH_SEQUENCE.fetch_add(1, Ordering::Relaxed));
    let start_script = build_webview_fetch_start_script(&request_id, fetch_url, &init)?;

    // Register the completion waiter before starting the fetch so the page's
    // result sentinel (fired from the fetch `finally`) can never beat the
    // waiter. The guard removes the map entry on every exit path.
    let mut completion = register_completion(state, &request_id);
    let _completion_guard = CompletionGuard {
        state,
        request_id: request_id.clone(),
    };
    let mut signaled = false;

    scraper
        .eval(start_script)
        .map_err(|err| format!("scraper: start browser fetch: {err}"))?;

    let deadline = configured_timeout;
    // Event-driven on the happy path: wake on the sentinel and read the result
    // once. The backstop tick still polls periodically so a missed sentinel
    // (e.g. a site that blocks the navigation) never regresses reliability
    // below the previous fixed-interval poll.
    let backstop_interval = Duration::from_millis(1500);
    let started = Instant::now();

    while started.elapsed() < deadline {
        ensure_executor_generation(generation, expected_generation, "fetch", executor)?;
        let wait = deadline
            .saturating_sub(started.elapsed())
            .min(backstop_interval);
        if signaled {
            tokio::time::sleep(wait).await;
        } else {
            tokio::select! {
                _ = &mut completion => {
                    signaled = true;
                }
                _ = tokio::time::sleep(wait) => {}
            }
        }
        ensure_executor_generation(generation, expected_generation, "fetch", executor)?;

        let poll_script = build_webview_fetch_poll_script(&request_id)?;
        let result: Option<WebviewFetchScriptResult> = eval_json(scraper, poll_script).await?;
        let Some(result) = result else {
            continue;
        };

        if !result.ok {
            let error = result
                .error
                .unwrap_or_else(|| "unknown browser fetch error".to_string());
            return Err(format!(
                "scraper: browser fetch to {url_for_log} failed: {}",
                redact_urls_for_log(&error)
            ));
        }

        let result = FetchResult {
            status: result
                .status
                .ok_or_else(|| "scraper: browser fetch missing status".to_string())?,
            status_text: result.status_text.unwrap_or_default(),
            body_base64: result.body_base64.unwrap_or_default(),
            headers: result.headers.unwrap_or_default(),
            final_url: result.final_url.unwrap_or(url),
        };
        return Ok(result);
    }

    if let Ok(cleanup_script) = build_webview_fetch_cleanup_script(&request_id) {
        let _ = scraper.eval(cleanup_script);
    }

    Err(format!(
        "scraper: browser fetch to {url_for_log} timed out after {}ms",
        deadline.as_millis()
    ))
}

#[tauri::command]
pub async fn webview_fetch(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    url: String,
    init: Option<FetchInit>,
    context_url: Option<String>,
    source_id: Option<String>,
    user_agent: Option<String>,
    queue: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<FetchResult, String> {
    let user_agent = normalize_user_agent(user_agent);
    let source_id = normalize_source_id(source_id.as_deref())?;
    let queue = normalize_scraper_executor(queue.as_deref())?;
    let generation = scraper_executor_cancel_generation(&state, &queue);
    let expected_generation = generation.load(Ordering::Acquire);
    let queue_lock = scraper_executor_lock(&state, &queue);
    let _queue_guard = queue_lock.lock().await;
    ensure_executor_generation(&generation, expected_generation, "fetch", &queue)?;
    ensure_executor_not_visible_browser(&state, "fetch", &queue)?;
    let fetch_contexts = fetch_context_urls(&url, context_url.as_deref(), init.as_ref())?;
    let init_log = fetch_init_for_log(&init);
    let url_for_log = scraper_url_for_log(&url);
    let context_for_log = context_url.as_deref().map(scraper_url_for_log);
    let fetch_contexts_for_log: Vec<String> = fetch_contexts
        .iter()
        .map(|value| scraper_url_for_log(value))
        .collect();
    log::trace!(
        "[scraper:fetch] request queue={queue} request_url={url_for_log} configured_context={context_for_log:?} fetch_contexts={fetch_contexts_for_log:?} timeout_ms={timeout_ms:?} user_agent={user_agent:?} init={init_log}"
    );
    let scraper =
        scraper_handle_for_key(&app, &state, &queue, &source_id, user_agent.as_deref()).await?;
    log_scraper_cookies(
        &scraper,
        &queue,
        "before_webview_fetch",
        vec![("request", url.clone())],
    );
    let mut result = Err("scraper: no fetch context available".to_string());
    for (index, fetch_context) in fetch_contexts.iter().enumerate() {
        result = webview_fetch_with_ready_scraper(
            &scraper,
            &state,
            url.clone(),
            init.clone(),
            Some(fetch_context.clone()),
            timeout_ms,
            &generation,
            expected_generation,
            &queue,
        )
        .await;
        if generation.load(Ordering::Acquire) != expected_generation {
            result = Err(format!(
                "scraper:fetch: Request cancelled for executor {queue}"
            ));
            break;
        }
        if result.is_ok() || index + 1 == fetch_contexts.len() {
            break;
        }
        if let Err(err) = &result {
            let fetch_context_for_log = scraper_url_for_log(fetch_context);
            let error_for_log = redact_urls_for_log(err);
            log::debug!(
                "[scraper:fetch] retrying with fallback context queue={queue} request_url={url_for_log} failed_context={fetch_context_for_log} error={error_for_log}"
            );
        }
    }
    match &result {
        Ok(result) => {
            let header_names: Vec<&String> = result.headers.keys().collect();
            let final_url_for_log = scraper_url_for_log(&result.final_url);
            log::trace!(
                "[scraper:fetch] response queue={queue} request_url={url_for_log} status={} final_url={final_url_for_log} header_names={:?}",
                result.status,
                header_names
            );
        }
        Err(err) if err.contains("Request cancelled") => {
            log::debug!("[scraper:fetch] cancelled queue={queue} request_url={url_for_log}");
        }
        Err(err) => {
            let error_for_log = redact_urls_for_log(err);
            log::error!(
                "[scraper:fetch] failed queue={queue} request_url={url_for_log} error={error_for_log}"
            );
        }
    }
    let mut cookie_log_urls = vec![("request", url.clone())];
    for fetch_context in fetch_contexts {
        cookie_log_urls.push(("fetch_context", fetch_context));
    }
    if let Ok(result) = &result {
        cookie_log_urls.push(("final", result.final_url.clone()));
    }
    log_scraper_cookies(&scraper, &queue, "after_webview_fetch", cookie_log_urls);
    result
}

fn take_captured_resource_for_source(
    state: &ScraperState,
    queue: &str,
    source_id: &str,
    _user_agent: Option<&str>,
    url: &str,
) -> Option<crate::webview_resource_capture::CapturedResource> {
    let resource = state
        .captured_resources
        .take_for_source(queue, source_id, url)?;
    log::debug!(
        "[scraper:capture] navigation response consumed source_id={source_id} consumer={queue} url={}",
        scraper_url_for_log(url)
    );
    Some(resource)
}

#[tauri::command]
pub async fn scraper_take_captured_resource(
    state: tauri::State<'_, ScraperState>,
    url: String,
    source_id: Option<String>,
    user_agent: Option<String>,
    queue: Option<String>,
) -> Result<Option<FetchResult>, String> {
    let source_id = normalize_source_id(source_id.as_deref())?;
    let user_agent = normalize_user_agent(user_agent);
    let queue = normalize_scraper_executor(queue.as_deref())?;
    let generation = scraper_executor_cancel_generation(&state, &queue);
    let expected_generation = generation.load(Ordering::Acquire);
    ensure_executor_generation(
        &generation,
        expected_generation,
        "captured resource take",
        &queue,
    )?;
    let resource =
        take_captured_resource_for_source(&state, &queue, &source_id, user_agent.as_deref(), &url);
    Ok(resource.map(|resource| FetchResult {
        status: resource.status,
        status_text: resource.status_text,
        body_base64: encode_base64(&resource.body),
        headers: resource.headers,
        final_url: resource.final_url,
    }))
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn scraper_take_captured_resource_handle(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    url: String,
    source_id: Option<String>,
    user_agent: Option<String>,
    queue: Option<String>,
) -> Result<Option<CapturedResourceHandleResult>, String> {
    let source_id = normalize_source_id(source_id.as_deref())?;
    let user_agent = normalize_user_agent(user_agent);
    let queue = normalize_scraper_executor(queue.as_deref())?;
    let generation = scraper_executor_cancel_generation(&state, &queue);
    let expected_generation = generation.load(Ordering::Acquire);
    ensure_executor_generation(
        &generation,
        expected_generation,
        "captured resource take",
        &queue,
    )?;
    let Some(resource) =
        take_captured_resource_for_source(&state, &queue, &source_id, user_agent.as_deref(), &url)
    else {
        return Ok(None);
    };
    let status = resource.status;
    let status_text = resource.status_text;
    let headers = resource.headers;
    let final_url = resource.final_url;
    let cloudflare_challenge = crate::webview_resource_capture::response_is_cloudflare_challenge(&headers, &resource.body);
    let body = resource.body;
    let (body_handle, body_bytes) = tauri::async_runtime::spawn_blocking(move || {
        let stream_state = app.state::<crate::native_stream::NativeStreamState>();
        crate::native_stream::register_finished_bytes(
            &app,
            stream_state.inner(),
            crate::native_stream::CHAPTER_MEDIA_STREAM_DOMAIN,
            &body,
        )
    })
    .await
    .map_err(|error| format!("scraper: captured media handle task: {error}"))??;
    Ok(Some(CapturedResourceHandleResult {
        status,
        status_text,
        body_handle,
        body_bytes,
        cloudflare_challenge,
        headers,
        final_url,
    }))
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn scraper_take_captured_resource_handle(
    _app: AppHandle,
    _state: tauri::State<'_, ScraperState>,
    _url: String,
    _source_id: Option<String>,
    _user_agent: Option<String>,
    _queue: Option<String>,
) -> Result<Option<CapturedResourceHandleResult>, String> {
    Ok(None)
}

#[tauri::command]
pub async fn scraper_cancel_executor(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    queue: Option<String>,
    message: Option<String>,
) -> Result<bool, String> {
    let queue = normalize_scraper_executor(queue.as_deref())?;
    state.captured_resources.interrupt(&queue);
    let generation = scraper_executor_cancel_generation(&state, &queue);
    let next_generation = generation.fetch_add(1, Ordering::AcqRel) + 1;
    log::debug!("[scraper:cancel] executor={queue} generation={next_generation}");
    let entry = state
        .webviews
        .lock()
        .expect("scraper webviews mutex")
        .get(&queue)
        .cloned();
    let Some(scraper) = entry.and_then(|entry| app.get_webview(&entry.label)) else {
        return Ok(true);
    };
    let script =
        build_webview_fetch_cancel_script(message.as_deref().unwrap_or("Request cancelled"))?;
    match eval_json::<u32>(&scraper, script).await {
        Ok(cancelled) if cancelled > 0 => {
            log::debug!("[scraper:fetch] cancelled queue={queue} count={cancelled}");
        }
        Ok(_) => {}
        Err(err) => {
            log::debug!("[scraper:cancel] browser cancellation script failed queue={queue}: {err}");
        }
    }
    Ok(true)
}

/// Inverse of `encodeURIComponent`. Strict on malformed escapes so the
/// caller can surface the failure rather than silently dropping data.
fn decode_uri_component(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(format!("invalid percent escape at offset {i}"));
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or_else(|| format!("non-hex char at offset {}", i + 1))?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or_else(|| format!("non-hex char at offset {}", i + 2))?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|err| format!("invalid utf-8 in payload: {err}"))
}

/// Navigate the scraper WebView to `url`, register the optional
/// `before_script` with the native document-start API, and resolve with whatever the page
/// (or the injected script) emits via
/// `window.ReactNativeWebView.postMessage`.
///
/// Use this instead of `webview_fetch` for plugins that need a fully
/// rendered page (closed shadow roots, JS-decrypted bodies,
/// fingerprinted CDN handshake) - e.g. Booktoki, which decrypts
/// chapter HTML inside a closed shadow root that only a real browser
/// session can read.
///
/// Uses the scraper WebView owned by the requested queue.
#[tauri::command]
pub async fn webview_extract(
    app: AppHandle,
    state: tauri::State<'_, ScraperState>,
    url: String,
    before_script: Option<String>,
    timeout_ms: Option<u64>,
    source_id: Option<String>,
    user_agent: Option<String>,
    queue: Option<String>,
    capture_resources: Option<bool>,
    chapter_navigation_script: Option<String>,
) -> Result<String, String> {
    let user_agent = normalize_user_agent(user_agent);
    let url_for_log = scraper_url_for_log(&url);
    let source_id = normalize_source_id(source_id.as_deref())?;
    let queue = normalize_scraper_executor(queue.as_deref())?;
    let generation = scraper_executor_cancel_generation(&state, &queue);
    let expected_generation = generation.load(Ordering::Acquire);
    let queue_lock = scraper_executor_lock(&state, &queue);
    let _queue_guard = queue_lock.lock().await;
    ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
    ensure_executor_not_visible_browser(&state, "extract", &queue)?;
    let scraper =
        scraper_handle_for_key(&app, &state, &queue, &source_id, user_agent.as_deref()).await?;
    let capture_resources = capture_resources.unwrap_or(false) && cfg!(target_os = "windows");
    #[cfg(target_os = "windows")]
    ensure_resource_capture_handler(&scraper, &state, &queue, &source_id).await?;
    let _capture_guard = crate::webview_resource_capture::CaptureGuard::new(
        Arc::clone(&state.captured_resources),
        &queue,
        capture_resources,
    );
    show_scraper_webview_for_background_render(&scraper)?;
    log::trace!(
        "[scraper:extract] request queue={queue} url={url_for_log} timeout_ms={timeout_ms:?} user_agent={user_agent:?} before_script_len={}",
        before_script
            .as_ref()
            .map(|script| script.len())
            .unwrap_or(0)
    );
    log_scraper_cookies(
        &scraper,
        &queue,
        "before_webview_extract",
        vec![("request", url.clone())],
    );

    let before_script = before_script.as_deref().filter(|script| !script.is_empty());
    let target_url_str = url.clone();
    let target_url_for_log = scraper_url_for_log(&target_url_str);

    let parsed: Url = target_url_str
        .parse()
        .map_err(|err| format!("webview_extract: invalid url '{target_url_for_log}': {err}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("webview_extract: expected an HTTP(S) target".to_string());
    }
    let target_origin = parsed.origin().ascii_serialization();
    let app_origin = app
        .config()
        .build
        .dev_url
        .as_ref()
        .map(|url| url.origin().ascii_serialization());

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000));
    let max_attempts = 2;

    // Event-driven wake for the first result via the page's postMessage signal.
    // The marker/result read below is unchanged, so backoff polling remains the
    // safety net if the signal never arrives.
    let request_id = format!("extract-{}", FETCH_SEQUENCE.fetch_add(1, Ordering::Relaxed));
    let mut completion = register_completion(&state, &request_id);
    let _completion_guard = CompletionGuard {
        state: state.inner(),
        request_id: request_id.clone(),
    };
    let mut signaled = false;

    for attempt in 1..=max_attempts {
        let document_script = install_webview_extract_before_script(
            &scraper,
            before_script,
            &request_id,
            &target_origin,
            app_origin.as_deref(),
        )
        .await?;
        let _document_script_guard = document_script.guard;
        let existing_document_script = document_script.existing_document_script;
        let activation_script = document_script.activation_script;
        let can_follow_link = attempt == 1 && document_browser_challenge(&scraper).await.is_none();
        clear_webview_extract_result(&scraper, None);
        let mut capture_id = None;
        let mut followed_link = false;
        if can_follow_link {
            if let Some(script) = chapter_navigation_script.as_deref() {
                capture_id = capture_resources
                    .then(|| begin_navigation_resource_capture(&state, &queue, &source_id));
                followed_link = eval_json::<bool>(
                    &scraper,
                    format!("({script})(function () {{ {existing_document_script} }})"),
                )
                .await
                .unwrap_or(false);
                ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
            }
        }
        if followed_link {
            log::debug!("[scraper:extract] followed chapter link queue={queue} url={url_for_log}");
        } else {
            if let Some(id) = capture_id.take() {
                state.captured_resources.finish(&queue, id);
            }
            let extract_target = prepare_extract_context(
                &scraper,
                &parsed,
                &generation,
                expected_generation,
                &queue,
            )
            .await?;
            if let Some(kind) = document_browser_challenge(&scraper).await {
                clear_webview_extract_result(&scraper, None);
                ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
                return Ok(browser_challenge_envelope(
                    &kind,
                    &browser_challenge_url(&scraper, &url),
                ));
            }
            let _ = wait_for_scraper_bridge_ready(
                &scraper,
                "extract",
                Duration::from_secs(5),
                &generation,
                expected_generation,
                &queue,
            )
            .await?;
            ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
            if !activation_script.is_empty() {
                scraper
                    .eval(activation_script.clone())
                    .map_err(|err| format!("webview_extract: activate request bridge: {err}"))?;
            }
            capture_id = capture_resources
                .then(|| begin_navigation_resource_capture(&state, &queue, &source_id));
            navigate_prepared_extract_target(&scraper, &extract_target).map_err(|err| {
                format!(
                    "webview_extract: navigate prepared target: {}",
                    redact_urls_for_log(&err.to_string())
                )
            })?;
        }

        let start = Instant::now();
        let mut poll_interval = Duration::from_millis(150);
        while start.elapsed() < timeout {
            if generation.load(Ordering::Acquire) != expected_generation {
                clear_webview_extract_result(&scraper, None);
                stop_scraper_loading(&scraper);
                log::debug!("[scraper:extract] cancelled queue={queue} url={url_for_log}");
                return Err(format!("webview_extract: {url_for_log} Request cancelled"));
            }
            if signaled {
                tokio::time::sleep(poll_interval).await;
            } else {
                tokio::select! {
                    _ = &mut completion => {
                        signaled = true;
                    }
                    _ = tokio::time::sleep(poll_interval) => {}
                }
            }
            poll_interval = next_poll_backoff(poll_interval, Duration::from_millis(600));
            ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
            if let Some(kind) = document_browser_challenge(&scraper).await {
                if let Some(id) = capture_id.take() {
                    state.captured_resources.finish(&queue, id);
                }
                clear_webview_extract_result(&scraper, None);
                log::debug!("[scraper:extract] {kind} requires manual action queue={queue} url={url_for_log}");
                ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
                return Ok(browser_challenge_envelope(
                    &kind,
                    &browser_challenge_url(&scraper, &url),
                ));
            }
            let mut extract_result = take_webview_extract_result(&scraper, &request_id)
                .await
                .map(|decoded| (decoded, None::<String>));
            if extract_result.is_none() {
                if let Ok(current) = scraper.url().map(|url| url.to_string()) {
                    if let Some(idx) = current.find(EXTRACT_RESULT_HASH_MARKER) {
                        let encoded = &current[idx + EXTRACT_RESULT_HASH_MARKER.len()..];
                        let decoded = decode_uri_component(encoded)
                            .map_err(|err| format!("webview_extract: decode result: {err}"))?;
                        extract_result = Some((decoded, Some(current)));
                    }
                }
            }
            if let Some((decoded, current_url)) = extract_result {
                ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
                // Clear result state without leaving the source origin. Navigating
                // away would force the next fetch to prepare the source context again.
                clear_webview_extract_result(&scraper, current_url.as_deref());
                if let Some(capture_id) = capture_id.take() {
                    let capture_wait = timeout
                        .saturating_sub(start.elapsed())
                        .min(Duration::from_secs(5));
                    state
                        .captured_resources
                        .wait_until_settled(
                            &queue,
                            capture_id,
                            RESOURCE_CAPTURE_QUIET_PERIOD,
                            capture_wait,
                        )
                        .await;
                    state.captured_resources.finish(&queue, capture_id);
                }
                let current_for_log = current_url
                    .as_deref()
                    .map(scraper_url_for_log)
                    .unwrap_or_else(|| "<script-result>".to_string());
                let result_len = decoded.len();
                log::trace!(
                    "[scraper:extract] complete queue={queue} url={url_for_log} current_url={current} result_len={result_len}",
                    current = current_for_log,
                );
                let mut cookie_targets = vec![("request", url.clone())];
                if let Some(current) = current_url {
                    cookie_targets.push(("current", current));
                }
                log_scraper_cookies(&scraper, &queue, "after_webview_extract", cookie_targets);
                ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
                return Ok(decoded);
            }
        }

        if let Some(capture_id) = capture_id.take() {
            state.captured_resources.finish(&queue, capture_id);
        }

        if attempt < max_attempts {
            log::debug!(
                "[scraper:extract] timeout before extract result; retrying queue={queue} url={url_for_log} attempt={attempt}"
            );
            ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
        }
    }

    clear_webview_extract_result(&scraper, None);
    if let Some(kind) = document_browser_challenge(&scraper).await {
        let challenge_url = browser_challenge_url(&scraper, &url);
        let challenge_url_for_log = scraper_url_for_log(&challenge_url);
        log::debug!(
            "[scraper:extract] browser challenge requires manual action queue={queue} url={challenge_url_for_log}"
        );
        ensure_executor_generation(&generation, expected_generation, "extract", &queue)?;
        return Ok(browser_challenge_envelope(&kind, &challenge_url));
    }
    log::error!(
        "[scraper:extract] timeout queue={queue} url={url_for_log} current_url={}",
        scraper_current_url_for_log(&scraper)
    );
    log_scraper_cookies(
        &scraper,
        &queue,
        "after_webview_extract_timeout",
        vec![("request", url.clone())],
    );
    Err(format!(
        "webview_extract: timeout after {}ms ({} attempts)",
        timeout.as_millis(),
        max_attempts,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    use tokio::sync::oneshot::error::TryRecvError;

    fn register_test_executor(
        state: &ScraperState,
        executor: &str,
        source_id: &str,
        user_agent: Option<&str>,
    ) {
        state
            .webviews
            .lock()
            .expect("scraper webviews mutex")
            .insert(
                executor.to_string(),
                ScraperEntry {
                    label: format!("scraper-{executor}"),
                    source_id: source_id.to_string(),
                    user_agent: user_agent.map(str::to_string),
                },
            );
        state
            .captured_resources
            .register_source(executor, source_id);
    }

    fn capture_test_resource(state: &ScraperState, executor: &str, url: &str, body: &[u8]) {
        let capture_id = state.captured_resources.begin(executor);
        assert_eq!(state.captured_resources.claim(executor), Some(capture_id));
        state.captured_resources.complete(
            executor,
            capture_id,
            Some(crate::webview_resource_capture::CapturedResource {
                status: 200,
                status_text: "OK".to_string(),
                headers: HashMap::new(),
                final_url: url.to_string(),
                body: body.to_vec(),
            }),
        );
        state.captured_resources.finish(executor, capture_id);
    }

    #[test]
    fn search_executor_ids_are_distinct_from_download_and_immediate_executors() {
        for executor in ["immediate", "pool:0", "search:0", "search:2"] {
            assert_eq!(
                normalize_scraper_executor(Some(executor)).unwrap(),
                executor
            );
        }
        for executor in ["search:", "search:-1", "search:other"] {
            assert!(normalize_scraper_executor(Some(executor)).is_err());
        }
        let state = ScraperState::default();
        let search = scraper_executor_lock(&state, "search:0");
        assert!(Arc::ptr_eq(
            &search,
            &scraper_executor_lock(&state, "search:0")
        ));
        assert!(!Arc::ptr_eq(
            &search,
            &scraper_executor_lock(&state, "pool:0")
        ));
        assert!(!Arc::ptr_eq(
            &search,
            &scraper_executor_lock(&state, "immediate")
        ));
    }

    #[test]
    fn source_profile_keys_are_stable_and_isolated() {
        assert_eq!(
            source_profile_key("source-a"),
            "0f9f5ce47831e099e77e295ed8bb627f089efa8672ee6fbdc49eac6f0d7f5275"
        );
        assert_ne!(
            source_profile_key("source-a"),
            source_profile_key("source-b")
        );
    }

    #[test]
    fn source_profile_requires_a_bounded_source_id() {
        let oversized = "a".repeat(513);
        assert!(normalize_source_id(None).is_err());
        assert!(normalize_source_id(Some("   ")).is_err());
        assert_eq!(
            normalize_source_id(Some(" source-a ")).unwrap(),
            " source-a "
        );
        assert!(normalize_source_id(Some(&oversized)).is_err());
    }

    #[test]
    fn source_profile_directory_names_require_exact_lowercase_sha256_shape() {
        let valid = "0123456789abcdef".repeat(4);
        assert!(is_source_profile_directory_name(OsStr::new(&valid)));

        for invalid in [
            "0123456789abcdef".repeat(3),
            format!("{}0", "0123456789abcdef".repeat(4)),
            "0123456789ABCDEF".repeat(4),
            format!("{}g", "0".repeat(63)),
        ] {
            assert!(!is_source_profile_directory_name(OsStr::new(&invalid)));
        }
    }

    #[test]
    fn source_profile_directory_scan_ignores_files_and_unrelated_directories() {
        let root = tempdir().expect("tempdir");
        let valid = "0123456789abcdef".repeat(4);
        let valid_path = root.path().join(&valid);
        std::fs::create_dir(&valid_path).expect("create valid profile directory");
        std::fs::create_dir(root.path().join("not-a-profile")).expect("create unrelated directory");
        let valid_file_name = "a".repeat(64);
        std::fs::write(root.path().join(valid_file_name), b"not a directory")
            .expect("create profile-shaped file");

        assert_eq!(
            source_profile_directories(root.path()).unwrap(),
            vec![valid_path]
        );
    }

    #[test]
    fn missing_source_profile_root_has_no_profiles() {
        let root = tempdir().expect("tempdir");
        assert!(source_profile_directories(&root.path().join("missing"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn vpn_session_reset_removes_only_cloudflare_challenge_cookies() {
        for name in [
            "cf_clearance",
            "__cf_bm",
            "__cfwaitingroom",
            "_cfuvid",
            "cf_chl_rc_i",
            "cf_chl_prog",
            "__cf_chl_rt_tk",
        ] {
            assert!(is_vpn_challenge_cookie(name), "{name}");
        }
        for name in [
            "session",
            "sessionid",
            "auth_token",
            "remember_me",
            "XSRF-TOKEN",
            "__cflb",
            "my_cf_clearance",
            "CF_CLEARANCE",
        ] {
            assert!(!is_vpn_challenge_cookie(name), "{name}");
        }
    }

    #[test]
    fn vpn_session_reset_invalidates_live_and_queued_executor_results() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", None);
        register_test_executor(&state, "pool:0", "source-b", None);
        let live = scraper_executor_cancel_generation(&state, IMMEDIATE_EXECUTOR);
        let queued = scraper_executor_cancel_generation(&state, "search:0");
        let resource_url = "https://source.test/blocked-page";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, resource_url, b"old-route");
        let navigation = register_navigation(&state, IMMEDIATE_EXECUTOR, 5, resource_url);
        let completion = register_completion(&state, "old-fetch");

        let mut executors = invalidate_vpn_session(&state);
        executors.sort();
        assert_eq!(executors, vec![IMMEDIATE_EXECUTOR, "pool:0"]);
        assert_eq!(state.vpn_generation.load(Ordering::Acquire), 1);
        assert!(ensure_executor_generation(&live, 0, "fetch", IMMEDIATE_EXECUTOR).is_err());
        assert!(ensure_executor_generation(&queued, 0, "fetch", "search:0").is_err());
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, resource_url)
            .is_none());
        assert!(navigation.blocking_recv().is_err());
        assert!(completion.blocking_recv().is_err());
    }

    #[test]
    fn navigation_capture_replaces_previous_executor_resources() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", Some("Shared Agent"));
        let url = "https://cdn.test/partial-page.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"partial");
        let capture_id = begin_navigation_resource_capture(&state, IMMEDIATE_EXECUTOR, "source-a");

        assert_eq!(
            state.captured_resources.claim(IMMEDIATE_EXECUTOR),
            Some(capture_id)
        );
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, url)
            .is_none());
    }

    #[test]
    fn visible_user_navigation_replaces_previous_captured_resources() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", None);
        *state.visible_key.lock().expect("scraper visible_key mutex") =
            Some(IMMEDIATE_EXECUTOR.to_string());
        let url = "https://cdn.test/previous-page.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"previous");

        let capture_id =
            begin_visible_user_navigation_resource_capture(&state, IMMEDIATE_EXECUTOR, "source-a")
                .expect("begin visible user navigation capture");

        assert_eq!(
            state.captured_resources.claim(IMMEDIATE_EXECUTOR),
            Some(capture_id)
        );
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, url)
            .is_none());
    }

    #[test]
    fn registered_navigation_keeps_its_existing_capture_session() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", None);
        *state.visible_key.lock().expect("scraper visible_key mutex") =
            Some(IMMEDIATE_EXECUTOR.to_string());
        let url = "https://cdn.test/current-page.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"current");
        let _completion =
            register_navigation(&state, IMMEDIATE_EXECUTOR, 1, "https://source.test/page");

        assert!(begin_visible_user_navigation_resource_capture(
            &state,
            IMMEDIATE_EXECUTOR,
            "source-a",
        )
        .is_none());
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, url)
            .is_some());
    }

    #[test]
    fn visible_browser_guard_rejects_immediate_until_hidden_and_allows_other_executors() {
        let state = ScraperState::default();
        assert!(ensure_executor_not_visible_browser(&state, "fetch", IMMEDIATE_EXECUTOR).is_ok());
        assert!(ensure_executor_not_visible_browser(&state, "extract", IMMEDIATE_EXECUTOR).is_ok());

        *state.visible_key.lock().expect("scraper visible_key mutex") =
            Some(IMMEDIATE_EXECUTOR.to_string());
        let fetch_err =
            ensure_executor_not_visible_browser(&state, "fetch", IMMEDIATE_EXECUTOR).unwrap_err();
        assert!(fetch_err.contains("site browser is still visible"));
        let extract_err =
            ensure_executor_not_visible_browser(&state, "extract", IMMEDIATE_EXECUTOR).unwrap_err();
        assert!(extract_err.contains("site browser is still visible"));
        assert!(ensure_executor_not_visible_browser(&state, "fetch", "pool:0").is_ok());

        *state.visible_key.lock().expect("scraper visible_key mutex") = None;
        assert!(ensure_executor_not_visible_browser(&state, "fetch", IMMEDIATE_EXECUTOR).is_ok());
        assert!(ensure_executor_not_visible_browser(&state, "extract", IMMEDIATE_EXECUTOR).is_ok());
    }

    #[test]
    fn navigation_capture_replaces_previous_source_resources() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", Some("Shared Agent"));
        let url = "https://cdn.test/old-profile.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"old-profile");

        let capture_id = begin_navigation_resource_capture(&state, IMMEDIATE_EXECUTOR, "source-b");

        assert_eq!(
            state.captured_resources.claim(IMMEDIATE_EXECUTOR),
            Some(capture_id)
        );
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, url)
            .is_none());
    }

    #[test]
    fn navigation_capture_replaces_previous_same_source_resources() {
        let state = ScraperState::default();
        register_test_executor(
            &state,
            IMMEDIATE_EXECUTOR,
            "source-a",
            Some("Existing Agent"),
        );
        let url = "https://cdn.test/old-profile.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"old-profile");

        let capture_id = begin_navigation_resource_capture(&state, IMMEDIATE_EXECUTOR, "source-a");

        assert_eq!(
            state.captured_resources.claim(IMMEDIATE_EXECUTOR),
            Some(capture_id)
        );
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, url)
            .is_none());
    }

    #[test]
    fn navigation_capture_stays_empty_after_explicit_cache_clear() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", None);
        let url = "https://cdn.test/cleared.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"cleared");
        state.captured_resources.clear_all();

        let capture_id = begin_navigation_resource_capture(&state, IMMEDIATE_EXECUTOR, "source-a");

        assert_eq!(
            state.captured_resources.claim(IMMEDIATE_EXECUTOR),
            Some(capture_id)
        );
        assert!(state
            .captured_resources
            .take(IMMEDIATE_EXECUTOR, url)
            .is_none());
    }

    #[test]
    fn captured_media_stays_in_the_capturing_executor() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", Some("Shared Agent"));
        let url = "https://cdn.test/page.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"foreground");

        assert!(take_captured_resource_for_source(
            &state,
            "pool:missing",
            "source-a",
            Some("Shared Agent"),
            url,
        )
        .is_none());
        assert_eq!(
            take_captured_resource_for_source(
                &state,
                IMMEDIATE_EXECUTOR,
                "source-a",
                Some("Shared Agent"),
                url,
            )
            .map(|resource| resource.body.clone()),
            Some(b"foreground".to_vec())
        );
    }

    #[test]
    fn same_source_captures_are_isolated_across_executors() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", None);
        register_test_executor(&state, "pool:1", "source-a", None);
        let url = "https://cdn.test/page.png?token=exact";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"foreground");
        capture_test_resource(&state, "pool:1", url, b"pool");

        assert_eq!(
            take_captured_resource_for_source(&state, "pool:1", "source-a", None, url)
                .map(|resource| resource.body.clone()),
            Some(b"pool".to_vec())
        );
        assert_eq!(
            state
                .captured_resources
                .take(IMMEDIATE_EXECUTOR, url)
                .map(|resource| resource.body),
            Some(b"foreground".to_vec())
        );
    }

    #[test]
    fn captured_media_is_not_available_to_another_executor() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-a", None);
        register_test_executor(&state, "pool:1", "source-a", None);
        let url = "https://cdn.test/page.png";
        capture_test_resource(&state, "pool:1", url, b"pool");

        assert!(take_captured_resource_for_source(
            &state,
            IMMEDIATE_EXECUTOR,
            "source-a",
            None,
            url,
        )
        .is_none());
        assert_eq!(
            take_captured_resource_for_source(&state, "pool:1", "source-a", None, url,)
                .map(|resource| resource.body.clone()),
            Some(b"pool".to_vec())
        );
    }

    #[test]
    fn captured_media_does_not_cross_source_profiles() {
        let state = ScraperState::default();
        register_test_executor(&state, IMMEDIATE_EXECUTOR, "source-b", None);
        register_test_executor(&state, "pool:1", "source-a", None);
        let url = "https://cdn.test/page.png";
        capture_test_resource(&state, IMMEDIATE_EXECUTOR, url, b"other-source");
        capture_test_resource(&state, "pool:1", url, b"requested-source");

        assert_eq!(
            take_captured_resource_for_source(&state, "pool:1", "source-a", None, url)
                .map(|resource| resource.body.clone()),
            Some(b"requested-source".to_vec())
        );
        assert_eq!(
            state
                .captured_resources
                .take(IMMEDIATE_EXECUTOR, url)
                .map(|resource| resource.body),
            Some(b"other-source".to_vec())
        );
    }

    #[test]
    fn parses_result_sentinel_request_id() {
        let url = Url::parse("https://norea.localhost/__norea_scraper_result__/fetch-7").unwrap();
        assert_eq!(scraper_result_request_id(&url).as_deref(), Some("fetch-7"));
    }

    #[test]
    fn base64_decoder_round_trips_binary_fetch_bodies() {
        for body in [
            b"".as_slice(),
            b"f".as_slice(),
            b"fo".as_slice(),
            b"foo".as_slice(),
            b"\x00\xff\x10image".as_slice(),
        ] {
            assert_eq!(decode_base64(&encode_base64(body)), Some(body.to_vec()));
        }
        for invalid in ["=m9v", "Zm=9", "Zm9v=", "Zm9v===="] {
            assert!(decode_base64(invalid).is_none());
        }
    }

    #[test]
    fn decodes_encoded_result_request_id() {
        let url = Url::parse("https://norea.localhost/__norea_scraper_result__/a%20b").unwrap();
        assert_eq!(scraper_result_request_id(&url).as_deref(), Some("a b"));
    }

    #[test]
    fn rejects_non_result_sentinels() {
        for raw in [
            "http://norea.localhost/__norea_scraper_result__/fetch-7",
            "https://example.com/__norea_scraper_result__/fetch-7",
            "https://norea.localhost/other/fetch-7",
        ] {
            let url = Url::parse(raw).unwrap();
            assert_eq!(scraper_result_request_id(&url), None, "should reject {raw}");
        }
    }

    #[test]
    fn fires_pending_completion_by_request_id() {
        let state = ScraperState::default();
        let mut rx = register_completion(&state, "fetch-1");
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        fire_completion(&state, "fetch-1");
        assert!(rx.try_recv().is_ok());
    }

    #[test]
    fn completion_guard_removes_pending_entry() {
        let state = ScraperState::default();
        let mut rx = register_completion(&state, "fetch-2");
        {
            let _guard = CompletionGuard {
                state: &state,
                request_id: "fetch-2".to_string(),
            };
        }
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Closed)));
        fire_completion(&state, "fetch-2");
    }

    #[test]
    fn fire_completion_unknown_id_is_noop() {
        let state = ScraperState::default();
        fire_completion(&state, "missing");
    }

    #[test]
    fn navigation_ignores_old_finish_and_completes_redirected_page() {
        let state = ScraperState::default();
        let mut completion = register_navigation(
            &state,
            IMMEDIATE_EXECUTOR,
            7,
            "https://example.com/requested",
        );
        let initial = Url::parse("tauri://localhost/scraper.html").unwrap();
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Finished,
            &initial,
        );
        assert!(matches!(completion.try_recv(), Err(TryRecvError::Empty)));

        let requested = Url::parse("https://example.com/requested").unwrap();
        let redirected = Url::parse("https://example.com/final").unwrap();
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Started,
            &requested,
        );
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Started,
            &redirected,
        );
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Finished,
            &redirected,
        );
        assert_eq!(completion.try_recv().unwrap(), redirected.to_string());
    }

    #[test]
    fn blank_navigation_ignores_unrelated_page_loads() {
        let state = ScraperState::default();
        let mut completion = register_navigation(&state, IMMEDIATE_EXECUTOR, 8, "about:blank");
        let unrelated = Url::parse("https://example.com/late").unwrap();
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Started,
            &unrelated,
        );
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Finished,
            &unrelated,
        );
        assert!(matches!(completion.try_recv(), Err(TryRecvError::Empty)));

        let blank = Url::parse("about:blank").unwrap();
        record_navigation_page_load(&state, IMMEDIATE_EXECUTOR, PageLoadEvent::Started, &blank);
        record_navigation_page_load(
            &state,
            IMMEDIATE_EXECUTOR,
            PageLoadEvent::Finished,
            &unrelated,
        );
        assert!(matches!(completion.try_recv(), Err(TryRecvError::Empty)));
        record_navigation_page_load(&state, IMMEDIATE_EXECUTOR, PageLoadEvent::Finished, &blank);
        assert_eq!(completion.try_recv().unwrap(), blank.to_string());
    }

    #[tokio::test]
    async fn hidden_blank_wait_keeps_executor_locked_until_finished() {
        let state = Arc::new(ScraperState::default());
        let completion = register_navigation(&state, IMMEDIATE_EXECUTOR, 9, SCRAPER_BLANK_URL);
        let executor_lock = scraper_executor_lock(&state, IMMEDIATE_EXECUTOR);
        let hide_lock = Arc::clone(&executor_lock);
        let (locked, locked_rx) = oneshot::channel();
        let blank_wait = tokio::spawn(async move {
            let _guard = hide_lock.lock().await;
            let _ = locked.send(());
            wait_for_hidden_blank_page(completion).await
        });

        locked_rx.await.unwrap();
        assert!(timeout(Duration::from_millis(20), executor_lock.lock())
            .await
            .is_err());

        let blank = Url::parse(SCRAPER_BLANK_URL).unwrap();
        record_navigation_page_load(&state, IMMEDIATE_EXECUTOR, PageLoadEvent::Started, &blank);
        record_navigation_page_load(&state, IMMEDIATE_EXECUTOR, PageLoadEvent::Finished, &blank);
        blank_wait.await.unwrap().unwrap();
        assert!(timeout(Duration::from_millis(100), executor_lock.lock())
            .await
            .is_ok());
    }

    #[test]
    fn cancellation_generation_invalidates_queued_request() {
        let state = ScraperState::default();
        let generation = scraper_executor_cancel_generation(&state, "pool:0");
        let expected = generation.load(Ordering::Acquire);
        generation.fetch_add(1, Ordering::AcqRel);
        assert!(
            ensure_executor_generation(&generation, expected, "fetch", "pool:0")
                .unwrap_err()
                .contains("Request cancelled")
        );
    }

    #[test]
    fn scraper_initialization_exposes_only_the_configured_app_origin() {
        let app_url = Url::parse(
            "https://probe-user:probe-password@Dev.Norea.Test:443/private-path?token=probe-token",
        )
        .expect("test app URL");
        let script = scraper_initialization_script(Some(&app_url));
        assert!(script.contains("\"https://dev.norea.test\""));
        for secret in [
            "probe-user",
            "probe-password",
            "private-path",
            "probe-token",
        ] {
            assert!(!script.contains(secret));
        }
    }

    #[test]
    fn native_custom_command_rejects_remote_origins_and_accepts_bundled_origins() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![crate::app_logging::write_frontend_log])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("test app");
        let invoke = |webview: &tauri::WebviewWindow<tauri::test::MockRuntime>, url: &str| {
            tauri::test::get_ipc_response(
                webview,
                tauri::webview::InvokeRequest {
                    cmd: "write_frontend_log".into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: Url::parse(url).expect("test origin"),
                    body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                        "level": "off",
                        "message": "origin boundary probe",
                    })),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
        };
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("test WebView");

        let mut cases = vec![("https://source.test/chapter", false)];
        #[cfg(any(target_os = "windows", target_os = "android"))]
        cases.extend([
            ("http://tauri.localhost/scraper.html", true),
            ("https://tauri.localhost/scraper.html", false),
        ]);
        #[cfg(not(any(target_os = "windows", target_os = "android")))]
        cases.push(("tauri://localhost/scraper.html", true));

        for (url, allowed) in cases {
            let response = invoke(&webview, url);
            assert_eq!(response.is_ok(), allowed, "{url}: {response:?}");
        }

        #[cfg(any(target_os = "windows", target_os = "android"))]
        {
            let https_webview =
                tauri::WebviewWindowBuilder::new(&app, "main-https", Default::default())
                    .use_https_scheme(true)
                    .build()
                    .expect("test HTTPS WebView");
            for (url, allowed) in [
                ("https://source.test/chapter", false),
                ("http://tauri.localhost/scraper.html", false),
                ("https://tauri.localhost/scraper.html", true),
            ] {
                let response = invoke(&https_webview, url);
                assert_eq!(
                    response.is_ok(),
                    allowed,
                    "https WebView {url}: {response:?}"
                );
            }
        }
    }

    #[test]
    fn browser_http_origin_preserves_scheme_host_and_port() {
        let url = Url::parse("https://Source.Test:8443/a?x=1#fragment").unwrap();
        assert_eq!(
            browser_http_origin(&url).as_deref(),
            Some("https://source.test:8443")
        );

        let default_port = Url::parse("https://source.test:443/path").unwrap();
        assert_eq!(
            browser_http_origin(&default_port).as_deref(),
            Some("https://source.test")
        );

        for raw in ["file:///tmp/challenge", "data:text/plain,challenge"] {
            assert_eq!(browser_http_origin(&Url::parse(raw).unwrap()), None);
        }
    }

    #[test]
    fn extract_document_start_script_is_top_level_and_origin_scoped() {
        let script = extract_document_start_script(
            Some("window.__noreaProbe = true;"),
            "request-7",
            "https://source.test:8443",
            Some("https://app.test"),
        )
        .unwrap();

        assert!(script.contains("window.top !== window"));
        assert!(script.contains("location.origin !== targetOrigin"));
        assert!(script.contains("https://source.test:8443"));
        assert!(script.contains("window.__noreaProbe = true;"));
        assert!(!script.contains("__norea_script__"));
        assert!(!script.contains("eval("));
    }

    #[test]
    fn scraper_url_log_redaction_is_independent_of_the_input() {
        for value in [
            "https://user:password@Source.Test:8443/signed/path-token?token=secret#proof",
            "not a url?token=secret#proof",
            "https://%zz/signed-path?token=secret",
            "file:///private/path",
        ] {
            assert_eq!(scraper_url_for_log(value), "<redacted-url>");
        }
    }

    #[test]
    fn scraper_error_log_redaction_removes_embedded_url_secrets() {
        let message = redact_urls_for_log(
            "request https://source.test/signed-path-one?token=first#proof failed via http://user:pass@fallback.test/signed-path-two?token=second",
        );

        assert_eq!(message, "request <redacted-url> failed via <redacted-url>");
        for secret in [
            "source.test",
            "signed-path-one",
            "first",
            "fallback.test",
            "pass",
            "second",
        ] {
            assert!(!message.contains(secret));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn captured_resource_challenge_detector_sniffs_html_without_trusting_headers() {
        let body =
            b"<!DOCTYPE html><html><title>Just a moment...</title><script src='/cdn-cgi/challenge-platform/h/g'></script></html>";

        assert!(crate::webview_resource_capture::response_is_cloudflare_challenge(
            &HashMap::new(),
            body
        ));
        assert!(crate::webview_resource_capture::response_is_cloudflare_challenge(
            &HashMap::from([("content-type".to_string(), "image/png".to_string())]),
            body
        ));
        assert!(crate::webview_resource_capture::response_is_cloudflare_challenge(
            &HashMap::from([("CF-Mitigated".to_string(), "challenge".to_string())]),
            b"binary"
        ));
        assert!(!crate::webview_resource_capture::response_is_cloudflare_challenge(
            &HashMap::from([("content-type".to_string(), "image/png".to_string())]),
            b"\x89PNG\r\ncloudflare"
        ));
        assert!(!crate::webview_resource_capture::response_is_cloudflare_challenge(
            &HashMap::from([("content-type".to_string(), "image/svg+xml".to_string())]),
            b"<svg><text>/cdn-cgi/challenge-platform/</text></svg>"
        ));
    }

    #[test]
    fn browser_challenge_envelope_uses_the_manual_action_contract() {
        let raw = browser_challenge_envelope(
            "cloudflare",
            "https://source.test/chapter/1?token=quoted%22value",
        );
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();

        assert_eq!(value["ok"], false);
        assert_eq!(value["code"], "manual-action-required");
        assert_eq!(value["challenge"]["kind"], "cloudflare");
        assert_eq!(
            value["challenge"]["url"],
            "https://source.test/chapter/1?token=quoted%22value"
        );
    }

    #[test]
    fn challenge_urls_exclude_internal_capture_results() {
        assert_eq!(
            clean_challenge_url(
                "https://source.test/chapter/16?token=one#__norea_result__=payload"
            ),
            "https://source.test/chapter/16?token=one"
        );
        assert_eq!(
            clean_challenge_url("https://source.test/chapter/16#reader"),
            "https://source.test/chapter/16#reader"
        );
    }

    fn fetch_context_navigation(request: &str) -> FetchContextNavigation {
        FetchContextNavigation {
            context_url: Url::parse("https://old.example/").unwrap(),
            request_url: Url::parse(request).unwrap(),
            previous_document_time_origin: 1.0,
            fallback_attempted: false,
        }
    }

    fn fetch_document(url: &str, time_origin: f64, ready: bool) -> ScraperContextDocument {
        ScraperContextDocument {
            url: url.to_string(),
            ready,
            time_origin,
        }
    }

    #[test]
    fn fetch_contexts_try_exact_request_before_cross_origin_source_fallback() {
        let request = "https://api.example/articles/info?titleId=42&page=2";
        let source = "https://mobile.example/books";

        assert_eq!(
            fetch_context_urls(request, Some(source), None).unwrap(),
            vec!["https://api.example/", request, source]
        );
    }

    #[test]
    fn fetch_contexts_without_source_can_recover_from_an_unusable_origin_root() {
        let request = "https://cdn.example/images/42.png?version=3";

        assert_eq!(
            fetch_context_urls(request, None, None).unwrap(),
            vec!["https://cdn.example/", request]
        );
    }

    #[test]
    fn fetch_contexts_only_add_request_navigation_for_safe_methods() {
        let request = "https://api.example/articles?titleId=42";
        let source = "https://mobile.example/books";
        for method in ["", "GET", "get", "HEAD", "head"] {
            let init = FetchInit {
                method: Some(method.to_string()),
                ..FetchInit::default()
            };
            assert_eq!(
                fetch_context_urls(request, Some(source), Some(&init)).unwrap(),
                vec!["https://api.example/", request, source]
            );
        }
        for method in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] {
            let init = FetchInit {
                method: Some(method.to_string()),
                ..FetchInit::default()
            };
            assert_eq!(
                fetch_context_urls(request, Some(source), Some(&init)).unwrap(),
                vec!["https://api.example/", source]
            );
            assert_eq!(
                fetch_context_urls(request, None, Some(&init)).unwrap(),
                vec!["https://api.example/"]
            );
        }
    }

    #[test]
    fn fetch_contexts_preserve_explicit_same_origin_context() {
        let source = "https://api.example/session/start?scope=books";

        assert_eq!(
            fetch_context_urls(
                "https://api.example/articles?titleId=42",
                Some(source),
                None
            )
            .unwrap(),
            vec![source]
        );
    }

    #[test]
    fn fetch_contexts_do_not_duplicate_root_requests() {
        for request in ["https://api.example", "https://api.example/"] {
            assert_eq!(
                fetch_context_urls(request, Some("https://mobile.example/books"), None).unwrap(),
                vec!["https://api.example/", "https://mobile.example/books"]
            );
            assert_eq!(
                fetch_context_urls(request, None, None).unwrap(),
                vec!["https://api.example/"]
            );
        }
    }

    #[test]
    fn extract_context_retains_exact_redirected_chapter_url_for_reload() {
        let target = "https://new.example/novel/672?stx=chapter%201&book=3#content";
        let document = fetch_document(target, 2.0, true);

        assert_eq!(
            document.ready_url_after_navigation(1.0),
            Some(Url::parse(target).unwrap())
        );
    }

    #[test]
    fn extract_context_reloads_fragment_navigation_without_changing_path_or_query() {
        let target = Url::parse("https://source.test/novel/672?book=3#chapter").unwrap();
        for current in [
            "https://source.test/novel/672?book=3",
            "https://source.test/novel/672?book=3#previous",
            "https://source.test/novel/672?book=3#chapter",
        ] {
            assert!(same_document_url_without_fragment(current, &target));
        }
        for current in [
            "https://source.test/novel/673?book=3#chapter",
            "https://source.test/novel/672?book=4#chapter",
            "https://other.test/novel/672?book=3#chapter",
            "not a URL",
        ] {
            assert!(!same_document_url_without_fragment(current, &target));
        }
    }

    #[test]
    fn extract_reloads_only_prepared_http_targets() {
        for target in ["http://source.test/1", "https://source.test/1"] {
            assert!(reload_prepared_extract_target(&Url::parse(target).unwrap()));
        }
        for target in [
            "about:blank",
            "data:text/html,chapter",
            "file:///chapter.html",
        ] {
            assert!(!reload_prepared_extract_target(
                &Url::parse(target).unwrap()
            ));
        }
    }

    #[test]
    fn extract_context_waits_for_fresh_ready_http_document_on_every_attempt() {
        for document in [
            fetch_document("https://old.example/novel/672", 1.0, true),
            fetch_document("https://new.example/novel/672", 2.0, false),
            fetch_document("chrome-error://chromewebdata/", 2.0, true),
            fetch_document("about:blank", 2.0, true),
        ] {
            assert_eq!(document.ready_url_after_navigation(1.0), None);
        }

        let target = "https://new.example/novel/672?book=3";
        let first_attempt = fetch_document(target, 2.0, true);
        let retry = fetch_document(target, 3.0, true);
        assert_eq!(first_attempt.ready_url_after_navigation(2.0), None);
        assert_eq!(
            retry.ready_url_after_navigation(2.0),
            Some(Url::parse(target).unwrap())
        );
    }

    #[test]
    fn fetch_context_accepts_redirected_root_request() {
        let mut navigation = fetch_context_navigation("https://old.example");

        assert_eq!(
            navigation.on_document(&fetch_document("https://new.example/", 2.0, true)),
            FetchContextAction::Ready(Some("https://new.example/".to_string()))
        );
    }

    #[test]
    fn fetch_context_preserves_request_when_context_stays_on_origin() {
        let mut navigation = fetch_context_navigation("https://old.example/novel?page=2");

        assert_eq!(
            navigation.on_document(&fetch_document("https://old.example/", 2.0, true)),
            FetchContextAction::Ready(None)
        );
    }

    #[test]
    fn fetch_context_fallback_preserves_path_and_query_then_accepts_its_redirect() {
        let request = "https://old.example/novel?page=2&sort=hot";
        let mut navigation = fetch_context_navigation(request);
        let context = fetch_document("https://new.example/", 2.0, true);

        assert_eq!(
            navigation.on_document(&context),
            FetchContextAction::Navigate(Url::parse(request).unwrap())
        );
        // The previous page remains ready while the fallback navigation is pending.
        assert_eq!(navigation.on_document(&context), FetchContextAction::Wait);
        assert_eq!(
            navigation.on_document(&fetch_document(
                "https://new.example/novel?page=2&sort=hot",
                3.0,
                true
            )),
            FetchContextAction::Ready(Some(
                "https://new.example/novel?page=2&sort=hot".to_string()
            ))
        );
    }

    #[test]
    fn fetch_context_rejects_stale_loading_and_non_http_documents() {
        let mut navigation = fetch_context_navigation("https://old.example/");

        for document in [
            fetch_document("https://old.example/", 1.0, true),
            fetch_document("https://unrelated.example/", 1.0, true),
            fetch_document("https://new.example/", 2.0, false),
            fetch_document("chrome-error://chromewebdata/", 2.0, true),
            fetch_document("about:blank", 2.0, true),
        ] {
            assert_eq!(navigation.on_document(&document), FetchContextAction::Wait);
        }
    }

    #[test]
    fn fetch_context_accepts_fallback_to_original_origin() {
        let request = "https://old.example/novel?page=2";
        let mut navigation = fetch_context_navigation(request);
        navigation.on_document(&fetch_document("https://new.example/", 2.0, true));

        assert_eq!(
            navigation.on_document(&fetch_document(request, 3.0, true)),
            FetchContextAction::Ready(None)
        );
    }

    #[test]
    fn prepared_fetch_url_only_rewrites_safe_methods() {
        let original = "https://old.example/novel?page=2";
        let redirected = "https://new.example/novel?page=2";
        for method in [None, Some(""), Some("GET"), Some("head")] {
            let init = FetchInit {
                method: method.map(str::to_string),
                ..FetchInit::default()
            };
            assert_eq!(
                fetch_url_after_prepared_context(original, Some(redirected), &init),
                redirected
            );
            assert_eq!(
                fetch_url_after_prepared_context(original, None, &init),
                original
            );
        }
        for method in ["POST", "PUT", "PATCH", "DELETE"] {
            let init = FetchInit {
                method: Some(method.to_string()),
                ..FetchInit::default()
            };
            assert_eq!(
                fetch_url_after_prepared_context(original, Some(redirected), &init),
                original
            );
        }
    }

    #[test]
    fn prepared_fetch_removes_authorization_only_for_cross_origin_rewrites() {
        let original = "https://old.example/novel?page=2";
        for (method, prepared, expect_authorization) in [
            ("GET", "https://new.example/novel?page=2", false),
            ("HEAD", "https://new.example/novel?page=2", false),
            ("GET", "http://old.example/novel?page=2", false),
            ("GET", "https://old.example:8443/novel?page=2", false),
            ("GET", "https://old.example:443/novel?page=3", true),
            ("POST", "https://new.example/novel?page=2", true),
        ] {
            let mut init = FetchInit {
                method: Some(method.to_string()),
                headers: Some(HashMap::from([
                    ("Authorization".to_string(), "Bearer first".to_string()),
                    ("aUtHoRiZaTiOn".to_string(), "Bearer second".to_string()),
                    ("Accept".to_string(), "text/html".to_string()),
                ])),
                body: None,
            };
            let fetch_url = fetch_url_after_prepared_context(original, Some(prepared), &init);
            prepare_fetch_redirect_headers(original, fetch_url, &mut init);
            let headers = init.headers.unwrap();

            assert_eq!(headers.contains_key("Authorization"), expect_authorization);
            assert_eq!(headers.contains_key("aUtHoRiZaTiOn"), expect_authorization);
            assert_eq!(headers.get("Accept").map(String::as_str), Some("text/html"));
            assert_eq!(init.method.as_deref(), Some(method));
        }
    }

    #[tokio::test]
    async fn cookie_clear_completion_returns_deleted_count() {
        let (sender, receiver) = oneshot::channel();
        sender.send(Ok(3)).unwrap();

        assert_eq!(
            await_cookie_clear_completion(receiver, Duration::from_millis(10))
                .await
                .unwrap(),
            3
        );
    }

    #[tokio::test]
    async fn cookie_clear_completion_reports_dropped_callback() {
        let (sender, receiver) = oneshot::channel::<Result<usize, String>>();
        drop(sender);

        assert!(
            await_cookie_clear_completion(receiver, Duration::from_millis(10))
                .await
                .unwrap_err()
                .contains("callback dropped")
        );
    }

    #[tokio::test]
    async fn cookie_clear_completion_times_out() {
        let (_sender, receiver) = oneshot::channel::<Result<usize, String>>();

        assert!(
            await_cookie_clear_completion(receiver, Duration::from_millis(1))
                .await
                .unwrap_err()
                .contains("timed out")
        );
    }

    #[tokio::test]
    async fn cache_clear_completion_waits_for_successful_callback() {
        let (sender, receiver) = oneshot::channel();
        sender.send(Ok(())).unwrap();

        await_cache_clear_completion(receiver, Duration::from_millis(10))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn cache_clear_completion_reports_callback_failure() {
        let (sender, receiver) = oneshot::channel();
        sender
            .send(Err(
                "scraper_clear_cache: WebView2 callback failed".to_string()
            ))
            .unwrap();

        assert!(
            await_cache_clear_completion(receiver, Duration::from_millis(10))
                .await
                .unwrap_err()
                .contains("callback failed")
        );
    }

    #[tokio::test]
    async fn cache_clear_completion_reports_dropped_callback() {
        let (sender, receiver) = oneshot::channel::<Result<(), String>>();
        drop(sender);

        assert!(
            await_cache_clear_completion(receiver, Duration::from_millis(10))
                .await
                .unwrap_err()
                .contains("callback dropped")
        );
    }
}
