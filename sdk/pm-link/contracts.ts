/** Wire types are private to the helper and main process. Renderers only use Command and Snapshot. */
export type Role = "aerie" | "flybots"
export type Network = { mode: "off" | "official" | "auto" } | { mode: "custom"; url: string; certPin?: string }
/** Public built-in destination. It remains a pinned custom relay on the wire. */
export const WORK_NETWORK = Object.freeze({ mode: "custom" as const, url: "https://30.21.200.104:27443", certPin: "acd5aab0bcaee246a070a08380a4eb69e1f1f5f69eaa6fb4d3b057d75d881e8a" })
export type AutoChoice = "work104" | "official"
export function networkView(network: Network, selected?: AutoChoice): { mode: Network["mode"]; preset?: "work104"; selected?: AutoChoice } {
  if (network.mode === "auto") return {mode:"auto", ...(selected ? {selected} : {})}
  return network.mode === "custom" && network.url === WORK_NETWORK.url && network.certPin === WORK_NETWORK.certPin
    ? { mode: "custom", preset: "work104" } : { mode: network.mode }
}
export type Decision = "accept" | "decline" | "progress" | "question" | "complete" | "fail"
export type Ceiling = "request_approval" | "full_access"
export interface ExecutionJob {
  route: string
  taskId: string
  messageId: string
  contextId: string
  contactId: string
  fingerprint: string
  text: string
  ceiling: Ceiling
  cancel: boolean
  grantVersion?: number
}
export interface ExecutionResult {
  state: "working" | "approval" | "question" | "completed" | "failed" | "cancelled"
  sessionId?: string
  runId?: string
  text?: string
}
export type Execution = Omit<ExecutionResult,"text"|"state"> & { state: ExecutionResult["state"] | "queued" }
export type WireCommand =
  | { op: "authorize"; contactId: string; route: string; fingerprint: string; ceiling: Ceiling }
  | { op: "stop"; taskId: string; route: string; revision: number }
  | { op: "status" | "sync" }
  | { op: "configure"; network: Network }
  | { op: "export"; route: string; name: string }
  | { op: "disable" }
  | { op: "import"; invite: string }
  | { op: "grant" | "revoke"; contactId: string; route: string }
  | { op: "remove"; contactId: string }
  | { op: "send"; contactId: string; messageId: string; text: string; taskId?: string }
  | { op: "decide"; taskId: string; route: string; revision: number; action: Decision; text?: string }
  | { op: "cancel"; taskId: string }

export interface Contact {
  delegated?: boolean
  ceiling?: Ceiling
  id: string
  name: string
  fingerprint: string
  direction: "in" | "out"
  state: "pending" | "active" | "revoked"
}
export interface Task {
  /** Local only. No runtime handles or execution control cross the relay. */
  execution?: Execution
  id: string
  contextId: string
  contactId: string
  direction: "in" | "out"
  state: "queued" | "submitted" | "working" | "input" | "completed" | "failed" | "rejected" | "cancelled"
  revision: number
  delivery?: "pending" | "cancelling"
  messages: { messageId: string; author: "requester" | "owner"; text: string }[]
}
export interface WireSnapshot {
  role: Role
  engineId: string
  publicKey: string
  fingerprint: string
  network: Network
  selectedNetwork?: AutoChoice
  connection: "off" | "unreleased" | "connecting" | "online"
  binding: { route: string; name: string; agentId: string } | null
  invitationExpiresAt?: number
  invite?: string
  contacts: Contact[]
  tasks: Task[]
  warning?: string
}

export type Command = Exclude<WireCommand, {op: "import" | "authorize"}> | { op: "delegate"; contactId: string; route: string } | { op: "import" } | { op: "copyIdentity" }
export type Snapshot = Omit<WireSnapshot, "engineId" | "publicKey" | "network" | "invite"> & {
  network: ReturnType<typeof networkView>
}
