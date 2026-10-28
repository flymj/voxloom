import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../accounts/personal-tools/control-store.ts";

test("loop state survives closing and reopening the parent control store", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"vox-loop-")));
  try {
    const first = PersonalControlStore.open(root,{isUserEnabled:()=>true});
    const loop = first.loops().start({conversationKey:"c",agentId:"a",goal:"g",source:{identity:"shared"},sessionKey:"s",requestId:"r",now:0});
    first.close();
    const second = PersonalControlStore.open(root,{isUserEnabled:()=>true});
    expect(second.loops().get(loop.loopId)?.source).toEqual({identity:"shared"});
    second.close();
  } finally { rmSync(root,{recursive:true,force:true}); }
});
