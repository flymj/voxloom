// The two ends of a migration talk over one pair of pipes: JSON lines, some followed by exactly `bytes` raw bytes.
import type { Readable, Writable } from "node:stream";
import { MigrationError } from "./state.ts";

const LINE_MAX = 1 << 20;

export class Wire {
  readonly #input: AsyncIterator<Buffer>;
  readonly #output: Writable;
  #rest: Buffer = Buffer.alloc(0);
  #broken = false;

  constructor(input: Readable, output: Writable) {
    this.#input = input[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    this.#output = output;
    output.on("error", () => { this.#broken = true; });
  }

  async #more(): Promise<void> {
    const next = await this.#input.next().catch(() => ({ done: true as const, value: undefined }));
    if (next.done === true) throw new MigrationError("the connection to the other server was lost");
    this.#rest = this.#rest.length === 0 ? next.value : Buffer.concat([this.#rest, next.value]);
  }

  async receive(): Promise<Record<string, unknown> & { type: string }> {
    for (;;) {
      const end = this.#rest.indexOf(10);
      if (end >= 0) {
        const line = this.#rest.subarray(0, end).toString("utf8");
        this.#rest = this.#rest.subarray(end + 1);
        let message: { type?: unknown; message?: unknown };
        // A shell that greets on every connection would otherwise look like a damaged transfer.
        try { message = JSON.parse(line) as typeof message; } catch { throw new MigrationError(`the other server answered with something else: ${line.slice(0, 200)}`); }
        if (message.type === "error") throw new MigrationError(String(message.message));
        return message as Record<string, unknown> & { type: string };
      }
      if (this.#rest.length > LINE_MAX) throw new MigrationError("the other server answered with something else");
      await this.#more();
    }
  }

  async receiveBytes(bytes: number, sink: (chunk: Buffer) => void): Promise<void> {
    let left = bytes;
    while (left > 0) {
      if (this.#rest.length === 0) await this.#more();
      const chunk = this.#rest.subarray(0, left);
      this.#rest = this.#rest.subarray(chunk.length);
      left -= chunk.length;
      sink(chunk);
    }
  }

  async sendBytes(chunk: Uint8Array): Promise<void> {
    if (this.#broken || !this.#output.writable) throw new MigrationError("the connection to the other server was lost");
    await new Promise<void>((done, fail) => { this.#output.write(chunk, error => { if (error) { this.#broken = true; fail(new MigrationError("the connection to the other server was lost")); } else done(); }); });
  }

  async send(message: { type: string; [key: string]: unknown }): Promise<void> { await this.sendBytes(Buffer.from(`${JSON.stringify(message)}\n`)); }

  async receiveJson(bytes: number): Promise<unknown> {
    const parts: Buffer[] = [];
    await this.receiveBytes(bytes, chunk => { parts.push(chunk); });
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }
}

/** Progress, one JSON object per line on standard error, at most about once a second for bytes. */
export class Progress {
  #done = 0;
  #at = 0;
  constructor(private readonly report: (event: Record<string, unknown>) => void, private readonly step: string, private readonly total: number) { report({ event: step, bytes: 0, total }); }
  add = (bytes: number): void => {
    this.#done += bytes;
    if (Date.now() - this.#at < 1000) return;
    this.#at = Date.now();
    this.report({ event: this.step, bytes: this.#done, total: this.total });
  };
}
