import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import { resolveKnowLoomScopeSources } from "./endpoint.ts";
import { isBareKbId } from "./kb-ref.ts";
import { KnowLoomBridge } from "./knowloom-bridge.ts";
import { parseKnowloomCatalog } from "./kb-briefs.ts";
import { KnowledgeShareError } from "./knowledge-shares.ts";

export interface KnowledgeOffer {
  kbId: string;
  name: string;
  discoverable: boolean;
}

type KnowledgeMetadata = { kbId: string; name: string };

/** Root only: read the owner's own tenant source, including unbuilt KBs.
 * Borrowed/provisioned sources are never enumerated. */
export async function listOwnerKnowledge(paths: VoxLoomPaths, owner: string): Promise<KnowledgeMetadata[]> {
  const tenant = prepareAccountTenant(paths, owner).paths;
  const source = resolveKnowLoomScopeSources(tenant, CredentialStore.open(tenant.credentialsFile)).self;
  if (source === null) return [];
  const bridge = new KnowLoomBridge({ endpoint: source.url, ...(source.token === null ? {} : { authorization: source.token }), timeoutMs: 4_000 });
  const catalog = parseKnowloomCatalog(await bridge.listKbCatalogText());
  return catalog.filter((kb) => isBareKbId(kb.kbId)).map(({ kbId, name }) => ({ kbId, name }));
}

export class KnowledgeOfferService {
  constructor(private readonly options: {
    registry: Pick<Registry, "knowledgeOffers" | "accounts">;
    listOwnKbs: (owner: string) => Promise<readonly KnowledgeMetadata[]>;
  }) {}

  async list(owner: string): Promise<KnowledgeOffer[]> {
    this.#assertEnabled(owner);
    let kbs: readonly KnowledgeMetadata[];
    try { kbs = await this.options.listOwnKbs(owner); }
    catch { throw new KnowledgeShareError(503, "knowledge_unavailable", "Your knowledge bases could not be listed right now."); }
    this.#assertEnabled(owner);
    return kbs.filter((kb) => isBareKbId(kb.kbId)).map(({ kbId, name }) => ({
      kbId, name, discoverable: this.options.registry.knowledgeOffers().isDiscoverable(owner, kbId),
    }));
  }

  async discover(owner: string): Promise<KnowledgeMetadata[]> {
    this.#assertEnabled(owner);
    // Most accounts offer nothing. Do not probe their private catalogs at all.
    if (this.options.registry.knowledgeOffers().listDiscoverable(owner).length === 0) return [];
    return (await this.list(owner)).filter((kb) => kb.discoverable).map(({ kbId, name }) => ({ kbId, name }));
  }

  async set(owner: string, kbId: string, discoverable: boolean): Promise<KnowledgeOffer> {
    if (typeof discoverable !== "boolean") throw new KnowledgeShareError(400, "invalid_request", "discoverable must be a boolean.");
    if (!isBareKbId(kbId)) throw new KnowledgeShareError(400, "kb_not_owned", "Only your own knowledge bases can be offered.");
    const kb = (await this.list(owner)).find((kb) => kb.kbId === kbId);
    if (kb === undefined) throw new KnowledgeShareError(400, "kb_not_owned", "Only your own knowledge bases can be offered.");
    this.#assertEnabled(owner);
    this.options.registry.knowledgeOffers().set(owner, kbId, discoverable);
    return { ...kb, discoverable };
  }

  #assertEnabled(owner: string): void {
    if (this.options.registry.accounts().getUser(owner)?.enabled !== true) {
      throw new KnowledgeShareError(403, "owner_disabled", "The account is not enabled.");
    }
  }
}
