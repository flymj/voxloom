import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalDwsPin } from "../src/personal/native-dws-pin.ts";

test("only a personal host opt-in pins a direct native binary, skipping shell dispatchers and managed shims",()=>{
  const root = realpathSync(mkdtempSync(join(tmpdir(),"native-dws-pin-")));
  try {
    for (const dir of ["native-cli-bin","dispatcher","native"]) mkdirSync(join(root,dir),{mode:0o700});
    const elf = Buffer.from("7f454c46000000","hex");
    writeFileSync(join(root,"native-cli-bin","dws"),elf,{mode:0o700});
    writeFileSync(join(root,"dispatcher","dws"),"#!/bin/sh\nexit 1\n",{mode:0o700});
    writeFileSync(join(root,"native","dws"),elf,{mode:0o700});
    const base = {enabled:true,hostEnv:true,platform:"linux" as const,ownerAccountId:"owner",home:root,
      path:["native-cli-bin","dispatcher","native"].map(x=>join(root,x)).join(":")};
    expect(personalDwsPin(base)).toMatchObject({ownerAccountId:"owner",path:join(root,"native","dws"),sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(personalDwsPin({...base,enabled:false})).toBeUndefined();
    expect(personalDwsPin({...base,hostEnv:false})).toBeUndefined();
    expect(personalDwsPin({...base,ownerAccountId:""})).toBeUndefined();
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test("explicit binary pins a verified #! script or symlink target and fails closed instead of falling back to PATH",()=>{
  const root = realpathSync(mkdtempSync(join(tmpdir(),"native-dws-explicit-")));
  try {
    for (const dir of ["native","scripts","links","dws-gate-bin"]) mkdirSync(join(root,dir),{mode:0o700});
    const elf = Buffer.from("7f454c46000000","hex");
    writeFileSync(join(root,"native","dws"),elf,{mode:0o700});
    const script = join(root,"scripts","my-dws.sh");
    writeFileSync(script,"#!/bin/sh\necho ok\n",{mode:0o700});
    const link = join(root,"links","dws");
    symlinkSync(script, link);
    const plainText = join(root,"scripts","no-shebang.sh");
    writeFileSync(plainText,"echo no shebang\n",{mode:0o700});
    const shimScript = join(root,"dws-gate-bin","dws");
    writeFileSync(shimScript,"#!/bin/sh\necho shim\n",{mode:0o700});

    const base = {enabled:true,hostEnv:true,platform:"linux" as const,ownerAccountId:"owner",home:root,path:join(root,"native")};
    expect(personalDwsPin({...base,binary:script})).toMatchObject({ownerAccountId:"owner",path:script,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(personalDwsPin({...base,binary:link})).toMatchObject({ownerAccountId:"owner",path:script,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
    // Invalid, missing, relative, non-shebang, or shim-dir explicit paths must fail closed (never fall back to native/dws)
    expect(personalDwsPin({...base,binary:join(root,"scripts","missing.sh")})).toBeUndefined();
    expect(personalDwsPin({...base,binary:"scripts/my-dws.sh"})).toBeUndefined();
    expect(personalDwsPin({...base,binary:plainText})).toBeUndefined();
    expect(personalDwsPin({...base,binary:shimScript})).toBeUndefined();
  } finally { rmSync(root,{recursive:true,force:true}); }
});
