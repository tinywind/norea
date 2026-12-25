import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPluginVpnBrowserSession } from "./browser-session";
import { cancelAutomaticPluginVpnCandidateTests } from "./automatic";
vi.mock("./browser-session", () => ({ resetPluginVpnBrowserSession: vi.fn(async () => undefined) }));
vi.mock("./automatic", () => ({ cancelAutomaticPluginVpnCandidateTests: vi.fn(async () => undefined) }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("../tauri-runtime", () => ({
  isAndroidRuntime: vi.fn(() => false),
}));

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { isAndroidRuntime } from "../tauri-runtime";
import { usePluginVpnStore } from "../../store/plugin-vpn";
import { useDownloadRecoveryStore } from "../../store/download-recovery";
import { useNetworkStore, NetworkUnavailableError } from "../network";
import {
  applyPluginVpnFinderProfile,
  canStartPluginVpnConnection,
  configureAndroidPluginVpnProxy,
  connectPluginVpn,
  disconnectPluginVpn,
  importPluginVpnProfile,
  isPluginVpnRecoveryStopped,
  isPluginVpnRelayAuthError,
  isRecoverablePluginVpnError,
  isRetryablePluginVpnError,
  loadPluginVpnFinderServers,
  pluginVpnProfileSucceededAt,
  releasePluginVpnRecoveryProfile,
  replacePluginVpnRecoveryProfile,
  pluginVpnFinderLoadFailure,
  preparePluginVpnProfileChange,
  removePluginVpnProfile,
  resetPluginVpnRouteTrackingForTests,
  restorePluginVpnConnection,
  PluginVpnConnectionNotEstablishedError,
  shouldShowPluginVpnReconnectedToast,
  startPluginVpnStatusListener,
  subscribePluginVpnRouteChanges,
  switchPluginVpnFinderServer,
  type PluginVpnCredentials,
  type PluginVpnFinderServer,
  type PluginVpnStatus,
} from "./index";

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);
const openMock = vi.mocked(open);
const isAndroidRuntimeMock = vi.mocked(isAndroidRuntime);

const STATUS: PluginVpnStatus = {
  error: null,
  phase: "disabled",
  profile: {
    hash: "a".repeat(64),
    isVpnGateFinder: false,
    remoteHost: "vpn.example.test",
    requiresUsernamePassword: true,
  },
  proxyPort: 43127,
  supported: true,
};

const CONNECTED_STATUS: PluginVpnStatus = {
  ...STATUS,
  phase: "connected",
};

const RECONNECTING_STATUS: PluginVpnStatus = {
  ...STATUS,
  error: "OpenVPN transport is reconnecting",
  phase: "reconnecting",
};

const ERROR_STATUS: PluginVpnStatus = {
  ...STATUS,
  error: "OpenVPN session failed",
  phase: "error",
};

const EMPTY_CREDENTIALS: PluginVpnCredentials = {
  challengeResponse: "",
  password: "",
  privateKeyPassword: "",
  username: "",
};

const SESSION_CREDENTIALS: PluginVpnCredentials = {
  challengeResponse: "",
  password: "test-password",
  privateKeyPassword: "test-key",
  username: "reader",
};

function stubAndroidProxy() {
  const configure = vi.fn((_payload: string) => JSON.stringify({ ok: true }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    __NoreaAndroidBridge: {
      nonce: () => "nonce-123",
      session: () => JSON.stringify({ capabilities: ["vpn.proxy.configure"], sessionToken: "session-token" }),
    },
    __NoreaAndroidVpn: { configure },
  }));
  return configure;
}

describe("plugin VPN", () => {
  it("keeps connection publication behind browser quiescence", async () => {
    let release!: () => void;
    vi.mocked(resetPluginVpnBrowserSession).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    invokeMock.mockResolvedValue(CONNECTED_STATUS);
    const connecting = connectPluginVpn(EMPTY_CREDENTIALS);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(invokeMock.mock.calls.some(([command]) => command === "plugin_vpn_connect")).toBe(false);
    release();
    await expect(connecting).resolves.toEqual(CONNECTED_STATUS);
  });
  beforeEach(async () => {
    isAndroidRuntimeMock.mockReturnValue(false);
    useDownloadRecoveryStore.setState({ rotateFingerprintOnVpnChange: false });
    useNetworkStore.setState({ connectivity: "online", revision: 1 });
    invokeMock.mockResolvedValue(STATUS);
    await disconnectPluginVpn();
    vi.clearAllMocks();
    isAndroidRuntimeMock.mockReturnValue(false);
    invokeMock.mockResolvedValue(STATUS);
    vi.unstubAllGlobals();
  });

  it("notifies profile release only after the native foreground disconnect has completed", async () => {
    const events: string[] = [];
    vi.stubGlobal("window", new EventTarget());
    window.addEventListener("norea-plugin-vpn-profile-released", () => { events.push("released"); });
    let finish!: (value: PluginVpnStatus) => void;
    invokeMock.mockReturnValueOnce(new Promise<PluginVpnStatus>(resolve => { finish = resolve; }));
    const releasing = preparePluginVpnProfileChange();
    expect(events).toEqual([]);
    finish(STATUS); await releasing;
    expect(events).toEqual(["released"]);
  });

  it("waits for automatic probe cleanup before completing an explicit disconnect", async () => {
    let release!: () => void;
    vi.mocked(cancelAutomaticPluginVpnCandidateTests).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    let settled = false;
    const disconnecting = disconnectPluginVpn().then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(resetPluginVpnBrowserSession).not.toHaveBeenCalled();
    release();
    await disconnecting;
    expect(resetPluginVpnBrowserSession).toHaveBeenCalledOnce();
  });

  it("restores a saved On setting using the stored profile", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock
      .mockResolvedValueOnce({ ...STATUS, profile: { ...STATUS.profile!, isVpnGateFinder: true } })
      .mockResolvedValueOnce(CONNECTED_STATUS);

    await expect(restorePluginVpnConnection()).resolves.toEqual(CONNECTED_STATUS);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_status"],
      ["plugin_vpn_connect", { credentials: EMPTY_CREDENTIALS }],
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(true);
  });

  it("replaces a failing recovery profile without clearing On or opening a direct route", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    await expect(replacePluginVpnRecoveryProfile({ id: "b".repeat(64), hash: "b".repeat(64) })).resolves.toBe(true);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_apply_saved_profile", { id: "b".repeat(64), expectedHash: "b".repeat(64) }],
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(true);
  });

  it("surfaces a worker-leased replacement refusal and skips replacement after Off", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockResolvedValueOnce(STATUS).mockRejectedValueOnce(new Error("VPN profile is reserved by a download worker"));
    await expect(replacePluginVpnRecoveryProfile({ id: "b".repeat(64), hash: "b".repeat(64) })).rejects.toThrow("reserved by a download worker");
    await disconnectPluginVpn();
    invokeMock.mockClear();
    await expect(replacePluginVpnRecoveryProfile({ id: "b".repeat(64), hash: "b".repeat(64) })).resolves.toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("releases the profile once recovery stops and stays stopped until the user connects", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    await expect(releasePluginVpnRecoveryProfile()).resolves.toBe(true);
    expect(invokeMock.mock.calls).toEqual([["plugin_vpn_release_profile"]]);
    expect(isPluginVpnRecoveryStopped()).toBe(true);
    expect(usePluginVpnStore.getState().enabled).toBe(true);
    invokeMock.mockClear();
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    invokeMock.mockResolvedValueOnce(STATUS).mockResolvedValueOnce(CONNECTED_STATUS);
    await expect(connectPluginVpn(EMPTY_CREDENTIALS)).resolves.toEqual(CONNECTED_STATUS);
    expect(isPluginVpnRecoveryStopped()).toBe(false);
    expect(pluginVpnProfileSucceededAt(STATUS.profile!.hash)).toBeGreaterThan(0);
  });

  it("keeps recovery running when the native release fails", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockRejectedValueOnce(new Error("OpenVPN session cleanup timed out"));
    await expect(releasePluginVpnRecoveryProfile()).rejects.toThrow("cleanup timed out");
    expect(isPluginVpnRecoveryStopped()).toBe(false);
  });

  it("never restores a manually disabled VPN", async () => {
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("signals explicit Off to download workers even if the foreground VPN was already disabled", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const off = vi.fn(); target.addEventListener("norea-plugin-vpn-explicit-off", off);
    await disconnectPluginVpn();
    expect(off).toHaveBeenCalledOnce();
    await disconnectPluginVpn(true);
    expect(off).toHaveBeenCalledOnce();
  });

  it.each(["connecting", "connected", "reconnecting", "disconnecting"] as const)(
    "does not replace an existing %s connection",
    async (phase) => {
      usePluginVpnStore.getState().setEnabled(true);
      invokeMock.mockResolvedValueOnce({ ...STATUS, phase });
      await expect(restorePluginVpnConnection()).resolves.toBeNull();
      expect(invokeMock.mock.calls).toEqual([["plugin_vpn_status"]]);
    },
  );

  it("coalesces simultaneous startup and foreground recovery", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockResolvedValueOnce(STATUS).mockResolvedValueOnce(CONNECTED_STATUS);
    await Promise.all([restorePluginVpnConnection(), restorePluginVpnConnection()]);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_status", "plugin_vpn_connect",
    ]);
  });

  it("ignores a late status result after manual Off", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    let resolveStatus!: (status: PluginVpnStatus) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve; }));
    const recovery = restorePluginVpnConnection();
    await disconnectPluginVpn();
    resolveStatus(STATUS);
    await expect(recovery).resolves.toBeNull();
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_status", "plugin_vpn_disconnect",
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(false);
  });

  it("keeps On after a failed recovery and retries on the next resume", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockResolvedValueOnce(STATUS).mockRejectedValueOnce("network unavailable");
    await expect(restorePluginVpnConnection()).rejects.toBe("network unavailable");
    expect(usePluginVpnStore.getState().enabled).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_vpn_disconnect", { preserveBlock: true });
    invokeMock.mockResolvedValueOnce(STATUS).mockResolvedValueOnce(CONNECTED_STATUS);
    await expect(restorePluginVpnConnection()).resolves.toEqual(CONNECTED_STATUS);
  });

  it("reuses session credentials and cleans up a failed native tunnel before recovery", async () => {
    invokeMock.mockResolvedValueOnce(CONNECTED_STATUS);
    await connectPluginVpn(SESSION_CREDENTIALS);
    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(ERROR_STATUS).mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(CONNECTED_STATUS);
    await expect(restorePluginVpnConnection()).resolves.toEqual(CONNECTED_STATUS);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_status"],
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_connect", { credentials: SESSION_CREDENTIALS }],
    ]);
  });

  it("does not restore over a pending manual connection", async () => {
    invokeMock.mockResolvedValue(CONNECTED_STATUS);
    const connection = connectPluginVpn(SESSION_CREDENTIALS);
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    await expect(connection).resolves.toEqual(CONNECTED_STATUS);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_connect", { credentials: SESSION_CREDENTIALS }],
      ["plugin_vpn_status"],
    ]);
  });

  it("keeps On and credentials while offline, and honors Off before restoration", async () => {
    useNetworkStore.setState({ connectivity: "offline", revision: 2 });
    await expect(connectPluginVpn(SESSION_CREDENTIALS)).resolves.toBeNull();
    expect(usePluginVpnStore.getState().enabled).toBe(true);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(["plugin_vpn_disconnect"]);
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    await disconnectPluginVpn();
    invokeMock.mockClear();
    useNetworkStore.setState({ connectivity: "online", revision: 3 });
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each([
    "AUTH_FAILED",
    "OpenVPN authentication failed",
    "OpenVPN connection failed (CERT_VERIFY_FAIL): unsupported certificate version",
    "The OpenVPN username is required",
    "The OpenVPN static challenge response is required",
    "OpenVPN profile evaluation failed: invalid option",
    "OpenVPN profiles that require external PKI are not supported",
  ])("does not retry a stored configuration failure on a custom profile: %s", async error => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockResolvedValue({ ...STATUS, error });
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([["plugin_vpn_status"]]);
  });

  it.each([
    "OpenVPN authentication failed",
    "OpenVPN connection failed (AUTH_FAILED)",
    "OpenVPN connection failed (CERT_VERIFY_FAIL): unsupported certificate version",
    "TLS certificate verify failed",
  ])("does not stay latched by a prior VPN Gate relay auth or cert error: %s", async error => {
    usePluginVpnStore.getState().setEnabled(true);
    const vpnGateStatus: PluginVpnStatus = {
      ...STATUS,
      error,
      phase: "disabled",
      profile: { ...STATUS.profile!, isVpnGateFinder: true },
    };
    const vpnGateConnected: PluginVpnStatus = {
      ...vpnGateStatus,
      error: null,
      phase: "connected",
    };
    invokeMock
      .mockResolvedValueOnce(vpnGateStatus)
      .mockResolvedValueOnce(vpnGateConnected);
    await expect(restorePluginVpnConnection()).resolves.toEqual(vpnGateConnected);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_status"],
      ["plugin_vpn_connect", { credentials: EMPTY_CREDENTIALS }],
    ]);
  });

  it("still refuses non-relay profile configuration errors on a VPN Gate profile", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockResolvedValue({
      ...STATUS,
      error: "OpenVPN profile evaluation failed: invalid option",
      profile: { ...STATUS.profile!, isVpnGateFinder: true },
    });
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([["plugin_vpn_status"]]);
  });

  it("distinguishes per-relay VPN Gate auth/cert errors from custom profile errors", () => {
    const customProfile = STATUS.profile!;
    const vpnGateProfile = { ...STATUS.profile!, isVpnGateFinder: true };

    for (const error of [
      "AUTH_FAILED",
      "OpenVPN connection failed (AUTH_FAILED)",
      "OpenVPN authentication failed",
      "OpenVPN connection failed (CERT_VERIFY_FAIL): unsupported certificate version",
      "TLS certificate verify failed",
    ]) {
      expect(isRetryablePluginVpnError(error)).toBe(false);
      expect(isPluginVpnRelayAuthError(error)).toBe(true);
      expect(isRecoverablePluginVpnError(error, vpnGateProfile)).toBe(true);
      expect(isRecoverablePluginVpnError(error, customProfile)).toBe(false);
      expect(isRecoverablePluginVpnError(error, null)).toBe(false);
    }

    for (const error of [
      "The OpenVPN username is required",
      "OpenVPN profile evaluation failed: invalid option",
      "OpenVPN profiles that require external PKI are not supported",
    ]) {
      expect(isRetryablePluginVpnError(error)).toBe(false);
      expect(isPluginVpnRelayAuthError(error)).toBe(false);
      expect(isRecoverablePluginVpnError(error, vpnGateProfile)).toBe(false);
      expect(isRecoverablePluginVpnError(error, customProfile)).toBe(false);
    }

    expect(isPluginVpnRelayAuthError(null)).toBe(false);
    expect(isPluginVpnRelayAuthError("OpenVPN connection failed (CONNECTION_TIMEOUT)")).toBe(false);
    expect(isRecoverablePluginVpnError("OpenVPN connection failed (CONNECTION_TIMEOUT)", customProfile)).toBe(true);
  });

  it("does not start VPN Gate HTTP while offline", async () => {
    useNetworkStore.setState({ connectivity: "offline", revision: 2 });
    await expect(loadPluginVpnFinderServers(true)).rejects.toBeInstanceOf(NetworkUnavailableError);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("cancels an active VPN Gate query when the system route disappears", async () => {
    invokeMock.mockImplementation(command => command === "plugin_vpn_load_finder_servers"
      ? new Promise(() => undefined) : Promise.resolve(undefined));
    const pending = loadPluginVpnFinderServers(true);
    const checked = expect(pending).rejects.toBeInstanceOf(NetworkUnavailableError);
    useNetworkStore.setState({ connectivity: "offline", revision: 2 });
    await checked;
    expect(invokeMock).toHaveBeenCalledWith("plugin_vpn_cancel_finder_query", {
      queryId: expect.any(String),
    });
  });

  it("lets a manual connection supersede a pending recovery status check", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    let resolveStatus!: (status: PluginVpnStatus) => void;
    invokeMock
      .mockReturnValueOnce(new Promise((resolve) => { resolveStatus = resolve; }))
      .mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(CONNECTED_STATUS);
    const recovery = restorePluginVpnConnection();
    await expect(connectPluginVpn(SESSION_CREDENTIALS)).resolves.toEqual(CONNECTED_STATUS);
    resolveStatus(STATUS);
    await expect(recovery).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_status"],
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_connect", { credentials: SESSION_CREDENTIALS }],
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(true);
  });

  it.each(["connected", "failed"] as const)(
    "ignores a late %s recovery result after manual Off",
    async (result) => {
      usePluginVpnStore.getState().setEnabled(true);
      let finish!: () => void;
      let started!: () => void;
      const connecting = new Promise<void>((resolve) => { started = resolve; });
      invokeMock.mockResolvedValueOnce(STATUS).mockImplementationOnce(() => {
        started();
        return new Promise((resolve, reject) => {
          finish = () => result === "connected"
            ? resolve(CONNECTED_STATUS)
            : reject(new Error("connection cancelled"));
        });
      });
      const recovery = restorePluginVpnConnection();
      await connecting;
      await disconnectPluginVpn();
      finish();
      await expect(recovery).resolves.toBeNull();
      expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
        "plugin_vpn_status", "plugin_vpn_connect", "plugin_vpn_disconnect",
      ]);
      expect(usePluginVpnStore.getState().enabled).toBe(false);
    },
  );

  it("honors manual Off before connection preparation finishes", async () => {
    const connection = connectPluginVpn(SESSION_CREDENTIALS);
    await disconnectPluginVpn();
    await expect(connection).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: false }],
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(false);
  });

  it("forgets session credentials when the user disconnects", async () => {
    invokeMock.mockResolvedValueOnce(CONNECTED_STATUS);
    await connectPluginVpn(SESSION_CREDENTIALS);
    await disconnectPluginVpn();
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(STATUS).mockResolvedValueOnce(CONNECTED_STATUS);
    await restorePluginVpnConnection();
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_status"],
      ["plugin_vpn_connect", { credentials: EMPTY_CREDENTIALS }],
    ]);
  });

  it("stops a settled active connection before starting a new manual connection", async () => {
    invokeMock.mockResolvedValueOnce(CONNECTED_STATUS);
    await connectPluginVpn(SESSION_CREDENTIALS);
    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(STATUS).mockResolvedValueOnce(CONNECTED_STATUS);
    const replacement = { ...SESSION_CREDENTIALS, username: "other-reader" };

    await expect(connectPluginVpn(replacement)).resolves.toEqual(CONNECTED_STATUS);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_connect", { credentials: replacement }],
    ]);
  });

  it("honors Off while an existing connection is stopping for its replacement", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    let finishDisconnect!: (status: PluginVpnStatus) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finishDisconnect = resolve; }));
    const connection = connectPluginVpn(SESSION_CREDENTIALS);
    await vi.waitFor(() => expect(finishDisconnect).toBeTypeOf("function"));
    await disconnectPluginVpn();
    finishDisconnect(STATUS);

    await expect(connection).resolves.toBeNull();
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_disconnect", "plugin_vpn_disconnect",
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(false);
  });

  it("stops native VPN routing before importing another profile even without saved On intent", async () => {
    openMock.mockResolvedValue("/profiles/replacement.ovpn");
    await expect(importPluginVpnProfile()).resolves.toEqual(STATUS);
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: false }],
      ["plugin_vpn_import_profile", { path: "/profiles/replacement.ovpn" }],
    ]);
  });

  it("cancels recovery when replacing or removing a profile", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    let resolveStatus!: (status: PluginVpnStatus) => void;
    invokeMock.mockReturnValueOnce(new Promise((resolve) => { resolveStatus = resolve; }));
    const recovery = restorePluginVpnConnection();
    await applyPluginVpnFinderProfile("candidate-2");
    resolveStatus(STATUS);
    await expect(recovery).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_status"],
      ["plugin_vpn_disconnect", { preserveBlock: false }],
      ["plugin_vpn_apply_finder_profile", { candidateId: "candidate-2" }],
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(false);

    usePluginVpnStore.getState().setEnabled(true);
    await removePluginVpnProfile();
    expect(usePluginVpnStore.getState().enabled).toBe(false);
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_vpn_remove_profile");
  });

  it("does not restore without a profile or platform support", async () => {
    usePluginVpnStore.getState().setEnabled(true);
    invokeMock.mockResolvedValueOnce({ ...STATUS, profile: null });
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    invokeMock.mockResolvedValueOnce({ ...STATUS, supported: false });
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([["plugin_vpn_status"], ["plugin_vpn_status"]]);
  });

  it("configures the authenticated Android WebView proxy", async () => {
    isAndroidRuntimeMock.mockReturnValue(true);
    const configure = vi.fn((_payload: string) =>
      JSON.stringify({ ok: true }),
    );
    vi.stubGlobal("window", {
      __NoreaAndroidBridge: {
        nonce: vi.fn(() => "nonce-123"),
        session: vi.fn(() =>
          JSON.stringify({
            capabilities: ["vpn.proxy.configure"],
            sessionToken: "session-token",
          }),
        ),
      },
      __NoreaAndroidVpn: { configure },
    });

    await configureAndroidPluginVpnProxy(STATUS);

    expect(configure).toHaveBeenCalledOnce();
    expect(JSON.parse(configure.mock.calls[0][0])).toEqual({
      _bridge: {
        capability: "vpn.proxy.configure",
        nonce: "nonce-123",
        sessionToken: "session-token",
      },
      port: 43127,
      profileHash: null,
      rotateFingerprintOnVpnChange: false,
    });
  });

  it("publishes only committed route identities and the current fingerprint policy", async () => {
    isAndroidRuntimeMock.mockReturnValue(true);
    const configure = stubAndroidProxy();
    useDownloadRecoveryStore.setState({ rotateFingerprintOnVpnChange: true });
    usePluginVpnStore.getState().setEnabled(true);
    for (const phase of ["connecting", "reconnecting", "error", "disabled"] as const) {
      await configureAndroidPluginVpnProxy({ ...STATUS, phase });
      const payload = JSON.parse(configure.mock.calls.at(-1)![0]);
      expect(payload).not.toHaveProperty("profileHash");
      expect(payload.rotateFingerprintOnVpnChange).toBe(true);
    }
    await configureAndroidPluginVpnProxy(CONNECTED_STATUS);
    expect(JSON.parse(configure.mock.calls.at(-1)![0]).profileHash).toBe(STATUS.profile!.hash);
    usePluginVpnStore.getState().setEnabled(false);
    await configureAndroidPluginVpnProxy(STATUS);
    expect(JSON.parse(configure.mock.calls.at(-1)![0]).profileHash).toBeNull();
  });

  it("quiesces the browser before explicit Off changes the native route", async () => {
    const order: string[] = [];
    vi.mocked(resetPluginVpnBrowserSession).mockImplementationOnce(async () => { order.push("quiesce"); });
    invokeMock.mockImplementationOnce(async () => { order.push("disconnect"); return STATUS; });
    await disconnectPluginVpn();
    expect(order).toEqual(["quiesce", "disconnect"]);
  });

  it("does not publish a connected session if cookie and environment preparation fails", async () => {
    isAndroidRuntimeMock.mockReturnValue(true);
    const configure = stubAndroidProxy();
    configure.mockImplementation(payload => JSON.stringify(
      JSON.parse(payload).profileHash ? { ok: false, error: "Cookie transition failed" } : { ok: true },
    ));
    invokeMock.mockImplementation(async command => command === "plugin_vpn_connect" ? CONNECTED_STATUS : STATUS);
    await expect(connectPluginVpn(EMPTY_CREDENTIALS)).rejects.toThrow("Cookie transition failed");
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_vpn_disconnect", { preserveBlock: true });
    expect(usePluginVpnStore.getState().enabled).toBe(true);
  });

  it("imports Android content profiles directly through the Rust profile importer", async () => {
    stubAndroidProxy();
    isAndroidRuntimeMock.mockReturnValue(true);
    openMock.mockResolvedValue("content://profiles/client.ovpn");

    await expect(importPluginVpnProfile()).resolves.toEqual(STATUS);

    expect(invokeMock).toHaveBeenCalledWith("plugin_vpn_import_profile", {
      path: "content://profiles/client.ovpn",
    });
  });

  it("passes credentials only to the connect command", async () => {
    const credentials = {
      challengeResponse: "challenge",
      password: "password",
      privateKeyPassword: "key-password",
      username: "reader",
    };

    invokeMock.mockResolvedValueOnce(CONNECTED_STATUS);

    await expect(connectPluginVpn(credentials)).resolves.toEqual(
      CONNECTED_STATUS,
    );

    expect(invokeMock).toHaveBeenCalledWith("plugin_vpn_connect", {
      credentials,
    });
  });

  it("forwards native VPN lifecycle status events", async () => {
    const onEvent = vi.fn();
    const unlisten = vi.fn();
    listenMock.mockImplementationOnce(async (_event, handler) => {
      handler({
        event: "plugin-vpn-status",
        id: 1,
        payload: { kind: "reconnecting", status: RECONNECTING_STATUS },
      } as never);
      handler({
        event: "plugin-vpn-status",
        id: 1,
        payload: { kind: "reconnected", status: CONNECTED_STATUS },
      } as never);
      handler({
        event: "plugin-vpn-status",
        id: 1,
        payload: { kind: "error", status: ERROR_STATUS },
      } as never);
      return unlisten;
    });

    const cleanup = await startPluginVpnStatusListener(onEvent);

    expect(listenMock).toHaveBeenCalledWith(
      "plugin-vpn-status",
      expect.any(Function),
    );
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { kind: "reconnecting", status: RECONNECTING_STATUS },
      { kind: "reconnected", status: CONNECTED_STATUS },
      { kind: "error", status: ERROR_STATUS },
    ]);
    cleanup();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("shows a recovery toast only for a confirmed connected status", () => {
    expect(
      shouldShowPluginVpnReconnectedToast({
        kind: "reconnected",
        status: CONNECTED_STATUS,
      }),
    ).toBe(true);
    expect(
      shouldShowPluginVpnReconnectedToast({
        kind: "reconnected",
        status: RECONNECTING_STATUS,
      }),
    ).toBe(false);
    expect(
      shouldShowPluginVpnReconnectedToast({
        kind: "error",
        status: ERROR_STATUS,
      }),
    ).toBe(false);
  });

  it("requests the native VPN Gate catalog with an explicit refresh policy", async () => {
    const servers = [
      {
        activeSessions: 4,
        candidateId: "candidate-1",
        countryCode: "JP",
        countryName: "Japan",
        hostName: "public-vpn-1",
        ip: "203.0.113.10",
        logType: "2weeks",
        pingMs: 18,
        protocol: "tcp" as const,
        score: 125_000,
        speedBps: 12_500_000,
        totalUsers: 9_000,
        uptimeMs: 3_600_000,
      },
    ];
    invokeMock.mockResolvedValueOnce(servers);

    await expect(loadPluginVpnFinderServers(true)).resolves.toEqual(servers);

    expect(invokeMock).toHaveBeenCalledWith("plugin_vpn_load_finder_servers", {
      forceRefresh: true,
      queryId: expect.any(String),
    });
  });

  it("cancels the native VPN Gate query when the catalog query stops", async () => {
    let resolveRequest!: (servers: PluginVpnFinderServer[]) => void;
    invokeMock.mockReturnValueOnce(
      new Promise<PluginVpnFinderServer[]>((resolve) => {
        resolveRequest = resolve;
      }),
    );
    const controller = new AbortController();

    const request = loadPluginVpnFinderServers(true, controller.signal);
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    const loadArguments = invokeMock.mock.calls[0]?.[1] as {
      queryId: string;
    };
    expect(invokeMock.mock.calls[1]).toEqual([
      "plugin_vpn_cancel_finder_query",
      { queryId: loadArguments.queryId },
    ]);
    resolveRequest([]);
    await Promise.resolve();
  });

  it("does not start an already cancelled VPN Gate catalog query", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      loadPluginVpnFinderServers(true, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("applies a cached Finder profile by opaque candidate id", async () => {
    await expect(
      applyPluginVpnFinderProfile("candidate-1"),
    ).resolves.toEqual(STATUS);

    expect(invokeMock).toHaveBeenCalledWith(
      "plugin_vpn_apply_finder_profile",
      { candidateId: "candidate-1" },
    );
  });

  it("disconnects before replacing and connecting a Finder server", async () => {
    invokeMock
      .mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(CONNECTED_STATUS);
    const onConnecting = vi.fn();

    await expect(
      switchPluginVpnFinderServer("candidate-1", {
        isCurrent: () => true,
        onConnecting,
      }),
    ).resolves.toEqual(CONNECTED_STATUS);

    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_apply_finder_profile", { candidateId: "candidate-1" }],
      [
        "plugin_vpn_connect",
        {
          credentials: {
            challengeResponse: "",
            password: "",
            privateKeyPassword: "",
            username: "",
          },
        },
      ],
    ]);
    expect(onConnecting).toHaveBeenCalledOnce();
  });

  it("does not turn On or disconnect for an already superseded Finder switch", async () => {
    await expect(switchPluginVpnFinderServer("candidate-1", {
      isCurrent: () => false, onConnecting: vi.fn(),
    })).resolves.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(usePluginVpnStore.getState().enabled).toBe(false);
  });

  it("does not let automatic recovery reconnect the old profile during a Finder switch", async () => {
    let releaseProfile!: (status: PluginVpnStatus) => void;
    let profileStarted!: () => void;
    const started = new Promise<void>((resolve) => { profileStarted = resolve; });
    invokeMock.mockResolvedValueOnce(STATUS).mockImplementationOnce(() => {
      profileStarted();
      return new Promise((resolve) => { releaseProfile = resolve; });
    }).mockResolvedValueOnce(CONNECTED_STATUS);
    const switching = switchPluginVpnFinderServer("candidate-2", {
      isCurrent: () => true, onConnecting: vi.fn(),
    });
    await started;
    expect(usePluginVpnStore.getState().enabled).toBe(true);
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_disconnect", "plugin_vpn_apply_finder_profile",
    ]);
    releaseProfile(STATUS);
    await expect(switching).resolves.toEqual(CONNECTED_STATUS);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_disconnect", "plugin_vpn_apply_finder_profile", "plugin_vpn_connect",
    ]);
    invokeMock.mockResolvedValueOnce(CONNECTED_STATUS);
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_vpn_status");
  });

  it("stops a superseded Finder switch before replacing the profile", async () => {
    let current = true;
    invokeMock.mockImplementationOnce(async () => {
      current = false;
      return STATUS;
    });
    const onConnecting = vi.fn();

    await expect(
      switchPluginVpnFinderServer("candidate-1", {
        isCurrent: () => current,
        onConnecting,
      }),
    ).resolves.toBeNull();

    expect(invokeMock).toHaveBeenCalledOnce();
    expect(invokeMock).toHaveBeenCalledWith("plugin_vpn_disconnect", {
      preserveBlock: true,
    });
    expect(onConnecting).not.toHaveBeenCalled();
  });

  it("stops a superseded Finder switch before connecting", async () => {
    let current = true;
    invokeMock
      .mockResolvedValueOnce(STATUS)
      .mockImplementationOnce(async () => {
        current = false;
        return STATUS;
      });
    const onConnecting = vi.fn();

    await expect(
      switchPluginVpnFinderServer("candidate-1", {
        isCurrent: () => current,
        onConnecting,
      }),
    ).resolves.toBeNull();

    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_apply_finder_profile", { candidateId: "candidate-1" }],
    ]);
    expect(onConnecting).not.toHaveBeenCalled();
  });

  it("keeps traffic blocked when applying a Finder profile fails", async () => {
    invokeMock
      .mockResolvedValueOnce(STATUS)
      .mockRejectedValueOnce("invalid Finder profile");

    await expect(
      switchPluginVpnFinderServer("candidate-1", {
        isCurrent: () => true,
        onConnecting: vi.fn(),
      }),
    ).rejects.toBe("invalid Finder profile");

    expect(invokeMock.mock.calls).toEqual([
      ["plugin_vpn_disconnect", { preserveBlock: true }],
      ["plugin_vpn_apply_finder_profile", { candidateId: "candidate-1" }],
      ["plugin_vpn_disconnect", { preserveBlock: true }],
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(true);
    invokeMock.mockClear();
    await expect(restorePluginVpnConnection()).resolves.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
    invokeMock.mockResolvedValueOnce(STATUS).mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(CONNECTED_STATUS);
    await expect(switchPluginVpnFinderServer("candidate-2", {
      isCurrent: () => true, onConnecting: vi.fn(),
    })).resolves.toEqual(CONNECTED_STATUS);
  });

  it("rejects a native connect result that is not connected", async () => {
    invokeMock.mockResolvedValueOnce({
      ...STATUS,
      error: "The OpenVPN username is required",
      phase: "disabled",
    });

    await expect(
      connectPluginVpn({
        challengeResponse: "",
        password: "",
        privateKeyPassword: "",
        username: "",
      }),
    ).rejects.toThrow("The OpenVPN username is required");
    expect(invokeMock.mock.calls).toEqual([
      [
        "plugin_vpn_connect",
        {
          credentials: {
            challengeResponse: "",
            password: "",
            privateKeyPassword: "",
            username: "",
          },
        },
      ],
      ["plugin_vpn_disconnect", { preserveBlock: true }],
    ]);
  });

  it("uses a typed error when a failed native result has no reason", async () => {
    invokeMock.mockResolvedValueOnce(STATUS);

    await expect(
      connectPluginVpn({
        challengeResponse: "",
        password: "password",
        privateKeyPassword: "",
        username: "reader",
      }),
    ).rejects.toBeInstanceOf(PluginVpnConnectionNotEstablishedError);
  });

  it("cancels a rejected native connection while preserving its error", async () => {
    invokeMock.mockRejectedValueOnce("native connection failed");

    await expect(
      connectPluginVpn({
        challengeResponse: "",
        password: "password",
        privateKeyPassword: "",
        username: "reader",
      }),
    ).rejects.toBe("native connection failed");

    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_connect",
      "plugin_vpn_disconnect",
    ]);
    expect(usePluginVpnStore.getState().enabled).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_vpn_disconnect", { preserveBlock: true });
    await disconnectPluginVpn();
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_vpn_disconnect", { preserveBlock: false });
    expect(usePluginVpnStore.getState().enabled).toBe(false);
  });

  it("does not start a superseded connection after proxy preparation", async () => {
    await expect(
      connectPluginVpn(
        {
          challengeResponse: "",
          password: "password",
          privateKeyPassword: "",
          username: "reader",
        },
        () => false,
      ),
    ).resolves.toBeNull();

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("requires username and password before starting a credentialed profile", () => {
    const credentials: PluginVpnCredentials = {
      challengeResponse: "",
      password: "",
      privateKeyPassword: "",
      username: "",
    };

    expect(canStartPluginVpnConnection(STATUS, credentials)).toBe(false);
    expect(
      canStartPluginVpnConnection(STATUS, {
        ...credentials,
        password: "password",
        username: "   ",
      }),
    ).toBe(false);
    expect(
      canStartPluginVpnConnection(STATUS, {
        ...credentials,
        password: "password",
        username: "reader",
      }),
    ).toBe(true);
  });

  it("allows a restored Finder profile without stored credentials", () => {
    const credentials: PluginVpnCredentials = {
      challengeResponse: "",
      password: "",
      privateKeyPassword: "",
      username: "",
    };
    const restoredFinder = {
      ...STATUS,
      profile: {
        ...STATUS.profile!,
        isVpnGateFinder: true,
      },
    };

    expect(canStartPluginVpnConnection(restoredFinder, credentials)).toBe(true);
  });

  it("allows credential-free profiles only while they are ready to connect", () => {
    const credentials: PluginVpnCredentials = {
      challengeResponse: "",
      password: "",
      privateKeyPassword: "",
      username: "",
    };
    const credentialFree = {
      ...STATUS,
      profile: {
        ...STATUS.profile!,
        requiresUsernamePassword: false,
      },
    };

    expect(canStartPluginVpnConnection(credentialFree, credentials)).toBe(true);
    expect(
      canStartPluginVpnConnection(
        { ...credentialFree, phase: "connecting" },
        credentials,
      ),
    ).toBe(false);
    expect(
      canStartPluginVpnConnection(
        { ...credentialFree, profile: null },
        credentials,
      ),
    ).toBe(false);
  });

  it("fails closed until the Android proxy is configured and retries failures", async () => {
    vi.resetModules();
    const { ensureAndroidPluginVpnProxy: ensureFreshProxy, connectPluginVpn: connectFreshVpn } = await import("./index");
    isAndroidRuntimeMock.mockReturnValue(true);
    const configure = vi
      .fn()
      .mockReturnValueOnce(
        JSON.stringify({ error: "proxy setup failed", ok: false }),
      )
      .mockReturnValue(JSON.stringify({ ok: true }));
    vi.stubGlobal("window", {
      __NoreaAndroidBridge: {
        nonce: vi.fn(() => "nonce-123"),
        session: vi.fn(() =>
          JSON.stringify({
            capabilities: ["vpn.proxy.configure"],
            sessionToken: "session-token",
          }),
        ),
      },
      __NoreaAndroidVpn: { configure },
    });

    await expect(ensureFreshProxy()).rejects.toThrow(
      "proxy setup failed",
    );
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_status",
    ]);

    const credentials: PluginVpnCredentials = {
      challengeResponse: "",
      password: "password",
      privateKeyPassword: "",
      username: "reader",
    };
    invokeMock
      .mockResolvedValueOnce(STATUS)
      .mockResolvedValueOnce(CONNECTED_STATUS);
    await expect(connectFreshVpn(credentials)).resolves.toEqual(
      CONNECTED_STATUS,
    );

    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "plugin_vpn_status",
      "plugin_vpn_status",
      "plugin_vpn_connect",
    ]);
    expect(invokeMock.mock.invocationCallOrder[1]).toBeLessThan(
      configure.mock.invocationCallOrder[1],
    );
    expect(configure.mock.invocationCallOrder[1]).toBeLessThan(
      invokeMock.mock.invocationCallOrder[2],
    );
  });

  it("notifies browsing route listeners on VPN profile switches and explicit disconnect, but not same-profile restore", async () => {
    resetPluginVpnRouteTrackingForTests();
    const events: Array<{ previous: string | null; current: string }> = [];
    const unsubscribe = subscribePluginVpnRouteChanges((route) => {
      events.push(route);
    });
    const profileAHash = STATUS.profile!.hash;
    const profileBHash = "b".repeat(64);
    try {
      invokeMock.mockResolvedValueOnce(CONNECTED_STATUS);
      await connectPluginVpn(EMPTY_CREDENTIALS);
      expect(events).toEqual([{ previous: null, current: `vpn:${profileAHash}` }]);

      // Same-profile restore does not fire a route change.
      invokeMock
        .mockResolvedValueOnce({ ...STATUS, phase: "disabled" })
        .mockResolvedValueOnce(CONNECTED_STATUS);
      await restorePluginVpnConnection();
      expect(events).toHaveLength(1);

      // Switching to a different profile fires a route change.
      invokeMock
        .mockResolvedValueOnce({ ...STATUS, phase: "disabled" })
        .mockResolvedValueOnce({
          ...CONNECTED_STATUS,
          profile: { ...STATUS.profile!, hash: profileBHash },
        });
      await connectPluginVpn(EMPTY_CREDENTIALS);
      expect(events).toEqual([
        { previous: null, current: `vpn:${profileAHash}` },
        { previous: `vpn:${profileAHash}`, current: `vpn:${profileBHash}` },
      ]);

      // Explicit disconnect returns to direct route and fires a route change.
      invokeMock.mockResolvedValueOnce({ ...STATUS, phase: "disabled" });
      await disconnectPluginVpn(false);
      expect(events).toEqual([
        { previous: null, current: `vpn:${profileAHash}` },
        { previous: `vpn:${profileAHash}`, current: `vpn:${profileBHash}` },
        { previous: `vpn:${profileBHash}`, current: "direct" },
      ]);
    } finally {
      unsubscribe();
      resetPluginVpnRouteTrackingForTests();
    }
  });

  it("classifies VPN Gate list errors into network or server-list advice", () => {
    for (const detail of [
      "could not load the VPN Gate server list: VPN Gate server list request timed out.",
      "could not load the VPN Gate server list: timeout",
      "could not load the VPN Gate server list: Unable to resolve host \"www.vpngate.net\": No address associated with hostname",
      "VPN Gate server query timed out",
      "Internet connection changed; retry the server list",
      null,
    ]) {
      expect(pluginVpnFinderLoadFailure(detail)).toBe("unreachable");
    }
    for (const detail of [
      "could not load the VPN Gate server list: VPN Gate server list returned HTTP 503.",
      "VPN Gate server list marker is invalid",
      "VPN Gate server list must be UTF-8 text",
      "VPN Gate server list exceeds the 8388608-byte limit",
      "VPN Gate server list contains no usable OpenVPN profiles",
    ]) {
      expect(pluginVpnFinderLoadFailure(detail)).toBe("invalidList");
    }
  });
});
