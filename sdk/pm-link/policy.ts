import { normalizeRelayCertPin, normalizeRelayUrl } from "../../src/p2p/crypto.ts"
import type { Network } from "./contracts.ts"

export const OFFICIAL = "https://voxloom.cloud.run"
export const OFFICIAL_READINESS_PATH = "/relay/v1/readiness"
export const OFFICIAL_READINESS = Object.freeze({ ready: true, protocol: "voxloom.pm-relay.v1", admission: "signed-members.v1" })
export const OFFICIAL_PROBE_INTERVAL_MS = 5 * 60_000
export type ReadinessFetch = (url: string, init: RequestInit) => Promise<Response>

/** A fixed, anonymous capability check, not a source of connection addresses. */
export async function officialReady(fetcher: ReadinessFetch = (url, init) => fetch(url, init), signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetcher(OFFICIAL + OFFICIAL_READINESS_PATH, { method: "GET", redirect: "error", credentials: "omit", headers: { "cache-control": "no-store" }, ...(signal ? {signal} : {}) })
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) {
      await response.body?.cancel()
      return false
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4096) { await reader.cancel(); return false }
      chunks.push(value)
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const record = value as Record<string, unknown>
    return Object.keys(record).length === 3 && record.ready === true && record.protocol === OFFICIAL_READINESS.protocol && record.admission === OFFICIAL_READINESS.admission
  } catch { return false }
}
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
