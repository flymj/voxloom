import { randomUUID } from "node:crypto"
import { canonicalJson, fingerprintOf, isEngineId, isPublicKey, sha256Hex, verifySignature } from "../../src/groups/identity.ts"
import type { TunnelPeer } from "../../src/p2p/relay-client.ts"
import { Ledger, check, id, stringValue, terminal, type Link, type Work, type Submission } from "./ledger.ts"
import type { Task } from "./contracts.ts"

const tag = "fly.pm.v1"
export const base = "/api/pm-link/v1/"
export function invitation(db: Ledger, name: string) {
  const { id: engineId, publicKey } = db.identity
  const card = { tag, engineId, publicKey, agentId: db.agentId, id: randomUUID(), expires: Date.now() + 600000, name: stringValue(name, 80) }
  const proof = db.identity.sign(canonicalJson(card))
  db.put("invitation", { id: card.id, expires: card.expires, proofHash: sha256Hex(proof) })
  return tag + "." + Buffer.from(JSON.stringify({ ...card, proof })).toString("base64url")
}
export function importInvite(db: Ledger, invite: string) {
  check(stringValue(invite, 2048).startsWith(tag + "."), "invalid_invite")
  const { proof, ...card } = JSON.parse(Buffer.from(invite.slice(tag.length + 1), "base64url").toString())
  check(card.tag === tag && isEngineId(card.engineId) && card.engineId !== db.identity.id &&
    isPublicKey(card.publicKey) && verifySignature(card.publicKey, canonicalJson(card), proof), "invalid_invite")
  check(Number.isSafeInteger(card.expires) && card.expires > Date.now(), "invite_expired")
  const link: Link = { id: id(card.id), engineId: card.engineId, publicKey: card.publicKey,
    agentId: id(card.agentId), expires: card.expires, proof, name: stringValue(card.name, 80),
    fingerprint: fingerprintOf(card.publicKey), direction: "out", state: "pending" }
  const previous = db.get("links", link.id)
  if (previous) {
    check(previous.direction === "out" && previous.engineId === link.engineId && previous.publicKey === link.publicKey &&
      previous.agentId === link.agentId && previous.state !== "revoked", "invalid_invite")
    return
  }
  db.put("links", link, link.id)
  db.log("import", link.id)
}

const states = {
  submitted: "TASK_STATE_SUBMITTED", working: "TASK_STATE_WORKING", input: "TASK_STATE_INPUT_REQUIRED",
  completed: "TASK_STATE_COMPLETED", failed: "TASK_STATE_FAILED", rejected: "TASK_STATE_REJECTED", cancelled: "TASK_STATE_CANCELED",
} as const
const message = (m: Task["messages"][number], t: Work) => ({
  messageId: m.messageId, taskId: t.id, contextId: t.contextId,
  role: m.author === "owner" ? "ROLE_AGENT" : "ROLE_USER", parts: [{ text: m.text }],
})
// Only text for this conversation is public. Never spread a local Work or its execution handles.
export function project(t: Work) {
  check(t.state !== "queued")
  const history = t.messages.map(m => message(m,t))
  const last = history.at(-1)
  return { id: t.id, contextId: t.contextId, history,
    status: { state: states[t.state], ...(last?.role === "ROLE_AGENT" ? { message: last } : {}) },
    metadata: { "fly.pm.revision": t.revision, "fly.pm.ownerApproval": t.state === "submitted" || t.execution?.state === "approval" && t.state === "working" ? "pending" : t.state === "rejected" ? "denied" : "resolved" } }
}

type Data = Record<string, unknown>
function obj(value: unknown): Data {
  check(value && typeof value === "object" && !Array.isArray(value))
  return value as Data
}
function body(parts: unknown) {
  check(Array.isArray(parts) && parts.length === 1 && Object.keys(obj(parts[0])).join() === "text")
  return stringValue(parts[0].text)
}
export function readTask(input: unknown, work: Work) {
  const task = obj(input)
  const state = (Object.keys(states) as (keyof typeof states)[]).find(k => states[k] === obj(task.status).state)
  const revision = obj(task.metadata)["fly.pm.revision"]
  check(state && typeof revision === "number" && Number.isSafeInteger(revision) && revision >= Math.max(1,work.revision) &&
    task.contextId === work.contextId && Array.isArray(task.history) && task.history.length > 0 && task.history.length <= 128)
  const taskId = id(task.id)
  check(work.state === "queued" || taskId === work.id, "task_mismatch")
  const messages: Task["messages"] = task.history.map((raw: unknown) => {
    const m = obj(raw)
    check(m.taskId === taskId && m.contextId === task.contextId && (m.role === "ROLE_AGENT" || m.role === "ROLE_USER"))
    return { messageId: id(m.messageId), author: m.role === "ROLE_AGENT" ? "owner" : "requester", text: body(m.parts) }
  })
  check(new Set(messages.map(m => m.messageId)).size === messages.length)
  const expected = work.cancel && work.pending?.taskId && !messages.some(m => m.messageId === work.pending!.messageId)
    ? work.messages.slice(0,-1) : work.messages
  check(canonicalJson(messages.slice(0,expected.length)) === canonicalJson(expected), "history_mismatch")
  check(messages.slice(expected.length).every(m => m.author === "owner"), "unexpected_sender")
  const result: Work = { id: taskId, direction: "out", contactId: work.contactId, contextId: work.contextId, state, revision, messages }
  if (work.cancel && !terminal(state)) result.cancel = true
  return result
}

function receive(db: Ledger, link: Link, raw: unknown, route: string) {
  const m = obj(raw)
  check(m.role === "ROLE_USER" && Object.keys(m).every(k => ["role","parts","messageId","contextId","taskId"].includes(k)))
  const msg: Submission = { messageId: id(m.messageId), contextId: id(m.contextId), text: body(m.parts),
    ...(m.taskId !== undefined ? { taskId: id(m.taskId) } : {}) }
  const prior = db.receipt(link,msg)
  if (prior) return prior
  check(!db.get("cancelled", link.id + "/" + msg.messageId), "message_conflict")
  let work: Work
  if (msg.taskId) {
    const t = db.get("tasks", msg.taskId)
    check(t && t.direction === "in" && t.contactId === link.id && t.route === route &&
      t.contextId === msg.contextId && t.state === "input", "invalid_reply")
    work = t
    work.state = "working"
    work.revision++
  } else {
    check(db.all("tasks").filter(t => t.contactId === link.id && !terminal(t.state)).length < 16, "capacity")
    work = { id: randomUUID(), contactId: link.id, direction: "in", contextId: msg.contextId,
      state: "submitted", revision: 1, route, messages: [] }
  }
  check(work.messages.length < 127 && !work.messages.some(m => m.messageId === msg.messageId))
  work.messages.push({ messageId: msg.messageId, text: msg.text, author: "requester" })
  // Freeze the grant at admission. Upgrading a contact never runs its old inbox.
  if (!msg.taskId && db.role === "aerie" && link.ceiling) {
    work.execution = { state: "queued" }
    work.state = "working"
    db.put("executions",{ taskId: work.id, ceiling: link.ceiling },work.id)
  }
  db.record(link,msg,work)
  db.save(work, msg.taskId ? "reply" : "received")
  return work
}

function dispatch(db: Ledger, peer: TunnelPeer, path: string, request: Data) {
  const binding = db.get("binding")
  check(binding && path === base + binding.agentId, "denied")
  const contactId = id(request.contactId)
  let link = db.get("links", contactId)
  if (!link && request.op === "pair") {
    const invitation = db.get("invitation")
    check(invitation && invitation.id === contactId && invitation.expires > Date.now() &&
      invitation.proofHash === sha256Hex(stringValue(request.proof, 128)), "denied")
    const fingerprint = fingerprintOf(peer.publicKey)
    link = { ...peer, id: contactId, direction: "in", name: "Device " + fingerprint, fingerprint,
      state: "pending", agentId: binding.agentId, expires: invitation.expires }
    db.drop("invitation")
    db.put("links", link, link.id)
    db.log("pair_requested", link.id, 0, binding.route)
  }
  check(link && link.direction === "in" && link.engineId === peer.engineId && link.publicKey === peer.publicKey &&
    binding.agentId === link.agentId && link.state !== "revoked", "denied")
  check(link.state !== "pending" || link.expires > Date.now(), "denied")
  if (request.op === "pair") return { state: link.state, agentId: link.agentId,
    ...(link.state === "active" ? { agent: { name: binding.name, version: "1", protocolVersion: "1.0",
      supportedMethods: ["SendMessage","GetTask","CancelTask"], approvalMode: link.ceiling ? "delegated-pm" : "local-owner" } } : {}) }
  check(link.state === "active" && request.op === "rpc", "denied")
  const rpc = obj(request.rpc)
  check(rpc.jsonrpc === "2.0" && typeof rpc.id === "string")
  const params = obj(rpc.params)
  let work: Work
  if (rpc.method === "SendMessage") work = receive(db,link,params.message,binding.route)
  else {
    check(rpc.method === "GetTask" || rpc.method === "CancelTask" || rpc.method === "CancelSubmission")
    let taskId: string
    if (rpc.method === "CancelSubmission") {
      const key = link.id + "/" + id(params.messageId)
      const receipt = db.get("receipts",key)
      if (!receipt) {
        db.put("cancelled",{at:Date.now()},key)
        return {jsonrpc:"2.0",id:rpc.id,result:null}
      }
      taskId = receipt.taskId
    } else taskId = id(params.id)
    const t = db.get("tasks", taskId)
    check(t && t.direction === "in" && t.route === binding.route && t.contactId === link.id, "denied")
    work = t
    if (rpc.method !== "GetTask" && !terminal(t.state)) {
      t.state = "cancelled"
      t.revision++
      db.save(t,"cancel")
    }
  }
  const task = project(work)
  return { jsonrpc: "2.0", id: rpc.id, result: rpc.method === "SendMessage" ? { task } : task }
}

export async function inbound(db: Ledger, req: Request, peer: TunnelPeer) {
  try {
    const url = new URL(req.url)
    check(req.method === "POST" && !url.search && req.headers.get("a2a-version") === "1.0" &&
      req.headers.get("content-type") === "application/json" && peer.engineId !== db.identity.id)
    const data = obj(await req.json())
    // The handler only persists a receipt. A trusted desktop drives admitted work after commit.
    return Response.json(db.atomic(() => dispatch(db,peer,url.pathname,data)))
  } catch (e) {
    const code = e instanceof Error ? e.message : ""
    return Response.json({ error: "unavailable" }, { status: code === "denied" ? 403 :
      code === "capacity" ? 429 : code === "message_conflict" || code === "invalid_reply" ? 409 : 400 })
  }
}
