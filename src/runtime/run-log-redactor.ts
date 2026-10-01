export interface RedactorEvent {
  content: string;
  stream: string;
  sourceRef: string;
  callRef?: string;
  callId?: string;
}

type ScalarSpan = { start: number; end: number; boundary: boolean };

/** Unpaired UTF-16 units separate matching spans; they are never joined by a broad lane. */
function* scalarSpans(text: string): Generator<ScalarSpan> {
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index), next = text.charCodeAt(index + 1);
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      index++;
    } else if (unit >= 0xd800 && unit <= 0xdfff) {
      yield { start, end: index, boundary: true };
      start = index + 1;
    }
  }
  yield { start, end: text.length, boundary: false };
}

/**
 * Eager, deliberately conservative literal redaction. A suffix that COULD start a
 * known secret is masked immediately, even if later text would disprove it.
 * Continuation state contains only a possible known-secret prefix, not queued
 * output. It is maintained across merged, stream, source and producer-call lanes.
 * Broader lanes match only well-formed scalar spans and reset at unpaired units.
 * Only (source, call, stream) may carry a split surrogate into a later event;
 * scalar fragments from different producers must never form a matching unit.
 * Thus an inactive call cannot block unrelated output, and interleaved calls
 * cannot reveal a secret when their individual output is reconstructed.
 * If eager prefix masking consumes a trailing high surrogate, its following low
 * surrogate is also masked across that producer's chunks, even for a non-secret
 * code point. UTF-16 pairing state belongs ONLY to (source, call, stream), never
 * to the broader secret-search lanes: another producer cannot supply its pair.
 * Only caller-supplied literals are covered; arbitrary unknown secrets are not.
 */
export class RunLogRedactor<T extends RedactorEvent> {
  private readonly prefixes = new Map<string, string>();
  private readonly maskedProducerHighEnds = new Set<string>();
  private ready: T[] = [];
  constructor(private readonly secrets: readonly string[]) {}

  push(event: T): void {
    const hidden = new Uint8Array(event.content.length);
    const call = event.callRef ?? event.callId ?? "";
    const producer = JSON.stringify([event.sourceRef, call, event.stream]);
    const producerLane = JSON.stringify(["call-stream", event.sourceRef, call, event.stream]);
    const lanes = [
      ["all"], ["stream", event.stream], ["source", event.sourceRef, event.stream],
      ["call", event.sourceRef, call], ["call-stream", event.sourceRef, call, event.stream],
    ].map((lane) => JSON.stringify(lane));
    const first = event.content.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff && this.maskedProducerHighEnds.has(producer)) hidden[0] = 1;
    for (const lane of lanes) {
      let prior = this.prefixes.get(lane) ?? "";
      const spans: Iterable<ScalarSpan> = lane === producerLane
        ? [{ start: 0, end: event.content.length, boundary: false }]
        : scalarSpans(event.content);
      for (const span of spans) {
        const combined = prior + event.content.slice(span.start, span.end);
        let next = "";
        const mask = (start: number, end: number) => hidden.fill(1,
          span.start + Math.max(0, start - prior.length),
          span.start + Math.max(0, end - prior.length));
        for (const secret of this.secrets) {
          for (let offset = combined.indexOf(secret); offset !== -1; offset = combined.indexOf(secret, offset + 1)) {
            mask(offset, offset + secret.length);
          }
          // An unpaired unit terminates this broad-lane candidate. Do not carry
          // it (or synthesize a scalar with another producer) into the next span.
          if (span.boundary) continue;
          for (let length = Math.min(combined.length, secret.length - 1); length > 0; length--) {
            if (!combined.endsWith(secret.slice(0, length))) continue;
            mask(combined.length - length, combined.length);
            if (length > next.length) next = secret.slice(0, length);
            break;
          }
        }
        prior = next;
      }
      if (prior) this.prefixes.set(lane, prior);
      else this.prefixes.delete(lane);
    }
    // A mask inside a single chunk must likewise consume the entire code point.
    for (let index = 0; index + 1 < event.content.length; index++) {
      const high = event.content.charCodeAt(index), low = event.content.charCodeAt(index + 1);
      if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff && (hidden[index] || hidden[index + 1])) hidden.fill(1, index, index + 2);
    }
    if (event.content.length) {
      const last = event.content.charCodeAt(event.content.length - 1);
      if (last >= 0xd800 && last <= 0xdbff && hidden[event.content.length - 1]) this.maskedProducerHighEnds.add(producer);
      else this.maskedProducerHighEnds.delete(producer);
    }
    let content = "";
    for (let index = 0; index < event.content.length; index++) {
      if (!hidden[index]) content += event.content[index];
      else if (!hidden[index - 1]) content += "[REDACTED]";
    }
    this.ready.push({ ...event, content });
  }

  drain(_final = false): T[] {
    const ready = this.ready;
    this.ready = [];
    return ready;
  }
}

export function redactRunLogText(text: string, secrets: readonly string[]): string {
  const redactor = new RunLogRedactor(secrets);
  redactor.push({ content: text, sourceRef: "metadata", stream: "metadata" });
  return redactor.drain()[0]!.content;
}
