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
  acquirePlatformReferenceFence,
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
    keys = existsSync(join(root, "runtime/runtime-credentials.json"))
      ? JSON.parse(
          readFileSync(join(root, "runtime/runtime-credentials.json"), "utf8"),
        )
      : {};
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
function safePlan(input: ReturnType<typeof source>): PlatformModelPlan {
  const plan = planPlatformModels(input),
    serialized = JSON.stringify(plan);
  const needles = [
    ...Object.values(input.keys),
    ...input.provisions.providers.flatMap((p) => [p.apiKey, p.baseUrl]),
    ...Object.values(
      (input.snapshot.providers ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
    ).map((p) => String(p.base_url ?? "")),
  ].filter(Boolean);
  const values: unknown[] = [];
  const visit = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
    else values.push(v);
  };
  visit(plan);
  if (
    needles.some((n) =>
      n.length >= 8 ? serialized.includes(n) : values.includes(n),
    )
  )
    throw Error("platform_model_preview_sensitive");
  return plan;
}
export async function previewPlatformModelMigration(
  root: string,
): Promise<PlatformModelPlan> {
  rootOnly();
  return withPlatformModelLock(root, async () => {
    if (existsSync(journalPath(root)))
      return JSON.parse(readFileSync(journalPath(root), "utf8"))
        .plan as PlatformModelPlan;
    return safePlan(source(root));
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
    const release = await acquirePlatformReferenceFence(root);
    try {
      if (existsSync(receiptPath(root))) {
        const receipt = JSON.parse(readFileSync(receiptPath(root), "utf8"));
        if (receipt.sourceDigest !== expectedDigest) {
          const current = source(root);
          if (safePlan(current).sourceDigest !== expectedDigest)
            throw Error("platform_model_plan_stale");
        }
        return syncPlatformModels({
          root,
          references: readPlatformModelReferences(root),
          locked: true,
          fenced: true,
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
          plan = safePlan(input);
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
          if (ref && (!ref.startsWith("file:") || !input.keys[ref.slice(5)]))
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
            apiKey: ref ? input.keys[ref.slice(5)]! : "",
            runtimeSettings: Object.fromEntries(
              [
                "chat_endpoint",
                "responses_endpoint",
                "messages_endpoint",
                "timeout_seconds",
                "stream_timeout_seconds",
              ]
                .filter((k) => provider[k] !== undefined)
                .map((k) => [k, provider[k]]),
            ),
            apiFormat: format,
            ...(provider.request_profile === "standard" ||
            provider.request_profile === "opencode-zen" || provider.request_profile === "opencode-go"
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
            providers: Object.fromEntries(
              plan.providerIds.map((id) => [id, {}]),
            ),
            catalog: Object.fromEntries(
              plan.bindings.map((b) => [b.modelId, b.entry]),
            ),
          },
        };
        const providers = Object.fromEntries(
          after.providers.map((p) => [
            p.providerId,
            {
              ...(p.runtimeSettings ?? {}),
              label: p.label,
              base_url: p.baseUrl,
              api_key: p.apiKey,
              api_format: p.apiFormat,
              ...(p.requestProfile
                ? { request_profile: p.requestProfile }
                : {}),
            },
          ]),
        );
        rpcServer.validatePlatformModelProjection({
          providers,
          catalog: journal.seed.catalog,
          revision: canonicalDigest({
            providers,
            catalog: journal.seed.catalog,
          }),
          expected_revision: null,
        });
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
        fenced: true,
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
    } finally {
      release();
    }
  });
}
