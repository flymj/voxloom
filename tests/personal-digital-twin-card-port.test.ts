import { expect, test } from "bun:test";
import { parseTwinCardCreate, parseTwinCardUpdate, twinCardCreateArgv, twinCardUpdateArgv } from "../src/accounts/personal-tools/digital-twin/card-port.ts";

test("card create argv is host-built and contains no caller-supplied flags", () => {
  expect(twinCardCreateArgv({ conversationId: "room", content: "处理中", flowStatus: 1 })).toEqual([
    "chat", "+messages-send-card", "--group", "room", "--content", "处理中", "--flow-status", "1", "-f", "json",
  ]);
  expect(() => twinCardCreateArgv({ conversationId: "room", content: "", flowStatus: 1 })).toThrow();
  expect(() => twinCardCreateArgv({ conversationId: "room", content: "x", flowStatus: 6 as never })).toThrow();
});

test("card update argv uses only the stored biz id and bounded content", () => {
  expect(twinCardUpdateArgv({ bizId: "biz-1", content: "最终答案", flowStatus: 3 })).toEqual([
    "chat", "+messages-update-card", "--biz-id", "biz-1", "--content", "最终答案", "--flow-status", "3", "-f", "json",
  ]);
  expect(() => twinCardUpdateArgv({ bizId: "bad id", content: "x", flowStatus: 3 })).toThrow();
});

test("create parsing accepts only a bounded biz id", () => {
  expect(parseTwinCardCreate(JSON.stringify({ bizId: "biz-1" }))).toEqual({ status: "created", bizId: "biz-1" });
  expect(parseTwinCardCreate(JSON.stringify({ result: { bizId: "biz-2" } }))).toEqual({ status: "created", bizId: "biz-2" });
  expect(parseTwinCardCreate(JSON.stringify({ success: false, message: "denied" }))).toMatchObject({ status: "failed" });
  expect(parseTwinCardCreate(JSON.stringify({ result: {} }))).toMatchObject({ status: "unknown" });
  expect(parseTwinCardCreate("not-json")).toMatchObject({ status: "unknown" });
  expect(parseTwinCardCreate(JSON.stringify({ bizId: "x".repeat(513) }))).toMatchObject({ status: "unknown" });
});

test("update parsing distinguishes success from a definitive failure", () => {
  expect(parseTwinCardUpdate(JSON.stringify({ success: true }))).toEqual({ status: "updated" });
  expect(parseTwinCardUpdate(JSON.stringify({ result: true }))).toEqual({ status: "updated" });
  expect(parseTwinCardUpdate(JSON.stringify({ success: false, message: "denied" }))).toMatchObject({ status: "failed" });
  expect(parseTwinCardUpdate(JSON.stringify({ result: false }))).toMatchObject({ status: "failed" });
  expect(parseTwinCardUpdate("not-json")).toMatchObject({ status: "unknown" });
});
