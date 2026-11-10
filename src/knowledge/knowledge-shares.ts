import { randomUUID } from "node:crypto";

import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import { isBareKbId, parseKbRef } from "./kb-ref.ts";
import {
  knowledgeSharePrincipal, type KnowledgeShare, type KnowledgeShareAudience,
} from "./knowledge-share-store.ts";
import { listVisibleKnowledge } from "./knowledge-visible-api.ts";

export const MAX_SHARE_KBS = 64;
const MAX_LABEL = 200;
const ORPHAN_GRACE_MS = 10 * 60 * 1000;

export class KnowledgeShareError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** A share as an owner (or the Console) sees it. Never carries the token or the KnowLoom principal. */
export interface KnowledgeShareView {
  shareId: string;
  kbIds: string[];
  audience: KnowledgeShareAudience;
  /** Human name of the receiving group; null for the platform audience. */
  audienceLabel: string | null;
  label: string;
  state: "active" | "withdrawn";
  createdAt: number;
  withdrawnAt: number | null;
}

export interface KnowledgeShareSupervise {
  /** Issues (or replaces) a KB-allowlisted token for `principal` on the owner's KnowLoom tenant; null when unavailable. */
  issue(accountId: string, principal: string, kbIds: readonly string[]): Promise<string | null>;
  /** True when the principal's token is gone at the source. */
  revoke(accountId: string, principal: string): Promise<boolean>;
}

export interface KnowledgeShareServiceOptions {
  registry: Pick<Registry, "knowledgeShares" | "accounts" | "getInstallation" | "getDiscovered" | "pruneInactiveKnowledgeEntries">;
  paths: VoxLoomPaths;
  supervise: KnowledgeShareSupervise;
  /** The ROOT credential store (the only one that holds `knowledge-share:*`). */
  credentials: CredentialStore;
  now?: () => number;
  /** Bare ids of the KBs visible in the owner's own `self` source. Defaults to the owner tenant's visible-knowledge listing. */
  listOwnKbs?: (ownerAccountId: string) => Promise<readonly string[]>;
}

function warn(message: string): void {
  process.stderr.write(`[voxloom] knowledge shares: ${message}\n`);
}

export class KnowledgeShareService {
  readonly #registry: KnowledgeShareServiceOptions["registry"];
  readonly #paths: VoxLoomPaths;
  readonly #supervise: KnowledgeShareSupervise;
  readonly #credentials: CredentialStore;
  readonly #now: () => number;
  readonly #listOwnKbs: (ownerAccountId: string) => Promise<readonly string[]>;
  #reconciling: Promise<void> | null = null;

  constructor(options: KnowledgeShareServiceOptions) {
    this.#registry = options.registry;
    this.#paths = options.paths;
    this.#supervise = options.supervise;
    this.#credentials = options.credentials;
    this.#now = options.now ?? Date.now;
    this.#listOwnKbs = options.listOwnKbs ?? (async (ownerAccountId) => {
      const tenant = prepareAccountTenant(this.#paths, ownerAccountId).paths;
      const visible = await listVisibleKnowledge({ paths: tenant, credentials: CredentialStore.open(tenant.credentialsFile) });
      return visible.kbs.filter((kb) => kb.source === "self").map((kb) => kb.kbId);
    });
  }

  list(ownerAccountId: string): KnowledgeShareView[] {
    return this.#registry.knowledgeShares().listByOwner(ownerAccountId).map((share) => this.#view(share));
  }

  async create(
    ownerAccountId: string,
    input: { kbIds: readonly string[]; audience: KnowledgeShareAudience; label?: string },
  ): Promise<KnowledgeShareView> {
    if (this.#registry.accounts().getUser(ownerAccountId)?.enabled !== true) {
      throw new KnowledgeShareError(403, "owner_disabled", "The account is not enabled.");
    }
    const kbIds = this.#validateKbIds(input.kbIds);
    const audience = this.#validateAudience(input.audience);
    const label = (input.label ?? "").trim();
    if (label.length > MAX_LABEL) throw new KnowledgeShareError(400, "invalid_request", "Label is too long.");

    let visible: readonly string[];
    try { visible = await this.#listOwnKbs(ownerAccountId); }
    catch { throw new KnowledgeShareError(503, "knowledge_unavailable", "Your knowledge bases could not be listed right now."); }
    const own = new Set(visible);
    if (kbIds.some((id) => !own.has(id))) {
      throw new KnowledgeShareError(400, "kb_not_owned", "Only knowledge bases in your own knowledge source can be shared.");
    }

    const shareId = randomUUID();
    const principal = knowledgeSharePrincipal(shareId);
    let token: string | null = null;
    try { token = await this.#supervise.issue(ownerAccountId, principal, kbIds); } catch { token = null; }
    if (token === null) throw new KnowledgeShareError(503, "token_unavailable", "The knowledge service could not issue a read token.");
    try {
      this.#credentials.putKnowledgeShare(shareId, { ownerAccountId, kbIds, audience, label, token });
      const share = this.#registry.knowledgeShares().create({ shareId, ownerAccountId, kbIds, audience, label, now: this.#now() });
      return this.#view(share);
    } catch (error) {
      // Nothing was recorded: do not leave a live token or a credential behind.
      try { this.#credentials.deleteKnowledgeShare(shareId); } catch { /* best effort */ }
      try { await this.#supervise.revoke(ownerAccountId, principal); } catch { /* best effort */ }
      throw error;
    }
  }

  /** Withdraws one of the owner's shares. Null when the share does not exist for this owner. */
  async withdraw(ownerAccountId: string, shareId: string): Promise<KnowledgeShareView | null> {
    const share = this.#registry.knowledgeShares().get(shareId);
    if (share === null || share.ownerAccountId !== ownerAccountId) return null;
    const view = this.#view(await this.#withdraw(share));
    this.#pruneEntries();
    return view;
  }

  /** A deleted self KB must disappear from every grant without revoking unrelated KBs. */
  async removeDeletedKb(owner: string, kbId: string): Promise<void> {
    const store = this.#registry.knowledgeShares();
    for (const share of store.listByOwner(owner)) {
      if (share.state !== "active") continue;
      const remaining = share.kbIds.filter(id => id !== kbId);
      if (remaining.length === 0) { await this.withdraw(owner, share.shareId); continue; }
      // Narrow the resolving credential first; retain the old row until this
      // succeeds so a cleanup retry still finds partially processed shares.
      const credential = this.#credentials.getKnowledgeShare(share.shareId);
      if (credential?.ownerAccountId === owner && JSON.stringify(credential.kbIds) !== JSON.stringify(remaining)) this.#credentials.putKnowledgeShare(share.shareId, { ...credential, kbIds: remaining });
      store.removeKb(owner, share.shareId, kbId);
    }
    this.#registry.pruneInactiveKnowledgeEntries();
  }

  /** Retries pending token deletions and withdraws shares whose owner was disabled. Safe to call on every tick. */
  reconcile(): Promise<void> {
    if (this.#reconciling !== null) return this.#reconciling;
    const run = this.#reconcile().catch(() => { warn("reconcile failed"); }).finally(() => { this.#reconciling = null; });
    this.#reconciling = run;
    return run;
  }

  async #reconcile(): Promise<void> {
    const store = this.#registry.knowledgeShares();
    const users = this.#registry.accounts();
    for (const share of store.listActive()) {
      if (users.getUser(share.ownerAccountId)?.enabled !== true) { await this.#withdraw(share); continue; }
      // K2: a group share whose installation no longer lists it (operator changed or cleared the source) has no reader left.
      // The grace window keeps a share that was just created, and not yet recorded by its confirm, alive.
      if (share.audience.kind === "installation" && this.#now() - share.createdAt > ORPHAN_GRACE_MS) {
        const entries = this.#registry.getInstallation(share.audience.installationId)?.shareSource?.knowledge ?? [];
        if (!entries.some((entry) => entry.shareId === share.shareId)) await this.#withdraw(share);
      }
    }
    this.#pruneEntries();
    for (const share of store.listPendingTokenRevocations()) await this.#revoke(share);
    // A credential without an active share would still be a live source: drop it.
    for (const shareId of this.#credentials.listKnowledgeShares().keys()) {
      if (store.get(shareId)?.state !== "active") this.#credentials.deleteKnowledgeShare(shareId);
    }
  }

  /** K2: confirmed group knowledge entries follow their share's state (withdrawn, owner disabled, gone): one rule for every path. */
  #pruneEntries(): void {
    try { this.#registry.pruneInactiveKnowledgeEntries(); } catch { warn("share-source prune failed"); }
  }

  async #withdraw(share: KnowledgeShare): Promise<KnowledgeShare> {
    const store = this.#registry.knowledgeShares();
    store.withdraw(share.shareId, this.#now());
    // The source disappears from resolution first; the KnowLoom token is deleted right after (double fence).
    this.#credentials.deleteKnowledgeShare(share.shareId);
    return await this.#revoke(store.get(share.shareId)!);
  }

  async #revoke(share: KnowledgeShare): Promise<KnowledgeShare> {
    const store = this.#registry.knowledgeShares();
    if (share.tokenPrincipal === null) return share;
    let gone = false;
    try { gone = await this.#supervise.revoke(share.ownerAccountId, share.tokenPrincipal); }
    catch { warn("token revoke failed"); }
    if (gone) store.markTokenRevoked(share.shareId);
    return store.get(share.shareId) ?? share;
  }

  #validateKbIds(raw: readonly string[]): string[] {
    if (!Array.isArray(raw) || raw.length === 0) throw new KnowledgeShareError(400, "invalid_request", "Choose at least one knowledge base.");
    if (raw.length > MAX_SHARE_KBS) throw new KnowledgeShareError(400, "invalid_request", `At most ${MAX_SHARE_KBS} knowledge bases can be shared at once.`);
    const ids: string[] = [];
    for (const ref of raw) {
      if (isBareKbId(ref)) { if (!ids.includes(ref)) ids.push(ref); continue; }
      if (parseKbRef(ref) !== null) throw new KnowledgeShareError(400, "kb_not_owned", "Only knowledge bases in your own knowledge source can be shared.");
      throw new KnowledgeShareError(400, "invalid_request", "A knowledge base id is invalid.");
    }
    return ids;
  }

  #validateAudience(audience: KnowledgeShareAudience): KnowledgeShareAudience {
    if (audience?.kind === "platform") return { kind: "platform" };
    if (audience?.kind === "installation" && typeof audience.installationId === "string" && audience.installationId !== "") {
      if (this.#registry.getInstallation(audience.installationId) === null) {
        throw new KnowledgeShareError(404, "audience_not_found", "The receiving group does not exist.");
      }
      return { kind: "installation", installationId: audience.installationId };
    }
    throw new KnowledgeShareError(400, "invalid_request", "audience must be platform or an installation.");
  }

  #view(share: KnowledgeShare): KnowledgeShareView {
    let audienceLabel: string | null = null;
    if (share.audience.kind === "installation") {
      const installation = this.#registry.getInstallation(share.audience.installationId);
      audienceLabel = installation === null ? share.audience.installationId
        : this.#registry.getDiscovered(installation.connectionId, installation.conversationId)?.displayName ?? installation.conversationId;
    }
    return {
      shareId: share.shareId, kbIds: [...share.kbIds], audience: share.audience, audienceLabel, label: share.label,
      state: share.state, createdAt: share.createdAt, withdrawnAt: share.withdrawnAt,
    };
  }
}
