import { expect, test } from "bun:test";
import { buildAerieBridgeContract } from "../src/contracts/aerie-bridge-contract.ts";

const JSON_PATH = "docs/contracts/voxloom-aerie-bridge.v1.json";
const REGENERATE = `Contract drift. Regenerate with:\n  bun -e 'import {buildAerieBridgeContract} from "./src/contracts/aerie-bridge-contract.ts"; console.log(JSON.stringify(await buildAerieBridgeContract(), null, 2))' > ${JSON_PATH}\nthen mirror it into Aerie contracts/voxloom-aerie-bridge.v1.json.`;

test("the committed VoxLoom-Aerie bridge contract matches the code", async () => {
  const built = await buildAerieBridgeContract();
  const committed = JSON.parse(await Bun.file(JSON_PATH).text());
  try { expect(built).toEqual(committed); } catch (error) { throw new Error(`${REGENERATE}\n${error instanceof Error ? error.message : String(error)}`); }
});

test("the contract lists the codes Aerie must handle", async () => {
  const json = JSON.parse(await Bun.file(JSON_PATH).text());
  const all = new Set<string>([...json.bridge.errorCodes, ...json.mcp.toolErrorCodes, ...json.chat.errorCodes]);
  for (const code of ["relogin_required", "agent_unavailable", "not_granted", "auth_required", "payload_too_large"]) {
    expect(all.has(code), `${code} missing from contract`).toBe(true);
  }
});
