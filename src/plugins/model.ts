import { isExtraDwsSlot } from "./account-slot.ts";
import { z } from "zod";
import { builtinSkillIndex } from "../skills/host-skills.ts";

const reservedNames = new Set(builtinSkillIndex().map(skill => skill.name));
const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const pluginIdSchema = identifier.refine(value => !reservedNames.has(value), "Reserved builtin name");
const skillNameSchema = identifier.refine(value => !reservedNames.has(value), "Reserved builtin name");
export const pluginSkillIdSchema = z.string().superRefine((value, context) => {
  const parts = value.split(":");
  if (parts.length !== 2 || !pluginIdSchema.safeParse(parts[0]).success || !skillNameSchema.safeParse(parts[1]).success) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Expected pluginId:skillName" });
  }
});
export type PluginId = z.infer<typeof pluginIdSchema>;
export type PluginSkillId = z.infer<typeof pluginSkillIdSchema>;

export const PLUGIN_INVENTORY_FILE = ".voxloom-package.json";
export const pluginRelativePathSchema = z.string().min(1).max(4096).refine(value => {
  const parts = value.split("/");
  return !/[\\:\x00-\x1f\x7f]/u.test(value)
    && parts.every(part => part !== "" && part !== "." && part !== "..")
    && parts[0] !== PLUGIN_INVENTORY_FILE;
}, "Expected a canonical package-relative file path");
const semver = z.string().max(200).regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/);
const text = z.string().trim().min(1).max(4096);
export const pluginDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const fieldBase = {
  key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/), label: text, required: z.boolean(),
};
const configField = z.discriminatedUnion("type", [
  z.object({ ...fieldBase, type: z.literal("text"), default: z.string().max(4096).optional() }).strict(),
  z.object({ ...fieldBase, type: z.literal("boolean"), default: z.boolean().optional() }).strict(),
  z.object({ ...fieldBase, type: z.literal("select"), default: z.string().optional(), options: z.array(z.object({ value: text, label: text }).strict()).min(1) }).strict(),
]);
export const pluginConfigFieldSchema = configField.superRefine((field, context) => {
  if (field.type !== "select") return;
  if (new Set(field.options.map(option => option.value)).size !== field.options.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate select option" });
  }
  if (field.default !== undefined && !field.options.some(option => option.value === field.default)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Select default must be an option" });
  }
});
export type PluginConfigField = z.infer<typeof pluginConfigFieldSchema>;

const authorizationOrigin = z.string().refine(value => {
  try { const url = new URL(value); return url.protocol === "https:" && url.origin === value && !url.username && !url.password; }
  catch { return false; }
}, "Expected an HTTPS authorization origin");

export const pluginDefinitionSchema = z.object({
  id: pluginIdSchema.refine(value=>!isExtraDwsSlot(value),"Reserved DWS account slot"), version: semver, hostApiVersion: z.literal(1),
  display: z.object({ name: text, description: text, icon: z.enum(["package", "code", "office"]) }).strict(),
  configFields: z.array(pluginConfigFieldSchema),
  auth: z.object({
    adapter: pluginRelativePathSchema,
    allowedAuthorizationOrigins: z.array(authorizationOrigin),
    kinds: z.array(z.enum(["browser_authorization", "device_code", "credential_input"])).min(1),
  }).strict().nullable(),
  capabilities: z.array(z.string().regex(/^[a-z][a-z0-9._:-]{0,127}$/)),
  skills: z.array(z.object({ name: skillNameSchema, description: text, entry: pluginRelativePathSchema, resources: z.array(pluginRelativePathSchema) }).strict()),
  scripts: z.array(pluginRelativePathSchema),
  commands: z.array(z.object({
    alias: identifier, adapter: pluginRelativePathSchema, executable: identifier,
    platforms: z.array(z.enum(["aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd"])).min(1),
  }).strict()),
  dependencies: z.array(z.union([z.object({
    id: identifier, source: z.enum(["package", "managed"]), path: pluginRelativePathSchema,
    sha256: pluginDigestSchema, executable: z.boolean(),
  }).strict(), z.object({ id: identifier, source: z.literal("deployment"), executable: z.boolean(), verification: z.literal("sha256"),
    /** Advisory build contract: which CLI releases this plugin was developed against. The sha256 binding remains the enforcement boundary. */
    versions: z.array(semver).min(1).max(16).optional() }).strict()])),
  credentialFormat: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  /** Optional third adapter kind: lets the host poll and write back an external task system (see task-connector-contract.ts). */
  taskConnector: z.object({ adapter: pluginRelativePathSchema, executable: identifier }).strict().optional(),
}).strict().superRefine((definition, context) => {
  function unique(values: readonly string[], label: string): void {
    if (new Set(values).size !== values.length) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate ${label}` });
  }
  unique(definition.skills.map(skill => skill.name), "Skill name");
  unique(definition.skills.flatMap(skill => [skill.entry, ...skill.resources]), "Skill resource");
  unique(definition.commands.map(command => command.alias), "command alias");
  unique(definition.dependencies.map(dependency => dependency.id), "dependency ID");
  unique(definition.dependencies.filter(dependency => dependency.source !== "deployment").map(dependency => `${dependency.source}:${dependency.path}`), "dependency path");
  for (const dependency of definition.dependencies) if (dependency.source === "deployment" && dependency.versions) unique(dependency.versions, "dependency version");
  unique(definition.configFields.map(field => field.key), "configuration key");
  unique(definition.capabilities, "capability");
  unique(definition.scripts, "script");
  if (definition.auth) {
    unique(definition.auth.kinds, "authorization kind");
    if (definition.auth.kinds.some(kind => kind !== "credential_input") && !definition.auth.allowedAuthorizationOrigins.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Browser authorization requires an allowed origin" });
    }
    unique(definition.auth.allowedAuthorizationOrigins, "authorization origin");
  }
  for (const command of definition.commands) {
    unique(command.platforms, "command platform");
    if (!definition.dependencies.some(dependency => dependency.id === command.executable && dependency.executable)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `Command ${command.alias} requires a declared executable dependency` });
    }
  }
  if (definition.taskConnector) {
    const { executable } = definition.taskConnector;
    if (!definition.dependencies.some(dependency => dependency.id === executable && dependency.executable)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Task connector requires a declared executable dependency" });
    }
  }
});
export type PluginDefinition = z.infer<typeof pluginDefinitionSchema>;
export const pluginPackageRefSchema = z.object({ pluginId: pluginIdSchema, version: semver, digest: pluginDigestSchema }).strict();
export type PluginPackageRef = z.infer<typeof pluginPackageRefSchema>;
export const storedPluginPackageSchema = z.object({ ref: pluginPackageRefSchema, definition: pluginDefinitionSchema, root: z.string().min(1) }).strict();
export type StoredPluginPackage = z.infer<typeof storedPluginPackageSchema>;
export const pluginPreparationReceiptSchema = z.object({
  ref: pluginPackageRefSchema, resourcesDigest: pluginDigestSchema, documentsReady: z.boolean(), reason: z.string().nullable(),
}).strict();
export type PluginPreparationReceipt = z.infer<typeof pluginPreparationReceiptSchema>;

export const pluginDependencyBindingRefSchema = pluginDigestSchema;
export type PluginDependencyBindingRef = z.infer<typeof pluginDependencyBindingRefSchema>;
export const pluginResourceSelectionSchema = z.object({ ref: pluginPackageRefSchema, dependencyBindingRef: pluginDependencyBindingRefSchema.nullable() }).strict();
export type PluginResourceSelection = z.infer<typeof pluginResourceSelectionSchema>;
