import {
  readProvisionsStateRoot,
  readSharedProvisionsRoot,
  type ProvisionsState,
  type SharedProviderProvision,
} from "../config/provisions.ts";

export interface ManagedProviderProvision {
  provision: SharedProviderProvision;
  state: ProvisionsState["providers"][string];
}

/** Only previously applied, still shared providers belong to the platform. */
export function readManagedProviderProvisions(root: string): ManagedProviderProvision[] {
  try {
    const state = readProvisionsStateRoot(root);
    if (state === null) return [];
    return readSharedProvisionsRoot(root).providers.flatMap(provision => {
      const known = Object.hasOwn(state.providers, provision.providerId) ? state.providers[provision.providerId] : undefined;
      return known !== undefined && provision.models.length > 0 ? [{ provision, state: known }] : [];
    });
  } catch {
    // Private providers must remain usable when shared metadata is unavailable.
    return [];
  }
}

export function provisionModelProviderConnection(root: string) {
  // Capture this parent's connection once. Other parents can rewrite the shared
  // Runtime config, but cannot redirect this Runtime to their listener/token.
  const url = process.env.VOXLOOM_LLM_PROXY_URL?.trim().replace(/\/+$/u, "") ?? "";
  const token = process.env.VOXLOOM_LLM_PROXY_TOKEN?.trim() ?? "";
  return (providerId: string): { baseUrl: string; apiKey: string } | undefined => {
    if (url === "" || token === "") return undefined;
    // Runtime starts before provisions are applied, so membership is resolved
    // late and revoked providers stop receiving the platform connection.
    if (!readManagedProviderProvisions(root).some(item => item.provision.providerId === providerId)) return undefined;
    return { baseUrl: `${url}/p/${providerId}`, apiKey: token };
  };
}
