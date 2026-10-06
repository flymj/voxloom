import { expect, test } from "bun:test";

import { CodingTaskExecutorRouter } from "../src/coding/executor-router.ts";
import type { CodingTaskExecutor } from "../src/coding/task-scheduler.ts";
import { RuntimeHostError } from "../src/runtime/runtime-host.ts";

type Input = Parameters<CodingTaskExecutor["execute"]>[0];

function spy() {
  const calls: Input[] = [];
  const executor: CodingTaskExecutor = {
    async execute(input) { calls.push(input); return {} as never; },
  };
  return { calls, executor };
}

const input = (executorKind: string) => ({ task: { executorKind, executorIdentity: "" } }) as unknown as Input;

test("disabled router never starts the local Runtime or Aerie executor and refuses non-retryably", async () => {
  const runtime = spy();
  const aerie = spy();
  const qca = spy();
  const router = new CodingTaskExecutorRouter({
    localExecutionDisabled: true,
    runtime: { identity: "runtime", executor: runtime.executor },
    aerie: { identity: "", executor: aerie.executor },
    qca: { identity: "", executor: qca.executor },
  });
  for (const kind of ["runtime", "aerie"]) {
    const error = await router.execute(input(kind)).catch((value) => value);
    expect(error).toBeInstanceOf(RuntimeHostError);
    expect(error.code).toBe("local_execution_disabled");
    expect(error.retryable).toBe(false);
  }
  expect(runtime.calls).toHaveLength(0);
  expect(aerie.calls).toHaveLength(0);
  // A remote delegate runs on another machine and is not a local execution.
  await router.execute(input("qca"));
  expect(qca.calls).toHaveLength(1);
});

test("default router is unchanged", async () => {
  const runtime = spy();
  const router = new CodingTaskExecutorRouter({ runtime: { identity: "runtime", executor: runtime.executor } });
  await router.execute(input("runtime"));
  expect(runtime.calls).toHaveLength(1);
});
