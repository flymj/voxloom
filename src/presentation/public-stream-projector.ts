import type { PublicPathPolicy } from "./public-path-policy.ts";

export class PublicStreamProjector {
  #buffer = "";

  constructor(private readonly policy: PublicPathPolicy) {}

  push(delta: string): string {
    this.#buffer += delta;
    let output = "";
    while (true) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      output += `${this.policy.sanitize(line)}\n`;
    }
    const candidate = this.policy.streamCandidateStart(this.#buffer);
    if (candidate < 0) {
      output += this.policy.sanitize(this.#buffer);
      this.#buffer = "";
    } else if (candidate > 0) {
      output += this.policy.sanitize(this.#buffer.slice(0, candidate));
      this.#buffer = this.#buffer.slice(candidate);
    }
    return output;
  }

  finish(): string {
    const output = this.policy.sanitize(this.#buffer);
    this.#buffer = "";
    return output;
  }

  reset(): void {
    this.#buffer = "";
  }
}
