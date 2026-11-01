import {test,expect,afterEach,setDefaultTimeout} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,readlinkSync,lstatSync,existsSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,relative,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
setDefaultTimeout(60_000);
const roots:string[]=[];
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'runtime-fixture-bridge-')));roots.push(root);const project=join(root,'project'),runtime=join(root,'runtime'),installed=join(project,'node_modules','@aerie','agent-core'),fixtures=join(runtime,'migration_fixtures');
 mkdirSync(join(runtime,'agent-core'),{recursive:true});mkdirSync(join(fixtures,'data','intent_prospective'),{recursive:true});mkdirSync(join(installed,'src','rpc-server'),{recursive:true});
 writeFileSync(join(project,'package.json'),JSON.stringify({type:'module',dependencies:{'@aerie/agent-core':'file:../runtime/agent-core'}}));
 writeFileSync(join(runtime,'agent-core','package.json'),JSON.stringify({name:'@aerie/agent-core',type:'module'}));
 writeFileSync(join(fixtures,'data','intent_prospective','effects_view.json'),'{"fixture":"effects"}');writeFileSync(join(fixtures,'data','intent_prospective','readonly_view.json'),'{"fixture":"readonly"}');
 const core=join(installed,'src','rpc-server','run-submission.ts');writeFileSync(core,`import effects from '../../../migration_fixtures/data/intent_prospective/effects_view.json';\nimport readonly from '../../../migration_fixtures/data/intent_prospective/readonly_view.json';\nexport const fixtures=[effects.fixture,readonly.fixture];\n`);
 const entry=join(project,'entry.ts');writeFileSync(entry,`import {fixtures} from './node_modules/@aerie/agent-core/src/rpc-server/run-submission.ts';\nconsole.log(JSON.stringify(fixtures));\n`);
 return{root,project,runtime,installed,fixtures,entry,core,link:join(project,'node_modules','@aerie','migration_fixtures')};
}
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
const helper=()=>import('../scripts/link-runtime-fixtures.ts').catch(()=>({linkRuntimeFixtures:undefined}));
test('fresh copied Runtime core cannot import sibling fixtures until postinstall bridge; real Bun import and build then succeed',async()=>{
 const f=fixture(),core=readFileSync(f.core),missing=spawnSync(process.execPath,[f.entry],{cwd:f.project,encoding:'utf8',timeout:20000});expect(missing.status).not.toBe(0);expect(missing.stderr).toContain('migration_fixtures/data/intent_prospective');
 const {linkRuntimeFixtures}=await helper();expect(typeof linkRuntimeFixtures).toBe('function');if(!linkRuntimeFixtures)throw Error('missing bridge helper');
 expect(linkRuntimeFixtures({projectRoot:f.project,runtimeSourceRoot:''})).toMatchObject({created:true,linkPath:f.link,fixtureDirectory:f.fixtures});expect(realpathSync(f.link)).toBe(f.fixtures);expect(readFileSync(f.core)).toEqual(core);
 const imported=spawnSync(process.execPath,[f.entry],{cwd:f.project,encoding:'utf8',timeout:20000});expect(imported.status,imported.stderr).toBe(0);expect(JSON.parse(imported.stdout)).toEqual(['effects','readonly']);
 const built=await Bun.build({entrypoints:[f.entry],outdir:join(f.root,'dist'),target:'bun'});expect(built.success,JSON.stringify(built.logs)).toBe(true);const run=spawnSync(process.execPath,[built.outputs[0]!.path],{encoding:'utf8',timeout:20000});expect(run.status,run.stderr).toBe(0);expect(JSON.parse(run.stdout)).toEqual(['effects','readonly']);
});
test('a correct existing absolute or relative bridge is idempotent without rewriting its link or core',async()=>{
 const {linkRuntimeFixtures}=await helper();expect(typeof linkRuntimeFixtures).toBe('function');if(!linkRuntimeFixtures)throw Error('missing bridge helper');
 for(const relativeLink of [false,true]){const f=fixture();symlinkSync(relativeLink?relative(resolve(f.link,'..'),f.fixtures):f.fixtures,f.link,'dir');const before=lstatSync(f.link),target=readlinkSync(f.link),core=readFileSync(f.core);expect(linkRuntimeFixtures({projectRoot:f.project,runtimeSourceRoot:''}).created).toBe(false);const after=lstatSync(f.link);expect([after.ino,after.mtimeMs,readlinkSync(f.link)]).toEqual([before.ino,before.mtimeMs,target]);expect(readFileSync(f.core)).toEqual(core);}
});
test('wrong, dangling, regular-file and directory conflicts fail without overwriting user content',async()=>{
 const {linkRuntimeFixtures}=await helper();expect(typeof linkRuntimeFixtures).toBe('function');if(!linkRuntimeFixtures)throw Error('missing bridge helper');
 for(const kind of ['wrong','dangling','file','directory']){const f=fixture();if(kind==='wrong')symlinkSync(f.runtime,f.link,'dir');else if(kind==='dangling')symlinkSync(join(f.root,'absent'),f.link,'dir');else if(kind==='file')writeFileSync(f.link,'preserve user file');else{mkdirSync(f.link);writeFileSync(join(f.link,'user.txt'),'preserve user directory');}const before=lstatSync(f.link);expect(()=>linkRuntimeFixtures({projectRoot:f.project,runtimeSourceRoot:''})).toThrow('existing');expect(lstatSync(f.link).ino).toBe(before.ino);if(kind==='file')expect(readFileSync(f.link,'utf8')).toBe('preserve user file');if(kind==='directory')expect(readFileSync(join(f.link,'user.txt'),'utf8')).toBe('preserve user directory');if(kind==='wrong'||kind==='dangling')expect(readlinkSync(f.link)).toBe(kind==='wrong'?f.runtime:join(f.root,'absent'));}
});
test('missing or nonregular source fixtures are rejected before creating any bridge',async()=>{
 const {linkRuntimeFixtures}=await helper();expect(typeof linkRuntimeFixtures).toBe('function');if(!linkRuntimeFixtures)throw Error('missing bridge helper');
 for(const name of ['effects_view.json','readonly_view.json'])for(const kind of ['missing','directory','symlink']){const f=fixture(),path=join(f.fixtures,'data','intent_prospective',name);rmSync(path);if(kind==='directory')mkdirSync(path);if(kind==='symlink')symlinkSync(join(f.fixtures,'data','intent_prospective',name==='effects_view.json'?'readonly_view.json':'effects_view.json'),path);expect(()=>linkRuntimeFixtures({projectRoot:f.project,runtimeSourceRoot:''})).toThrow('fixture');expect(existsSync(f.link)).toBe(false);}
});
test('explicit Runtime source root selects its own fixtures and invalid file dependencies fail clearly',async()=>{
 const {linkRuntimeFixtures}=await helper();expect(typeof linkRuntimeFixtures).toBe('function');if(!linkRuntimeFixtures)throw Error('missing bridge helper');
 const f=fixture(),other=join(f.root,'selected-runtime');mkdirSync(join(other,'agent-core'),{recursive:true});mkdirSync(join(other,'migration_fixtures','data','intent_prospective'),{recursive:true});for(const name of ['effects_view.json','readonly_view.json'])writeFileSync(join(other,'migration_fixtures','data','intent_prospective',name),'{}');expect(linkRuntimeFixtures({projectRoot:f.project,runtimeSourceRoot:other}).fixtureDirectory).toBe(join(other,'migration_fixtures'));
 for(const dependency of ['workspace:*','file:','file:/absolute/runtime/agent-core']){const invalid=fixture();writeFileSync(join(invalid.project,'package.json'),JSON.stringify({dependencies:{'@aerie/agent-core':dependency}}));expect(()=>linkRuntimeFixtures({projectRoot:invalid.project,runtimeSourceRoot:''})).toThrow('file:');expect(existsSync(invalid.link)).toBe(false);}
});

test('actual postinstall script runs the CLI in the installing project and honors Runtime source override',()=>{
 const f=fixture(),manifest=JSON.parse(readFileSync(join(f.project,'package.json'),'utf8')),projectManifest=JSON.parse(readFileSync(join(import.meta.dir,'..','package.json'),'utf8'));
 manifest.dependencies['@aerie/agent-core']='file:../missing-runtime/agent-core';manifest.scripts={postinstall:projectManifest.scripts.postinstall};writeFileSync(join(f.project,'package.json'),JSON.stringify(manifest));mkdirSync(join(f.project,'scripts'));writeFileSync(join(f.project,'scripts','link-runtime-fixtures.ts'),readFileSync(join(import.meta.dir,'..','scripts','link-runtime-fixtures.ts')));
 const run=()=>spawnSync(process.execPath,['run','postinstall'],{cwd:f.project,encoding:'utf8',timeout:20000,env:{...process.env,PATH:`${dirname(process.execPath)}:${process.env.PATH??''}`,VOXLOOM_RUNTIME_SOURCE_ROOT:f.runtime}});
 const first=run();expect(first.status,first.stderr).toBe(0);expect(realpathSync(f.link)).toBe(f.fixtures);const before=lstatSync(f.link);const again=run();expect(again.status,again.stderr).toBe(0);expect([lstatSync(f.link).ino,lstatSync(f.link).mtimeMs]).toEqual([before.ino,before.mtimeMs]);
});
