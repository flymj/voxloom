import {offlineMigrateControlForTest,removeMultiTwinFixtureSchema,migrateOccupiedControlFixture} from './helpers/offline-control-migration.ts';
import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalControlStore, openPluginAdminStore, migratePersonalControlToCurrent } from '../src/accounts/personal-tools/control-store.ts';
import { createPersonalCredentialDirs } from '../src/accounts/personal-tools/credential-dirs.ts';
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const roots: string[] = [], handles: Array<{
    close(): void;
}> = [];
afterEach(() => {
    for (const h of handles.splice(0))
        h.close();
    for (const r of roots.splice(0))
        rmSync(r, { recursive: true, force: true });
});
function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'migration-')));
    roots.push(root);
    mkdirSync(join(root, 'control'), { mode: 0o700 });
    const path = join(root, 'control/personal-tools.sqlite');
    const db = new Database(path);
    handles.push(db);
    db.exec(readFileSync(new URL('./fixtures/personal-control-v17.sql', import.meta.url), 'utf8'));
    chmodSync(path, 0o600);
    db.exec('PRAGMA foreign_keys=ON');
    return { root, db, path };
}
test('frozen legacy evidence migrates once, preserves rows and skips zero placeholders', () => {
    const { root, db } = fixture();
    db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json) VALUES (?,'github',4,8,3,'revoking',?)").run(A, JSON.stringify({ subjectId: 'old', displayName: 'Old', organizationId: null }));
    db.query("INSERT INTO personal_accounts(user_id,provider) VALUES (?,'dws')").run(B);
    const before = db.query('SELECT * FROM personal_accounts ORDER BY user_id,provider').all();
    offlineMigrateControlForTest(root);
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(store);
    expect(store.installations().get(A, 'github')).toMatchObject({ installed: true, grantGeneration: 1, revision: 1 });
    expect(store.installations().get(B, 'dws').installed).toBe(false);
    expect(store.installations().get(B, 'a1').installed).toBe(false);
    expect(db.query('SELECT * FROM personal_accounts ORDER BY user_id,provider').all()).toEqual(before);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    store.installations().setInstalled(A, 'github', { installed: false, expectedRevision: 1, idempotencyKey: 'remove' });
    for (let n = 0; n < 2; n++) {
        offlineMigrateControlForTest(root);
    const reopened = PersonalControlStore.open(root, { isUserEnabled: () => true });
        handles.push(reopened);
        expect(reopened.installations().get(A, 'github').installed).toBe(false);
    }
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 38 });
});
test('fourth and removed IDs allow retained storage and safe directory cleanup', () => {
    const { root, db } = fixture();
    offlineMigrateControlForTest(root);
    const admin = openPluginAdminStore(root);
    handles.push(admin);
    db.query("INSERT INTO personal_accounts(user_id,provider,counter,generation) VALUES (?,'removed-plugin',2,2)").run(A);
    offlineMigrateControlForTest(root);
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(store);
    expect(store.accounts(A).find(a => a.provider === 'removed-plugin')?.generation).toBe(2);
    expect(() => store.claimProvider(A, 'removed-plugin', 'auth')).toThrow();
    const dirs = createPersonalCredentialDirs(root);
    expect(dirs.ensureGenerationDir(A, 'removed-plugin', 2).dir).toEndWith('/removed-plugin/generation-2');
    expect(dirs.removeProviderDirs(A, 'removed-plugin')).toBe(true);
    for (const id of ['../escape', 'a/b', 'a\\b', '%2f', '..', 'Upper'])
        expect(() => dirs.ensureGenerationDir(A, id, 1)).toThrow();
});
function populateBranches(db: Database) {
    db.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json,capabilities_json,attempt_id,candidate_generation) VALUES (?,'dws',4,8,3,'connected',?,?,'attempt',4)").run(A, JSON.stringify({ subjectId: 'old', displayName: 'Old', organizationId: null }), JSON.stringify([{ id: 'dws', ready: true, reason: null }]));
    db.query("INSERT INTO personal_accounts(user_id,provider) VALUES (?,'a1'),(?,'github')").run(B, B);
    db.query("INSERT INTO personal_accounts(user_id,provider,counter) VALUES (?,'a1',1)").run(A); // failed first auth
    db.query("INSERT INTO personal_accounts(user_id,provider,counter,generation) VALUES (?,'github',2,2)").run(A); // revoked historical binding
    db.query("INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES ('req',?,'src','key','{}','{}','{}','input','digest','{}',1,10)").run(A);
    db.query("INSERT INTO personal_request_accounts VALUES ('req',?,'dws',3,?)").run(A, JSON.stringify({ subjectId: 'old', displayName: 'Old', organizationId: null }));
    db.query("INSERT INTO personal_request_actions VALUES ('req','dws.todo.self.create','dws','{}')").run();
    db.query("INSERT INTO personal_operations(operation_id,request_id,call_id,admission_json,action_id,provider,catalog_revision,descriptor_json,runtime_json,arguments_json,digest,binding_generation,identity_json,approval_class,target_summary,effect_summary,created_at) VALUES ('op','req','call','{}','dws.todo.self.create','dws',1,'{}','{}','{}','digest',3,?,'caller_exact','target','effect',10)").run('{}');
    db.exec("INSERT INTO personal_approvals(approval_id,request_id,operation_id,operation_revision,operation_json,created_at,expires_at) VALUES ('approval','req','op',1,'{}',10,100)");
    for (const [user, p, ticket, phase] of [[A, 'dws', 'claim', 'cleanup_pending'], [B, 'a1', 'zero-claim', 'reserved'], [B, 'github', 'released', 'released']] as const) {
        db.query('INSERT INTO personal_provider_fences VALUES (?,?,1)').run(user, p);
        db.query('INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,created_at,released_at) VALUES (?,\'parent\',?,?,1,\'auth\',?,10,?)').run(ticket, user, p, phase, phase === 'released' ? 20 : null);
    }
    db.exec("INSERT INTO personal_process_intents(nonce,ticket,request_id,operation_id,snapshot_json,phase,armed_at,os_pgid,os_start_fingerprint,os_boot_id,os_boot_time_ms) VALUES ('intent','claim','req','op','{}','cleanup_pending',10,1234,'fingerprint','boot',1)");
    db.query("INSERT INTO personal_auth_sessions(session_id,user_id,provider,attempt_id,generation,ticket,status,created_at,deadline) VALUES ('session',?,'dws','attempt',4,'claim','active',10,100)").run(A);
    db.query("INSERT INTO personal_auth_sessions(session_id,user_id,provider,attempt_id,generation,ticket,status,created_at,deadline) VALUES ('terminal',?,'github','old',1,'released','completed',10,100)").run(B);
    // A genuinely persisted, admission-style placeholder with a null-generation request pin.
    db.query("INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES ('empty-req',?,'empty-src','empty-key','{}','{}','{}','input','digest','{}',1,10)").run(B);
    db.query("INSERT INTO personal_request_accounts VALUES ('empty-req',?,'github',NULL,NULL)").run(B);
}
const preserved = ['personal_accounts', 'personal_requests', 'personal_request_accounts', 'personal_request_actions', 'personal_operations', 'personal_approvals', 'personal_provider_fences', 'personal_provider_claims', 'personal_process_intents', 'personal_auth_sessions'];
function snapshots(db: Database, columns = Object.fromEntries(preserved.map(table => [table,
    db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(column => column.name)]))) {
    return Object.fromEntries(preserved.map(table => [table, db.query(`SELECT ${columns[table]!.join(',')} FROM ${table}`).all()]));
}
test('all FK branches, cleanup evidence and pre-expiry backfill survive administrative and startup open', () => {
    const { root, db } = fixture();
    populateBranches(db);
    const before = snapshots(db);
    const columns = Object.fromEntries(preserved.map(table => [table,
        db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(column => column.name)]));
    migrateOccupiedControlFixture(db,root);
    const admin = openPluginAdminStore(root);
    handles.push(admin);
    expect(snapshots(db, columns)).toEqual(before);
    expect(db.query('SELECT DISTINCT plugin_capture_eligible FROM personal_requests').all()).toEqual([{ plugin_capture_eligible: 0 }]);
    expect(db.query('SELECT DISTINCT consumer_request_id,consumer_runtime_ticket FROM personal_provider_claims').all()).toEqual([{ consumer_request_id: null, consumer_runtime_ticket: null }]);
    expect(db.query('SELECT DISTINCT consumer_request_id FROM personal_process_intents').all()).toEqual([{ consumer_request_id: null }]);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(store);
    expect(store.installations().listInstalled(A).map(row => row.pluginId)).toEqual(['a1', 'dws', 'github']);
    expect(store.installations().get(B, 'a1').installed).toBe(true);
    expect(store.installations().get(B, 'github').installed).toBe(false);
    expect(db.query("SELECT status FROM personal_auth_sessions WHERE session_id='session'").get()).toEqual({ status: 'expired' });
    expect(db.query("SELECT status FROM personal_auth_sessions WHERE session_id='terminal'").get()).toEqual({ status: 'completed' });
    expect(() => db.exec("UPDATE personal_provider_claims SET owner_nonce='new'")).toThrow();
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
});
test('interrupted migration rolls back schema, every branch and backfill marker', () => {
    const { root, db } = fixture();
    populateBranches(db);
    db.exec('CREATE TABLE personal_plugin_installations(sentinel TEXT)');
    const before = snapshots(db);
    const schema = db.query('SELECT * FROM sqlite_master ORDER BY name').all();
    expect(() => db.transaction(()=>migratePersonalControlToCurrent(db)).immediate()).toThrow();
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 17 });
    expect(db.query('SELECT * FROM sqlite_master ORDER BY name').all()).toEqual(schema);
    expect(snapshots(db)).toEqual(before);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    db.exec('DROP TABLE personal_plugin_installations');
    migrateOccupiedControlFixture(db,root);
    const retry = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(retry);
    expect(retry.installations().get(A, 'dws').installed).toBe(true);
});
test('read projections and actual admission-created placeholders never become installs', () => {
    const { root, db } = fixture();
    offlineMigrateControlForTest(root);
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(store);
    expect(store.accounts(A)).toHaveLength(3);
    store.admitRequest(B, { source: { provider: 'web', connectionScope: 'scope', conversationId: 'conversation', messageId: 'message' }, agent: { ownerAccountId: B, agentId: 'agent', revision: 1 }, input: 'read', policy: { revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }, idempotencyKey: 'request' });
    expect(db.query('SELECT counter,generation FROM personal_accounts WHERE user_id=?').get(B)).toEqual({ counter: 0, generation: 0 });
    // Return only additive v18 state to exercise real persisted admission artifacts in migration.
    removeMultiTwinFixtureSchema(db);
    db.exec('DROP TRIGGER personal_capture_eligibility_immutable; DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind; DROP TRIGGER personal_consumer_intent_immutable; DROP TRIGGER personal_consumer_intent_insert; DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer; ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible; ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id; ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket; ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id; DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; ALTER TABLE plugin_active DROP COLUMN documents_admitted; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=18');
    offlineMigrateControlForTest(root);
    const reopened = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(reopened);
    expect(reopened.installations().listInstalled(A)).toEqual([]);
    expect(reopened.installations().listInstalled(B)).toEqual([]);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
});
test('active-session evidence is captured before startup expiry even without account counters', () => {
    const { root, db } = fixture();
    db.query("INSERT INTO personal_accounts(user_id,provider) VALUES (?,'github')").run(A);
    db.query("INSERT INTO personal_provider_fences VALUES (?,'github',1)").run(A);
    db.query("INSERT INTO personal_provider_claims(ticket,owner_nonce,user_id,provider,fence,purpose,phase,created_at,released_at) VALUES ('active-only','parent',?,'github',1,'auth','released',10,20)").run(A);
    db.query("INSERT INTO personal_auth_sessions(session_id,user_id,provider,attempt_id,generation,ticket,status,created_at,deadline) VALUES ('session',?,'github','attempt',1,'active-only','active',10,100)").run(A);
    offlineMigrateControlForTest(root);
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    handles.push(store);
    expect(store.installations().get(A, 'github').installed).toBe(true);
    expect(db.query("SELECT status FROM personal_auth_sessions WHERE session_id='session'").get()).toEqual({ status: 'expired' });
    expect(db.query("SELECT counter,generation FROM personal_accounts").get()).toEqual({ counter: 0, generation: 0 });
});
