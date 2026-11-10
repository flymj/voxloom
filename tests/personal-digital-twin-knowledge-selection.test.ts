import {describe,expect,test} from 'bun:test';
import {
 normalizeTwinKnowledgeSelection,
 resolveTwinKnowledgeSelection,
} from '../src/accounts/personal-tools/digital-twin/knowledge-selection.ts';
import type {TwinGroupKnowledgeGrant} from '../src/accounts/personal-tools/digital-twin/model.ts';

const subset=(items:string[]):TwinGroupKnowledgeGrant=>({items});
const follow=():TwinGroupKnowledgeGrant=>({items:[],mode:'follow_twin'});

describe('twin knowledge selection',()=>{
 test('a new twin defaults to inherit and follows current Agent refs',()=>{
  const selection=normalizeTwinKnowledgeSelection(undefined);
  expect(selection).toEqual({mode:'inherit'});
  expect(resolveTwinKnowledgeSelection(['kb_a'],selection,subset(['kb_a','kb_b']))).toEqual({selectedRefs:['kb_a'],effectiveRefs:['kb_a']});
  expect(resolveTwinKnowledgeSelection(['kb_b'],selection,subset(['kb_a','kb_b']))).toEqual({selectedRefs:['kb_b'],effectiveRefs:['kb_b']});
 });

 test('custom selection is independent and may contain refs outside the Agent selection',()=>{
  const selection=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['p:team/shared','kb_private']});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],selection,follow())).toEqual({selectedRefs:['p:team/shared','kb_private'],effectiveRefs:['p:team/shared','kb_private']});
 });

 test('custom empty means no knowledge rather than inherit',()=>{
  const selection=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:[]});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],selection,follow())).toEqual({selectedRefs:[],effectiveRefs:[]});
 });

 test('restoring inherit uses Agent refs again without retaining custom refs',()=>{
  let selection=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['kb_custom']});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],selection,follow()).selectedRefs).toEqual(['kb_custom']);
  selection=normalizeTwinKnowledgeSelection({mode:'inherit'});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],selection,follow())).toEqual({selectedRefs:['kb_agent'],effectiveRefs:['kb_agent']});
 });

 test('subset and legacy grants filter selection without re-adding old grants or Agent refs',()=>{
  const selection=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['kb_new','kb_old']});
  const grants:TwinGroupKnowledgeGrant[]=[subset(['kb_old']),{items:['kb_old'],mode:'subset'}];
  for(const grant of grants){
   expect(resolveTwinKnowledgeSelection(['kb_agent','kb_old'],selection,grant)).toEqual({selectedRefs:['kb_new','kb_old'],effectiveRefs:['kb_old']});
  }
 });

 test('missing and empty legacy grants deny all knowledge',()=>{
  const selection=normalizeTwinKnowledgeSelection({mode:'inherit'});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],selection,undefined)).toEqual({selectedRefs:['kb_agent'],effectiveRefs:[]});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],selection,subset([]))).toEqual({selectedRefs:['kb_agent'],effectiveRefs:[]});
 });

 test('explicit follow_twin follows subsequent twin selection changes',()=>{
  const grant=follow();
  expect(resolveTwinKnowledgeSelection(['kb_agent'],normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['kb_one']}),grant).effectiveRefs).toEqual(['kb_one']);
  expect(resolveTwinKnowledgeSelection(['kb_agent'],normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['kb_two']}),grant).effectiveRefs).toEqual(['kb_two']);
  expect(resolveTwinKnowledgeSelection(['kb_agent'],normalizeTwinKnowledgeSelection({mode:'inherit'}),grant).effectiveRefs).toEqual(['kb_agent']);
 });

 test('same-named KBs from different sources remain distinct exact refs',()=>{
  const selection=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['shared','p:team/shared','u:team/shared']});
  expect(resolveTwinKnowledgeSelection([],selection,subset(['u:team/shared']))).toEqual({selectedRefs:['shared','p:team/shared','u:team/shared'],effectiveRefs:['u:team/shared']});
 });

 test('selection schema accepts sixteen refs and rejects invalid refs, duplicates, overflow and unknown fields',()=>{
  const sixteen=Array.from({length:16},(_,index)=>`kb_${index}`);
  expect(normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:sixteen})).toEqual({mode:'custom',kbRefs:sixteen});
  const invalid:unknown[]=[
   {mode:'custom',kbRefs:['bad ref']},
   {mode:'custom',kbRefs:['kb.bad']},
   {mode:'custom',kbRefs:['p:Team/shared']},
   {mode:'custom',kbRefs:['kb_a','kb_a']},
   {mode:'custom',kbRefs:[...sixteen,'kb_16']},
   {mode:'custom',kbRefs:[],unknown:true},
   {mode:'inherit',kbRefs:['kb_a']},
  ];
  for(const input of invalid)expect(()=>normalizeTwinKnowledgeSelection(input)).toThrow();
 });

 test('two twins keep independent custom lists and do not share mutable results',()=>{
  const twinA=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['kb_a']});
  const twinB=normalizeTwinKnowledgeSelection({mode:'custom',kbRefs:['kb_b']});
  const result=resolveTwinKnowledgeSelection(['kb_agent'],twinA,follow());
  result.selectedRefs.push('kb_intruder');
  result.effectiveRefs.length=0;
  expect(resolveTwinKnowledgeSelection(['kb_agent'],twinA,follow())).toEqual({selectedRefs:['kb_a'],effectiveRefs:['kb_a']});
  expect(resolveTwinKnowledgeSelection(['kb_agent'],twinB,follow())).toEqual({selectedRefs:['kb_b'],effectiveRefs:['kb_b']});
 });

 test('normalizer and resolver copy inputs instead of mutating or aliasing them',()=>{
  const input={mode:'custom',kbRefs:['kb_custom']} as const;
  const selection=normalizeTwinKnowledgeSelection(input);
  const agentRefs=['kb_agent'];
  const inherited=resolveTwinKnowledgeSelection(agentRefs,normalizeTwinKnowledgeSelection({mode:'inherit'}),follow());
  agentRefs.push('kb_later');
  expect(inherited.selectedRefs).toEqual(['kb_agent']);
  expect(selection).toEqual({mode:'custom',kbRefs:['kb_custom']});
  if(selection.mode!=='custom')throw new Error('expected custom selection');
  selection.kbRefs.push('kb_normalized_only');
  expect(input.kbRefs).toEqual(['kb_custom']);
 });
});
