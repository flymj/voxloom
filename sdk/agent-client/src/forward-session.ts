// Client-side tools belong to the Forward session which emitted their calls.
import { AgentApiError } from "./errors.ts";

type ForwardRequest = (path: string, init?: { body: unknown; submission: string }) => Promise<Record<string, unknown>>;
const invalid = (message: string) => new AgentApiError("invalid_request", message, 0);
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Qoder returned an unreadable response.");
  return value as Record<string, unknown>;
}

const SESSION_ID = /^sess_[\w-]{1,128}$/u
const EVENT_ID = /^evt_[\w-]{1,128}$/u

function verifySession(session: Record<string, unknown>, identity: string, template: string, expectedId?: string): string {
  const id = session.id
  if (typeof id !== "string" || !SESSION_ID.test(id) || (expectedId !== undefined && id !== expectedId) ||
      session.identity_id !== identity || object(session.template).id !== template) {
    throw invalid("Qoder returned a session for an unexpected identity or template.")
  }
  return id
}

export async function openForwardSession(request: ForwardRequest, identity: string, template: string, submission: string) {
  const session = await request("/sessions", { submission, body: {
    identity_id: identity, template_id: template, title: "Flybots collaboration",
  } })
  return forwardSession(request, verifySession(session, identity, template))
}

/** Reopens a persisted session. Replay begins after the last event the caller durably handled. */
export async function resumeForwardSession(request: ForwardRequest, identity: string, template: string, id: string, after?: string) {
  if (!SESSION_ID.test(id) || (after !== undefined && !EVENT_ID.test(after))) throw invalid("Invalid Qoder session checkpoint.")
  const session = await request("/sessions/" + id)
  return forwardSession(request, verifySession(session, identity, template, id), after)
}

function forwardSession(request: ForwardRequest, id: string, after = "") {
  const sessionPath = "/sessions/" + id
  const path = sessionPath + "/events"
  let cursor = after
  const seen = new Set<string>(after ? [after] : [])
  const pending = new Map<string, string>()
  const deliveries = new Map<string, { text: string; isError: boolean; done: Promise<void> }>()
  return {
    id,
    async cancel(submission: string) {
      const response = await request(sessionPath + "/cancel", { submission, body: {} })
      if (response.id !== id) throw invalid("Qoder returned cancellation for an unexpected session.")
    },
    async events() {
      const page = await request(path + "?order=asc&limit=100&include_thinking=false" + (cursor ? "&after_id=" + encodeURIComponent(cursor) : ""))
      if (!Array.isArray(page.data)) throw invalid("Qoder returned an unreadable event page.")
      const events = page.data.map(object)
      for (const event of events) {
        if (event.session_id !== id || typeof event.id !== "string" || !EVENT_ID.test(event.id)) throw invalid("Qoder returned an unexpected session event.")
      }
      const fresh = events.filter(event => {
        const id = String(event.id)
        if (seen.has(id)) return false
        seen.add(id)
        return true
      })
      for (const event of fresh) {
        if (event.type === "agent.custom_tool_use" && typeof event.name === "string") pending.set(String(event.id), event.name)
        if (event.type === "user.custom_tool_result") pending.delete(String(event.custom_tool_use_id))
      }
      if (fresh.length) cursor = String(fresh[fresh.length - 1]!.id)
      return fresh
    },
    async message(text: string, messageId: string) {
      await request(path, { submission: messageId, body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] } })
    },
    async result(eventId: string, tool: string, text: string, isError = false) {
      if (pending.get(eventId) !== tool) throw invalid("The tool call is not pending in this Qoder session.")
      const inFlight = deliveries.get(eventId)
      if (inFlight !== undefined) {
        if (inFlight.text !== text || inFlight.isError !== isError) throw invalid("A different result is already being delivered for this tool call.")
        return inFlight.done
      }
      const done = request(path, { submission: "result-" + eventId, body: { events: [{
        type: "user.custom_tool_result", custom_tool_use_id: eventId, content: [{ type: "text", text }], is_error: isError,
      }] } }).then(() => { pending.delete(eventId) })
      deliveries.set(eventId, { text, isError, done })
      try { await done } finally { deliveries.delete(eventId) }
    },
  }
}
