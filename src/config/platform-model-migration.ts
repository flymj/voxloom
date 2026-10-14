import { rpcServer } from "@aerie/agent-core";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalDigest } from "../coding/canonical-digest.ts";
import {
  planPlatformModels,
  type PlatformModelPlan,
} from "./platform-model-plan.ts";
import {
  readProvisionsRoot,
  withProviderProvision,
  writeProvisionsRoot,
  type VoxLoomProvisions,
} from "./provisions.ts";
import {
  enablePlatformModelProjection,
  readPlatformModelReferences,
  readPlatformModelSyncStatus,
  syncPlatformModels,
  withPlatformModelLock,
  type PlatformModelSyncStatus,
} from "./platform-model-sync.ts";
const journalPath = (root: string) =>
  join(root, "runtime/platform-model-migration.pending.json");
const receiptPath = (root: string) =>
  join(root, "runtime/platform-model-migration.json");
function privateJson(path: string, value: unknown) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}
function rootOnly() {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1")
    throw Error("platform_root_required");
}
function source(root: string) {
  let snapshot: Record<string, unknown>, keys: Record<string, string>;
  try {
    snapshot = JSON.parse(
      readFileSync(join(root, "runtime/runtime-models.json"), "utf8"),
    );
    keys = JSON.parse(
      readFileSync(join(root, "runtime/runtime-credentials.json"), "utf8"),
    );
  } catch {
    throw Error("platform_model_source_invalid");
  }
  const provisions = readProvisionsRoot(root),
    references = readPlatformModelReferences(root);
  return {
    snapshot: {
      ...snapshot,
      credentialStoreDigest: canonicalDigest(keys),
    } as Record<string, unknown>,
    keys,
    provisions,
    references,
  };
}
export async function previewPlatformModelMigration(
  root: string,
): Promise<PlatformModelPlan> {
  rootOnly();
  return withPlatformModelLock(root, async () => {
    if (existsSync(journalPath(root)))
      return JSON.parse(readFileSync(journalPath(root), "utf8"))
        .plan as PlatformModelPlan;
    const { snapshot, provisions, references } = source(root);
    return planPlatformModels({ snapshot, provisions, references });
  });
}
interface Journal {
  plan: PlatformModelPlan;
  before: VoxLoomProvisions;
  after: VoxLoomProvisions;
  seed: Record<string, unknown>;
  legacyCredentials: string[];
  credentialAccounts: string[];
  credentialDigest: string;
}
export async function applyPlatformModelMigration(
  root: string,
  expectedDigest: string,
  hooks: { afterProvisions?: () => void; afterEnable?: () => void } = {},
): Promise<PlatformModelSyncStatus> {
  rootOnly();
  return withPlatformModelLock(root, async () => {
    if (existsSync(receiptPath(root))) {
      const receipt = JSON.parse(readFileSync(receiptPath(root), "utf8"));
      if (receipt.sourceDigest !== expectedDigest) {
        const current = source(root);
        if (planPlatformModels(current).sourceDigest !== expectedDigest)
          throw Error("platform_model_plan_stale");
      }
      return syncPlatformModels({
        root,
        references: readPlatformModelReferences(root),
        locked: true,
      });
    }
    let journal: Journal;
    if (existsSync(journalPath(root))) {
      journal = JSON.parse(readFileSync(journalPath(root), "utf8"));
      if (
        journal.plan.sourceDigest !== expectedDigest ||
        canonicalDigest(
          readPlatformModelReferences(root).sort((a, b) =>
            JSON.stringify(a).localeCompare(JSON.stringify(b)),
          ),
        ) !== canonicalDigest(journal.plan.references)
      )
        throw Error("platform_model_plan_stale");
      if (readPlatformModelSyncStatus(root).state !== "applied") {
        const keys = source(root).keys;
        if (
          canonicalDigest(
            Object.fromEntries(
              journal.credentialAccounts
                .filter((k) => Object.hasOwn(keys, k))
                .map((k) => [k, keys[k]]),
            ),
          ) !== journal.credentialDigest
        )
          throw Error("platform_model_plan_stale");
      }
      const current = readProvisionsRoot(root);
      if (
        ![
          canonicalDigest(journal.before),
          canonicalDigest(journal.after),
        ].includes(canonicalDigest(current))
      )
        throw Error("platform_model_plan_stale");
    } else {
      const input = source(root),
        plan = planPlatformModels(input);
      if (plan.sourceDigest !== expectedDigest)
        throw Error("platform_model_plan_stale");
      if (readPlatformModelSyncStatus(root).state !== "unmanaged")
        throw Error("platform_models_already_managed");
      let after = input.provisions;
      for (const p of plan.registerProviders) {
        const provider = (
          input.snapshot.providers as Record<string, Record<string, unknown>>
        )[p.providerId]!;
        const ref = String(provider.credential_ref ?? "");
        if (!ref.startsWith("file:") || !input.keys[ref.slice(5)])
          throw Error("platform_model_credential_unavailable");
        const format = provider.api_format;
        if (
          format !== "openai" &&
          format !== "openai-responses" &&
          format !== "anthropic"
        )
          throw Error("platform_model_format_unsupported");
        after = withProviderProvision(after, {
          ...p,
          baseUrl: String(provider.base_url ?? ""),
          apiKey: input.keys[ref.slice(5)]!,
          apiFormat: format,
          ...(provider.request_profile === "standard" ||
          provider.request_profile === "opencode-zen"
            ? { requestProfile: provider.request_profile }
            : {}),
        });
      }
      journal = {
        plan,
        credentialAccounts: Object.keys(input.keys),
        credentialDigest: canonicalDigest(input.keys),
        legacyCredentials: Object.values(
          input.snapshot.providers as Record<string, Record<string, unknown>>,
        ).map((p) => String(p.credential_ref ?? "")),
        before: input.provisions,
        after,
        seed: {
          providers: Object.fromEntries(plan.providerIds.map((id) => [id, {}])),
          catalog: Object.fromEntries(
            plan.bindings.map((b) => [b.modelId, b.entry]),
          ),
        },
      };
      mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 });
      privateJson(journalPath(root), journal);
    }
    writeProvisionsRoot(root, journal.after);
    hooks.afterProvisions?.();
    enablePlatformModelProjection(root, journal.seed);
    hooks.afterEnable?.();
    const status = await syncPlatformModels({
      root,
      references: readPlatformModelReferences(root),
      locked: true,
      allowMigration: true,
    });
    if (status.state !== "applied") throw Error("platform_models_pending");
    await rpcServer.collectUnreferencedPlatformCredentials(
      join(root, "runtime"),
      journal.legacyCredentials,
    );
    privateJson(receiptPath(root), {
      sourceDigest: journal.plan.sourceDigest,
      providerIds: journal.plan.providerIds,
      modelIds: journal.plan.bindings.map((b) => b.modelId),
      removeProviderIds: journal.plan.removeProviderIds,
      appliedRevision: status.appliedRevision,
    });
    rmSync(journalPath(root));
    return status;
  });
}
