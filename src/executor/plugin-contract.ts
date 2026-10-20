import { nativeCliStdinSchema } from "./native-cli-stdin.ts";
import { z } from "zod";
import { pluginDigestSchema, pluginPackageRefSchema, pluginPreparationReceiptSchema, pluginRelativePathSchema, pluginSkillIdSchema } from "../plugins/model.ts";
import { NATIVE_CLI_MAX_ARGV_COUNT, NATIVE_CLI_MAX_JOINED_ARGV_BYTES, NATIVE_CLI_MAX_OUTPUT_BYTES, NATIVE_CLI_RUN_REF, NATIVE_CLI_STATUSES, joinedArgvBytes, nativeCliArgTooLong } from "./native-cli-contract.ts";

export const PLUGIN_MAX_PACKAGES = 64;
export const PLUGIN_MAX_FILE_BYTES = 1024 * 1024;
export const PLUGIN_MAX_RESOURCE_BYTES = 16 * 1024 * 1024;
export const pluginResourceDeclarationSchema = z.object({
  skills: z.array(z.object({ id: pluginSkillIdSchema, description: z.string().min(1).max(4096), entry: pluginRelativePathSchema, resources: z.array(pluginRelativePathSchema) }).strict()),
  scripts: z.array(pluginRelativePathSchema),
}).strict();
export const pluginResourceTransferSchema = z.object({
  ref: pluginPackageRefSchema, resourcesDigest: pluginDigestSchema, declaration: pluginResourceDeclarationSchema,
  files: z.array(z.object({path:pluginRelativePathSchema,sha256:pluginDigestSchema,contentBase64:z.string().max(4*Math.ceil(PLUGIN_MAX_FILE_BYTES/3))}).strict()),
  skillIds: z.array(pluginSkillIdSchema),
}).strict();
export type PluginResourceTransfer = z.infer<typeof pluginResourceTransferSchema>;
export type PluginResourceDeclaration = z.infer<typeof pluginResourceDeclarationSchema>;
export const pluginSupportParamsSchema = z.object({}).strict();
export const pluginSupportResultSchema = z.object({resourceProtocol:z.literal(1),commandProtocol:z.literal(1)}).strict();
export const pluginPrepareParamsSchema = z.object({preparationId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),packages:z.array(pluginResourceTransferSchema).max(PLUGIN_MAX_PACKAGES)}).strict();
export const pluginPrepareResultSchema = z.array(pluginPreparationReceiptSchema).max(PLUGIN_MAX_PACKAGES);
export const pluginCommandRequestSchema = z.object({
  runRef:z.string().regex(NATIVE_CLI_RUN_REF), bindingId:z.string().min(1).max(256).regex(/^[A-Za-z0-9_.:-]+$/),
  stdinBase64:nativeCliStdinSchema.optional(),
  argv:z.array(z.string().refine(arg=>!nativeCliArgTooLong(arg) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(arg))).max(NATIVE_CLI_MAX_ARGV_COUNT).refine(argv=>joinedArgvBytes(argv)<=NATIVE_CLI_MAX_JOINED_ARGV_BYTES),
}).strict();
export type PluginCommandRequest = z.infer<typeof pluginCommandRequestSchema>;
export const pluginCommandResultSchema = z.object({status:z.enum(NATIVE_CLI_STATUSES),stdout:z.string(),stderr:z.string(),returncode:z.number().int().nullable(),truncated:z.boolean(),reason:z.string().nullable()}).strict()
  .refine(value=>Buffer.byteLength(value.stdout)+Buffer.byteLength(value.stderr)<=NATIVE_CLI_MAX_OUTPUT_BYTES);

/** Public projection only: no identity, configuration, account or filesystem information. */
export const pluginRunSnapshotSchema = z.array(z.object({
  ref: pluginPackageRefSchema,
  skillIds: z.array(pluginSkillIdSchema).max(256),
  commandBindings: z.array(z.object({id:pluginCommandRequestSchema.shape.bindingId,alias:z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)}).strict()).max(256),
  preparation: pluginPreparationReceiptSchema.nullable(),
}).strict()).max(PLUGIN_MAX_PACKAGES).superRefine((entries,ctx)=>{
  const unique=(items:string[])=>new Set(items).size===items.length;
  if(!unique(entries.map(e=>e.ref.pluginId)) || !unique(entries.flatMap(e=>e.skillIds)) ||
    !unique(entries.flatMap(e=>e.commandBindings.map(b=>b.id))) || !unique(entries.flatMap(e=>e.commandBindings.map(b=>b.alias))))
    ctx.addIssue({code:z.ZodIssueCode.custom,message:"Duplicate plugin binding"});
  for(const e of entries) if(e.skillIds.some(id=>!id.startsWith(`${e.ref.pluginId}:`)))
    ctx.addIssue({code:z.ZodIssueCode.custom,message:"Foreign plugin Skill"});
});
export type PluginRunSnapshot = z.infer<typeof pluginRunSnapshotSchema>;
export interface PluginPreparationFact { sessionId:string; preparationId:string; receipts:import("../plugins/model.ts").PluginPreparationReceipt[] }
