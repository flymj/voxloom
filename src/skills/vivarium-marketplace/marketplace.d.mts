export interface CatalogEntry {
  entryId: string;
  kind: "skill" | "tui-plugin";
  path: string;
  installPath: string;
  description: string;
  aliases: string[];
  taskWords: string[];
  examples: { prompt: string; expected: string }[];
  dependencies: string[];
}

export interface MarketplacePackage {
  packageId: string;
  kind: "plugin" | "standalone-skill" | "tui-plugin";
  version: string | null;
  path: string;
  displayName: string;
  description: string;
  owner: string;
  category: string;
  aliases: string[];
  taskWords: string[];
  entries: CatalogEntry[];
  hosts: Record<string, { status: "unverified" | "verified" | "unsupported"; reason: string; manifest?: string }>;
  source: { kind: string; path: string; revision?: string; repository?: string; lockPath?: string };
  components: string[];
}

export interface MarketplaceCatalog {
  schemaVersion: 1;
  packages: MarketplacePackage[];
}

export interface CatalogSnapshot {
  revision: string;
  source: string;
  cacheDir: string;
  catalog: MarketplaceCatalog;
}

export function loadCatalog(source: string, options: {cacheDir: string; refresh?: boolean}): Promise<CatalogSnapshot>;
export function searchCatalog(catalog: MarketplaceCatalog, query?: string): MarketplacePackage[];
export function materializePackage(snapshot: CatalogSnapshot, packageId: string, destination: string): Promise<void>;
export function searchCatalogEntries(catalog: MarketplaceCatalog, query?: string): {pkg: MarketplacePackage; entry: CatalogEntry}[];
