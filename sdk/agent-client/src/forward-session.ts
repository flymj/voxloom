// Client-side tools belong to the Forward session which emitted their calls.
import { AgentApiError } from "./errors.ts";

type ForwardRequest = (path: string, init?: { body: unknown; submission: string }) => Promise<Record<string, unknown>>;
const invalid = (message: string) => new AgentApiError("invalid_request", message, 0);
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Qoder returned an unreadable response.");
  return value as Record<string, unknown>;
}

export async function openForwardSession(request: ForwardRequest, identity: string, template: string, submission: string) {
  const session = await request("/sessions", { submission, body: {
    identity_id: identity, template_id: template, title: "Flybots collaboration",
  } })
  if (typeof session.id !== "string" || !/^sess_[\w-]+$/u.test(session.id) ||
      session.identity_id !== identity || object(session.template).id !== template) {
    throw invalid("Qoder returned a session for an unexpected identity or template.")
  }
  const path = "/sessions/" + session.id + "/events"
  let cursor = ""
  const seen = new Set<string>()
  const pending = new Map<string, string>()
  const deliveries = new Map<string, { text: string; isError: boolean; done: Promise<void> }>()
  return {
    async events() {
      const page = await request(path + "?order=asc&limit=100&include_thinking=false" + (cursor ? "&after_id=" + encodeURIComponent(cursor) : ""))
      if (!Array.isArray(page.data)) throw invalid("Qoder returned an unreadable event page.")
      const events = page.data.map(object)
      for (const event of events) {
        if (event.session_id !== session.id || typeof event.id !== "string" || !/^evt_[\w-]+$/u.test(event.id)) throw invalid("Qoder returned an unexpected session event.")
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
      if (events.length) cursor = String(events[events.length - 1]!.id)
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
