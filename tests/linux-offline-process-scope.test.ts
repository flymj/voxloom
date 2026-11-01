import {expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {classifyLinuxWorkerScope} from '../src/accounts/personal-tools/digital-twin/linux-offline-process-scope.ts';

function fixture(){const base=realpathSync(mkdtempSync(join(tmpdir(),'voxloom-process-scope-'))),target=join(base,'target'),other=join(base,'other');mkdirSync(target);mkdirSync(other);const maintenanceExe={device:'1',inode:'10'},exe={device:'1',inode:'20'};return{base,target,other,input:{targetRoot:target,maintenanceExe,exe,argv:['/release/native','--data-dir',other,'serve'],environment:[] as string[]},close:()=>rmSync(base,{recursive:true,force:true})};}
test('explicit native global data-dir plus canonical disjoint root and different executable establishes scope',()=>{const f=fixture();try{for(const role of ['serve','console','agent-executor','local-executor'])expect(classifyLinuxWorkerScope({...f.input,argv:['native','--data-dir',f.other,role]})).toBe('separate');}finally{f.close();}});
test('target roots, descendants and ancestors always remain blocking',()=>{const f=fixture();try{for(const root of [f.target,f.base])expect(classifyLinuxWorkerScope({...f.input,argv:['native','--data-dir',root,'serve']})).toBe('target');const child=join(f.target,'users');mkdirSync(child);expect(classifyLinuxWorkerScope({...f.input,argv:['native','--data-dir',child,'console'],environment:['VOXLOOM_PLATFORM_ROOT='+f.target]})).toBe('target');}finally{f.close();}});
test('shared maintenance executable, ambiguous CLI and unavailable canonical roots are never excluded',()=>{const f=fixture();try{
 expect(classifyLinuxWorkerScope({...f.input,exe:f.input.maintenanceExe})).toBe('unknown');
 for(const argv of [['native','--runtime-process-worker'],['native','--data-dir'],['native','--data-dir=','serve'],['native','--data-dir='+f.other,'serve'],['native','--data-dir','relative','serve'],['native','--data-dir',f.other,'serve','--data-dir',f.other],['native','serve','--data-dir',f.other],['native','--','--data-dir',f.other,'serve'],['native','--data-dir',join(f.other,'missing'),'serve'],['bun','/checkout/src/main.ts','--data-dir',f.other,'serve'],['bash','-c','voxloom --data-dir '+f.other+' serve']])expect(classifyLinuxWorkerScope({...f.input,argv})).toBe('unknown');
 expect(classifyLinuxWorkerScope({...f.input,environment:['VOXLOOM_PLATFORM_ROOT='+f.other,'VOXLOOM_PLATFORM_ROOT='+f.other]})).toBe('unknown');
 const link=join(f.base,'alias');symlinkSync(f.other,link);expect(classifyLinuxWorkerScope({...f.input,argv:['native','--data-dir',link,'serve']})).toBe('unknown');
}finally{f.close();}});
test('environment-only helpers and services cannot use PLATFORM_ROOT as their real data root',()=>{const f=fixture();try{
 for(const role of ['serve','--runtime-process-personal-worker','--runtime-process-worker'])expect(classifyLinuxWorkerScope({...f.input,argv:['native',role],environment:['VOXLOOM_DATA_DIR='+f.target,'VOXLOOM_PLATFORM_ROOT='+f.other]})).toBe('unknown');
 expect(classifyLinuxWorkerScope({...f.input,environment:['VOXLOOM_PLATFORM_ROOT='+f.target]})).toBe('target');
 const nested=join(f.other,'executor');mkdirSync(nested);expect(classifyLinuxWorkerScope({...f.input,argv:['native','--data-dir',nested,'agent-executor'],environment:['VOXLOOM_PLATFORM_ROOT='+f.other]})).toBe('separate');
 const third=join(f.base,'third');mkdirSync(third);expect(classifyLinuxWorkerScope({...f.input,environment:['VOXLOOM_PLATFORM_ROOT='+third]})).toBe('unknown');
}finally{f.close();}});
