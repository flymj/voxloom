import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import type { AccountStore } from "../accounts/store.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import {
  distributeProvisions,
  readProvisionsRoot,
  readSharedProvisionsRoot,
  type KnowledgeProvision,
  type SharedKnowledgeProvision,
} from "../config/provisions.ts";
import { readTenantKnowLoomEndpoint } from "./endpoint.ts";

export const KNOWLEDGE_STATE_FILE = "knowledge-provisions-state.json";

export type KnowledgeTokenIssuer = (
  accountId: string,
  principal: string,
  kbIds: readonly string[],
) => Promise<string | null>;
export type KnowledgeTokenRevoker = (accountId: string, principal: string) => Promise<boolean>;

/**
 * Root-side record of what was issued. It deliberately holds only digests and
 * the source account needed to revoke; plaintext tokens live exclusively in the
 * target account's shared-provisions.json.
 */
const stateSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  rows: z.record(z.string(), z.object({
    accountId: z.string().min(1),
    knowledgeId: z.string().min(1),
    sourceAccountId: z.string().min(1),
    tokenDigest: z.string().min(1),
    kbIdsDigest: z.string().min(1),
  }).strict()),
}).strict();

type State = z.output<typeof stateSchema>;
type Row = State["rows"][string];

interface Desired {
  accountId: string;
  entry: KnowledgeProvision;
  kbIdsDigest: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const rowKey = (accountId: string, knowledgeId: string) => `${accountId}|${knowledgeId}`;
export const knowledgePrincipal = (accountId: string, knowledgeId: string) =>
  `voxloom:${accountId}:${knowledgeId}`;
const kbIdsDigest = (entry: KnowledgeProvision) =>
  sha256(JSON.stringify([entry.source.accountId, [...entry.kbIds].sort()]));

function warn(message: string): void {
  process.stderr.write(`[voxloom] knowledge provisions: ${message}\n`);
}

export class KnowledgeProvisioner {
  readonly #paths: VoxLoomPaths;
  readonly #registry: { accounts(): AccountStore };
  readonly #issue: KnowledgeTokenIssuer;
  readonly #revoke: KnowledgeTokenRevoker;
  /** accountId -> entitlements with plaintext tokens; refreshed by reconcile, hydrated lazily from account files. */
  readonly #memory = new Map<string, SharedKnowledgeProvision[]>();
  #queue: Promise<void> = Promise.resolve();

  constructor(options: {
    paths: VoxLoomPaths;
    registry: { accounts(): AccountStore };
    issue: KnowledgeTokenIssuer;
    revoke: KnowledgeTokenRevoker;
  }) {
    this.#paths = options.paths;
    this.#registry = options.registry;
    this.#issue = options.issue;
    this.#revoke = options.revoke;
  }

  /** Entitlements currently valid for an account, with tokens; empty when disabled or not in a matching group. */
  entitlements(accountId: string): SharedKnowledgeProvision[] {
    let desired: Map<string, Desired>;
    try { desired = this.#desired(accountId); } catch { return []; }
    if (desired.size === 0) return [];
    let held = this.#memory.get(accountId);
    if (held === undefined) {
      held = this.#hydrate(accountId);
      this.#memory.set(accountId, held);
    }
    return held
      .filter((item) => {
        const want = desired.get(item.knowledgeId);
        return want !== undefined && sha256(JSON.stringify([...want.entry.kbIds].sort())) ===
          sha256(JSON.stringify([...item.kbIds].sort()));
      })
      .map((item) => ({ ...item, kbIds: [...item.kbIds] }));
  }

  /** Number of accounts that currently hold a token for each knowledge entry. */
  distributedCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of Object.values(this.#readState().rows)) {
      counts.set(row.knowledgeId, (counts.get(row.knowledgeId) ?? 0) + 1);
    }
    return counts;
  }

  reconcile(): Promise<void> {
    return this.#enqueue(null);
  }

  reconcileAccount(accountId: string): Promise<void> {
    return this.#enqueue(accountId);
  }

  #enqueue(only: string | null): Promise<void> {
    const run = this.#queue.then(() => this.#run(only)).catch(() => {
      warn("reconcile failed");
    });
    this.#queue = run;
    return run;
  }

  #sourceRoot(sourceAccountId: string): string {
    return join(this.#paths.root, "users", sourceAccountId);
  }

  /** Entries this account is entitled to right now (account and source enabled, group intersects). */
  #desired(accountId: string): Map<string, Desired> {
    const accounts = this.#registry.accounts();
    const result = new Map<string, Desired>();
    if (accounts.getUser(accountId)?.enabled !== true) return result;
    const entries = readProvisionsRoot(this.#paths.root).knowledge;
    if (entries.length === 0) return result;
    const groups = new Set(accounts.groupsOf(accountId).map((group) => group.groupId));
    for (const entry of entries) {
      if (!entry.groupIds.some((groupId) => groups.has(groupId))) continue;
      if (accounts.getUser(entry.source.accountId)?.enabled !== true) continue;
      result.set(entry.knowledgeId, { accountId, entry, kbIdsDigest: kbIdsDigest(entry) });
    }
    return result;
  }

  #readState(): State {
    const path = join(this.#paths.root, KNOWLEDGE_STATE_FILE);
    if (!existsSync(path)) return { schemaVersion: 1, rows: {} };
    try {
      const parsed = stateSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (parsed.success) return parsed.data;
    } catch { /* fall through */ }
    warn("state file unreadable; tokens will be re-issued");
    return { schemaVersion: 1, rows: {} };
  }

  #writeState(state: State): void {
    const path = join(this.#paths.root, KNOWLEDGE_STATE_FILE);
    const text = `${JSON.stringify(stateSchema.parse(state), null, 2)}\n`;
    try { if (readFileSync(path, "utf8") === text) return; } catch { /* absent: write it */ }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
    writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  }

  /** Reads plaintext tokens back from the account file; only entries whose digest matches recorded state survive. */
  #hydrate(accountId: string): SharedKnowledgeProvision[] {
    let stored: SharedKnowledgeProvision[];
    try { stored = readSharedProvisionsRoot(join(this.#paths.root, "users", accountId)).knowledge; }
    catch { return []; }
    const rows = this.#readState().rows;
    return stored.filter((item) => {
      const row = rows[rowKey(accountId, item.knowledgeId)];
      return row !== undefined && row.tokenDigest === sha256(item.token);
    });
  }

  async #run(only: string | null): Promise<void> {
    const accounts = this.#registry.accounts();
    const state = this.#readState();
    // Nothing configured and nothing issued: skip every account scan (this runs on the console's 5s tick).
    if (Object.keys(state.rows).length === 0 && readProvisionsRoot(this.#paths.root).knowledge.length === 0) return;
    const touched = new Set<string>();
    const accountIds = new Set<string>(only === null ? accounts.listUsers().map((user) => user.userId) : [only]);
    for (const row of Object.values(state.rows)) {
      if (only === null || row.accountId === only) accountIds.add(row.accountId);
    }

    for (const accountId of accountIds) {
      let desired: Map<string, Desired>;
      try { desired = this.#desired(accountId); }
      catch { warn("provisions unreadable; skipping reconcile"); return; }
      const held = new Map((this.#memory.get(accountId) ?? this.#hydrate(accountId))
        .map((item) => [item.knowledgeId, item]));

      // Revoke what the account is no longer entitled to.
      for (const [key, row] of Object.entries(state.rows)) {
        if (row.accountId !== accountId) continue;
        const want = desired.get(row.knowledgeId);
        if (want !== undefined && want.entry.source.accountId === row.sourceAccountId) continue;
        let revoked = false;
        try { revoked = await this.#revoke(row.sourceAccountId, knowledgePrincipal(accountId, row.knowledgeId)); }
        catch { warn("revoke failed"); }
        if (!revoked) continue; // stays pending; retried next reconcile
        delete state.rows[key];
        held.delete(row.knowledgeId);
        touched.add(accountId);
      }

      for (const want of desired.values()) {
        const key = rowKey(accountId, want.entry.knowledgeId);
        const existing: Row | undefined = state.rows[key];
        const token = held.get(want.entry.knowledgeId);
        const endpoint = readTenantKnowLoomEndpoint(this.#sourceRoot(want.entry.source.accountId));
        if (endpoint.url === "") { warn("source tenant endpoint unavailable"); continue; }
        if (existing !== undefined && token !== undefined && existing.kbIdsDigest === want.kbIdsDigest
          && existing.sourceAccountId === want.entry.source.accountId) {
          // Unchanged entitlement: keep the token, only follow label/url drift.
          if (token.url !== endpoint.url || token.label !== want.entry.label) {
            held.set(want.entry.knowledgeId, { ...token, url: endpoint.url, label: want.entry.label });
            touched.add(accountId);
          }
          continue;
        }
        let issued: string | null = null;
        try {
          issued = await this.#issue(
            want.entry.source.accountId,
            knowledgePrincipal(accountId, want.entry.knowledgeId),
            want.entry.kbIds,
          );
        } catch { warn("issue failed"); }
        if (issued === null) continue; // pending; retried next reconcile
        state.rows[key] = {
          accountId,
          knowledgeId: want.entry.knowledgeId,
          sourceAccountId: want.entry.source.accountId,
          tokenDigest: sha256(issued),
          kbIdsDigest: want.kbIdsDigest,
        };
        held.set(want.entry.knowledgeId, {
          knowledgeId: want.entry.knowledgeId,
          label: want.entry.label,
          url: endpoint.url,
          token: issued,
          kbIds: [...want.entry.kbIds],
        });
        touched.add(accountId);
      }

      // Entries that are no longer desired must not linger in memory even if revoke is pending.
      for (const knowledgeId of [...held.keys()]) {
        if (!desired.has(knowledgeId)) { held.delete(knowledgeId); touched.add(accountId); }
      }
      this.#memory.set(accountId, [...held.values()]);
    }

    this.#writeState(state);
    for (const accountId of touched) {
      if (accounts.getUser(accountId) === null) continue;
      try {
        const layout = prepareAccountTenant(this.#paths, accountId);
        distributeProvisions(this.#paths.root, layout.root, { accountId, knowledge: (id) => this.entitlements(id) });
      } catch {
        warn("account provisions write failed");
      }
    }
  }
}
