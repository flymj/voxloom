// One registry for the subsystems that sit outside the two main lines
// (DingTalk and Workbench, which are always on and are not features).
// Disabled features keep their code and their stored rows; every face of them
// (adapters, routes, CLI, schedulers, Console pages) is gated on featureEnabled().

export const FEATURES = [
  "channel:feishu",
  "channel:pzone",
  "channel:chat",
  "channel:board",
  "a2a",
  "qca",
  "teams",
  "announcements",
  "routines",
  "ops",
  "coding-pipeline",
  // Minimal group memory (default): installation profile injection, 记住/查看/撤销/恢复 commands, maintenance and a read-only Console 群档案.
  "group-memory-basic",
  // Full group memory (opt-in): observer, Dream, group_memory tool, candidates, 👍/👎 learning, digests; implies group-memory-basic.
  "group-memory",
  "personal-memory",
  "memory-observation-retrieval",
  // Host-observed tool/resource outcomes (failed/recovered) remembered per target and injected as MEMORY_OUTCOMES.
  "outcome-memory",
  // External-task connector (default off): polls connector instances and runs claimed external tasks as personal Agent tasks.
  "task-connector",
] as const;

export type Feature = (typeof FEATURES)[number];

// DingTalk and Workbench are always on. The personal memory stores ship with
// them, so `personal-memory` is part of the main line rather than an opt-in.
// `a2a` and `qca` are main line too: every deployment is expected to offer A2A
// publication and QCA delegation; an unconfigured QCA endpoint stays "unused".
export const MAIN_LINE: readonly Feature[] = ["a2a", "group-memory-basic", "outcome-memory", "personal-memory", "qca"];
export const ALL: readonly Feature[] = FEATURES;

export const FEATURE_DISABLED_MESSAGE = "该功能未在本构建中启用（VOXLOOM_FEATURES）";

// Replaced by `bun build --define VOXLOOM_FEATURES=...` in compiled binaries.
declare const VOXLOOM_FEATURES: string;

export type FeatureSource = "build" | "env" | "test-default" | "default" | "override";

export function parseFeatures(raw: string): Feature[] {
  const text = raw.trim();
  if (text === "all") return [...ALL];
  if (text === "") return [];
  const out = new Set<Feature>();
  for (const part of text.split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (name === "all") return [...ALL];
    if (!(FEATURES as readonly string[]).includes(name)) {
      throw new Error(`unknown feature in VOXLOOM_FEATURES: ${name}`);
    }
    out.add(name as Feature);
  }
  return [...out];
}

let override: readonly Feature[] | null = null;

function resolve(): { features: readonly Feature[]; source: FeatureSource } {
  if (override !== null) return { features: override, source: "override" };
  if (typeof VOXLOOM_FEATURES === "string") {
    return { features: parseFeatures(VOXLOOM_FEATURES), source: "build" };
  }
  const env = process.env["VOXLOOM_FEATURES"];
  if (env !== undefined) return { features: parseFeatures(env), source: "env" };
  if (process.env["NODE_ENV"] === "test") return { features: ALL, source: "test-default" };
  return { features: MAIN_LINE, source: "default" };
}

/** `group-memory` (full) implies `group-memory-basic`. */
function withImplied(features: readonly Feature[]): readonly Feature[] {
  return features.includes("group-memory") && !features.includes("group-memory-basic") ? [...features, "group-memory-basic"] : features;
}

export function featureEnabled(feature: Feature): boolean {
  return withImplied(resolve().features).includes(feature);
}

/** Minimal group memory: on with `group-memory-basic`, and implied by the full `group-memory`. */
export function groupMemoryBasicEnabled(): boolean {
  return featureEnabled("group-memory-basic");
}

export function enabledFeatures(): Feature[] {
  return [...withImplied(resolve().features)].sort();
}

// Snapshot for modules that want a constant; prefer enabledFeatures() in code
// that must follow withFeatures().
export const FEATURES_ENABLED: readonly Feature[] = enabledFeatures();

export function describeFeatures(): string {
  const { features, source } = resolve();
  const list = [...features].sort();
  return list.length === 0
    ? `none (main line only; source: ${source})`
    : `${list.join(", ")} (source: ${source})`;
}

// Test seam: run fn with an explicit feature list.
export function withFeatures<T>(features: readonly Feature[], fn: () => T): T {
  const previous = override;
  override = [...features];
  let restoreNow = true;
  try {
    const result = fn();
    if (result instanceof Promise) {
      restoreNow = false;
      return result.finally(() => {
        override = previous;
      }) as T;
    }
    return result;
  } finally {
    if (restoreNow) override = previous;
  }
}

const PROVIDER_FEATURE: Record<string, Feature | undefined> = {
  feishu: "channel:feishu",
  pzone: "channel:pzone",
  chat: "channel:chat",
  board: "channel:board",
};

export function providerFeature(provider: string): Feature | undefined {
  return PROVIDER_FEATURE[provider];
}

export function providerEnabled(provider: string): boolean {
  const feature = PROVIDER_FEATURE[provider];
  return feature === undefined || featureEnabled(feature);
}

export class FeatureDisabledError extends Error {
  readonly code = "feature_disabled";
  constructor(readonly feature: Feature) {
    super(`feature_disabled: ${feature}. ${FEATURE_DISABLED_MESSAGE}`);
  }
}

export function requireFeature(feature: Feature): void {
  if (!featureEnabled(feature)) throw new FeatureDisabledError(feature);
}
