import { invokeDbQuery } from "../ipc";
import type { VpnGateServerVerdictRow } from "../schema";
import {
  captureSavedPluginVpnProfile,
  revokeSavedPluginVpnProfile,
  type SavedVpnProfileCaptureSource,
  type VpnGateServerVerdictMutation,
} from "../../lib/plugin-vpn/profiles";

export type VpnGateServerVerdictValue = VpnGateServerVerdictRow["verdict"];

/** Persisted VPN server verdict with Unix-seconds `updatedAt` over Rust IPC. */
export type VpnGateServerVerdict = Omit<
  VpnGateServerVerdictRow,
  "updatedAt"
> & {
  updatedAt: number;
};

export async function listVpnGateServerVerdicts(): Promise<
  VpnGateServerVerdict[]
> {
  return invokeDbQuery<VpnGateServerVerdict[]>("db_vpn_list_verdicts");
}

export async function setVpnGateServerVerdict(
  ip: string,
  verdict: VpnGateServerVerdictValue | null,
  source?: SavedVpnProfileCaptureSource,
): Promise<VpnGateServerVerdictMutation> {
  if (verdict === "works") {
    if (!source) {
      throw new Error("Approving a VPN Gate server requires its exact profile");
    }
    return captureSavedPluginVpnProfile(ip, source);
  }
  return revokeSavedPluginVpnProfile(ip, verdict);
}
