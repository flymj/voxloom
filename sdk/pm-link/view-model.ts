/** Headless presentation & classification helpers shared across desktop hosts. Zero UI/framework dependencies. */
import type { Contact, Snapshot, Task } from "./contracts"

export type TaskStage =
  | "queued"
  | "submitted"
  | "working"
  | "waiting_owner"
  | "waiting_requester"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled"

export type StageTone = "neutral" | "active" | "attention" | "success" | "danger"

export interface TaskStageView {
  stage: TaskStage
  label: string
  detail?: string
  tone: StageTone
}

export interface NetworkStatusView {
  label: string
  detail: string
  tone: "online" | "connecting" | "offline" | "warning"
}

export type SharePayloadKind =
  | "pm_invite"
  | "a2a_connection"
  | "contact_card"
  | "team_code"
  | "url"
  | "unknown"

export function shortFingerprint(value: string): string {
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value
}

export function taskTitle(task: Task): string {
  const first = task.messages[0]?.text?.trim()
  return first ? first : "Untitled request"
}

export function describeTaskStage(task: Task): TaskStageView {
  if (task.delivery === "cancelling") {
    return { stage: "cancelled", label: "Cancelling", detail: "Waiting for confirmation", tone: "neutral" }
  }
  if (task.delivery === "pending") {
    return { stage: "queued", label: "Queued locally", detail: "Will send when connected", tone: "neutral" }
  }
  if (task.execution && task.state === "working") {
    switch (task.execution.state) {
      case "queued":
        return { stage: "working", label: "Starting PM", tone: "active" }
      case "working":
        return { stage: "working", label: "PM working", tone: "active" }
      case "approval":
        return {
          stage: "waiting_owner",
          label: task.direction === "in" ? "Tool approval needed" : "Waiting on owner’s Mac",
          detail: task.direction === "in" ? "Open the task session to review" : "Owner is reviewing a local tool action",
          tone: "attention",
        }
      case "question":
        return {
          stage: "waiting_owner",
          label: task.direction === "in" ? "PM needs an answer" : "Waiting on owner’s Mac",
          detail: task.direction === "in" ? "Open the task session to reply" : "Owner needs to answer a question",
          tone: "attention",
        }
      case "completed":
        return { stage: "completed", label: "Completed", tone: "success" }
      case "failed":
        return { stage: "failed", label: "Failed", tone: "danger" }
      case "cancelled":
        return { stage: "cancelled", label: "Cancelled", tone: "neutral" }
    }
  }
  switch (task.state) {
    case "queued":
      return { stage: "queued", label: "Queued locally", tone: "neutral" }
    case "submitted":
      return {
        stage: "submitted",
        label: task.direction === "in" ? "Needs your decision" : "Submitted",
        tone: task.direction === "in" ? "attention" : "neutral",
      }
    case "working":
      return { stage: "working", label: "In progress", tone: "active" }
    case "input":
      return {
        stage: "waiting_requester",
        label: task.direction === "out" ? "Reply needed" : "Waiting for reply",
        tone: task.direction === "out" ? "attention" : "neutral",
      }
    case "completed":
      return { stage: "completed", label: task.direction === "in" ? "Result sent" : "Completed", tone: "success" }
    case "failed":
      return { stage: "failed", label: "Failed", tone: "danger" }
    case "rejected":
      return { stage: "rejected", label: "Declined", tone: "neutral" }
    case "cancelled":
      return { stage: "cancelled", label: "Cancelled", tone: "neutral" }
  }
}

export function pendingAttention(snapshot: Snapshot | null, route: string | null): {
  contacts: Contact[]
  tasks: Task[]
  total: number
} {
  if (!snapshot) return { contacts: [], tasks: [], total: 0 }
  const bound = !!route && snapshot.binding?.route === route
  const contacts = bound
    ? snapshot.contacts.filter((c) => c.direction === "in" && c.state === "pending")
    : []
  const tasks = bound
    ? snapshot.tasks.filter(
        (t) =>
          t.direction === "in" &&
          (t.state === "submitted" ||
            (t.state === "working" && ["approval", "question"].includes(t.execution?.state ?? ""))),
      )
    : []
  return { contacts, tasks, total: contacts.length + tasks.length }
}

export function describeNetwork(
  network: Snapshot["network"] | undefined,
  connection: Snapshot["connection"] | undefined,
): NetworkStatusView {
  if (!network || !connection) {
    return { label: "Loading", detail: "Checking connection…", tone: "connecting" }
  }
  const routeName =
    network.mode === "off"
      ? "Off"
      : network.mode === "auto"
        ? network.selected === "work104"
          ? "Work network (104)"
          : network.selected === "official"
            ? "Official relay"
            : "Auto"
        : network.preset === "work104"
          ? "Work network (104)"
          : network.mode === "official"
            ? "Official relay"
            : "Custom relay"

  if (connection === "off" || network.mode === "off") {
    return { label: "Network off", detail: "Sharing and sync are paused", tone: "offline" }
  }
  if (connection === "online") {
    return { label: `Connected · ${routeName}`, detail: "Encrypted tunnel active", tone: "online" }
  }
  if (connection === "connecting") {
    return { label: `Connecting · ${routeName}`, detail: "Establishing encrypted tunnel…", tone: "connecting" }
  }
  return {
    label: network.mode === "auto" ? "Standby · Auto" : `Unavailable · ${routeName}`,
    detail: "Queued messages stay on this device until a network is available",
    tone: "warning",
  }
}

/** Pure format classifier used before handing off to protocol-specific main-process parsers. */
export function classifySharePayload(raw: string): SharePayloadKind {
  const trimmed = raw.trim()
  if (!trimmed) return "unknown"
  if (/^fly\.pm\.v1\.[A-Za-z0-9_-]+$/.test(trimmed)) return "pm_invite"
  if (/^vxc1_[A-Za-z0-9_-]+$/.test(trimmed)) return "contact_card"
  if (/^vxt1_[A-Za-z0-9_-]+$/.test(trimmed)) return "team_code"
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (parsed && typeof parsed === "object" && (parsed.format === "flybots.a2a.v1" || typeof parsed.agentUrl === "string")) {
        return "a2a_connection"
      }
    } catch {
      return "unknown"
    }
  }
  if (/^https?:\/\/\S+$/i.test(trimmed)) return "url"
  return "unknown"
}
