// https archive skill source: policy (https only, same-host redirects, size cap, timeout) with an injected fetch (no TLS fixture exists).
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { createAgentSkillSourceResolver, type SkillArchiveFetch } from "../src/skills/agent-skill-source.ts";
import { buildTarGz, buildZip, SKILL_MD } from "./helpers/archive-builders.ts";

const subjectId = "11111111-1111-4111-8111-111111111111";
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function paths() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-archive-test-"))); roots.push(root);
  const p = resolvePaths(join(root, "data")); mkdirSync(p.root);
  return p;
}
const zipBytes = () => buildZip([{ name: "SKILL.md", data: SKILL_MD() }, { name: "notes.md", data: "n" }]);
const respond = (body: Uint8Array | string, init: ResponseInit = {}) => new Response(body, init);
const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });
const resolve = (fetchImpl: SkillArchiveFetch, source: string, extra: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
  createAgentSkillSourceResolver(paths(), { fetch: fetchImpl, ...options }).resolve({ subjectId, source, signal: new AbortController().signal, ...extra });

describe("https archive source", () => {
  test("downloads, hashes and extracts a zip; metadata records url and sha256", async () => {
    const bytes = zipBytes(); const calls: string[] = [];
    const result = await resolve(async (url, init) => { calls.push(url); expect(init.redirect).toBe("manual"); return respond(bytes); }, "https://skills.example/pack/x.zip");
    expect(result.provenance).toEqual({ kind: "archive", source: "https://skills.example/pack/x.zip", sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(readFileSync(join(result.path, "SKILL.md"), "utf8")).toContain("name:");
    await result.cleanup?.(); expect(existsSync(result.path)).toBe(false);
  });
  test("tar.gz and tgz urls, and subdirectory of a repository-style archive", async () => {
    const tgz = buildTarGz([{ name: "repo-main/skills/a/SKILL.md", data: SKILL_MD() }, { name: "repo-main/README.md", data: "r" }]);
    for (const url of ["https://h.example/a.tar.gz", "https://h.example/a.tgz"]) {
      const result = await resolve(async () => respond(tgz), url, { subdirectory: "skills/a" });
      expect(readFileSync(join(result.path, "SKILL.md"), "utf8")).toContain("name:");
      expect(existsSync(join(result.path, "README.md"))).toBe(false);
      await result.cleanup?.();
    }
    await expect(resolve(async () => respond(tgz), "https://h.example/a.tgz", { subdirectory: "skills/missing" })).rejects.toThrow("SKILL.md");
  });
  test("non-https archive urls are refused as skill_source_denied and never fetched", async () => {
    let fetched = 0;
    await expect(resolve(async () => { fetched += 1; return respond(zipBytes()); }, "http://h.example/x.zip")).rejects.toThrow("skill_source_denied");
    expect(fetched).toBe(0);
    await expect(resolve(async () => respond(zipBytes()), "https://u:p@h.example/x.zip")).rejects.toThrow("skill_source_denied");
  });
  test("redirects: same host https up to three; cross host, downgrade and a fourth hop are refused", async () => {
    const bytes = zipBytes();
    const chain = (hops: number): SkillArchiveFetch => async url => {
      const n = Number(new URL(url).searchParams.get("n") ?? "0");
      return n < hops ? redirect(`/x.zip?n=${n + 1}`) : respond(bytes);
    };
    expect((await resolve(chain(3), "https://h.example/x.zip")).provenance.kind).toBe("archive");
    await expect(resolve(chain(4), "https://h.example/x.zip")).rejects.toThrow("skill_source_denied");
    await expect(resolve(async () => redirect("https://other.example/x.zip"), "https://h.example/x.zip")).rejects.toThrow("skill_source_denied");
    await expect(resolve(async () => redirect("http://h.example/x.zip"), "https://h.example/x.zip")).rejects.toThrow("skill_source_denied");
    await expect(resolve(async () => redirect("https://h.example:8443/x.zip"), "https://h.example/x.zip")).rejects.toThrow("skill_source_denied");
  });
  test("size cap by content-length and by streamed bytes", async () => {
    const big = new Uint8Array(2048);
    await expect(resolve(async () => respond(big, { headers: { "content-length": "999999999" } }), "https://h.example/x.zip", {}, { archiveMaxBytes: 1024 * 1024 })).rejects.toThrow("1 MiB");
    const stream = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(512)); }, });
    await expect(resolve(async () => new Response(stream), "https://h.example/x.zip", {}, { archiveMaxBytes: 1024 * 1024 })).rejects.toThrow("1 MiB");
  });
  test("timeout aborts a hung download", async () => {
    const hung: SkillArchiveFetch = (_url, init) => new Promise((_ok, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason)));
    await expect(resolve(hung, "https://h.example/x.zip", {}, { archiveTimeoutMs: 50 })).rejects.toThrow();
  });
  test("HTTP errors and non-archive bytes fail without leaving a package", async () => {
    await expect(resolve(async () => respond("nope", { status: 404 }), "https://h.example/x.zip")).rejects.toThrow("404");
    await expect(resolve(async () => respond("not a zip at all"), "https://h.example/x.zip")).rejects.toThrow();
  });
});
