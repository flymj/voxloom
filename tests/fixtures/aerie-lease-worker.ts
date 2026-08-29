import { appendFile } from "node:fs/promises";

import { AerieExecutionLease } from "../../src/aerie/execution-lease.ts";

const [lockFile, eventsFile, label, holdText] = process.argv.slice(2);
if (!lockFile || !eventsFile || !label || !holdText) {
  throw new Error("lease worker arguments are required");
}
const holdMs = Number(holdText);
const lease = new AerieExecutionLease({ lockFile, acquireTimeoutMs: 5_000 });
await lease.run("identity-1", async () => {
  await appendFile(eventsFile, `${label}:start\n`, "utf8");
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  await appendFile(eventsFile, `${label}:end\n`, "utf8");
});
