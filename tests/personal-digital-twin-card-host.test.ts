import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { bootstrapBuiltinPlugins } from '../src/plugins/builtin-packages.ts';
import { createPersonalCredentialDirs } from '../src/accounts/personal-tools/credential-dirs.ts';
import { createManagedDwsContractHost } from '../src/accounts/personal-tools/digital-twin/managed-contract.ts';
import { ManagedTwinDwsPort } from '../src/accounts/personal-tools/digital-twin/managed-port.ts';
import { TwinHost } from '../src/accounts/personal-tools/digital-twin/composition.ts';
import { removeAccountTestRoot } from './helpers/plugin-account.ts';

const owner = '11111111-1111-4111-8111-111111111111';
const fields = { type: { type: 'string' }, conversation_id: { type: 'string', format: 'open_conversation_id' }, message_id: { type: 'string', format: 'open_message_id' }, sender_open_dingtalk_id: { type: 'string', format: 'open_dingtalk_id' }, content: { type: 'string' } };
const event = (key: string, rule: string, required: string[]) => JSON.stringify({ event_key: key, rule_type: rule, required_params: required, schema: { type: 'object', properties: fields } });
const search = JSON.stringify({ cli_path: 'chat +chat-search', availability: 'available', effect: 'read', parameters: { query: { type: 'string' }, 'page-all': { type: 'boolean' }, 'page-limit': { type: 'integer' } } });
const reply = JSON.stringify({ cli_path: 'chat +messages-reply', availability: 'available', effect: 'write', confirmation: 'user_required', parameters: { group: { type: 'string' }, 'message-id': { type: 'string' }, content: { type: 'string' }, 'idempotency-key': { type: 'string' } } });
const script = `#!/bin/sh
case "$*" in
*' version') printf 'Version: v1.0.62\\nCommit: 70323e1\\n' ;;
*' event schema user_im_message_receive_group --flatten') echo '${event('user_im_message_receive_group', 'group', ['group'])}' ;;
*' event schema user_im_message_receive_at --flatten') echo '${event('user_im_message_receive_at', 'at', [])}' ;;
*' schema --cli-path chat +chat-search --compact') echo '${search}' ;;
*' schema --cli-path chat +messages-reply --compact') echo '${reply}' ;;
*' schema --cli-path contact user search --compact') echo '{"cli_path":"contact user search","canonical_path":"contact.search_contact_by_key_word","availability":"available","effect":"read","parameters":{"query":{"type":"string","property":"keyword"}}}' ;;
*' event consume --help') echo 'Usage: dws event consume --flatten --group' ;;
*' event stop --help') echo 'Usage: dws event stop [subscribe_id] --yes' ;;
*' chat +messages-send-card --group room --content hello --flow-status 1 -f json --yes') echo '{"ok":true,"bizId":"transformer_card_test","updateAccepted":true}' ;;
*' chat +messages-update-card --biz-id transformer_card_test --content done --flow-status 3 -f json --yes') echo '{"success":true}' ;;
*'messages-send-card'*|*'messages-update-card'*) exit 9 ;;
*) exit 8 ;;
esac
`;

test('the host, not the caller, adds the card confirmation and profile', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'twin-card-host-'))), binary = join(root, 'dws');
  writeFileSync(binary, script);
  chmodSync(binary, 0o700);
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  let host: TwinHost | null = null;
  try {
    bootstrapBuiltinPlugins(control, { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: createHash('sha256').update(script).digest('hex') });
    control.installations().setInstalled(owner, 'dws', { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
    const auth = control.claimProvider(owner, 'dws', 'auth'), { generation } = control.beginCandidate(auth, 'login');
    control.activateCandidate(auth, 'login', generation, { subjectId: 'person', organizationId: 'org', displayName: 'Owner' }, [{ id: 'dws', ready: true, reason: null }]);
    control.releaseClaim(auth);
    createPersonalCredentialDirs(root).ensureGenerationDir(owner, 'dws', generation);
    host = new TwinHost(control, { twinAdmissionPort: () => { throw Error('unused'); } }, { list: () => [{ ownerAccountId: owner, agentId: 'agent', revision: 1, kind: 'local' }] });
    await host.saveConfig(owner, { agentId: 'agent', enabled: false, expectedRevision: 0 });
    const identity = control.digitalTwins().getConfig(owner)!.identity;
    const twin = await host.instanceHttp.create(owner, { name: '甲', agentId: 'agent', defaultAliases: ['a'] });
    const db = new Database(join(root, 'control/personal-tools.sqlite'));
    db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(twin.id);
    db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gcard',?,?,?,?,?,?,?,1,'approval','{}',1,?)`).run(owner, JSON.stringify(identity), identity.organizationId, identity.subjectId, generation, 'room', 'Room', twin.id);
    db.close();
    const managed = createManagedDwsContractHost(control);
    const port = new ManagedTwinDwsPort(control, managed);
    try {
      const created = await port.createCard(identity, { twinId: twin.id, conversationId: 'room', triggerMessageId: 'trigger', idempotencyKey: 'card:1', content: 'hello', flowStatus: 1 }, new AbortController().signal);
      expect(created).toEqual({ status: 'created', bizId: 'transformer_card_test' });
      const updated = await port.updateCard(identity, { twinId: twin.id, conversationId: 'room', triggerMessageId: 'trigger', idempotencyKey: 'card:1', bizId: 'transformer_card_test', content: 'done', flowStatus: 3 }, new AbortController().signal);
      expect(updated).toEqual({ status: 'updated' });
    } finally { await managed.host.shutdown(); }
  } finally {
    if (host) { await host.stop(); host.close(); }
    control.close();
    removeAccountTestRoot(root);
  }
});
