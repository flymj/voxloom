import { expect, test } from "bun:test";
import { isSystemdLinkCredential } from "../src/executor/systemd-credential.ts";
const directory = "/run/credentials/voxloom-agent-executor.service", file = directory + "/link-secret";
function fixture() {
  const entries = new Map<string, {uid:number; mode:number; nlink:number; isFile:()=>boolean; isDirectory:()=>boolean; isSymbolicLink:()=>boolean}>();
  for (const path of ["/", "/run", "/run/credentials", directory]) entries.set(path, {uid:0,mode:0o40755,nlink:2,isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false});
  entries.set(file,{uid:0,mode:0o100440,nlink:1,isFile:()=>true,isDirectory:()=>false,isSymbolicLink:()=>false});
  const filesystem = { lstat(path:string) { const entry=entries.get(path); if(!entry)throw Error("absent"); return entry; }, realpath:(path:string)=>path };
  return {entries,filesystem};
}
test("systemd root-owned readonly delivery is admitted only at its canonical Linux unit credential path", () => {
  const {entries,filesystem}=fixture();
  expect(isSystemdLinkCredential(file,{platform:"linux",directory,filesystem})).toBe(true);
  entries.get(file)!.mode=0o100400;
  expect(isSystemdLinkCredential(file,{platform:"linux",directory,filesystem})).toBe(true);
  for(const options of [{platform:"darwin",directory},{platform:"linux",directory:undefined},{platform:"linux",directory:"/tmp/credentials/unit.service"}]) expect(isSystemdLinkCredential(file,{...options,filesystem})).toBe(false);
  expect(isSystemdLinkCredential("/etc/voxloom-agent/link-secret",{platform:"linux",directory,filesystem})).toBe(false);
  expect(isSystemdLinkCredential(directory+"/../voxloom-agent-executor.service/link-secret",{platform:"linux",directory,filesystem})).toBe(false);
});
for(const mode of [0o100640,0o100444,0o100450,0o104440,0o100600]) test(`systemd credential rejects unsafe file mode ${mode.toString(8)}`,()=>{
  const {entries,filesystem}=fixture();entries.get(file)!.mode=mode;
  expect(isSystemdLinkCredential(file,{platform:"linux",directory,filesystem})).toBe(false);
});
test("systemd credential rejects aliases, symlinks, writable/foreign parents, foreign files and hardlinks",()=>{
  for(const path of ["/","/run","/run/credentials",directory,file]) {
    for(const change of ["symlink","foreign",...(path===file?["hardlink"]:["writable"])] ) {
      const {entries,filesystem}=fixture(); const entry=entries.get(path)!;
      if(change==="symlink")entry.isSymbolicLink=()=>true;
      if(change==="foreign")entry.uid=999;
      if(change==="hardlink")entry.nlink=2;
      if(change==="writable")entry.mode|=0o020;
      expect(isSystemdLinkCredential(file,{platform:"linux",directory,filesystem}),path+":"+change).toBe(false);
    }
  }
  const {filesystem}=fixture();filesystem.realpath=()=>"/tmp/alias";
  expect(isSystemdLinkCredential(file,{platform:"linux",directory,filesystem})).toBe(false);
});
