// The Agent API fixture as a process of its own, for a test that needs two servers: one process can hold only one Runtime.
// Prints one JSON line {origin, token, agent} and serves until its stdin closes.
import { runFixtureCleanups, setup } from "../agent-api-fixture.ts";

const { parent, token, agent } = await setup();
console.log(JSON.stringify({ origin: parent.origin, token, agent }));
await Bun.stdin.text();
await runFixtureCleanups();
process.exit(0);
