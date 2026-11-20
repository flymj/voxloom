/**
 * Pinned TLS transport for A2A peer requests: validates the peer leaf certificate's SHA-256 DER fingerprint
 * and validity window on `secureConnect` BEFORE any HTTP bytes (including `Authorization: Bearer`) leave the wire,
 * pins DNS to the pre-validated IP address when given, and never follows HTTP redirects.
 */
import https from "node:https";
import { createHash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";

export class A2aTlsError extends Error {
  constructor(readonly code: "invalid_url" | "https_required" | "origin_mismatch" | "missing_cert" | "pin_mismatch" | "cert_expired" | "redirect_refused", message: string) {
    super(message);
    this.name = "A2aTlsError";
  }
}

export function normalizeCertPin(raw: string): string | null {
  const normalized = raw.trim().toLowerCase().replace(/:/g, "");
  return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

export function certSha256Hex(der: Uint8Array): string {
  return createHash("sha256").update(der).digest("hex");
}

export function verifyPinnedCertificate(
  rawDer: Uint8Array | undefined,
  expectedPin: string,
  now = Date.now(),
): { ok: true } | { ok: false; reason: "missing_cert" | "pin_mismatch" | "cert_expired" } {
  if (rawDer === undefined || rawDer.byteLength === 0) return { ok: false, reason: "missing_cert" };
  let x509: X509Certificate;
  try { x509 = new X509Certificate(rawDer); } catch { return { ok: false, reason: "missing_cert" }; }
  const validFrom = Date.parse(x509.validFrom);
  const validTo = Date.parse(x509.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
    return { ok: false, reason: "cert_expired" };
  }
  const actualPin = certSha256Hex(rawDer);
  return actualPin === expectedPin ? { ok: true } : { ok: false, reason: "pin_mismatch" };
}

async function readBodyBytes(body: RequestInit["body"]): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(await new Response(body as never).arrayBuffer());
}

export interface PinnedTlsFetchOptions {
  certPin: string;
  /** Pin target IP to prevent DNS rebinding TOCTOU between policy check and TCP connect. */
  resolvedAddress?: string;
  /** When set, refuses requests targeting any other origin. */
  expectedOrigin?: string;
  now?: () => number;
}

export function createPinnedTlsFetch(options: PinnedTlsFetchOptions): typeof fetch {
  const expectedPin = normalizeCertPin(options.certPin);
  if (expectedPin === null) throw new Error("invalid_cert_pin");
  const now = options.now ?? Date.now;

  return Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const requestUrl = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (requestUrl.protocol !== "https:") {
      throw new A2aTlsError("https_required", "TLS certificate pinning requires an https URL.");
    }
    if (options.expectedOrigin !== undefined && requestUrl.origin !== options.expectedOrigin) {
      throw new A2aTlsError("origin_mismatch", "Pinned A2A requests cannot leave the card origin.");
    }

    const headerObj: Record<string, string> = {};
    const rawHeaders = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
    rawHeaders.forEach((value, key) => { headerObj[key] = value; });
    if (!Object.keys(headerObj).some(key => key.toLowerCase() === "host")) {
      headerObj.host = requestUrl.host;
    }

    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : undefined) ?? "GET").toUpperCase();
    const bodyBytes = await readBodyBytes(init?.body ?? (typeof input === "object" && "body" in input ? input.body : undefined));
    if (bodyBytes !== undefined && !Object.keys(headerObj).some(key => key.toLowerCase() === "content-length")) {
      headerObj["content-length"] = String(bodyBytes.byteLength);
    }

    const bareHost = requestUrl.hostname.replace(/^\[|\]$/g, "");
    const connectHost = options.resolvedAddress ?? bareHost;
    const servername = isIP(bareHost) === 0 ? bareHost : undefined;
    const port = requestUrl.port !== "" ? Number(requestUrl.port) : 443;

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError"));
        return;
      }

      const req = https.request({
        hostname: connectHost,
        port,
        path: `${requestUrl.pathname}${requestUrl.search}`,
        method,
        headers: headerObj,
        agent: false,
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
        ...(servername === undefined ? {} : { servername }),
      }, (resp) => {
        const status = resp.statusCode ?? 500;
        if (status >= 300 && status < 400) {
          resp.destroy();
          fail(new A2aTlsError("redirect_refused", "A2A requests do not follow redirects."));
          return;
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(resp.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (typeof v === "string") {
            headers.set(k, v);
          }
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            resp.on("data", (chunk: Buffer | Uint8Array) => {
              try { controller.enqueue(new Uint8Array(chunk)); } catch { /* closed */ }
            });
            resp.on("end", () => { cleanup(); try { controller.close(); } catch { /* closed */ } });
            resp.on("error", (err) => { cleanup(); try { controller.error(err); } catch { /* closed */ } });
          },
          cancel() {
            cleanup();
            resp.destroy();
          },
        });
        settled = true;
        resolve(new Response(stream, { status, statusText: resp.statusMessage ?? "", headers }));
      });

      const onAbort = () => {
        const reason = signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
        req.destroy(reason);
        fail(reason);
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.once("socket", (sock) => {
        const tlsSock = sock as { prependOnceListener?: (ev: string, fn: () => void) => void; getPeerCertificate?: (detailed?: boolean) => { raw?: Buffer } };
        tlsSock.prependOnceListener?.("secureConnect", () => {
          const peer = tlsSock.getPeerCertificate?.(true);
          const verified = verifyPinnedCertificate(peer?.raw, expectedPin, now());
          if (!verified.ok) {
            const msg = verified.reason === "cert_expired"
              ? "The peer TLS certificate is not valid at the current time."
              : verified.reason === "missing_cert"
                ? "The peer did not present a TLS certificate."
                : "The peer TLS certificate SHA-256 fingerprint does not match the pinned fingerprint.";
            const err = new A2aTlsError(verified.reason, msg);
            req.destroy(err);
            fail(err);
          }
        });
      });

      req.on("error", (err) => fail(err));
      if (bodyBytes !== undefined && bodyBytes.byteLength > 0) req.write(bodyBytes);
      req.end();
    });
  }, { preconnect: () => undefined }) as typeof fetch;
}
