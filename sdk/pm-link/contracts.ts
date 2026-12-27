/** Wire types are private to the helper and main process. Renderers only use Command and Snapshot. */
export type Role = "aerie" | "flybots"
export type Network = { mode: "off" | "official" } | { mode: "custom"; url: string; certPin?: string }
export type Decision = "accept" | "decline" | "progress" | "question" | "complete" | "fail"
export type WireCommand =
  | { op: "status" | "sync" }
  | { op: "configure"; network: Network }
  | { op: "export"; route: string; name: string }
  | { op: "disable" }
  | { op: "import"; invite: string }
  | { op: "grant" | "revoke"; contactId: string; route: string }
  | { op: "send"; contactId: string; messageId: string; text: string; taskId?: string }
  | { op: "decide"; taskId: string; route: string; revision: number; action: Decision; text?: string }
  | { op: "cancel"; taskId: string }

export interface Contact {
  id: string
  name: string
  fingerprint: string
  direction: "in" | "out"
  state: "pending" | "active" | "revoked"
}
export interface Task {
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
  connection: "off" | "unreleased" | "connecting" | "online"
  binding: { route: string; name: string; agentId: string } | null
  invite?: string
  contacts: Contact[]
  tasks: Task[]
  warning?: string
}

export type Command = Exclude<WireCommand, {op: "import"}> | { op: "import" } | { op: "copyIdentity" }
export type Snapshot = Omit<WireSnapshot, "engineId" | "publicKey" | "network" | "invite"> & {
  network: { mode: Network["mode"] }
}
