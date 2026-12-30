import { randomUUID } from "node:crypto"
import { P2pRelayClient, type P2pRelayClientOptions } from "../../src/p2p/relay-client.ts"
import { p2pOriginOf } from "../../src/p2p/crypto.ts"
import { check, id, Ledger, stringValue, terminal, validateRoute, type Link, type Work, type Submission } from "./ledger.ts"
import { base, invitation, importInvite, inbound, readTask } from "./protocol.ts"
import { OFFICIAL, OFFICIAL_PROBE_INTERVAL_MS, officialReady, workReady, validateNetwork, type LegacyNetwork, type ReadinessFetch } from "./policy.ts"
import { WORK_NETWORK } from "./contracts.ts"
import { WORK_CERTIFICATE } from "./work-certificate.ts"
import type { WireCommand as Command, Role, WireSnapshot as Snapshot, Task } from "./contracts.ts"

import { authorize, stop } from "./execution.ts"

interface Options {
  home: string; role: Role; legacy?: LegacyNetwork
  privateInvoker?: P2pRelayClientOptions["privateInvoker"]
  readinessFetch?: ReadinessFetch
  workProbe?: (signal: AbortSignal) => Promise<boolean>
  now?: () => number
  clientFactory?: (options: P2pRelayClientOptions) => P2pRelayClient
}

function decide(db: Ledger, cmd: Extract<Command,{op:"decide"}>) {
  db.bound(cmd.route)
  const task = db.get("tasks", id(cmd.taskId))
  check(task && task.route === cmd.route && task.direction === "in" &&
    db.get("links",task.contactId)?.state === "active", "route_mismatch")
  check(task.revision === cmd.revision, "stale_decision")
  check(!task.execution, "pm_managed")
  const action = cmd.action
  if (action === "accept" || action === "decline") {
    check(task.state === "submitted", "not_pending")
    task.state = action === "accept" ? "working" : "rejected"
  } else {
    check(task.state === "working" && ["question","progress","complete","fail"].includes(action), "not_working")
    if (action === "question" || action === "progress") check(task.messages.length < 125, "history_limit")
    task.state = action === "question" ? "input" : action === "complete" ? "completed" : action === "fail" ? "failed" : "working"
    task.messages.push({ messageId: randomUUID(), author: "owner", text: stringValue(cmd.text) })
  }
  task.revision++
  db.save(task,action)
}

function queue(db: Ledger, cmd: Extract<Command,{op:"send"}>) {
  const link = db.get("links",id(cmd.contactId))
  check(link && link.direction === "out" && link.state === "active","not_authorized")
  const messageId = id(cmd.messageId)
  const text = stringValue(cmd.text)
  const receipt = db.get("receipts",link.id + "/" + messageId)
  const known = receipt ? db.get("tasks",receipt.taskId) : null
  const taskId = cmd.taskId === undefined ? undefined : id(cmd.taskId)
  const work = taskId ? db.get("tasks",taskId) : null
  const contextId = known?.contextId ?? work?.contextId ?? randomUUID()
  const message: Submission = { messageId, text, contextId, ...(taskId ? {taskId} : {}) }
  if (db.receipt(link,message)) return
  if (taskId) {
    check(work && work.contactId === link.id && work.direction === "out" && work.state === "input" &&
      !work.pending && !work.cancel && work.messages.length < 127, "invalid_reply")
  } else {
    check(db.all("tasks").filter(t => t.contactId === link.id && !terminal(t.state)).length < 16, "capacity")
  }
  const task: Work = work ?? { id: randomUUID(), direction: "out", contactId: link.id, state: "queued", messages: [], revision: 0, contextId }
  task.messages.push({ messageId, text, author: "requester" })
  task.pending = message
  db.record(link,message,task)
  db.save(task,"enqueued")
}

export class PmEngine {
  readonly ledger: Ledger
  #client: P2pRelayClient | undefined
  #warning = ""
  #closed = false
  #refreshing: Promise<void> | undefined
  #probe: Promise<void> | undefined
  #probeAbort: AbortController | undefined
  #nextProbe = 0
  #nextOfficialProbe = 0
  #generation = 0
  constructor(private readonly options: Options) {
    this.ledger = new Ledger(options.home,options.role,options.legacy)
    this.#connect()
  }
  #connect() {
    this.#generation++
    this.#probeAbort?.abort()
    this.#probeAbort = undefined
    this.#client?.close()
    this.#client = undefined
    this.#warning = ""
    const db = this.ledger
    const network = validateNetwork(db.get("network")!)
    if (network.mode !== "custom") return
    this.#startClient(network)
  }
  #startClient(network: { mode: "official" } | { mode: "custom"; url: string; certPin?: string }) {
    const db = this.ledger
    const options: P2pRelayClientOptions = {
      identity: db.identity, maxRequestBytes: 65536,
      relayUrl: network.mode === "custom" ? network.url : OFFICIAL,
      ...(network.mode === "custom" && network.certPin ? { certPin: network.certPin } : {}),
      ...(network.mode === "custom" && network.url === WORK_NETWORK.url && network.certPin === WORK_NETWORK.certPin ? { trustedLeafPem:WORK_CERTIFICATE } : {}),
      ...(this.options.privateInvoker ? {privateInvoker: this.options.privateInvoker} : {}),
      handler: (request,peer) => inbound(db,request,peer),
    }
    const client = this.options.clientFactory?.(options) ?? new P2pRelayClient(options)
    this.#client = client
    client.start()
  }
  #hasIntent() {
    const now = (this.options.now ?? Date.now)()
    return !!this.ledger.get("officialEnabled") || (this.ledger.get("invitation")?.expires ?? 0) > now ||
      this.ledger.all("links").some(link => link.state === "active" || link.state === "pending" && link.expires > now)
  }
  async #ensureNetwork() {
    const mode = this.ledger.get("network")?.mode
    if (this.#closed || (mode !== "official" && mode !== "auto") || !this.#hasIntent() || this.#client) return
    if (this.#probe) return this.#probe
    const now = (this.options.now ?? Date.now)()
    if (now < this.#nextProbe) return
    this.#nextProbe = now + (mode === "auto" ? 15_000 : OFFICIAL_PROBE_INTERVAL_MS)
    const generation = this.#generation, controller = new AbortController()
    this.#probeAbort = controller
    const timeout = setTimeout(() => controller.abort(), mode === "auto" ? 7000 : 5000)
    const probe = (async () => {
      const choice = mode === "auto" ? this.ledger.get("autoChoice")?.choice : "official"
      let selected: "work104" | "official" | undefined
      let work = false
      if (choice !== "official") try { work = await (this.options.workProbe ?? workReady)(controller.signal) } catch { /* try official if unbound */ }
      if (work) selected = "work104"
      else if (choice !== "work104" && !controller.signal.aborted && (mode === "official" || now >= this.#nextOfficialProbe)) {
        this.#nextOfficialProbe = now + OFFICIAL_PROBE_INTERVAL_MS
        if (await officialReady(this.options.readinessFetch, controller.signal)) selected = "official"
      }
      if (selected && !controller.signal.aborted && !this.#closed && generation === this.#generation && this.ledger.get("network")?.mode === mode && this.#hasIntent()) {
        if (mode === "auto" && !choice) this.ledger.put("autoChoice",{choice:selected})
        this.#startClient(selected === "work104" ? WORK_NETWORK : {mode:"official"})
      }
    })().finally(() => { clearTimeout(timeout); if (this.#probe === probe) this.#probe = undefined; if (this.#probeAbort === controller) this.#probeAbort = undefined })
    this.#probe = probe
    return probe
  }
  async ready(ms = 3000) {
    check(this.#client,"network_unavailable")
    await this.#client.waitConnected(ms)
  }
  close() {
    if (this.#closed) return
    this.#closed = true
    this.#generation++
    this.#probeAbort?.abort()
    this.#client?.close()
    this.#client = undefined
    this.ledger.db.close()
  }
  snapshot(): Snapshot {
    const db = this.ledger
    const { id: engineId, publicKey, fingerprint } = db.identity
    const network = db.get("network")!
    const binding = db.get("binding")
    const route = binding?.route ?? db.get("lastRoute")?.route
    const inv = db.get("invitation")
    const now = (this.options.now ?? Date.now)()
    return {
      role: this.options.role, engineId, publicKey, fingerprint, network, binding,
      ...(inv && inv.expires > now ? { invitationExpiresAt: inv.expires } : {}),
      ...(network.mode === "auto" && db.get("autoChoice") ? {selectedNetwork:db.get("autoChoice")!.choice} : {}),
      connection: network.mode === "off" ? "off" : !this.#client ? "unreleased" : this.#client.connected ? "online" : "connecting",
      contacts: db.all("links").map(({ id,name,fingerprint,direction,state,ceiling }) => ({
        id,name,fingerprint,direction,state,
        ...(ceiling && state === "active" ? {delegated:true, ...(direction === "in" ? {ceiling} : {})} : {}),
      })),
      tasks: db.all("tasks").filter(t => t.direction === "out" || t.route === route)
        .map(({ id,contextId,contactId,direction,state,revision,messages,pending,cancel,execution }): Task =>
          ({ id,contextId,contactId,direction,state,revision,messages, ...(execution ? {execution} : {}),
             ...(cancel ? {delivery:"cancelling"} : pending ? {delivery:"pending"} : {}) })),
      ...(this.#warning ? {warning:this.#warning} : {}),
    }
  }
  async call(cmd: Command): Promise<Snapshot> {
    check(!this.#closed && cmd && typeof cmd === "object")
    const db = this.ledger
    let invite: string | undefined
    db.atomic(() => {
      switch(cmd.op) {
        case "status": case "sync": break
        case "configure":
          check(!this.options.privateInvoker,"fixed_staging_network")
          if (cmd.network.mode !== "auto" || db.get("network")?.mode !== "auto") db.drop("autoChoice")
          db.put("network",validateNetwork(cmd.network))
          if (cmd.network.mode === "official") db.put("officialEnabled", {enabled:true})
          else db.drop("officialEnabled")
          db.log("network",cmd.network.mode)
          break
        case "export": {
          const route = validateRoute(db.role,cmd.route)
          if (db.get("binding")) db.bound(route)
          db.put("binding",{route,name:stringValue(cmd.name,80),agentId:db.agentId})
          db.put("lastRoute",{route})
          invite = invitation(db,cmd.name)
          db.log("export",db.agentId,0,route)
          break
        }
        case "disable":
          db.drop("binding")
          db.drop("invitation")
          for (const link of db.all("links")) if (link.direction === "in" && link.state !== "revoked") db.revoke(link)
          db.log("disable",db.agentId)
          break
        case "import": importInvite(db,cmd.invite); break
        case "authorize": authorize(db,cmd); break
        case "stop": stop(db,cmd); break
        case "grant": case "revoke": {
          db.bound(cmd.route)
          const link = db.get("links",id(cmd.contactId))
          check(link && link.direction === "in" && link.state !== "revoked","invalid_contact")
          if (cmd.op === "revoke") db.revoke(link)
          else {
            check(link.state === "pending" && link.expires > Date.now(),"invite_expired")
            link.state = "active"
            link.grantVersion = (link.grantVersion ?? 0) + 1
            db.put("links",link,link.id)
            db.log("grant",link.id,0,cmd.route)
          }
          break
        }
        case "remove": {
          const cid = id(cmd.contactId)
          const link = db.get("links", cid)
          check(link && (link.direction === "out" || link.state === "revoked"), "invalid_contact")
          for (const task of db.all("tasks")) {
            if (task.contactId === cid) {
              db.drop("executions", task.id)
              db.drop("tasks", task.id)
            }
          }
          db.drop("links", cid)
          db.log("remove", cid)
          break
        }
        case "decide": decide(db,cmd); break
        case "send": queue(db,cmd); break
        case "cancel": {
          const task = db.get("tasks",id(cmd.taskId))
          check(task && task.direction === "out" && !terminal(task.state),"not_cancellable")
          task.cancel = true
          db.save(task,"cancel_requested")
          break
        }
        default: throw new Error("unsupported_command")
      }
    })
    if (cmd.op === "configure") { this.#nextProbe = 0; this.#nextOfficialProbe = 0; this.#connect() }
    if (cmd.op === "sync" || cmd.op === "import" || cmd.op === "export" || cmd.op === "configure" || cmd.op === "send" || cmd.op === "cancel") {
      // Never block local owner controls for the full timeout of an offline peer.
      await Promise.race([this.sync(), Bun.sleep(1500)])
    }
    return { ...this.snapshot(), ...(invite ? {invite} : {}) }
  }

  // A single reader retries the persisted outbox; no open TCP connection owns a task.
  sync() {
    if (!this.#refreshing) this.#refreshing = this.#sync().finally(() => { this.#refreshing = undefined })
    return this.#refreshing
  }
  async #sync() {
    if (this.#closed) return
    const db = this.ledger
    // A peer may have been granted access on time even if its reply was
    // delayed. Only the owner enforces the deadline on an open request.
    for (const link of db.all("links")) {
      if (link.direction === "in" && link.state === "pending" && link.expires <= Date.now()) {
        db.atomic(() => db.revoke(link))
      }
    }
    if (["official","auto"].includes(db.get("network")?.mode ?? "") && !this.#hasIntent() && this.#client) this.#connect()
    await this.#ensureNetwork()
    if (this.#closed) return
    const client = this.#client
    if (!client?.connected) return
    let failed = false
    const peers = db.all("links").filter(link => link.direction === "out" && link.state !== "revoked")
    const tasks = db.all("tasks").filter(t => t.direction === "out" && !terminal(t.state))
    const jobs = peers.map(link => async () => {
      try {
        if (client !== this.#client) return
        const reply = await this.#post(client,link,{ op:"pair", ...(link.proof ? {proof:link.proof} : {}) })
        if (!reply || client !== this.#client) return
        check(reply.agentId === link.agentId && (reply.state === "pending" || reply.state === "active"))
        const name = reply.state === "active" ? stringValue((reply.agent as { name:unknown }).name,80) : link.name
        if (link.state !== reply.state || link.proof || name !== link.name) {
          link.state = reply.state
          link.name = name
          delete link.proof
          db.put("links",link,link.id)
        }
        if (link.state !== "active") return
        for (const work of tasks.filter(t => t.contactId === link.id)) {
          if (client !== this.#client) return
          try { await this.#refresh(client,link,work) } catch { failed = true }
        }
      } catch { failed = true }
    })
    await Promise.all(Array.from({length:Math.min(4,jobs.length)}, async () => {
      while (jobs.length && client === this.#client) await jobs.shift()!()
    }))
    if (client === this.#client) this.#warning = failed ? "Peer unavailable or update refused. Pending requests stay on this device." : ""
  }

  async #post(client: P2pRelayClient, link: Link, data: Record<string,unknown>) {
    const fetchPeer = client.dialFetch(link.engineId,link.publicKey)
    const response = await fetchPeer(p2pOriginOf(link.engineId) + base + link.agentId, {
      method: "POST", headers: {"content-type":"application/json","a2a-version":"1.0"},
      body: JSON.stringify({ ...data, contactId:link.id }), signal: AbortSignal.timeout(4500),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (client === this.#client && response.status === 403 && data.op === "pair") {
        this.ledger.atomic(() => this.ledger.revoke(link))
        return null
      }
      throw new Error("remote_refused")
    }
    const reader = response.body!.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const {done,value} = await reader.read()
      if (done) break
      if ((size += value.byteLength) > 4 * 1024 * 1024) { await reader.cancel(); throw new Error("response_limit") }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString()) as Record<string,unknown>
  }

  async #refresh(client: P2pRelayClient, link: Link, work: Work) {
    const { pending } = work
    const method = work.cancel ? (work.state === "queued" ? "CancelSubmission" : "CancelTask") : pending ? "SendMessage" : "GetTask"
    const params = method === "CancelSubmission" ? { messageId:pending!.messageId } :
      method === "SendMessage" && pending ? { message: { role:"ROLE_USER", parts:[{text:pending.text}],
        messageId:pending.messageId, contextId:pending.contextId, ...(pending.taskId ? {taskId:pending.taskId} : {}) },
        configuration: {returnImmediately:true} } : {id:work.id}
    const rpc = { jsonrpc:"2.0", id:randomUUID(), method, params }
    const reply = await this.#post(client,link,{ op:"rpc", rpc })
    if (client !== this.#client || !reply) return
    check(reply.jsonrpc === "2.0" && reply.id === rpc.id)
    const db = this.ledger
    db.atomic(() => {
      const current = db.get("tasks",work.id)
      if (!current || JSON.stringify(current) !== JSON.stringify(work) || db.get("links",link.id)?.state !== "active") return
      if (method === "CancelSubmission" && reply.result === null) {
        work.state = "cancelled"
        delete work.pending
        delete work.cancel
        db.save(work,"cancelled_unsent")
        return
      }
      const result = method === "SendMessage" ? (reply.result as {task:unknown}).task : reply.result
      const updated = readTask(result,work)
      if (updated.id !== work.id) {
        check(!db.get("tasks",updated.id),"task_collision")
        db.drop("tasks",work.id)
        db.record(link,pending!,updated)
      }
      if (work.revision !== updated.revision || work.pending || work.cancel) db.save(updated,"reconciled")
    })
  }
}
