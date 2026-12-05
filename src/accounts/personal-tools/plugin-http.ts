import { isExtraDwsSlot } from "../../plugins/account-slot.ts";
import { fail } from "./control-validation.ts";
import { z } from 'zod';
import { pluginIdSchema } from '../../plugins/model.ts';
import { personalEmptySchema } from './http-contract.ts';
import { pluginAccountSchema, pluginAuthInputBodySchema, pluginAuthSessionSchema, pluginCatalogItemSchema, pluginCatalogSchema, pluginConfigBodySchema, pluginInstallBodySchema, pluginUuidSchema, type PersonalPluginHttpService } from './plugin-http-contract.ts';
export const PLUGIN_HTTP_PREFIXES=['/api/auth/v1/plugins','/api/auth/v1/plugin-auth-sessions'] as const;
export type PluginRoute = {kind:'plugins';action:'catalog'|'dwsConnection'} | {kind:'plugins';action:'installation'|'config'|'auth'|'check'|'account';id:string} | {kind:'plugins';action:'session'|'cancel'|'input';sessionId:string};
type Input=<T>(schema:z.ZodType<T>,value:unknown)=>T;
/** Route/DTO dispatch only. PersonalHttp owns cookie, body, Origin and pre/post-effect checks. */
export function pluginRoute(path:string,method:string,input:Input):PluginRoute|null {
  if(path===PLUGIN_HTTP_PREFIXES[0]&&method==='GET')return {kind:'plugins',action:'catalog'};
  if(path===PLUGIN_HTTP_PREFIXES[0]+"/dws/connections" && method==="POST")return {kind:"plugins",action:"dwsConnection"};
  const plugin=/^\/api\/auth\/v1\/plugins\/([^/]+)\/(installation|config|auth|check|account)$/.exec(path);
  if(plugin){const action=plugin[2] as 'installation'|'config'|'auth'|'check'|'account';
    if((['installation','config'].includes(action)&&method==='PUT')||(['auth','check'].includes(action)&&method==='POST')||(action==='account'&&method==='DELETE'))return {kind:'plugins',action,id:input(pluginIdSchema,plugin[1])};
  }
  const session=/^\/api\/auth\/v1\/plugin-auth-sessions\/([^/]+)(\/input)?$/.exec(path);
  if(session){const action=session[2]?method==='POST'?'input':null:method==='GET'?'session':method==='DELETE'?'cancel':null;
    if(action)return {kind:'plugins',action,sessionId:input(pluginUuidSchema,session[1])};
  }
  return null;
}
export function pluginBodyMaximum(route:PluginRoute):number {return route.action==='config'?6*64*4096+16384:route.action==='input'?6*16384+1024:8192;}
export async function handlePluginRoute(route:PluginRoute,user:string,body:unknown,service:PersonalPluginHttpService,input:Input,reply:<T>(effect:()=>Promise<T>,schema:z.ZodType<T>,status?:number)=>Promise<Response>):Promise<Response> {
  switch(route.action){
    case 'dwsConnection':
      input(personalEmptySchema,body);
      return reply(()=>service.authorizeDwsConnection?.(user)??fail('UNAVAILABLE'),pluginAuthSessionSchema.refine(item=>isExtraDwsSlot(item.pluginId)),201);
    case 'catalog':return reply(()=>service.catalog(user),pluginCatalogSchema);
    case 'installation':{const value=input(pluginInstallBodySchema,body);return reply(()=>service.setInstalled(user,route.id,value),pluginCatalogItemSchema.refine(item=>item.id===route.id));}
    case 'config':{const value=input(pluginConfigBodySchema,body);return reply(()=>service.configure(user,route.id,value),pluginCatalogItemSchema.refine(item=>item.id===route.id));}
    case 'auth':input(personalEmptySchema,body);return reply(()=>service.authorize(user,route.id),pluginAuthSessionSchema.refine(item=>item.pluginId===route.id),201);
    case 'check':input(personalEmptySchema,body);return reply(()=>service.check(user,route.id),pluginAccountSchema.refine(item=>item.provider===route.id));
    case 'account':return reply(()=>service.revoke(user,route.id),pluginAccountSchema.refine(item=>item.provider===route.id));
    case 'session':return reply(()=>service.authSession(user,route.sessionId),pluginAuthSessionSchema.refine(item=>item.sessionId===route.sessionId));
    case 'cancel':return reply(()=>service.cancelAuth(user,route.sessionId),z.void(),204);
    case 'input':{const value=input(pluginAuthInputBodySchema,body);return reply(()=>service.submitInput(user,route.sessionId,value),pluginAuthSessionSchema.refine(item=>item.sessionId===route.sessionId));}
  }
}
