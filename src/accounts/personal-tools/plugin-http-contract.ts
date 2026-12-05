import { z } from 'zod';
import { pluginIdSchema, type PluginConfigField, type PluginId } from '../../plugins/model.ts';
import type { PluginAuthSessionView } from '../../plugins/auth-contract.ts';
import type { PersonalAccountView, UserPluginInstallation } from './model.ts';
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const text = (max = 4096, min = 1) => z.string().min(min).max(max).refine(value => value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
// Manifest text/defaults and installed config have different semantics from identities.
// Preserve their contents; metadata labels must be nonblank, as in the manifest schema.
const ordinaryText = (min = 0) => z.string().min(min).max(4096).refine(value => min === 0 || value.trim().length > 0);
export const pluginUuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const reason = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const config = z.record(key, z.union([ordinaryText(), z.boolean()])).refine(value => Object.keys(value).length <= 64);
const fieldBase = { key, label: ordinaryText(1), required: z.boolean() };
export const pluginPublicConfigFieldSchema = z.discriminatedUnion('type', [
  z.object({ ...fieldBase, type: z.literal('text'), default: ordinaryText().optional() }).strict(),
  z.object({ ...fieldBase, type: z.literal('boolean'), default: z.boolean().optional() }).strict(),
  z.object({ ...fieldBase, type: z.literal('select'), default: ordinaryText(1).optional(), options: z.array(z.object({ value: ordinaryText(1), label: ordinaryText(1) }).strict()).min(1).max(256) }).strict(),
]).refine(field => field.type !== 'select' || (unique(field.options.map(item => item.value)) && (field.default === undefined || field.options.some(item => item.value === field.default)))) satisfies z.ZodType<PluginConfigField>;
export const pluginAccountSchema = z.object({
  provider: pluginIdSchema, generation: integer, state: z.enum(['not_connected','connected','expired','revoking','unsupported']),
  identity: z.object({ subjectId: text(512), displayName: text(256), organizationId: text(512).nullable() }).strict().nullable(),
  checkedAt: integer.nullable(), capabilities: z.array(z.object({ id: text(256), ready: z.boolean(), reason: text(512).nullable() }).strict()).max(256).refine(items => unique(items.map(item => item.id))),
  runtime: z.object({runMode:z.enum(['unsandboxed','sandboxed']),ready:z.boolean(),reason:reason.nullable()}).strict().optional(), rehearsal:z.literal(true).optional(),
}).strict() satisfies z.ZodType<PersonalAccountView>;
export const pluginInstallationSchema = z.object({pluginId:pluginIdSchema,installed:z.boolean(),revision:integer,installedAt:integer.nullable(),removedAt:integer.nullable(),config}).strict();
export type PluginPublicInstallation = Omit<UserPluginInstallation, 'userId' | 'grantGeneration'>;
export interface PluginCatalogItem {
  id: PluginId;
  display: { name: string; description: string; icon: 'package' | 'code' | 'office' };
  availability: { global: 'enabled' | 'documents_only' | 'disabled' | 'removed'; dependencies: { ready: boolean; reason: string | null }; execution: { supported: boolean; reason: string | null } };
  installation: PluginPublicInstallation;
  account: PersonalAccountView | null;
  activeAuthSessionId: string | null;
  authKinds: ('browser_authorization' | 'device_code' | 'credential_input')[];
  configFields: PluginConfigField[];
}
export const pluginExecutionSupportSchema = z.object({supported:z.boolean(),reason:reason.nullable()}).strict().refine(value => value.supported ? value.reason === null : value.reason !== null);
export const pluginCatalogItemSchema = z.object({
  id:pluginIdSchema,display:z.object({name:ordinaryText(1),description:ordinaryText(1),icon:z.enum(['package','code','office'])}).strict(),
  availability:z.object({global:z.enum(['enabled','documents_only','disabled','removed']),dependencies:z.object({ready:z.boolean(),reason:reason.nullable()}).strict().refine(value=>value.ready?value.reason===null:value.reason!==null),execution:pluginExecutionSupportSchema}).strict(),
  installation:pluginInstallationSchema,account:pluginAccountSchema.nullable(),activeAuthSessionId:pluginUuidSchema.nullable(),
  authKinds:z.array(z.enum(['browser_authorization','device_code','credential_input'])).max(3).refine(unique),
  configFields:z.array(pluginPublicConfigFieldSchema).max(64).refine(fields=>unique(fields.map(field=>field.key))),
}).strict().refine(item => item.installation.pluginId === item.id && (item.account === null || item.account.provider === item.id)) satisfies z.ZodType<PluginCatalogItem>;
export const pluginCatalogSchema = z.array(pluginCatalogItemSchema).max(256).refine(items=>unique(items.map(item=>item.id)));
const httpsUrl = z.string().min(1).max(8192).refine(value=>{
  if(/[\u0000-\u0020\u007f-\u009f\\]/u.test(value)||!value.isWellFormed())return false;
  try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password;}catch{return false;}
});
const step = {id:pluginUuidSchema,revision:integer.min(1),expiresAt:integer};
export const pluginAuthSessionSchema = z.object({
  sessionId:pluginUuidSchema,pluginId:pluginIdSchema,status:z.enum(['starting','awaiting_user','verifying','connected','failed','cancelled','expired']),expiresAt:integer,errorCode:reason.nullable(),
  step:z.discriminatedUnion('kind',[
    z.object({...step,kind:z.literal('credential_input'),label:text(),description:text()}).strict(),
    z.object({...step,kind:z.literal('browser_authorization'),authorizationUrl:httpsUrl,acceptsCallback:z.boolean()}).strict(),
    z.object({...step,kind:z.literal('device_code'),verificationUrl:httpsUrl,userCode:text(256),verificationUriComplete:httpsUrl.optional()}).strict(),
  ]).nullable(),
}).strict().transform((value):PluginAuthSessionView=>{
  if(value.step?.kind==='device_code'){const {verificationUriComplete,...rest}=value.step;return {...value,step:{...rest,...(verificationUriComplete===undefined?{}:{verificationUriComplete})}};}
  return {...value,step:value.step};
});
export const pluginInstallBodySchema = z.object({installed:z.boolean(),expectedRevision:integer,idempotencyKey:text(256)}).strict();
export const pluginConfigBodySchema = z.object({config,expectedRevision:integer}).strict();
export const pluginAuthInputBodySchema = z.object({stepId:pluginUuidSchema,expectedRevision:integer.min(1),value:z.string().max(16384).refine(value=>value.isWellFormed())}).strict();
export interface PersonalPluginHttpService {
  catalog(userId:string):Promise<PluginCatalogItem[]>;
  setInstalled(userId:string,pluginId:PluginId,input:z.infer<typeof pluginInstallBodySchema>):Promise<PluginCatalogItem>;
  configure(userId:string,pluginId:PluginId,input:z.infer<typeof pluginConfigBodySchema>):Promise<PluginCatalogItem>;
  authorizeDwsConnection?(userId:string):Promise<PluginAuthSessionView>;
  authorize(userId:string,pluginId:PluginId):Promise<PluginAuthSessionView>;
  check(userId:string,pluginId:PluginId):Promise<PersonalAccountView>;
  revoke(userId:string,pluginId:PluginId):Promise<PersonalAccountView>;
  authSession(userId:string,sessionId:string):Promise<PluginAuthSessionView>;
  submitInput(userId:string,sessionId:string,input:z.infer<typeof pluginAuthInputBodySchema>):Promise<PluginAuthSessionView>;
  cancelAuth(userId:string,sessionId:string):Promise<void>;
}
