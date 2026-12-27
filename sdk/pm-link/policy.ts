import { normalizeRelayCertPin, normalizeRelayUrl } from "../../src/p2p/crypto.ts"
import type { Network } from "./contracts.ts"

export const OFFICIAL = "https://voxloom.cloud.run"
// Release switch, deliberately not a renderer or environment override.
export const OFFICIAL_RELEASED: boolean = false
export interface LegacyNetwork { enabled: boolean; url?: string; certPin?: string }

export function validateNetwork(value: Network): Network {
  if (value.mode === "off" || value.mode === "official") return { mode: value.mode }
  if (value.mode !== "custom" || typeof value.url !== "string") throw new Error("invalid_network")
  const url = normalizeRelayUrl(value.url)
  if (!url || new URL(url).hostname.replace(/\.$/, "") === new URL(OFFICIAL).hostname) throw new Error("invalid_custom_relay")
  const certPin = normalizeRelayCertPin(value.certPin)
  if (value.certPin !== undefined && (!certPin || !url.startsWith("https://"))) throw new Error("invalid_pin")
  return { mode: "custom", url, ...(certPin ? { certPin } : {}) }
}

// Called only on the first use of this dedicated endpoint. Do not write old settings.
export function initialNetwork(old?: LegacyNetwork): Network {
  if (old === undefined) return { mode: "official" }
  if (old.enabled !== true || !old.url) return { mode: "off" }
  try {
    if (normalizeRelayUrl(old.url) === OFFICIAL && old.certPin === undefined) return { mode: "official" }
    return validateNetwork({ ...old, mode: "custom", url: old.url })
  } catch { return { mode: "off" } }
}
