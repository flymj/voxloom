import type { AgentBackend, AgentRef } from "../../sdk/agent-client/src/index.ts";

/** One Agent with its conversations to another engine, as a client does it; `stopAfter` turns it ends early, like a lost connection. */
export async function moveAgent(from: { client: AgentBackend; agent: AgentRef }, there: AgentBackend, stopAfter = Infinity) {
  const here = from.client;
  const source = { accountId: from.agent.ownerAccountId, agentId: from.agent.agentId };
  const file = await here.exportBundle!(from.agent, { memory: "agent+person", knowledge: "describe" });
  const agent = await there.transferAgent!(file.bytes, { ...source, computer: "书房的 Mac" });
  const upload = async (bytes: Uint8Array) => (await there.uploadFile!({ name: "file", mediaType: "application/octet-stream", bytes })).uploadId;
  let sent = 0;
  for (let after: string | undefined; ;) {
    const page = await here.transferRuns!(source.agentId, after === undefined ? {} : { after });
    const missing = new Set(await there.missingTransferRuns!(source, page.runs));
    for (const run of page.runs.filter(item => missing.has(item.runId))) {
      if (sent >= stopAfter) return { agent, sent };
      const files: string[] = [], artifacts: string[] = [];
      for (const index of run.files.keys()) files.push(await upload(await here.transferRunFile!(run.runId, index)));
      for (const item of run.artifacts) artifacts.push(await upload((await here.getRunArtifactContent!(run.runId, item.revisionId)).bytes));
      const taken = await there.transferRun!(source, run, { files, artifacts });
      if (taken.state !== "imported") throw new Error("a missing run was there already");
      sent += 1;
    }
    if (page.next === null) return { agent, sent };
    after = page.next;
  }
}
