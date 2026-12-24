import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sampleActivity, readActivity, startActivity } from "../src/observability/log-activity.ts";
import { groupActivity } from "../src/admin/group-log-activity.ts";

const now = Date.parse("2026-12-21T02:00:00Z");
test("only confirmed groups contribute to group totals, with one identifier across installations", async () => {
  const { root } = await fixture();
  const ids = ["group-a", "group-b", "direct", "unknown"];
  const registry = {
    listInstallations: () => ids.map(id => ({ installationId: id, connectionId: id, provider: "dingtalk", conversationId: id === "group-b" ? "group-a" : id })),
    getDiscovered: (id: string, conversationId: string) => id === "unknown" ? null : ({
      provider: "dingtalk", conversationId, displayName: "研发群", conversationKind: id === "direct" ? "direct" : "group",
    }),
  };
  const line = JSON.stringify({ seq: 1, at: now, title: "private" }) + "\n";
  for (const id of ids) {
    const dir = join(root, "traces", "installations", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "run.jsonl"), line);
  }
  const read = () => groupActivity({ root } as never, registry as never, now);
  const data = await read();
  expect(data.rows).toHaveLength(1);
  expect(data.rows[0]).toMatchObject({ name: "研发群", date: "2026-12-21", count: 2, bytes: Buffer.byteLength(line) * 2 });
  expect(await read()).toEqual(data);
  expect(JSON.stringify(data)).not.toContain("private");
  expect(await readFile(join(root, "group-log-activity-v1.json"), "utf8")).not.toContain("研发群");
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "logstats-"));
  await mkdir(join(root, "logs"));
  return { root, file: join(root, "logs", "voxloom.log") };
}

test("calendar boundaries use UTC+8, Monday weeks and calendar months", async () => {
  const { root, file } = await fixture();
  const records = ["2026-11-30T15:59:59", "2026-11-30T16:00:00", "2026-12-20T15:59:59", "2026-12-20T16:00:00"];
  await writeFile(file, records.map(at => at + ".000Z INFO 测试\n").join(""));
  const result = await sampleActivity(root, now);
  expect(result.day.points).toHaveLength(14);
  expect(result.day.points.slice(-2).map(p => p.count)).toEqual([1, 1]);
  expect(result.week.points.at(-1)).toMatchObject({ label: "2026-12-21", count: 1 });
  expect(result.month.points.slice(-2).map(p => p.count)).toEqual([1, 3]);
  expect(result.day.sources[0]?.count).toBe(2);
  expect(result.month.sources[0]?.count).toBe(4);
});

test("rotation, restart and multiline UTF-8 records are counted once without saving raw data", async () => {
  const { root, file } = await fixture();
  const first = '2026-12-21T00:00:00.000Z {"component":"worker","level":"warn","msg":"private文字"}\n';
  const second = '2026-12-21T00:01:00.000Z ERROR private\n   stack\n';
  await writeFile(file, first);
  await sampleActivity(root, now);
  await appendFile(file, second);
  await rename(file, file + ".1");
  await writeFile(file, '2026-12-21T00:02:00.000Z {"component":"private","level":"warn"}');
  const initial = await sampleActivity(root, now);
  expect(initial.day.points.at(-1)).toMatchObject({ count: 2, bytes: Buffer.byteLength(first + second) });
  expect(initial.day.sources).toContainEqual({ source: "worker · warn", count: 1, bytes: Buffer.byteLength(first) });
  expect(initial.daily[0]).toMatchObject({ warnings: 1, warningBytes: Buffer.byteLength(first), count: 2 });
  await appendFile(file, "\n");
  const next = await sampleActivity(root, now);
  expect(next.day.points.at(-1)?.count).toBe(3);
  expect(next.gap).toBe(false);
  expect(await sampleActivity(root, now)).toEqual(next);
  expect(JSON.stringify(next)).not.toContain("private");
  expect(await readFile(join(root, "log-activity-v1.json"), "utf8")).not.toContain("private");
});

test("truncation flags gaps, retention expires old days even without new writes", async () => {
  const { root, file } = await fixture();
  await writeFile(file, "2026-12-21T00:00:00.000Z INFO before truncation\n");
  await sampleActivity(root, now);
  await writeFile(file, "2026-12-21T00:00:01.000Z INFO next\n");
  const next = await sampleActivity(root, now);
  expect(next.gap).toBe(true);
  expect(next.day.points.at(-1)?.count).toBe(2);
  const expired = await sampleActivity(root, now + 370 * 86400000);
  expect(expired.gap).toBe(false);
  expect(expired.month.sources).toHaveLength(0);
  const saved = JSON.parse(await readFile(join(root, "log-activity-v1.json"), "utf8"));
  expect(saved.days).toEqual({});
});

test("a link cannot expose unrelated log data and the sampler stops with its owner", async () => {
  const { root, file } = await fixture();
  await writeFile(join(root, "other"), "2026-12-21T00:00:00.000Z INFO private\n");
  await symlink(join(root, "other"), file);
  const stop = startActivity(root);
  try { expect(await readActivity(root)).toBeNull(); } finally { await stop(); }
  expect(readActivity(root)).toBeNull();
});
