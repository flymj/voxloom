// SDK 1.4.2: listing the owner's library skills (Agent API revision 4, `librarySkills`), pinned to the generated contract.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAgentClient, supportsLibrarySkills, type LibrarySkill, type Meta } from "../sdk/agent-client/src/index.ts";
import { AGENT_API_LIBRARY_SKILLS } from "../src/agents/api/contract.ts";

const contract = JSON.parse(readFileSync(join(resolve(import.meta.dir, ".."), "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));

test("listLibrarySkills calls GET /skills; the capability, the route and the row keys are in the contract", async () => {
  const skills: LibrarySkill[] = [{ name: "pdf-reader", description: "reads pdf", level: "read" }];
  const seen: string[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => { seen.push(`${init.method ?? "GET"} ${new URL(input).pathname}`); return Response.json({ skills }); }) as unknown as typeof fetch;
  const api = createAgentClient({ origin: "http://h:1", token: "vlu_tok", fetch: fetchImpl });
  expect(await api.listLibrarySkills!()).toEqual(skills);
  expect(seen).toEqual(["GET /api/agent/v1/skills"]);
  expect(contract.routes.some((route: { method: string; path: string }) => route.method === "GET" && route.path === "/skills")).toBe(true);
  expect(contract.capabilities.librarySkills).toBe(true);
  expect(supportsLibrarySkills({ capabilities: contract.capabilities } as unknown as Meta)).toBe(true);
  expect(supportsLibrarySkills({ capabilities: {} } as unknown as Meta)).toBe(false);
  expect(contract.librarySkills.rowKeys).toEqual([...AGENT_API_LIBRARY_SKILLS.rowKeys]);
  expect(contract.librarySkills.levels).toEqual(["read", "write", "high"]);
});
