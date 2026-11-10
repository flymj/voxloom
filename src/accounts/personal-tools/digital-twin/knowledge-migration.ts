import type {Database} from 'bun:sqlite';

/** Add only per-instance knowledge selection. Group grants and authority bytes stay untouched. */
export function migrateTwins36To37(db:Database):void {
 const version=db.query<{user_version:number},[]>('PRAGMA user_version').get()?.user_version;
 if(version===37)return;
 if(version!==36||!db.inTransaction)throw Error('twin_upgrade_invalid_schema');
 db.exec(`ALTER TABLE twin_instances ADD COLUMN knowledge_json TEXT NOT NULL DEFAULT '{"mode":"inherit"}' CHECK(json_valid(knowledge_json));
 PRAGMA user_version=37;`);
}

/** Trusted source fingerprint consumed by the offline migration descriptor. */
export function twin36MigrationPolicy():{migration:string} {
 return {migration:migrateTwins36To37.toString()};
}
