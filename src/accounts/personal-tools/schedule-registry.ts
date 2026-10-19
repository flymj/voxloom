import type { VoxLoomPaths } from '../../config/paths.ts';
import { tenantRegistryFile } from '../../chat/directory.ts';
import { Registry } from '../../storage/registry.ts';
import { PLATFORM_OWNER_ACCOUNT_ID } from './channel-ledger.ts';
import type { ScheduleConversationPorts } from './schedule-conversation.ts';

/** Same namespace resolution as channel admission: platform or the connection host's tenant registry. */
export function scheduleRegistryFacts(paths: VoxLoomPaths, registry: Registry): Pick<ScheduleConversationPorts, 'installation' | 'connection' | 'resolveSender' | 'isUserEnabled'> {
  function read<T>(host: string, get: (r: Registry) => T): T | null {
    if (host === PLATFORM_OWNER_ACCOUNT_ID) return get(registry);
    const file = tenantRegistryFile(paths, host);
    const tenant = file === null ? null : Registry.openReadOnly(file);
    try { return tenant === null ? null : get(tenant); } finally { tenant?.close(); }
  }
  return {
    isUserEnabled: userId => registry.accounts().getUser(userId)?.enabled === true,
    installation: (host, id) => read(host, r => r.getInstallation(id)),
    connection: (host, id) => read(host, r => r.getConnection(id)),
    resolveSender: sender => sender.subjectKind === 'account' ? null : registry.accounts().dingtalkBindings().resolve({
      clientId: sender.clientId, corpId: sender.corpId, subjectKind: sender.subjectKind, subjectId: sender.subjectId,
    }),
  };
}
