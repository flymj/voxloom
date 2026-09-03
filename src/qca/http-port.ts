export type QcaHttpMethod = "GET" | "POST";

export type QcaHttpQuery = Record<string, string | number | boolean | null | undefined>;

export interface QcaHttpRequest {
  method: QcaHttpMethod;
  path: string;
  query?: QcaHttpQuery;
  body?: unknown;
  timeoutMs: number;
}

export interface QcaHttpResponse {
  status: number;
  body: string;
}

export interface QcaStreamRequest {
  path: string;
  idleTimeoutMs: number;
}

export type QcaStreamOpening =
  | { ok: true; status: number; chunks: AsyncIterable<string> }
  | { ok: false; status: number; body: string };

export interface QcaHttpPort {
  send(request: QcaHttpRequest): Promise<QcaHttpResponse>;
  stream(request: QcaStreamRequest): Promise<QcaStreamOpening>;
}

export interface QcaFetchResponse {
  status: number;
  text(): Promise<string>;
  body: ReadableStream<Uint8Array> | null;
}

export type QcaFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
) => Promise<QcaFetchResponse>;

export interface FetchQcaHttpPortOptions {
  endpoint: string;
  token: string;
  fetchFn?: QcaFetchLike;
}

const EXPIRED = Symbol("qca.deadline.expired");

class QcaDeadline {
  readonly #timeoutMs: number;
  readonly #onExpire: () => void;
  readonly #fired: Promise<typeof EXPIRED>;
  #expire: () => void = () => {};
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(timeoutMs: number, onExpire: () => void) {
    this.#timeoutMs = timeoutMs;
    this.#onExpire = onExpire;
    this.#fired = new Promise<typeof EXPIRED>((resolve) => {
      this.#expire = () => resolve(EXPIRED);
    });
    this.reset();
  }

  get fired(): Promise<typeof EXPIRED> {
    return this.#fired;
  }

  reset(): void {
    this.clear();
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#expire();
      this.#onExpire();
    }, this.#timeoutMs);
    this.#timer.unref?.();
  }

  clear(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

function requirePositive(value: number, subject: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${subject} must be a positive integer`);
  }
  return value;
}

function ignore(pending: Promise<unknown>): void {
  pending.catch(() => {});
}

async function* readChunks(
  body: ReadableStream<Uint8Array>,
  deadline: QcaDeadline,
  controller: AbortController,
  idleTimeoutMs: number,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const pending = reader.read();
      ignore(pending);
      const outcome = await Promise.race([pending, deadline.fired]);
      if (outcome === EXPIRED) throw new Error(`qca stream was idle for ${idleTimeoutMs}ms`);
      if (outcome.done) break;
      deadline.reset();
      // Chunk boundaries do not align with event boundaries, so the caller buffers and splits.
      const text = decoder.decode(outcome.value, { stream: true });
      if (text !== "") yield text;
    }
    const tail = decoder.decode();
    if (tail !== "") yield tail;
  } finally {
    deadline.clear();
    controller.abort();
    try {
      reader.releaseLock();
    } catch {}
    try {
      ignore(body.cancel());
    } catch {}
  }
}

async function* noChunks(): AsyncGenerator<string> {}

export class FetchQcaHttpPort implements QcaHttpPort {
  readonly #endpoint: string;
  readonly #token: string;
  readonly #fetch: QcaFetchLike;

  constructor(options: FetchQcaHttpPortOptions) {
    const endpoint = options.endpoint.trim().replace(/\/+$/u, "");
    if (!endpoint.startsWith("https://")) throw new Error("qca endpoint must be an https url");
    const token = options.token.trim();
    if (token === "") throw new Error("qca personal access token must not be empty");
    this.#endpoint = endpoint;
    this.#token = token;
    this.#fetch = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  async send(request: QcaHttpRequest): Promise<QcaHttpResponse> {
    const timeoutMs = requirePositive(request.timeoutMs, "qca request timeout");
    const controller = new AbortController();
    const deadline = new QcaDeadline(timeoutMs, () => controller.abort());
    const timedOut = (): Error => new Error(`qca request timed out after ${timeoutMs}ms`);
    const hasBody = request.body !== undefined;
    try {
      const pending = this.#fetch(this.#url(request.path, request.query), {
        method: request.method,
        headers: {
          ...this.#authorization(),
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
        signal: controller.signal,
      });
      ignore(pending);
      const response = await Promise.race([pending, deadline.fired]);
      if (response === EXPIRED) throw timedOut();
      const reading = response.text();
      ignore(reading);
      const body = await Promise.race([reading, deadline.fired]);
      if (body === EXPIRED) throw timedOut();
      return { status: response.status, body };
    } finally {
      deadline.clear();
      controller.abort();
    }
  }

  async stream(request: QcaStreamRequest): Promise<QcaStreamOpening> {
    const idleTimeoutMs = requirePositive(request.idleTimeoutMs, "qca stream idle timeout");
    const controller = new AbortController();
    // An idle deadline, not a total one: the stream is long-lived and the platform heartbeats,
    // so silence is a sound liveness signal while elapsed time is not.
    const deadline = new QcaDeadline(idleTimeoutMs, () => controller.abort());
    let response: QcaFetchResponse;
    try {
      const pending = this.#fetch(this.#url(request.path), {
        method: "GET",
        headers: { ...this.#authorization(), Accept: "text/event-stream" },
        signal: controller.signal,
      });
      ignore(pending);
      const outcome = await Promise.race([pending, deadline.fired]);
      if (outcome === EXPIRED) throw new Error(`qca stream was idle for ${idleTimeoutMs}ms`);
      response = outcome;
    } catch (error) {
      deadline.clear();
      controller.abort();
      throw error;
    }
    if (response.status < 200 || response.status > 299) {
      try {
        const reading = response.text().catch(() => "");
        const body = await Promise.race([reading, deadline.fired]);
        if (body === EXPIRED) throw new Error(`qca stream was idle for ${idleTimeoutMs}ms`);
        return { ok: false, status: response.status, body };
      } finally {
        deadline.clear();
        controller.abort();
      }
    }
    const body = response.body;
    if (body === null) {
      deadline.clear();
      controller.abort();
      return { ok: true, status: response.status, chunks: noChunks() };
    }
    deadline.reset();
    return {
      ok: true,
      status: response.status,
      chunks: readChunks(body, deadline, controller, idleTimeoutMs),
    };
  }

  #authorization(): Record<string, string> {
    return { Authorization: `Bearer ${this.#token}` };
  }

  #url(path: string, query?: QcaHttpQuery): string {
    const suffix = path.startsWith("/") ? path : `/${path}`;
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === null || value === undefined) continue;
      search.append(key, String(value));
    }
    const serialized = search.toString();
    return serialized === ""
      ? `${this.#endpoint}${suffix}`
      : `${this.#endpoint}${suffix}?${serialized}`;
  }
}
