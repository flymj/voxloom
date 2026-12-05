import { createHash } from "node:crypto";
import { isAbsolute, join, normalize } from "node:path";
import { z } from "zod";
import { verifyFixedFile } from "../accounts/personal-tools/dws-binary.ts";
import { pluginDigestSchema, pluginPackageRefSchema, pluginRelativePathSchema, type PluginDependencyBindingRef, type StoredPluginPackage } from "./model.ts";

const target = {
  sha256: pluginDigestSchema, executable: z.boolean(),
  platform: z.enum(["aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd"]),
  arch: z.enum(["arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64", "s390", "s390x", "x64"]),
};
const externalPath = z.string().min(1).max(4096).refine(path => isAbsolute(path) && normalize(path) === path && !/[\x00-\x1f\x7f-\x9f]/u.test(path), "Expected canonical absolute dependency path");
export const pluginDependencyAssetSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("external"), path: externalPath, ...target }).strict(),
  z.object({ source: z.literal("managed"), path: pluginRelativePathSchema, ...target }).strict(),
]);
export const pluginDependencyBindingsSchema = z.record(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), pluginDependencyAssetSchema)
  .refine(value => Object.keys(value).length <= 128, "Too many dependency slots");
export type PluginDependencyAsset = z.infer<typeof pluginDependencyAssetSchema>;
/** Host-only verified mapping: path is always absolute, including package and managed assets. */
export type ResolvedPluginDependency = Omit<PluginDependencyAsset, "source"> & {source:"package"|"managed"|"external"};
export type PluginDependencyBindings = z.infer<typeof pluginDependencyBindingsSchema>;
export interface PluginDependencyBinding { ref: PluginDependencyBindingRef; packageRef: StoredPluginPackage["ref"]; bindings: PluginDependencyBindings }

/** Candidates may be partial; only full, verified sets can be selected. Paths remain host-private. */
export function createDependencyBinding(pkg: StoredPluginPackage, input: unknown): PluginDependencyBinding {
  const bindings = pluginDependencyBindingsSchema.parse(input);
  const ordered: PluginDependencyBindings = {};
  for (const id of Object.keys(bindings).sort()) {
    const asset = bindings[id]!;
    const slot = pkg.definition.dependencies.find(dependency => dependency.id === id && dependency.source === "deployment");
    if (!slot || slot.executable !== asset.executable) throw new Error(`Unknown or incompatible deployment dependency slot: ${id}`);
    ordered[id] = asset;
  }
  const packageRef = pluginPackageRefSchema.parse(pkg.ref);
  const ref = createHash("sha256").update(JSON.stringify({ packageRef, bindings: ordered })).digest("hex");
  return { ref, packageRef, bindings: ordered };
}
export function assertBindingPackage(pkg: StoredPluginPackage, binding: PluginDependencyBinding): void {
  if (JSON.stringify(pluginPackageRefSchema.parse(pkg.ref)) !== JSON.stringify(pluginPackageRefSchema.parse(binding.packageRef))) throw new Error("Dependency binding belongs to a different package");
  if (createDependencyBinding(pkg, binding.bindings).ref !== binding.ref) throw new Error("Invalid dependency binding identity");
}
/** Every use rechecks the exact capture; null never falls forward to the current selection. */
export function verifyDeploymentDependencies(pkg: StoredPluginPackage, binding: PluginDependencyBinding | null, managedRoot: string): Record<string, ResolvedPluginDependency> {
  if (binding) assertBindingPackage(pkg, binding);
  const resolved: Record<string, ResolvedPluginDependency> = {};
  for (const slot of pkg.definition.dependencies) {
    if (slot.source !== "deployment") continue;
    const asset = binding?.bindings[slot.id];
    if (!asset) throw new Error(`Unconfigured deployment dependency: ${slot.id}`);
    if (asset.platform !== process.platform || asset.arch !== process.arch) throw new Error(`Incompatible deployment dependency target: ${slot.id}`);
    const path = asset.source === "external" ? asset.path : join(managedRoot, asset.path);
    // Existence, safety and executability only: the recorded sha256 identifies the binding, it never gates readiness.
    const result = verifyFixedFile({path, executable:asset.executable, canonical:true});
    if (!result.ok) throw new Error(`Missing or unusable deployment dependency: ${slot.id} (${result.reason})`);
    resolved[slot.id] = {...asset, path};
  }
  return resolved;
}
