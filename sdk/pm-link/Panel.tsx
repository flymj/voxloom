import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Command, Contact, Decision, Snapshot, Task } from "./contracts";
import { WORK_NETWORK } from "./contracts";
import "./Panel.css";

const short = (value: string) => value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
const nameOf = (contact: Contact | undefined) => contact ? `${contact.name} · ${short(contact.fingerprint)}` : "Unknown contact";
const deliveryOf = (task: Task) => task.delivery;
const stateOf = (task: Task) => deliveryOf(task) === "cancelling" ? "Cancellation queued" : deliveryOf(task) === "pending" ? "Update queued" : task.execution && task.state === "working" ? ({queued:"Starting PM", working:"PM working", approval:"Tool approval needed", question:"PM needs an answer", completed:"Completed", failed:"Failed", cancelled:"Cancelled"})[task.execution.state] : ({ queued: "Queued", submitted: task.direction === "in" ? "Needs your decision" : "Received", working: "In progress", input: task.direction === "out" ? "Reply needed" : "Waiting for reply", completed: task.direction === "in" ? "Result ready" : "Result received", failed: task.direction === "in" ? "Failure recorded" : "Failed", rejected: "Declined", cancelled: "Cancelled" })[task.state];
const messageTitle = (task: Task) => task.messages[0]?.text || "Untitled request";

/** Host owns transport and permissions; this component never executes an external request. */
export function PmPanel({ call, route, onOpenSession, onOpenContact }: { onOpenContact?: (contactId: string) => void; onOpenSession?: (sessionId: string) => void; call: (cmd: Command) => Promise<Snapshot>; route: string | null }) {
  const callRef = useRef(call); callRef.current = call;
  const pending = useRef(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [name, setName] = useState("Project manager");
  const [customUrl, setCustomUrl] = useState("");
  const [customPin, setCustomPin] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const messageIds = useRef<Record<string, string>>({});
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const run = useCallback(async (cmd: Command, quiet = false) => {
    if (pending.current) return false;
    pending.current = true; setBusy(true);
    try {
      const next = await callRef.current(cmd);
      setSnapshot(next);
      if (cmd.op === "export") setNotice("Invitation copied. Share only with someone you trust.")
      if (cmd.op === "disable") setNotice("")
      if (cmd.op === "copyIdentity") setNotice("Public identity copied.")
      if (!quiet) setError("");
      return true;
    } catch (e) {
      if (!quiet) setError(e instanceof Error ? e.message : String(e));
      else setError((old) => old || "Could not refresh. Check the local connection and try again.");
      return false;
    } finally { pending.current = false; setBusy(false); }
  }, []);
  useEffect(() => {
    void run({ op: "sync" }, true);
    const timer = setInterval(() => void run({ op: "sync" }, true), 5000);
    return () => clearInterval(timer);
  }, [run]);

  const bound = !!route && snapshot?.binding?.route === route;
  const contacts = snapshot?.contacts ?? [];
  const visibleTasks = (snapshot?.tasks ?? []).filter((task) => task.direction !== "in" || bound);
  const pendingContacts = contacts.filter((contact) => contact.direction === "in" && contact.state === "pending");
  const pendingTasks = visibleTasks.filter((task) => task.direction === "in" && (task.state === "submitted" || task.state === "working" && ["approval","question"].includes(task.execution?.state ?? "")));
  const contact = contacts.find((item) => item.id === selectedContact);
  const tasks = visibleTasks.filter((task) => task.contactId === selectedContact);
  const task = tasks.find((item) => item.id === selectedTask);
  const activeRecipient = contact?.direction === "out" && contact.state === "active";
  const draft = (id: string) => drafts[id] ?? "";
  const setDraft = (id: string, value: string) => { delete messageIds.current[id]; setDrafts((old) => ({ ...old, [id]: value })); };
  const openTask = (item: Task) => { setSelectedContact(item.contactId); setSelectedTask(item.id); };
  const decide = (item: Task, action: Decision) => {
    if (!route || !bound || deliveryOf(item)) return;
    const text = draft(item.id);
    void run({ op: "decide", taskId: item.id, route, revision: item.revision, action, ...(text ? { text } : {}) }).then((ok) => {
      if (ok) setDrafts((old) => old[item.id] === text ? { ...old, [item.id]: "" } : old);
    });
  };
  const send = (recipient: Contact, taskId?: string) => {
    if (recipient.id !== selectedContact || recipient.direction !== "out" || recipient.state !== "active") return;
    if (taskId && (!task || task.id !== taskId || deliveryOf(task))) return;
    const key = taskId ?? `new:${recipient.id}`;
    const text = draft(key).trim();
    if (!text) return;
    const messageId = messageIds.current[key] ??= crypto.randomUUID();
    void run({ op: "send", contactId: recipient.id, messageId, text, ...(taskId ? { taskId } : {}) }).then((ok) => {
      if (ok && messageIds.current[key] === messageId) { delete messageIds.current[key]; setDrafts((old) => ({ ...old, [key]: "" })); }
    });
  };
  return <section className="pm-link" aria-label="Agent links">
    <div className="pm-link-head"><strong>Agent links</strong><span role="status">{snapshot?.connection === "online" ? "Connected" : snapshot?.connection === "connecting" ? "Connecting" : snapshot ? "Offline" : "Loading"}</span></div>
    <p>{snapshot?.role === "flybots" ? "You decide which requests to accept and what to send back." : "Trusted devices can direct this PM. New tasks start automatically and final replies return to the sender. Your local tool approvals still apply."}</p>
    {snapshot?.connection === "unreleased" && <p className="pm-link-notice">{snapshot.network.mode === "auto" ? "Auto is waiting for an available network." : "The official relay at voxloom.cloud.run has not confirmed availability."} Imports and queued requests stay on this device until connected.</p>}
    {snapshot?.warning && <p className="pm-link-notice">{snapshot.warning}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <div className="pm-link-error" role="alert">{error} <button type="button" onClick={() => setError("")}>Dismiss</button></div>}
    {snapshot?.binding && !bound && <div className="pm-link-error">This share belongs to another PM conversation. Switch back to it before acting on incoming requests. <details><summary>Original route</summary><code>{snapshot.binding.route}</code></details></div>}

    {(pendingContacts.length > 0 || pendingTasks.length > 0) && <section className="pm-link-section" aria-label="Needs your attention"><h3>Needs your attention</h3>
      {snapshot?.role === "aerie" && pendingContacts.length > 0 && <p>PM tasks can change files, run commands and delegate work. Verify each device before allowing it.</p>}
      {pendingContacts.map((item) => <div className="pm-link-card" key={item.id}><strong>Contact request</strong><div>{nameOf(item)}</div><div className="pm-link-actions">{snapshot?.role === "aerie" && <button type="button" disabled={busy || !bound} onClick={() => route && void run({ op: "delegate", contactId: item.id, route })}>Allow PM tasks</button>}<button type="button" disabled={busy || !bound} onClick={() => route && void run({ op: "grant", contactId: item.id, route })}>{snapshot?.role === "aerie" ? "Messages only" : "Allow"}</button><button type="button" disabled={busy || !bound} onClick={() => route && void run({ op: "revoke", contactId: item.id, route })}>Decline</button></div></div>)}
      {pendingTasks.map((item) => <button className="pm-link-row" type="button" key={item.id} onClick={() => openTask(item)}><strong>{nameOf(contacts.find((c) => c.id === item.contactId))}</strong><span>{messageTitle(item)}</span><small>{stateOf(item)}</small></button>)}
    </section>}

    <section className="pm-link-section"><div className="pm-link-head"><h3>Contacts</h3>{onOpenContact ? <small>Add connections from Agents → Import</small> : <button type="button" disabled={busy} onClick={() => void run({ op: "import" })}>Add from clipboard</button>}</div>
      {contacts.length === 0 && <p>No contacts yet. Add an invitation or share your Agent.</p>}
      {contacts.map((item) => <button type="button" className="pm-link-row" key={item.id} aria-pressed={selectedContact === item.id} onClick={() => { if (item.direction === "out" && onOpenContact) return onOpenContact(item.id); setSelectedContact(item.id); setSelectedTask(visibleTasks.filter((entry) => entry.contactId === item.id)[0]?.id ?? null); }}><strong>{item.name}</strong><span>{short(item.fingerprint)} · {item.state === "revoked" ? "Revoked" : item.state === "pending" ? "Awaiting approval" : "Authorized"}</span></button>)}
    </section>

    {contact && <section className="pm-link-section" aria-label={`Conversation with ${contact.name}`}><div className="pm-link-head"><h3>{contact.name}</h3><span>{short(contact.fingerprint)} · {contact.state === "revoked" ? "Revoked" : contact.state === "pending" ? "Awaiting approval" : "Authorized"}</span></div>
      <details><summary>Contact details</summary><p>Fingerprint: <code>{contact.fingerprint}</code><br />ID: <code>{contact.id}</code></p>{contact.direction === "in" && contact.state === "active" && <button type="button" disabled={busy || !bound} onClick={() => route && void run({ op: "revoke", contactId: contact.id, route })}>Revoke access</button>}</details>
      {snapshot?.role === "aerie" && contact.direction === "in" && contact.state === "active" &&
        (contact.delegated ? <p>PM tasks allowed · New requests start automatically.</p> :
          <div className="pm-link-head"><span>Messages only</span><button type="button" disabled={busy || !bound} onClick={() => route && void run({op:"delegate",contactId:contact.id,route})}>Allow PM tasks</button></div>)}
      {activeRecipient && <button type="button" onClick={() => setSelectedTask(null)}>New request</button>}
      {tasks.map((item) => <button className="pm-link-row" type="button" aria-pressed={selectedTask === item.id} key={item.id} onClick={() => setSelectedTask(item.id)}><span>{messageTitle(item)}</span><small>{stateOf(item)}</small></button>)}
      {task ? <div className="pm-link-conversation"><div className="pm-link-head"><strong>{stateOf(task)}</strong><span>With {nameOf(contact)}</span></div>
        {task.messages.map((message) => <div className="pm-link-message" key={message.messageId}><strong>{message.author === "owner" ? "Owner" : "Requester"}</strong><p>{message.text}</p></div>)}
        <details><summary>Conversation details</summary><p>{task.execution?.runId && <>Run <code>{task.execution.runId}</code><br /></>}Task: <code>{task.id}</code><br />Conversation: <code>{task.contextId}</code></p>{task.messages.map((m) => <p key={m.messageId}>Message: <code>{m.messageId}</code></p>)}</details>
        {task.execution && task.direction === "in" && <div className="pm-link-actions">
          {task.execution.sessionId && onOpenSession && <button type="button" disabled={!bound} onClick={() => onOpenSession(task.execution!.sessionId!)}>Open PM task</button>}
          {task.state === "working" && <button type="button" disabled={busy || !bound} onClick={() => route && void run({op:"stop",taskId:task.id,route,revision:task.revision})}>Stop task</button>}
          {task.state === "cancelled" && task.execution.state !== "cancelled" && <span>Waiting for the PM to confirm cancellation</span>}
        </div>}
        {task.direction === "in" && task.state === "submitted" && <div className="pm-link-actions"><button type="button" disabled={busy || !bound || !!deliveryOf(task)} onClick={() => decide(task, "accept")}>Accept manually</button><button type="button" disabled={busy || !bound || !!deliveryOf(task)} onClick={() => decide(task, "decline")}>Decline</button></div>}
        {task.direction === "in" && !task.execution && task.state === "working" && <><label>Update for {contact.name}<textarea rows={3} value={draft(task.id)} onChange={(e) => setDraft(task.id, e.target.value)} /></label><div className="pm-link-actions">{([["progress", "Send progress"], ["question", "Ask question"], ["complete", "Complete"], ["fail", "Mark failed"]] as const).map(([action, label]) => <button key={action} type="button" disabled={busy || !bound || !!deliveryOf(task) || !draft(task.id).trim()} onClick={() => decide(task, action)}>{label}</button>)}</div></>}
        {task.direction === "out" && task.state === "input" && <><label>Reply to {nameOf(contact)}<textarea rows={3} value={draft(task.id)} onChange={(e) => setDraft(task.id, e.target.value)} /></label><button type="button" disabled={busy || !!deliveryOf(task) || !activeRecipient || !draft(task.id).trim()} onClick={() => send(contact, task.id)}>Send reply to {contact.name}</button></>}
        {task.direction === "out" && !["completed", "failed", "rejected", "cancelled"].includes(task.state) && <button type="button" disabled={busy || task.delivery === "cancelling"} onClick={() => void run({ op: "cancel", taskId: task.id })}>Cancel request</button>}
      </div> : activeRecipient ? <div className="pm-link-conversation"><label>New request to {nameOf(contact)}<textarea rows={3} value={draft(`new:${contact.id}`)} onChange={(e) => setDraft(`new:${contact.id}`, e.target.value)} /></label><button type="button" disabled={busy || !draft(`new:${contact.id}`).trim()} onClick={() => send(contact)}>Send to {contact.name}</button></div> : null}
    </section>}

    <details className="pm-link-section"><summary>Share this Agent</summary>
      <p>Invitations expire after 10 minutes. Creating another invitation replaces any unused one. Approval is still required before contact.</p>
      {!route && <p>Select the verified local PM conversation to share it.</p>}
      {snapshot?.binding && <p>Sharing: {snapshot.binding.name}{bound ? " · current conversation" : " · another conversation"}</p>}
      <label>Agent name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <div className="pm-link-actions"><button type="button" disabled={busy || !route || !name.trim() || (!!snapshot?.binding && !bound)} onClick={() => route && void run({ op: "export", route, name: name.trim() })}>Create invitation</button><button type="button" disabled={busy || !snapshot?.binding} onClick={() => void run({ op: "disable" })}>Stop sharing</button></div>
    </details>
    <details className="pm-link-section"><summary>Network and identity</summary><p>Official: https://voxloom.cloud.run<br />Mode: {snapshot?.network.mode === "auto" ? `Auto · ${snapshot.network.selected === "work104" ? "104 work network" : snapshot.network.selected === "official" ? "Google Cloud official" : "not selected"}` : snapshot?.network.preset === "work104" ? "104 work network" : snapshot?.network.mode === "official" ? "Google Cloud official" : snapshot?.network.mode === "custom" ? "Custom relay" : snapshot?.network.mode === "off" ? "Off" : "—"}</p><p>Auto keeps its chosen network for this profile, including while it reconnects. Switching networks is a separate choice.</p><div className="pm-link-actions"><button type="button" disabled={busy} onClick={() => void run({ op: "configure", network: { mode: "off" } })}>Turn off</button><button type="button" disabled={busy} onClick={() => void run({ op: "configure", network: { mode: "auto" } })}>Use Auto / Retry</button><button type="button" disabled={busy} onClick={() => void run({ op: "configure", network: { mode: "official" } })}>Use Google Cloud official / Retry</button><button type="button" disabled={busy} onClick={() => void run({ op: "configure", network: WORK_NETWORK })}>Use 104 work network</button></div><label>Custom relay<input value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} /></label><label>Certificate pin (optional)<input value={customPin} onChange={(e) => setCustomPin(e.target.value)} /></label><button type="button" disabled={busy || !customUrl.trim()} onClick={() => void run({ op: "configure", network: { mode: "custom", url: customUrl.trim(), ...(customPin.trim() ? { certPin: customPin.trim() } : {}) } })}>Use custom relay</button>{snapshot && <details><summary>Public identity</summary><p>Fingerprint: <code>{snapshot.fingerprint}</code></p><button type="button" disabled={busy} onClick={() => void run({ op: "copyIdentity" })}>Copy public identity</button></details>}</details>
  </section>;
}
