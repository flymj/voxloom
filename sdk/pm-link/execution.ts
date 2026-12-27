import { randomUUID } from "node:crypto"
import type { ExecutionJob, ExecutionResult, WireCommand } from "./contracts.ts"
import { check, id, type Ledger, stringValue, terminal } from "./ledger.ts"

export function authorize(db: Ledger, grant: Extract<WireCommand, { op: "authorize" }>) {
  check(db.role === "aerie", "not_authorized")
  const binding = db.bound(grant.route)
  const link = db.get("links", id(grant.contactId))
  check(link && link.direction === "in" && link.agentId === binding.agentId &&
    link.fingerprint === grant.fingerprint && !link.ceiling &&
    (link.state === "active" || link.state === "pending" && link.expires > Date.now()), "not_authorized")
  check(grant.ceiling === "request_approval" || grant.ceiling === "full_access", "invalid_policy")
  link.ceiling = grant.ceiling
  link.grantVersion = (link.grantVersion ?? 0) + 1
  link.state = "active"
  db.put("links", link, link.id)
  db.log("delegate_" + grant.ceiling, link.id, 0, grant.route)
}

export function stop(db: Ledger, cmd: Extract<WireCommand, { op: "stop" }>) {
  db.bound(cmd.route)
  const work = db.get("tasks", id(cmd.taskId))
  check(work?.execution && work.direction === "in" && work.route === cmd.route && !terminal(work.state) &&
    work.revision === cmd.revision, "stale_decision")
  work.revision++
  work.state = "cancelled"
  db.save(work, "owner_stop")
}

// A revoked item stays queued until its scoped cancellation has been reconciled.
export function jobFor(db: Ledger, taskId: string): ExecutionJob | undefined {
  if (db.role !== "aerie") return
  const entry = db.get("executions", taskId)
  const task = entry && db.get("tasks", taskId)
  const msg = task?.messages[0]
  const link = task && db.get("links", task.contactId)
  if (!entry || !task?.execution || !task.route || !link || link.direction !== "in" ||
      task.direction !== "in" || msg?.author !== "requester" || entry.taskId !== task.id) return
  const binding = db.get("binding")
  const cancel = terminal(task.state) || link.state !== "active" || link.ceiling !== entry.ceiling ||
    binding?.route !== task.route || binding.agentId !== link.agentId
  return { route: task.route, taskId, messageId: msg.messageId, contextId: task.contextId,
    contactId: link.id, fingerprint: link.fingerprint, text: msg.text, ceiling: entry.ceiling, cancel,
    grantVersion: link.grantVersion ?? 1 }
}

export function jobs(db: Ledger): ExecutionJob[] {
  return db.all("executions").reverse().flatMap(row => jobFor(db, row.taskId) ?? [])
}

const progress = {
  working: "The PM is working on your request.",
  approval: "Waiting for tool approval on the owner’s Mac.",
  question: "Waiting for an answer on the owner’s Mac.",
  failed: "The PM could not complete this task. The owner can review it in Aerie.",
  cancelled: "The PM stopped this task.",
}

function publicAnswer(text: unknown): string {
  if (typeof text !== "string") return ""
  return text.replace(/\0/g, "").trim()
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, "[private key removed]")
    .replace(/\b(Bearer\s+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*["']?)[^\s"']+/gi, "$1[redacted]")
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_[\w]{20,}|fly\.pm\.v1\.[\w-]+)/g, "[redacted]")
}

export function settle(db: Ledger, taskId: string, result: ExecutionResult) {
  db.atomic(() => {
    const job = jobFor(db, taskId)
    if (!job) return
    const task = db.get("tasks", taskId)!
    // A completion racing with cancellation must never publish its answer.
    if (job.cancel && result.state !== "cancelled") return
    const previous = task.execution!
    let state = result.state
    check(["working","approval","question","completed","failed","cancelled"].includes(state))
    const answer = state === "completed" ? publicAnswer(result.text) : ""
    if (state === "completed" && !answer) state = "failed"
    const sessionId = result.sessionId ?? previous.sessionId
    const runId = result.runId ?? previous.runId
    if (sessionId) check(!previous.sessionId || previous.sessionId === sessionId, "session_mismatch")
    if (previous.state === state && previous.runId === runId && previous.sessionId === sessionId) return
    task.execution = { state, ...(sessionId ? {sessionId} : {}), ...(runId ? {runId} : {}) }
    task.state = state === "completed" || state === "failed" || state === "cancelled" ? state : "working"
    if (terminal(task.state)) db.drop("executions",task.id)
    if (!job.cancel && state !== previous.state) {
      const append = (text: string) => task.messages.push({ messageId: randomUUID(), author: "owner", text: stringValue(text) })
      if (state === "completed") {
        // Keep v1 text parts <=4096 UTF-16 units, including on iPhone.
        let remaining = answer
        while (remaining && task.messages.length < 127) {
          const cut = /[\uD800-\uDBFF]/.test(remaining[4095] ?? "") ? 4095 : 4096
          const part = remaining.slice(0,cut)
          if (part.trim()) append(part)
          remaining = remaining.slice(cut)
        }
        if (remaining.trim()) append("The answer is too long for this conversation. Ask the PM for a shorter version.")
      } else if (terminal(task.state) || task.messages.length < 96) append(progress[state])
    }
    task.revision++
    db.save(task, "pm_" + state)
  })
}
