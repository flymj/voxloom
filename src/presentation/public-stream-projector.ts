import {
  isCodeFenceLine,
  mayBecomeCodeFenceLine,
  type PublicPathPolicy,
} from "./public-path-policy.ts";

export class PublicStreamProjector {
  #buffer = "";
  #insideFence = false;

  constructor(private readonly policy: PublicPathPolicy) {}

  push(delta: string): string {
    this.#buffer += delta;
    let output = "";
    while (true) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      // The fence line itself is markup, so it is always projected as prose.
      const fence = isCodeFenceLine(line);
      const context = { insideCodeBlock: fence ? false : this.#insideFence };
      if (fence) this.#insideFence = !this.#insideFence;
      output += `${this.policy.sanitize(line, context)}\n`;
    }
    // A fragment that is (or may still become) a fence line waits for its
    // newline, so the toggle below stays the only place fence state changes.
    if (mayBecomeCodeFenceLine(this.#buffer)) return output;
    const context = { insideCodeBlock: this.#insideFence };
    const candidate = this.policy.streamCandidateStart(this.#buffer);
    if (candidate < 0) {
      output += this.policy.sanitize(this.#buffer, context);
      this.#buffer = "";
    } else if (candidate > 0) {
      output += this.policy.sanitize(this.#buffer.slice(0, candidate), context);
      this.#buffer = this.#buffer.slice(candidate);
    }
    return output;
  }

  finish(): string {
    const danglingFence = isCodeFenceLine(this.#buffer);
    const output = this.policy.sanitize(this.#buffer, {
      insideCodeBlock: danglingFence ? false : this.#insideFence,
    });
    this.#buffer = "";
    return output;
  }

  reset(): void {
    this.#buffer = "";
    this.#insideFence = false;
  }
}
