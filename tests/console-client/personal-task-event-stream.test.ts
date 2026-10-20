import { describe, expect, test } from "bun:test";
import { STAGE_TEXT } from "../../src/accounts/personal-tools/run-events/model.ts";
import {
  eventPage, foldEvent, foldPage, followEventStream, initialStreamState, STAGE_LABELS,
  type LoggedEventView, type StreamEventView, type StreamViewState,
} from "../../src/admin/console/client/features/personal-tasks/event-stream.ts";

const logged = (readSeq: number, event: StreamEventView): LoggedEventView => ({ readSeq, at: 1_800_000_000_000 + readSeq, event });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const httpError = (status: number): Error => Object.assign(new Error(`request failed (${status})`), { status });

describe("bounded full-text parsing", () => {
  test.each(["body.delta", "body.commit"] as const)("parses a complete long %s, including its tail", kind => {
    const text = `${"A".repeat(70_000)}END-MARKER`;
    const event = kind === "body.delta" ? { kind, outputId: "o", delta: text } : { kind, outputId: "o", text };
    const parsed = eventPage({ events: [logged(1, event)], next: null });
    expect(parsed.events[0]?.event).toEqual(event);
  });

  test.each(["body.delta", "body.commit"] as const)("accepts the body cap and rejects an oversized %s", kind => {
    const event = (text: string): StreamEventView => kind === "body.delta" ? { kind, outputId: "o", delta: text } : { kind, outputId: "o", text };
    const atCap = "A".repeat(1_048_576);
    expect(eventPage({ events: [logged(1, event(atCap))], next: null }).events[0]?.event).toEqual(event(atCap));
    expect(() => eventPage({ events: [logged(1, event(`${atCap}EXCESS`))], next: null })).toThrow("Invalid events");
  });

  test("accumulated deltas stop explicitly at the body cap without changing the last view", () => {
    const start = foldEvent(initialStreamState(), logged(1, { kind: "body.start", outputId: "o" }));
    const text = "A".repeat(1_048_576);
    const admitted = foldEvent(start, logged(2, { kind: "body.delta", outputId: "o", delta: text }));
    expect(() => { foldEvent(admitted, logged(3, { kind: "body.delta", outputId: "o", delta: "EXCESS" })); }).toThrow("run_event_body_limit");
    expect(admitted.candidate).toBe(text);
    expect(admitted.cursor).toBe(2);
  });

  test("replay reserves a complete final body after the source retained-text budget", () => {
    let state = initialStreamState();
    const paragraph = "A".repeat(1_048_576);
    for (const [index, outputId] of ["a", "b", "c", "d"].entries()) state = foldEvent(state, logged(index + 1, { kind: "body.commit", outputId, text: paragraph }));
    const final = `${"F".repeat(1_048_566)}END-MARKER`;
    state = foldEvent(state, logged(5, { kind: "body.commit", outputId: "final", text: final }));
    state = foldEvent(state, logged(6, { kind: "body.start", outputId: "candidate" }));
    expect(() => { foldEvent(state, logged(7, { kind: "body.delta", outputId: "candidate", delta: "EXCESS" })); }).toThrow("run_event_body_limit");
    expect(state.committed).toHaveLength(5);
    expect(state.candidate).toBe("");
    expect(state.cursor).toBe(6);
    const complete = foldEvent(state, logged(7, { kind: "terminal", code: "completed", resultOutputId: "final" }));
    expect(complete.terminal?.resultText).toBe(final);
  });

  test("a repeated output id replaces its paragraph while preserving commit order", () => {
    let state = foldPage(initialStreamState(), [
      logged(1, { kind: "body.commit", outputId: "2", text: "same" }),
      logged(2, { kind: "body.commit", outputId: "1", text: "same" }),
      logged(3, { kind: "body.commit", outputId: "third", text: "third paragraph" }),
    ]);
    state = foldEvent(state, logged(4, { kind: "body.commit", outputId: "1", text: "replacement" }));
    expect(state.committed).toEqual(["same", "replacement", "third paragraph"]);
    expect(state.committedById).toEqual({ "2": "same", "1": "replacement", third: "third paragraph" });
  });

  test("repeated commits cannot exhaust the replay budget by duplicating the same output", () => {
    let state = initialStreamState();
    const paragraph = "A".repeat(1_048_576);
    for (let seq = 1; seq <= 7; seq++) state = foldEvent(state, logged(seq, { kind: "body.commit", outputId: "o", text: paragraph }));
    expect(state.committed).toHaveLength(1);
    expect(state.committed[0]).toBe(paragraph);
  });
});

describe("foldEvent", () => {
  test("status and stage codes become view text", () => {
    let state = foldEvent(initialStreamState(), logged(1, { kind: "status", code: "running" }));
    expect(state.status).toBe("running");
    state = foldEvent(state, logged(2, { kind: "stage", code: "tool_batch" }));
    expect(state.stageText).toBe("正在执行步骤");
    expect(state.stageText).not.toContain("正在核对");
    expect(state.cursor).toBe(2);
  });

  test("unknown stage code falls back to the raw code", () => {
    const state = foldEvent(initialStreamState(), logged(1, { kind: "stage", code: "future_stage" }));
    expect(state.stageText).toBe("future_stage");
  });

  test("client stage wording matches the server whitelist code by code", () => {
    for (const [code, text] of Object.entries(STAGE_TEXT)) expect(STAGE_LABELS[code]).toBe(text);
  });

  test("body start, deltas and commit build candidate then committed paragraph", () => {
    let state = initialStreamState();
    state = foldEvent(state, logged(1, { kind: "body.start", outputId: "o1" }));
    expect(state.candidate).toBe("");
    expect(state.candidateId).toBe("o1");
    state = foldEvent(state, logged(2, { kind: "body.delta", outputId: "o1", delta: "hello " }));
    state = foldEvent(state, logged(3, { kind: "body.delta", outputId: "o1", delta: "world" }));
    expect(state.candidate).toBe("hello world");
    state = foldEvent(state, logged(4, { kind: "body.commit", outputId: "o1", text: "hello world" }));
    expect(state.committed).toEqual(["hello world"]);
    expect(state.candidate).toBeNull();
    expect(state.candidateId).toBeNull();
  });

  test("body reset clears only the current candidate", () => {
    let state = initialStreamState();
    state = foldEvent(state, logged(1, { kind: "body.start", outputId: "o1" }));
    state = foldEvent(state, logged(2, { kind: "body.delta", outputId: "o1", delta: "draft" }));
    state = foldEvent(state, logged(3, { kind: "body.reset", outputId: "o1", reasonCode: "superseded" }));
    expect(state.candidate).toBeNull();
    expect(state.candidateId).toBeNull();
    state = foldEvent(state, logged(4, { kind: "body.delta", outputId: "o1", delta: "stale" }));
    expect(state.candidate).toBeNull();
    state = foldEvent(state, logged(5, { kind: "body.start", outputId: "o2" }));
    state = foldEvent(state, logged(6, { kind: "body.delta", outputId: "o2", delta: "fresh" }));
    expect(state.candidate).toBe("fresh");
  });

  test("deltas for another output id are ignored", () => {
    let state = initialStreamState();
    state = foldEvent(state, logged(1, { kind: "body.start", outputId: "o1" }));
    state = foldEvent(state, logged(2, { kind: "body.delta", outputId: "o2", delta: "other" }));
    expect(state.candidate).toBe("");
  });

  test("question text is surfaced", () => {
    const state = foldEvent(initialStreamState(), logged(1, { kind: "question", text: "which one?" }));
    expect(state.question).toBe("which one?");
  });

  test("terminal resolves result text from the committed paragraph", () => {
    let state = initialStreamState();
    state = foldEvent(state, logged(1, { kind: "body.commit", outputId: "o1", text: "final answer" }));
    state = foldEvent(state, logged(2, { kind: "terminal", code: "completed", resultOutputId: "o1" }));
    expect(state.terminal).toEqual({ code: "completed", resultText: "final answer" });
  });

  test("terminal without result output has null result text", () => {
    const state = foldEvent(initialStreamState(), logged(1, { kind: "terminal", code: "cancelled" }));
    expect(state.terminal).toEqual({ code: "cancelled", resultText: null });
  });

  test("duplicate and out-of-order read seqs are skipped", () => {
    const base = foldEvent(initialStreamState(), logged(5, { kind: "status", code: "running" }));
    const dup = foldEvent(base, logged(5, { kind: "status", code: "queued" }));
    expect(dup.status).toBe("running");
    expect(dup.cursor).toBe(5);
    const old = foldEvent(base, logged(3, { kind: "question", text: "ignored" }));
    expect(old.question).toBeNull();
    expect(old.cursor).toBe(5);
  });
});

describe("foldPage", () => {
  test("folds events in order and advances the cursor", () => {
    const state = foldPage(initialStreamState(), [
      logged(1, { kind: "status", code: "running" }),
      logged(2, { kind: "stage", code: "reply_started" }),
      logged(3, { kind: "body.start", outputId: "o1" }),
      logged(4, { kind: "body.delta", outputId: "o1", delta: "text" }),
    ]);
    expect(state.status).toBe("running");
    expect(state.stageText).toBe("正在生成回复");
    expect(state.stageText).not.toContain("正在核对");
    expect(state.candidate).toBe("text");
    expect(state.cursor).toBe(4);
  });
});

describe("followEventStream", () => {
  test("pages from the cursor until terminal and then stops", async () => {
    const calls: number[] = [];
    const loader = async (after: number) => {
      calls.push(after);
      if (after === 0) return { events: [logged(1, { kind: "status", code: "running" }), logged(2, { kind: "body.start", outputId: "o1" })], next: 2 };
      if (after === 2) return { events: [logged(3, { kind: "body.delta", outputId: "o1", delta: "hi" })], next: 3 };
      return { events: [logged(4, { kind: "terminal", code: "completed" })], next: null };
    };
    const states: StreamViewState[] = [];
    const follow = followEventStream(loader, { alive: () => true, onState: state => states.push(state), followMs: 1 });
    for (let i = 0; i < 8 && calls.length < 3; i++) await flush();
    expect(calls).toEqual([0, 2, 3]);
    expect(states.at(-1)?.candidate).toBe("hi");
    expect(states.at(-1)?.terminal?.code).toBe("completed");
    const settled = calls.length;
    await flush(); await flush();
    expect(calls.length).toBe(settled);
    follow.stop();
  });

  test("resumes from a supplied cursor", async () => {
    const calls: number[] = [];
    const loader = async (after: number) => {
      calls.push(after);
      return { events: [logged(after + 1, { kind: "terminal", code: "failed" })], next: null };
    };
    const start: StreamViewState = { ...initialStreamState(), cursor: 5 };
    followEventStream(loader, { state: start, alive: () => true, onState: () => {} });
    await flush();
    expect(calls).toEqual([5]);
  });

  test("reports expired pages and stops", async () => {
    const errors: string[] = [];
    let calls = 0;
    const loader = async () => { calls++; throw httpError(410); };
    followEventStream(loader, { alive: () => true, onState: () => {}, followMs: 1, onPageError: kind => errors.push(kind) });
    await flush(); await flush(); await flush();
    expect(errors).toEqual(["expired"]);
    expect(calls).toBe(1);
  });

  test("reports forbidden reads and stops", async () => {
    const errors: string[] = [];
    let calls = 0;
    const loader = async () => { calls++; throw httpError(403); };
    followEventStream(loader, { alive: () => true, onState: () => {}, followMs: 1, onPageError: kind => errors.push(kind) });
    await flush(); await flush(); await flush();
    expect(errors).toEqual(["forbidden"]);
    expect(calls).toBe(1);
  });

  test("a page that repeats or rewinds the cursor is a failed read, not a silent refold", async () => {
    const errors: string[] = []; const calls: number[] = [];
    const loader = async (after: number) => {
      calls.push(after);
      return after === 0 ? { events: [logged(1, { kind: "status", code: "running" })], next: 1 } : { events: [logged(1, { kind: "status", code: "running" })], next: null };
    };
    followEventStream(loader, { alive: () => true, onState: () => {}, followMs: 1, onPageError: kind => errors.push(kind) });
    await flush(); await flush(); await flush();
    expect(calls).toEqual([0, 1]); expect(errors).toEqual(["failed"]);
  });

  test("reports transient failures and stops", async () => {
    const errors: string[] = [];
    let calls = 0;
    const loader = async () => { calls++; throw httpError(500); };
    followEventStream(loader, { alive: () => true, onState: () => {}, followMs: 1, onPageError: kind => errors.push(kind) });
    await flush(); await flush(); await flush();
    expect(errors).toEqual(["failed"]);
    expect(calls).toBe(1);
  });

  test("one refresh pages at most twelve times and the next resumes from the cursor", async () => {
    const calls: number[] = [];
    const loader = async (after: number) => {
      calls.push(after);
      return { events: [logged(after + 1, { kind: "stage", code: "tool_batch" })], next: after + 1 };
    };
    const follow = followEventStream(loader, { alive: () => true, onState: () => {}, followMs: 1 });
    for (let i = 0; i < 40 && calls.length < 12; i++) await flush();
    expect(calls.length).toBe(12);
    expect(calls[0]).toBe(0);
    expect(calls[11]).toBe(11);
    for (let i = 0; i < 40 && calls.length < 13; i++) await flush();
    expect(calls[12]).toBe(12);
    follow.stop();
  });

  test("dead panels never load or schedule", async () => {
    const calls: number[] = [];
    const loader = async (after: number) => { calls.push(after); return { events: [], next: null }; };
    followEventStream(loader, { alive: () => false, onState: () => {} });
    await flush();
    expect(calls).toEqual([]);
  });

  test("stop cancels the next scheduled refresh", async () => {
    const calls: number[] = [];
    const loader = async (after: number) => { calls.push(after); return { events: [], next: null }; };
    const follow = followEventStream(loader, { alive: () => true, onState: () => {}, followMs: 1 });
    await flush();
    follow.stop();
    const settled = calls.length;
    await flush(); await flush();
    expect(calls.length).toBe(settled);
  });
});
