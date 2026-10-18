import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const handles: Registry[] = [];
afterEach(() => {
  for (const registry of handles.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-repo-leases-")));
  roots.push(root);
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path); handles.push(registry);
  const [a, b, c] = ["alpha", "bravo", "charlie"].map(name => {
    const rootPath = join(root, name); mkdirSync(rootPath);
    return { rootPath };
  });
  return { registry, root, path, a: a!, b: b!, c: c! };
}

describe("canonical repository lease sets", () => {
  test("acquires sorted canonical identities atomically across conversations and aliases", () => {
    const { registry, root, a, b, c, path } = fixture();
    const alias = join(root, "repo-alias"); symlinkSync(a.rootPath, alias);
    const second = Registry.open(path); handles.push(second);
    const leases = registry.acquireCodingRepositoryLeases({ repositoryIdentities: [b.rootPath, alias, a.rootPath], owner: "conversation-a:run", now: 100, leaseMs: 100 });
    expect(leases?.map(item => item.repositoryIdentity)).toEqual([a.rootPath, b.rootPath].sort());
    expect(second.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath, c.rootPath], owner: "conversation-b:run", now: 150, leaseMs: 100 })).toBeNull();
    expect(second.acquireCodingRepositoryLeases({ repositoryIdentities: [c.rootPath], owner: "third", now: 150, leaseMs: 100 })).toHaveLength(1);
    expect(second.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath, b.rootPath], owner: "conversation-b:run", now: 200, leaseMs: 100 })).toHaveLength(2);
  });

  test("renewal requires every live owned lease; stale owners cannot release a replacement", () => {
    const { registry, a, b } = fixture();
    const ids = [a.rootPath, b.rootPath];
    const args = { repositoryIdentities: ids, owner: "first", now: 100, leaseMs: 100 };
    registry.acquireCodingRepositoryLeases(args);
    expect(registry.renewCodingRepositoryLeases({ ...args, owner: "other", now: 150 })).toBeNull();
    expect(registry.renewCodingRepositoryLeases({ ...args, now: 150 })?.every(item => item.leaseUntil === 250)).toBe(true);
    registry.releaseCodingRepositoryLeases({ repositoryIdentities: [b.rootPath], owner: "first" });
    expect(registry.renewCodingRepositoryLeases({ ...args, now: 200 })).toBeNull();
    expect(registry.acquireCodingRepositoryLeases({ ...args, owner: "second", now: 250 })).toHaveLength(2);
    registry.releaseCodingRepositoryLeases({ repositoryIdentities: ids, owner: "first" });
    expect(registry.acquireCodingRepositoryLeases({ ...args, owner: "third", now: 260 })).toBeNull();
    expect(registry.renewCodingRepositoryLeases({ ...args, owner: "second", now: 350 })).toBeNull();
    registry.releaseCodingRepositoryLeases({ repositoryIdentities: ids, owner: "second" });
    expect(registry.acquireCodingRepositoryLeases({ ...args, owner: "third", now: 350 })).toHaveLength(2);
  });

  test("invalid lease requests do not create locks", () => {
    const { registry, a } = fixture();
    for (const repositoryIdentities of [[], ["relative"], [join(a.rootPath, "missing")]]) {
      expect(() => registry.acquireCodingRepositoryLeases({ repositoryIdentities, owner: "owner", now: 1, leaseMs: 10 })).toThrow();
    }
    expect(() => registry.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath], owner: "", now: 1, leaseMs: 10 })).toThrow();
    expect(() => registry.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath], owner: "owner", now: 1, leaseMs: 0 })).toThrow();
    expect(registry.acquireCodingRepositoryLeases({ repositoryIdentities: [a.rootPath], owner: "owner", now: 1, leaseMs: 10 })).toHaveLength(1);
  });
});
