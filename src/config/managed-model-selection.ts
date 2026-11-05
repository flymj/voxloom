import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Stored in an Agent's `modelId` when the creator did not name a model: the Agent follows
 * the platform's shared default and resolves it afresh at dispatch time. It is never a
 * Runtime catalog id, so a default change takes effect on the next run.
 */
export const PLATFORM_DEFAULT_MODEL_ID = "platform:default";

/** Called inside the same SQLite write transaction fenced by root removal. */
export function assertManagedModelSelection(
  root: string,
  selection: {
    kind?: string;
    modelId?: string | null;
    memoryModelId?: string | null;
    backupModelId?: string | null;
  },
) {
  if (!existsSync(join(root, "runtime/platform-model-projection.json"))) return;
  if (existsSync(join(root, "runtime/platform-model-migration.pending.json")))
    throw Error("platform_models_pending");
  try {
    const config = JSON.parse(
      readFileSync(join(root, "runtime/runtime-models.json"), "utf8"),
    );
    const provisions = JSON.parse(
      readFileSync(join(root, "provisions.json"), "utf8"),
    );
    for (const id of [
      // A local Agent that follows the platform default stores a sentinel, not a catalog id.
      !selection.kind || selection.kind === "local"
        ? selection.modelId === PLATFORM_DEFAULT_MODEL_ID ? null : selection.modelId
        : null,
      selection.memoryModelId,
      selection.backupModelId,
    ]) {
      if (!id) continue;
      const model = config.catalog?.[id];
      if (
        !model ||
        !provisions.providers.some(
          (p: { providerId: string; models: string[] }) =>
            p.providerId === model.provider &&
            p.models.includes(model.model ?? model.upstream_model),
        )
      )
        throw Error();
    }
  } catch {
    throw Error("platform_model_unavailable");
  }
}
