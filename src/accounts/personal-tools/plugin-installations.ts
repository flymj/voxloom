import { isExtraDwsSlot } from "../../plugins/account-slot.ts";
import { isProxy } from "node:util/types";
import type { Database } from 'bun:sqlite';
import type { PluginConfigField, PluginId } from '../../plugins/model.ts';
import { PluginRegistryStore } from '../../plugins/registry-store.ts';
import { fail, fields, guarded, integer, next, provider, text, uuid } from './control-validation.ts';
import type { UserPluginInstallation } from './model.ts';
export const PLUGIN_INSTALLATIONS_SCHEMA = `
CREATE TABLE personal_plugin_installations (
 user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, installed INTEGER NOT NULL CHECK(installed IN (0,1)),
 grant_generation INTEGER NOT NULL CHECK(grant_generation BETWEEN 0 AND 9007199254740991),
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 installed_at INTEGER, removed_at INTEGER, config_json TEXT NOT NULL,
 PRIMARY KEY(user_id,plugin_id), CHECK(installed=0 OR grant_generation>0)
);
CREATE TABLE personal_plugin_commands (
 user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
 request_json TEXT NOT NULL, result_json TEXT NOT NULL,
 PRIMARY KEY(user_id,plugin_id,idempotency_key),
 FOREIGN KEY(user_id,plugin_id) REFERENCES personal_plugin_installations(user_id,plugin_id)
);`;
interface Row {
    user_id: string;
    plugin_id: string;
    installed: number;
    grant_generation: number;
    revision: number;
    installed_at: number | null;
    removed_at: number | null;
    config_json: string;
}
function view(userId: string, pluginId: string, row: Row | null): UserPluginInstallation {
    return { userId, pluginId, installed: row?.installed === 1, grantGeneration: row?.grant_generation ?? 0, revision: row?.revision ?? 0,
        installedAt: row?.installed_at ?? null, removedAt: row?.removed_at ?? null, config: row ? JSON.parse(row.config_json) : {} };
}
/** Trusted host seam; all mutations and grant checks share the account transaction connection. */
export class PluginInstallationStore {
    constructor(private readonly db: Database, private readonly registry: PluginRegistryStore, private readonly isUserEnabled: (id: string) => boolean) { }
    private decision<T>(userId: string, fn: () => T): T { return guarded(() => this.db.transaction(() => { uuid(userId); if (this.isUserEnabled(userId) !== true)
        fail('NOT_FOUND'); return fn(); }).immediate()); }
    get(userId: string, pluginId: PluginId): UserPluginInstallation { return this.decision(userId, () => view(userId, provider(pluginId), this.db.query<Row, [
        string,
        string
    ]>('SELECT * FROM personal_plugin_installations WHERE user_id=? AND plugin_id=?').get(userId, pluginId))); }
    listInstalled(userId: string): UserPluginInstallation[] { return this.decision(userId, () => this.db.query<Row, [
        string
    ]>('SELECT * FROM personal_plugin_installations WHERE user_id=? AND installed=1 ORDER BY plugin_id').all(userId).map(row => view(userId, row.plugin_id, row))); }
    private declaration(pluginId: string) {
        const active = this.registry.active(pluginId);
        if (!active?.version || !active.digest)
            fail('UNAVAILABLE');
        const version = this.registry.version({ pluginId, version: active.version, digest: active.digest });
        if (!version.visible)
            fail('UNAVAILABLE');
        this.registry.assertAvailable(version);
        return version.pkg.definition;
    }
    setInstalled(userId: string, pluginId: PluginId, input: {
        installed: boolean;
        expectedRevision: number;
        idempotencyKey: string;
    }): UserPluginInstallation {
        return this.decision(userId, () => {
            provider(pluginId);
            const command = fields(input, ['installed', 'expectedRevision', 'idempotencyKey']);
            if (typeof command.installed !== 'boolean')
                fail('INVALID_INPUT');
            const expected = integer(command.expectedRevision), key = text(command.idempotencyKey);
            const request = JSON.stringify({ installed: command.installed, expectedRevision: expected });
            const replay = this.db.query<{
                request_json: string;
                result_json: string;
            }, [
                string,
                string,
                string
            ]>('SELECT request_json,result_json FROM personal_plugin_commands WHERE user_id=? AND plugin_id=? AND idempotency_key=?').get(userId, pluginId, key);
            if (replay) {
                if (replay.request_json !== request)
                    fail('CONFLICT');
                return JSON.parse(replay.result_json) as UserPluginInstallation;
            }
            const current = this.get(userId, pluginId);
            if (current.revision !== expected)
                fail('CONFLICT');
            let definition = null;
            if (command.installed) {
                const visible = this.registry.versions().filter(version => version.pkg.ref.pluginId === pluginId && version.visible && version.available);
                if (!visible.length)
                    fail('UNAVAILABLE');
                const active = this.registry.active(pluginId);
                if (active?.version && active.digest)
                    definition = this.declaration(pluginId);
            }
            const time = Date.now();
            const result = { ...current, installed: command.installed, revision: next(current.revision), config: { ...current.config } };
            if (command.installed && !current.installed) {
                result.grantGeneration = next(current.grantGeneration);
                result.installedAt = time;
                result.removedAt = null;
                if (current.revision === 0 && definition)
                    for (const field of definition.configFields)
                        if (field.default !== undefined)
                            Object.defineProperty(result.config, field.key, { value: field.default, enumerable: true, writable: true, configurable: true });
            }
            if (!command.installed) {
                result.removedAt = time;
                // Fence presentation/publication only. The host must positively close processes before releasing claims.
                if (pluginId === "dws") {
                    const slots = this.db.query<{provider:string},[string]>("SELECT DISTINCT provider FROM personal_auth_sessions WHERE user_id=? AND status='active'").all(userId);
                    for (const {provider: slot} of slots) if (isExtraDwsSlot(slot))
                        this.db.query("UPDATE personal_auth_sessions SET status='cancelled',revision=revision+1 WHERE user_id=? AND provider=? AND status='active'").run(userId,slot);
                }
                this.db.query("UPDATE personal_auth_sessions SET status='cancelled',revision=revision+1 WHERE user_id=? AND provider=? AND status='active'").run(userId, pluginId);
            }
            this.db.query(`INSERT INTO personal_plugin_installations VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id,plugin_id) DO UPDATE SET installed=excluded.installed,grant_generation=excluded.grant_generation,revision=excluded.revision,installed_at=excluded.installed_at,removed_at=excluded.removed_at,config_json=excluded.config_json`)
                .run(userId, pluginId, result.installed ? 1 : 0, result.grantGeneration, result.revision, result.installedAt, result.removedAt, JSON.stringify(result.config));
            this.db.query('INSERT INTO personal_plugin_commands VALUES (?,?,?,?,?)').run(userId, pluginId, key, request, JSON.stringify(result));
            return result;
        });
    }
    configure(userId: string, pluginId: PluginId, config: Record<string, string | boolean>, expectedRevision: number): UserPluginInstallation {
        return this.decision(userId, () => {
            const current = this.get(userId, pluginId);
            if (!current.installed || current.revision !== integer(expectedRevision))
                fail('CONFLICT');
            const declarations = this.declaration(pluginId).configFields;
            // Inspect descriptors before reading values; never execute caller accessors or proxy traps.
            if (!config || typeof config !== "object" || isProxy(config))
                fail("INVALID_INPUT");
            const value = fields(config, Reflect.ownKeys(config).filter((key): key is string => typeof key === 'string'));
            const schema = new Map(declarations.map(field => [field.key, field]));
            for (const [key, item] of Object.entries(value)) {
                const field = schema.get(key);
                if (!field)
                    fail('INVALID_INPUT');
                validateConfig(field, item);
            }
            for (const field of declarations)
                if (field.required && !Object.hasOwn(value, field.key))
                    fail('INVALID_INPUT');
            const result = { ...current, revision: next(current.revision), config: { ...value } as Record<string, string | boolean> };
            this.db.query('UPDATE personal_plugin_installations SET revision=?,config_json=? WHERE user_id=? AND plugin_id=?').run(result.revision, JSON.stringify(result.config), userId, pluginId);
            return result;
        });
    }
    assertGrant(userId: string, pluginId: PluginId, grantGeneration: number): void { this.decision(userId, () => { const current = this.get(userId, pluginId); if (!current.installed || current.grantGeneration !== integer(grantGeneration, 1))
        fail('CONFLICT'); }); }
}
function validateConfig(field: PluginConfigField, value: unknown): void {
    if (field.type === 'boolean') {
        if (typeof value !== 'boolean')
            fail('INVALID_INPUT');
        return;
    }
    if (typeof value !== 'string' || value.length > 4096 || !value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value))
        fail('INVALID_INPUT');
    if (field.required && !value.trim())
        fail('INVALID_INPUT');
    if (field.type === 'select' && !field.options.some(option => option.value === value))
        fail('INVALID_INPUT');
}
