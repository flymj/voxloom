import { expect, test } from "bun:test";
import { projectWorkerRunEvents } from "../src/app.ts";
import type { RuntimePort } from "../src/dispatch/dispatcher.ts";

test("worker stream projection preserves class receivers for replay, intake and runtime getters", async () => {
  class PrivateRuntime {
    #marker = "owned-runtime";
    get marker() { return this.#marker; }
    async prepareForegroundReplay() { expect(this.#marker).toBe("owned-runtime"); return null; }
    async supportsImageInput() { return this.#marker === "owned-runtime"; }
    async hasPendingQuestion() { return this.#marker !== "owned-runtime"; }
    async resolveIntake(): Promise<never> { expect(this.#marker).toBe("owned-runtime"); throw new Error("synthetic-intake-reached"); }
    async run(...[_input, options]: Parameters<RuntimePort["run"]>) {
      expect(this.#marker).toBe("owned-runtime");
      await options?.onOutput?.({ kind: "delta", outputId: "output", delta: "answer", sequence: 1, occurredAt: 1 });
      return { correlationId: "task", runtimeRunId: "runtime", runtimeSessionId: "session", status: "completed" as const, resultText: "answer", errorText: "" };
    }
  }
  const base = new PrivateRuntime();
  const envelopes: unknown[] = [];
  const projected = projectWorkerRunEvents(base, { sendRunEvents(envelope) { envelopes.push(envelope); return true; } });
  expect(await projected.prepareForegroundReplay?.("inbox")).toBeNull();
  expect(projected.prepareForegroundReplay).toBe(projected.prepareForegroundReplay);
  expect(await projected.supportsImageInput?.("model")).toBe(true);
  expect(await projected.hasPendingQuestion?.("scope")).toBe(false);
  expect((projected as RuntimePort & { marker: string }).marker).toBe("owned-runtime");
  await expect(projected.resolveIntake({} as Parameters<RuntimePort["resolveIntake"]>[0])).rejects.toThrow("synthetic-intake-reached");
  await projected.run({ correlationId: "task", sessionScopeId: "personal:task", workspaceId: "workspace", instructionRevision: 1,
    requestedCapabilities: [], instructions: [], modelId: "model", message: "question" });
  expect(envelopes).toHaveLength(1);
});
