import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkbenchLoopTransport } from '../src/loops/workbench-transport.ts';

test('queue claims once, bounds replies and fences expired commands', () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'loop-ipc-'))), writer=new WorkbenchLoopTransport(root), reader=new WorkbenchLoopTransport(root);
  try {
    const id=writer.enqueue({accountId:'a',sessionDigest:'a'.repeat(64),connectionId:'c',conversationId:'d',action:'list'},1000,2000);
    const command=reader.claim(1200)!; expect(command.id).toBe(id); expect(reader.claim(1200)).toBe(null);
    expect(reader.finish(id,command.generation,{loops:[],enabled:true},1300)).toBe(true);
    expect(writer.reply(id,1400)).toEqual({loops:[],enabled:true});
    expect(reader.finish(id,command.generation,{loops:[],enabled:true},1400)).toBe(false);
    const expired=writer.enqueue({accountId:'a',sessionDigest:'a'.repeat(64),connectionId:'c',conversationId:'d',action:'list'},1000,1200);
    expect(reader.claim(1201)).toBe(null); expect(writer.reply(expired,1201)).toBe(null);
  } finally {writer.close();reader.close();rmSync(root,{recursive:true,force:true});}
});

test('cancelled or expired claims cannot commit late replies', () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'loop-ipc-'))), q=new WorkbenchLoopTransport(root);
  try {
    const id=q.enqueue({accountId:'a',sessionDigest:'a'.repeat(64),connectionId:'c',conversationId:'d',action:'list'},1000,2000), claim=q.claim(1001)!;
    expect(q.valid(id,claim.generation,1002)).toBe(true); q.cancel(id);
    expect(q.valid(id,claim.generation,1002)).toBe(false); expect(q.finish(id,claim.generation,{ok:true},1002)).toBe(false);
    const other=q.enqueue({accountId:'a',sessionDigest:'a'.repeat(64),connectionId:'c',conversationId:'d',action:'list'},1000,1200), late=q.claim(1100)!;
    expect(q.valid(other,late.generation,1200)).toBe(false); expect(q.finish(other,late.generation,{ok:true},1200)).toBe(false);
  } finally {q.close();rmSync(root,{recursive:true,force:true});}
});
