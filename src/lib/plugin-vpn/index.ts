import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { androidBridgeAuthority } from "../android-bridge";
import { isAndroidRuntime } from "../tauri-runtime";
import { usePluginVpnStore } from "../../store/plugin-vpn";
import { getDownloadRecoveryPolicy } from "../../store/download-recovery";
import { isNetworkOnline, withNetworkRequest } from "../network";
import { resetPluginVpnBrowserSession } from "./browser-session";
import { cancelAutomaticPluginVpnCandidateTests } from "./automatic";

const PLUGIN_VPN_STATUS_EVENT = "plugin-vpn-status";
const VPN_PROXY_CONFIGURE_CAPABILITY = "vpn.proxy.configure";

export const PLUGIN_VPN_QUERY_KEY = ["plugin-vpn"] as const;
export const PLUGIN_VPN_PROFILE_RELEASED_EVENT = "norea-plugin-vpn-profile-released";
export const PLUGIN_VPN_ROUTE_CHANGED_EVENT = "norea-plugin-vpn-route-changed";

const PLUGIN_VPN_LAST_ROUTE_KEY = "plugin-vpn-last-route";
type PluginVpnRouteChangeListener = (route: { previous: string | null; current: string }) => void;
const browsingRouteChangeListeners = new Set<PluginVpnRouteChangeListener>();
let lastBrowsingRoute: string | null = null;

function readPersistedBrowsingRoute(): string | null {
  try {
    const value = globalThis.localStorage?.getItem(PLUGIN_VPN_LAST_ROUTE_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

function writePersistedBrowsingRoute(route: string): void {
  try {
    globalThis.localStorage?.setItem(PLUGIN_VPN_LAST_ROUTE_KEY, route);
  } catch {
    // Route tracking remains active in memory when storage is unavailable.
  }
}

function notifyBrowsingRouteChange(
  nextRoute: string,
  options: { notifyIfUnknown: boolean },
): void {
  const previous = lastBrowsingRoute ?? readPersistedBrowsingRoute();
  lastBrowsingRoute = nextRoute;
  writePersistedBrowsingRoute(nextRoute);
  const changed = previous !== null ? previous !== nextRoute : options.notifyIfUnknown;
  if (!changed) return;
  for (const listener of [...browsingRouteChangeListeners]) {
    listener({ previous, current: nextRoute });
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(
      new CustomEvent(PLUGIN_VPN_ROUTE_CHANGED_EVENT, {
        detail: { previous, current: nextRoute },
      }),
    );
  }
}

export function subscribePluginVpnRouteChanges(
  listener: PluginVpnRouteChangeListener,
): () => void {
  browsingRouteChangeListeners.add(listener);
  return () => {
    browsingRouteChangeListeners.delete(listener);
  };
}

/** Test hook to clear remembered browsing route state. */
export function resetPluginVpnRouteTrackingForTests(): void {
  lastBrowsingRoute = null;
  try {
    globalThis.localStorage?.removeItem(PLUGIN_VPN_LAST_ROUTE_KEY);
  } catch {
    // Ignore unavailable storage in non-browser tests.
  }
}

function notifyProfileRelease(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new Event(PLUGIN_VPN_PROFILE_RELEASED_EVENT));
}

export type PluginVpnPhase =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnecting"
  | "waitingForNetwork"
  | "error";

export interface PluginVpnProfile {
  hash: string;
  isVpnGateFinder: boolean;
  remoteHost: string;
  requiresUsernamePassword: boolean;
}

export interface PluginVpnStatus {
  error: string | null;
  phase: PluginVpnPhase;
  profile: PluginVpnProfile | null;
  proxyPort: number;
  supported: boolean;
}

export interface PluginVpnStatusEvent {
  kind: "error" | "reconnected" | "reconnecting" | "networkChanged";
  status: PluginVpnStatus;
}

export function shouldShowPluginVpnReconnectedToast(
  event: PluginVpnStatusEvent,
): boolean {
  return event.kind === "reconnected" && event.status.phase === "connected";
}

export interface PluginVpnCredentials {
  challengeResponse: string;
  password: string;
  privateKeyPassword: string;
  username: string;
}

export class PluginVpnConnectionNotEstablishedError extends Error {
  constructor() {
    super("Plugin VPN connection did not reach the connected state.");
    this.name = "PluginVpnConnectionNotEstablishedError";
  }
}

export type PluginVpnServerProtocol = "tcp" | "udp";

export interface PluginVpnFinderServer {
  activeSessions: number;
  candidateId: string;
  countryCode: string;
  countryName: string;
  hostName: string;
  ip: string;
  logType: string;
  pingMs: number | null;
  protocol: PluginVpnServerProtocol;
  score: number;
  speedBps: number;
  totalUsers: number;
  uptimeMs: number;
}

export interface PluginVpnFinderSwitchLifecycle {
  isCurrent: () => boolean;
  onConnecting: () => void;
}

export function canStartPluginVpnConnection(
  status: PluginVpnStatus | undefined,
  credentials: PluginVpnCredentials,
): boolean {
  if (
    !status?.supported ||
    status.phase !== "disabled" ||
    !status.profile
  ) {
    return false;
  }
  return (
    status.profile.isVpnGateFinder ||
    !status.profile.requiresUsernamePassword ||
    (credentials.username.trim() !== "" && credentials.password !== "")
  );
}

interface AndroidVpnProxyBridge {
  configure: (payload: string) => string;
}

interface AndroidVpnProxyResult {
  error?: string;
  ok?: boolean;
}

declare global {
  interface Window {
    __NoreaAndroidVpn?: AndroidVpnProxyBridge;
  }
}

let androidProxyConfiguration: Promise<void> | null = null;
let finderQuerySequence = 0;
let connectionGeneration = 0;
let connectionAttempt: Promise<PluginVpnStatus | null> | null = null;
let recoveryAttempt: Promise<PluginVpnStatus | null> | null = null;
let activeProfileSwitches = 0;
let profileReplacementPending = false;
let sessionCredentials: PluginVpnCredentials | null = null;
let recoveryStopped = false;
const profileSuccesses = new Map<string, number>();

function clearPluginVpnIntent(): void {
  connectionGeneration += 1;
  profileReplacementPending = false;
  sessionCredentials = null;
  recoveryStopped = false;
  usePluginVpnStore.getState().setEnabled(false);
}

/** Notes a profile hash that reached a connected tunnel, for recovery to prefer. */
export function recordPluginVpnProfileSuccess(hash: string): void {
  profileSuccesses.set(hash, Date.now());
}

export function pluginVpnProfileSucceededAt(hash: string): number {
  return profileSuccesses.get(hash) ?? 0;
}

/** True after automatic recovery gave up and released the browsing profile; user connect or Off clears it. */
export function isPluginVpnRecoveryStopped(): boolean {
  return recoveryStopped;
}

function trackPluginVpnConnection(
  attempt: Promise<PluginVpnStatus | null>,
): Promise<PluginVpnStatus | null> {
  connectionAttempt = attempt;
  const settled = () => {
    if (connectionAttempt === attempt) connectionAttempt = null;
    if (recoveryAttempt === attempt) recoveryAttempt = null;
  };
  void attempt.then(settled, settled);
  return attempt;
}

export async function preparePluginVpnProfileChange(): Promise<void> {
  await disconnectPluginVpn();
}

export function getPluginVpnStatus(): Promise<PluginVpnStatus> {
  return invoke<PluginVpnStatus>("plugin_vpn_status");
}

export function checkPluginVpnHealth(force = false): Promise<PluginVpnStatus> {
  return invoke<PluginVpnStatus>("plugin_vpn_check_health", { force });
}

export function startPluginVpnStatusListener(
  onEvent: (event: PluginVpnStatusEvent) => void,
): Promise<UnlistenFn> {
  return listen<PluginVpnStatusEvent>(PLUGIN_VPN_STATUS_EVENT, ({ payload }) => {
    onEvent(payload);
  });
}

export function loadPluginVpnFinderServers(
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<PluginVpnFinderServer[]> {
  return withNetworkRequest(signal, (signal) => loadPluginVpnFinderServersOnline(forceRefresh, signal));
}

function loadPluginVpnFinderServersOnline(
  forceRefresh: boolean,
  signal: AbortSignal,
): Promise<PluginVpnFinderServer[]> {
  if (signal?.aborted) {
    return Promise.reject(
      new DOMException("VPN Gate server query was cancelled.", "AbortError"),
    );
  }

  finderQuerySequence += 1;
  const queryId = `${Date.now().toString(36)}-${finderQuerySequence.toString(36)}`;
  const request = invoke<PluginVpnFinderServer[]>("plugin_vpn_load_finder_servers", {
    forceRefresh,
    queryId,
  });
  if (!signal) return request;

  return new Promise((resolve, reject) => {
    let cancellationRequested = false;
    const cancel = () => {
      if (!cancellationRequested) {
        cancellationRequested = true;
        void invoke("plugin_vpn_cancel_finder_query", { queryId }).catch(
          (error: unknown) => {
            console.warn("[plugin-vpn] failed to cancel Finder query", error);
          },
        );
      }
      reject(
        new DOMException("VPN Gate server query was cancelled.", "AbortError"),
      );
    };
    signal.addEventListener("abort", cancel, { once: true });
    void request.then(
      (servers) => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) {
          cancel();
        } else {
          resolve(servers);
        }
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      },
    );
  });
}

export type PluginVpnFinderLoadFailure = "invalidList" | "unreachable";

const INVALID_FINDER_LIST_ERROR = /returned HTTP|invalid|UTF-8|exceeds the|no usable/i;

/** Chooses the user-facing advice for a raw VPN Gate server list error. */
export function pluginVpnFinderLoadFailure(
  detail: string | null,
): PluginVpnFinderLoadFailure {
  return detail !== null && INVALID_FINDER_LIST_ERROR.test(detail)
    ? "invalidList"
    : "unreachable";
}

export async function applyPluginVpnFinderProfile(
  candidateId: string,
): Promise<PluginVpnStatus> {
  await preparePluginVpnProfileChange();
  return invoke<PluginVpnStatus>("plugin_vpn_apply_finder_profile", {
    candidateId,
  });
}

export function switchPluginVpnFinderServer(
  candidateId: string,
  lifecycle: PluginVpnFinderSwitchLifecycle,
): Promise<PluginVpnStatus | null> {
  return switchPluginVpnProfile(
    () => invoke<PluginVpnStatus>("plugin_vpn_apply_finder_profile", { candidateId }),
    lifecycle,
  );
}

/** Connects the browsing VPN with a profile saved in the VPN Gate vault, replacing the current one. */
export function switchPluginVpnSavedProfile(
  profile: { id: string; hash: string },
  lifecycle: PluginVpnFinderSwitchLifecycle,
): Promise<PluginVpnStatus | null> {
  return switchPluginVpnProfile(
    () => invoke<PluginVpnStatus>("plugin_vpn_apply_saved_profile", { id: profile.id, expectedHash: profile.hash }),
    lifecycle,
  );
}

async function switchPluginVpnProfile(
  applyProfile: () => Promise<PluginVpnStatus>,
  lifecycle: PluginVpnFinderSwitchLifecycle,
): Promise<PluginVpnStatus | null> {
  if (!lifecycle.isCurrent()) return null;
  activeProfileSwitches += 1;
  profileReplacementPending = true;
  try {
    usePluginVpnStore.getState().setEnabled(true);
    await disconnectPluginVpn(true);
    if (!lifecycle.isCurrent()) return null;
    try {
      // Keep On and blocked routing without letting recovery reconnect the old profile.
      await applyProfile();
    } catch (error) {
      if (lifecycle.isCurrent()) await cancelFailedPluginVpnConnection();
      throw error;
    }
    if (!lifecycle.isCurrent()) return null;
    profileReplacementPending = false;
    lifecycle.onConnecting();
    const status = await startPluginVpnConnection(
      {
        challengeResponse: "",
        password: "",
        privateKeyPassword: "",
        username: "",
      },
      lifecycle.isCurrent,
      false,
    );
    return lifecycle.isCurrent() ? status : null;
  } finally {
    activeProfileSwitches -= 1;
    notifyProfileRelease();
  }
}

export async function configureAndroidPluginVpnProxy(
  status: PluginVpnStatus,
): Promise<void> {
  if (!isAndroidRuntime()) return;
  if (!status.supported) {
    throw new Error("Plugin VPN is unavailable on this Android build.");
  }
  if (!Number.isInteger(status.proxyPort) || status.proxyPort < 1 || status.proxyPort > 65_535) {
    throw new Error("Plugin VPN proxy port is invalid.");
  }
  const bridge = typeof window === "undefined" ? undefined : window.__NoreaAndroidVpn;
  if (!bridge) {
    throw new Error("Android plugin VPN proxy bridge is unavailable.");
  }
  const authority = androidBridgeAuthority(VPN_PROXY_CONFIGURE_CAPABILITY);

  let result: AndroidVpnProxyResult;
  try {
    result = JSON.parse(
      bridge.configure(
        JSON.stringify({
          _bridge: authority,
          port: status.proxyPort,
          ...(status.phase === "connected" && status.profile
            ? { profileHash: status.profile.hash }
            : status.phase === "disabled" && !usePluginVpnStore.getState().enabled
              ? { profileHash: null }
              : {}),
          rotateFingerprintOnVpnChange: getDownloadRecoveryPolicy().rotateFingerprintOnVpnChange,
        }),
      ),
    ) as AndroidVpnProxyResult;
  } catch {
    throw new Error("Android plugin VPN proxy returned an invalid response.");
  }
  if (!result.ok) {
    throw new Error(result.error || "Android plugin VPN proxy configuration failed.");
  }
}

export async function ensureAndroidPluginVpnProxy(): Promise<void> {
  if (!isAndroidRuntime()) return;
  if (!androidProxyConfiguration) {
    const attempt = getPluginVpnStatus().then(configureAndroidPluginVpnProxy);
    const retryable = attempt.catch((error: unknown) => {
      if (androidProxyConfiguration === retryable) {
        androidProxyConfiguration = null;
      }
      throw error;
    });
    androidProxyConfiguration = retryable;
  }
  await androidProxyConfiguration;
}

export async function importPluginVpnProfile(): Promise<PluginVpnStatus | null> {
  const selected = await open({
    multiple: false,
    filters: [{ name: "OpenVPN", extensions: ["ovpn"] }],
  });
  if (selected === null) return null;
  if (Array.isArray(selected)) {
    throw new Error("OpenVPN profile selection returned multiple files.");
  }

  await preparePluginVpnProfileChange();
  return invoke<PluginVpnStatus>("plugin_vpn_import_profile", { path: selected });
}

export function connectPluginVpn(
  credentials: PluginVpnCredentials,
  isCurrent: () => boolean = () => true,
): Promise<PluginVpnStatus | null> {
  return startPluginVpnConnection(
    credentials,
    isCurrent,
    connectionAttempt !== null || usePluginVpnStore.getState().enabled,
  );
}

function startPluginVpnConnection(
  credentials: PluginVpnCredentials,
  isCurrent: () => boolean,
  disconnectExisting: boolean,
): Promise<PluginVpnStatus | null> {
  if (!isCurrent()) return Promise.resolve(null);
  const generation = ++connectionGeneration;
  const current = () => generation === connectionGeneration && isCurrent();
  profileReplacementPending = false;
  sessionCredentials = { ...credentials };
  recoveryStopped = false;
  usePluginVpnStore.getState().setEnabled(true);
  return trackPluginVpnConnection(
    (async () => {
      try {
        if (disconnectExisting) {
          await resetPluginVpnBrowserSession();
          if (!current()) return null;
          await invoke<PluginVpnStatus>("plugin_vpn_disconnect", { preserveBlock: true });
        }
        if (!current()) return null;
        return await establishPluginVpnConnection(credentials, current, { explicitSwitch: true });
      } catch (error) {
        if (!current()) return null;
        // A failed attempt is not permission to send source traffic directly.
        throw error;
      } finally {
        if (generation === connectionGeneration && !isCurrent()) clearPluginVpnIntent();
      }
    })(),
  );
}

async function establishPluginVpnConnection(
  credentials: PluginVpnCredentials,
  isCurrent: () => boolean,
  options: { explicitSwitch: boolean } = { explicitSwitch: false },
): Promise<PluginVpnStatus | null> {
  await ensureAndroidPluginVpnProxy();
  if (!isCurrent()) return null;
  await resetPluginVpnBrowserSession();
  if (!isCurrent()) return null;
  if (!isNetworkOnline()) {
    await invoke<PluginVpnStatus>("plugin_vpn_disconnect", { preserveBlock: true });
    if (!isCurrent() || !isNetworkOnline()) return null;
  }

  let status: PluginVpnStatus;
  try {
    status = await invoke<PluginVpnStatus>("plugin_vpn_connect", {
      credentials,
    });
  } catch (error) {
    if (isCurrent()) await cancelFailedPluginVpnConnection();
    if (!isNetworkOnline()) return null;
    throw error;
  }
  if (!isCurrent()) return null;
  if (status.phase !== "connected") {
    await cancelFailedPluginVpnConnection();
    if (!isCurrent() || !isNetworkOnline()) return null;
    if (status.error) throw new Error(status.error);
    throw new PluginVpnConnectionNotEstablishedError();
  }
  try {
    await configureAndroidPluginVpnProxy(status);
  } catch (error) {
    if (isCurrent()) await cancelFailedPluginVpnConnection();
    throw error;
  }
  if (!isCurrent()) return null;
  if (status.profile) {
    recordPluginVpnProfileSuccess(status.profile.hash);
    notifyBrowsingRouteChange(`vpn:${status.profile.hash}`, {
      notifyIfUnknown: options.explicitSwitch,
    });
  }
  return status;
}

async function cancelFailedPluginVpnConnection(): Promise<void> {
  try {
    await invoke<PluginVpnStatus>("plugin_vpn_disconnect", {
      preserveBlock: usePluginVpnStore.getState().enabled,
    });
  } catch (error) {
    console.warn("[plugin-vpn] failed connection cleanup failed", error);
  }
}

export async function disconnectPluginVpn(
  preserveBlock = false,
): Promise<PluginVpnStatus> {
  if (preserveBlock) {
    connectionGeneration += 1;
    sessionCredentials = null;
  } else {
    clearPluginVpnIntent();
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event("norea-plugin-vpn-explicit-off"));
    }
  }
  const probesStopped = preserveBlock ? Promise.resolve() : cancelAutomaticPluginVpnCandidateTests();
  // Stop pages and drain the previous route before native can expose a new one.
  await probesStopped;
  await resetPluginVpnBrowserSession();
  const status = await invoke<PluginVpnStatus>("plugin_vpn_disconnect", { preserveBlock });
  if (!preserveBlock) {
    await configureAndroidPluginVpnProxy(status);
    notifyBrowsingRouteChange("direct", { notifyIfUnknown: true });
  }
  if (!profileReplacementPending) notifyProfileRelease();
  return status;
}

export async function removePluginVpnProfile(): Promise<PluginVpnStatus> {
  await preparePluginVpnProfileChange();
  return invoke<PluginVpnStatus>("plugin_vpn_remove_profile");
}

/**
 * Applies another retained profile for automatic recovery. Keeps On and blocked routing, and
 * returns false when an explicit user action superseded the switch.
 * Throws when native refuses the profile, for example while a download worker leases it.
 */
export async function replacePluginVpnRecoveryProfile(profile: { id: string; hash: string }): Promise<boolean> {
  const generation = connectionGeneration;
  const current = () => generation === connectionGeneration && usePluginVpnStore.getState().enabled && !recoveryStopped;
  if (!current() || connectionAttempt || activeProfileSwitches > 0 || profileReplacementPending) return false;
  activeProfileSwitches += 1;
  try {
    await resetPluginVpnBrowserSession();
    if (!current()) return false;
    await invoke<PluginVpnStatus>("plugin_vpn_disconnect", { preserveBlock: true });
    if (!current()) return false;
    await invoke<PluginVpnStatus>("plugin_vpn_apply_saved_profile", { id: profile.id, expectedHash: profile.hash });
    return current();
  } finally {
    activeProfileSwitches -= 1;
    notifyProfileRelease();
  }
}

/** Stops automatic recovery and frees the browsing profile for download workers; plugin traffic stays blocked. */
export async function releasePluginVpnRecoveryProfile(): Promise<boolean> {
  const generation = connectionGeneration;
  if (!usePluginVpnStore.getState().enabled || connectionAttempt || activeProfileSwitches > 0) return false;
  recoveryStopped = true;
  try {
    await invoke<PluginVpnStatus>("plugin_vpn_release_profile");
  } catch (error) {
    if (generation === connectionGeneration) recoveryStopped = false;
    throw error;
  }
  if (generation !== connectionGeneration) return false;
  notifyProfileRelease();
  return true;
}

/** Lets automatic recovery try again after new evidence, such as a different network route. */
export function resumePluginVpnRecovery(): void {
  recoveryStopped = false;
}

export function restorePluginVpnConnection(): Promise<PluginVpnStatus | null> {
  if (!isNetworkOnline() || !usePluginVpnStore.getState().enabled || recoveryStopped || activeProfileSwitches > 0 || profileReplacementPending) {
    return Promise.resolve(null);
  }
  if (recoveryAttempt) return recoveryAttempt;
  if (connectionAttempt) {
    return connectionAttempt.then(() => restorePluginVpnConnection(), () => null);
  }
  const generation = connectionGeneration;
  const current = () =>
    generation === connectionGeneration && usePluginVpnStore.getState().enabled;
  const attempt = (async () => {
    const status = await getPluginVpnStatus();
    if (
      !current() ||
      !status.supported ||
      !status.profile ||
      (status.phase !== "disabled" && status.phase !== "error" && status.phase !== "waitingForNetwork")
    ) {
      return null;
    }
    if (status.error && !isRecoverablePluginVpnError(status.error, status.profile)) return null;
    if (status.phase === "error") {
      await invoke<PluginVpnStatus>("plugin_vpn_disconnect", { preserveBlock: true });
      if (!current()) return null;
    }
    return establishPluginVpnConnection(
      sessionCredentials ?? {
        challengeResponse: "",
        password: "",
        privateKeyPassword: "",
        username: "",
      },
      current,
      { explicitSwitch: false },
    );
  })().catch((error: unknown) => {
    if (!current()) return null;
    throw error;
  });
  recoveryAttempt = attempt;
  return trackPluginVpnConnection(attempt);
}

const VPN_GATE_RELAY_AUTH_ERROR =
  /AUTH_FAILED|CERT_VERIFY_FAIL|authentication failed|certificate/i;

const NON_RETRYABLE_PLUGIN_VPN_ERROR =
  /AUTH_FAILED|CERT_VERIFY_FAIL|authentication failed|credentials|username.*required|password|private.key|static challenge|certificate|OpenVPN profiles?|invalid.*profile|unsupported directive/i;

export function isRetryablePluginVpnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return !NON_RETRYABLE_PLUGIN_VPN_ERROR.test(message);
}

/**
 * True for per-relay OpenVPN authentication or certificate verification failures
 * that can happen on a public VPN Gate relay even while other saved relays work.
 */
export function isPluginVpnRelayAuthError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const message = error instanceof Error ? error.message : String(error);
  return VPN_GATE_RELAY_AUTH_ERROR.test(message);
}

/**
 * True when an error on the given profile can be recovered automatically, either
 * by retrying the same profile or by failing over a public VPN Gate relay.
 */
export function isRecoverablePluginVpnError(
  error: unknown,
  profile: PluginVpnProfile | null | undefined,
): boolean {
  return (
    isRetryablePluginVpnError(error) ||
    (profile?.isVpnGateFinder === true && isPluginVpnRelayAuthError(error))
  );
}
