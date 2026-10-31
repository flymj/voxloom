import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { PersonalControlStore, SCHEMA_V35 } from "../src/accounts/personal-tools/control-store.ts";

test("schema 35 is not upgraded on ordinary startup without offline quiescence proof", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-upgrade-gate-")));
  try {
    mkdirSync(join(root, "control"), {mode:0o700});
    const path = join(root, "control/personal-tools.sqlite");
    const db = new Database(path);
    db.exec(SCHEMA_V35);
    chmodSync(path,0o600);
    const before = db.query("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
    const auth = db.query("SELECT * FROM personal_auth_sessions").all();
    db.close();
    expect(() => PersonalControlStore.open(root, { isUserEnabled: () => true })).toThrow();
    const after = new Database(path, { readonly: true });
    try {
      expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: 35 });
      expect(after.query("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(before);
      expect(after.query("SELECT * FROM personal_auth_sessions").all()).toEqual(auth);
    } finally { after.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('offline upgrade rejects an unsafe storage root without creating files', async () => {
  const { upgradePersonalTwinDatabase } = await import('../src/accounts/personal-tools/control-store.ts');
  expect(typeof upgradePersonalTwinDatabase).toBe('function');
  expect(() => upgradePersonalTwinDatabase('/')).toThrow();
});

test('ordinary startup refuses a held offline upgrade lease', () => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-active-lease-')));
 try {const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});store.close();mkdirSync(join(root,'control/twin-offline-upgrade.lease'));expect(()=>PersonalControlStore.open(root,{isUserEnabled:()=>true})).toThrow();}
 finally {rmSync(root,{recursive:true,force:true});}
});

test('old store with journal evidence is refused before writable SQLite open', () => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-hot-journal-')));
 try{mkdirSync(join(root,'control'),{mode:0o700});const path=join(root,'control/personal-tools.sqlite');const db=new Database(path);db.exec(SCHEMA_V35);db.close();chmodSync(path,0o600);
  const journal=path+'-journal';require('node:fs').writeFileSync(journal,Buffer.from('pending-recovery'));chmodSync(journal,0o600);
  const before=require('node:fs').readFileSync(path),evidence=require('node:fs').readFileSync(journal);
  expect(()=>PersonalControlStore.open(root,{isUserEnabled:()=>true})).toThrow();
  expect(require('node:fs').readFileSync(path)).toEqual(before);expect(require('node:fs').readFileSync(journal)).toEqual(evidence);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('current schema startup waits for a short concurrent writer', async () => {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-current-busy-'))),path=join(root,'control/personal-tools.sqlite');
 try {const c=PersonalControlStore.open(root,{isUserEnabled:()=>true});c.close();const db=new Database(path);db.exec('CREATE TABLE gate_busy(x); INSERT INTO gate_busy VALUES(0)');db.close();
  const marker=join(root,'ready');const child=Bun.spawn([process.execPath,'-e',`const {Database}=require('bun:sqlite');const fs=require('fs');const d=new Database(${JSON.stringify(path)});d.exec('BEGIN IMMEDIATE; UPDATE gate_busy SET x=1');fs.writeFileSync(${JSON.stringify(marker)},'');setTimeout(()=>{d.exec('COMMIT');d.close()},500)`],{stdout:'ignore',stderr:'pipe'});
  for(let i=0;i<100 && !require('node:fs').existsSync(marker);i++)await Bun.sleep(10);
  expect(require('node:fs').existsSync(marker)).toBe(true);
  const reopened=PersonalControlStore.open(root,{isUserEnabled:()=>true});reopened.close();expect(await child.exited).toBe(0);
 }finally{rmSync(root,{recursive:true,force:true});}
});
