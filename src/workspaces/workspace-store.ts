import { Database } from "bun:sqlite";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";

import { idSchema } from "../domain.ts";

const WORKSPACE_SCHEMA_VERSION = 1;
export const MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const COUNTABLE_TABLES = new Set([
  "workspace_meta",
  "conversation_messages",
  "static_bundles",
  "static_segments",
  "static_terms",
  "knowledge_queries",
]);

export interface WorkspacePaths {
  root: string;
  database: string;
  staticKnowledge: string;
}

export interface WorkspaceIdentity {
  workspaceId: string;
  installationId: string;
  schemaVersion: number;
}

export interface WorkspaceOpenOptions {
  workspacesDir: string;
  workspaceId: string;
  installationId: string;
  now?: () => number;
}

export interface StaticBundleRecord {
  bundleId: string;
  label: string;
  buildId: string;
  releaseDigest: string;
  status: "active" | "disabled";
  revision: number;
  segmentCount: number;
  importedAt: number;
  active: boolean;
}

export interface ConversationMessageRecord {
  messageId: string;
  inboxId: string | null;
  runtimeRunId: string | null;
  direction: "inbound" | "assistant";
  messageType: string;
  actorId: string;
  actorDisplayName: string;
  text: string;
  occurredAt: number;
  recordedAt: number;
  expiresAt: number;
}

interface ConversationMessageRow {
  message_id: string;
  inbox_id: string | null;
  runtime_run_id: string | null;
  direction: "inbound" | "assistant";
  message_type: string;
  actor_id: string;
  actor_display_name: string;
  text: string;
  occurred_at: number;
  recorded_at: number;
  expires_at: number;
}

export interface StaticSegmentRecord {
  segmentId: string;
  docId: string;
  sectionId: string;
  segmentSet: string;
  text: string;
  sourceLocatorJson: string;
  contentDigest: string;
}

export interface StaticTermRecord {
  term: string;
  segmentId: string;
  documentFrequency: number;
}

export interface StaticCandidateRecord extends StaticSegmentRecord {
  bundleId: string;
  bundleLabel: string;
  buildId: string;
  bundleRevision: number;
  term: string;
  documentFrequency: number;
}

interface StaticBundleRow {
  bundle_id: string;
  label: string;
  build_id: string;
  release_digest: string;
  status: "active" | "disabled";
  revision: number;
  segment_count: number;
  imported_at: number;
  active: number;
}

interface WorkspaceMetaRow {
  schema_version: number;
  workspace_id: string;
  installation_id: string;
}

export class WorkspaceIdentityMismatchError extends Error {}

function requireUuid(value: string, label: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${label} must be a UUID`);
  return parsed.data;
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`workspace path is not a private directory: ${path}`);
  }
  chmodSync(path, 0o700);
}

export function resolveWorkspacePaths(
  workspacesDir: string,
  workspaceId: string,
): WorkspacePaths {
  const normalizedWorkspaceId = requireUuid(workspaceId, "workspace id");
  const root = join(workspacesDir, normalizedWorkspaceId);
  return {
    root,
    database: join(root, "workspace.sqlite"),
    staticKnowledge: join(root, "knowledge", "static"),
  };
}

export class WorkspaceStore {
  readonly paths: WorkspacePaths;
  readonly #database: Database;
  readonly #identity: WorkspaceIdentity;
  #closed = false;

  private constructor(
    paths: WorkspacePaths,
    database: Database,
    identity: WorkspaceIdentity,
  ) {
    this.paths = paths;
    this.#database = database;
    this.#identity = identity;
  }

  static open(options: WorkspaceOpenOptions): WorkspaceStore {
    const workspaceId = requireUuid(options.workspaceId, "workspace id");
    const installationId = requireUuid(
      options.installationId,
      "installation id",
    );
    const paths = resolveWorkspacePaths(options.workspacesDir, workspaceId);
    ensurePrivateDirectory(options.workspacesDir);
    ensurePrivateDirectory(paths.root);
    ensurePrivateDirectory(join(paths.root, "knowledge"));
    ensurePrivateDirectory(paths.staticKnowledge);
    const database = new Database(paths.database, {
      create: true,
      strict: true,
    });
    try {
      chmodSync(paths.database, 0o600);
      database.exec("PRAGMA foreign_keys = ON");
      database.exec("PRAGMA busy_timeout = 5000");
      const now = (options.now ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0) {
        throw new Error("workspace clock must return a nonnegative integer");
      }
      database.transaction(() => {
        database.exec(`
          CREATE TABLE IF NOT EXISTS workspace_meta(
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            schema_version INTEGER NOT NULL,
            workspace_id TEXT NOT NULL,
            installation_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            maintained_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS conversation_messages(
            message_id TEXT PRIMARY KEY,
            inbox_id TEXT,
            runtime_run_id TEXT,
            direction TEXT NOT NULL CHECK(direction IN ('inbound','assistant')),
            message_type TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            actor_display_name TEXT NOT NULL,
            text TEXT NOT NULL,
            occurred_at INTEGER NOT NULL,
            recorded_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_message_inbox
            ON conversation_messages(inbox_id) WHERE inbox_id IS NOT NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_message_run
            ON conversation_messages(runtime_run_id)
            WHERE runtime_run_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_workspace_message_expiry
            ON conversation_messages(expires_at);
          CREATE TABLE IF NOT EXISTS static_bundles(
            bundle_id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            build_id TEXT NOT NULL,
            release_digest TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active','disabled')),
            revision INTEGER NOT NULL,
            segment_count INTEGER NOT NULL,
            imported_at INTEGER NOT NULL,
            active INTEGER NOT NULL CHECK(active IN (0,1)),
            UNIQUE(label, revision)
          );
          CREATE TABLE IF NOT EXISTS static_segments(
            bundle_id TEXT NOT NULL REFERENCES static_bundles(bundle_id),
            segment_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            section_id TEXT NOT NULL,
            segment_set TEXT NOT NULL,
            text TEXT NOT NULL,
            source_locator_json TEXT NOT NULL,
            content_digest TEXT NOT NULL,
            PRIMARY KEY(bundle_id, segment_id)
          );
          CREATE TABLE IF NOT EXISTS static_terms(
            bundle_id TEXT NOT NULL,
            term TEXT NOT NULL,
            segment_id TEXT NOT NULL,
            document_frequency INTEGER NOT NULL,
            PRIMARY KEY(bundle_id, term, segment_id),
            FOREIGN KEY(bundle_id, segment_id)
              REFERENCES static_segments(bundle_id, segment_id)
          );
          CREATE INDEX IF NOT EXISTS idx_workspace_static_term
            ON static_terms(term, bundle_id);
          CREATE TABLE IF NOT EXISTS knowledge_queries(
            query_id TEXT PRIMARY KEY,
            query_digest TEXT NOT NULL,
            bundle_revisions_json TEXT NOT NULL,
            selected_segments_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        const existing = database
          .query(
            "SELECT schema_version,workspace_id,installation_id FROM workspace_meta WHERE singleton=1",
          )
          .get() as WorkspaceMetaRow | null;
        if (existing === null) {
          database
            .query(
              "INSERT INTO workspace_meta(singleton,schema_version,workspace_id,installation_id,created_at,maintained_at) VALUES(1,?,?,?,?,?)",
            )
            .run(
              WORKSPACE_SCHEMA_VERSION,
              workspaceId,
              installationId,
              now,
              now,
            );
          return;
        }
        if (
          existing.schema_version !== WORKSPACE_SCHEMA_VERSION ||
          existing.workspace_id !== workspaceId ||
          existing.installation_id !== installationId
        ) {
          throw new WorkspaceIdentityMismatchError(
            "workspace metadata does not match the installation",
          );
        }
      }).immediate();
      chmodSync(paths.database, 0o600);
      return new WorkspaceStore(paths, database, {
        workspaceId,
        installationId,
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
      });
    } catch (error) {
      database.close();
      throw error;
    }
  }

  identity(): WorkspaceIdentity {
    return { ...this.#identity };
  }

  count(table: string): number {
    this.#assertOpen();
    if (!COUNTABLE_TABLES.has(table)) throw new Error("workspace table is not countable");
    const row = this.#database.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    };
    return Number(row.count);
  }

  retainInboundMessage(input: {
    inboxId: string;
    messageType: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    occurredAt: number;
    recordedAt: number;
  }): void {
    this.#retainMessage({
      ...input,
      messageId: crypto.randomUUID(),
      runtimeRunId: null,
      direction: "inbound",
    });
  }

  retainAssistantMessage(input: {
    runtimeRunId: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    recordedAt: number;
  }): void {
    this.#retainMessage({
      ...input,
      messageId: crypto.randomUUID(),
      inboxId: null,
      direction: "assistant",
      messageType: "text",
      occurredAt: input.recordedAt,
    });
  }

  listConversationMessages(): ConversationMessageRecord[] {
    this.#assertOpen();
    return (
      this.#database
        .query(
          `SELECT * FROM conversation_messages
           ORDER BY recorded_at,
             CASE direction WHEN 'inbound' THEN 0 ELSE 1 END,
             message_id`,
        )
        .all() as ConversationMessageRow[]
    ).map((row) => ({
      messageId: row.message_id,
      inboxId: row.inbox_id,
      runtimeRunId: row.runtime_run_id,
      direction: row.direction,
      messageType: row.message_type,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      text: row.text,
      occurredAt: row.occurred_at,
      recordedAt: row.recorded_at,
      expiresAt: row.expires_at,
    }));
  }

  purgeExpiredMessages(now: number): number {
    this.#assertOpen();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("purge time is invalid");
    return this.#database.transaction(() => {
      const changed = this.#database
        .query("DELETE FROM conversation_messages WHERE expires_at<=?")
        .run(now);
      this.#database
        .query("UPDATE workspace_meta SET maintained_at=? WHERE singleton=1")
        .run(now);
      return Number(changed.changes);
    }).immediate();
  }

  findStaticBundle(label: string, releaseDigest: string): StaticBundleRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query(
        "SELECT * FROM static_bundles WHERE label=? AND release_digest=? ORDER BY revision DESC LIMIT 1",
      )
      .get(label, releaseDigest) as StaticBundleRow | null;
    return row === null ? null : this.#bundleFromRow(row);
  }

  getStaticBundle(bundleId: string): StaticBundleRecord | null {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT * FROM static_bundles WHERE bundle_id=?")
      .get(bundleId) as StaticBundleRow | null;
    return row === null ? null : this.#bundleFromRow(row);
  }

  listStaticBundles(): StaticBundleRecord[] {
    this.#assertOpen();
    return (
      this.#database
        .query("SELECT * FROM static_bundles ORDER BY label,revision,bundle_id")
        .all() as StaticBundleRow[]
    ).map((row) => this.#bundleFromRow(row));
  }

  nextStaticBundleRevision(label: string): number {
    this.#assertOpen();
    const row = this.#database
      .query("SELECT COALESCE(MAX(revision),0)+1 AS revision FROM static_bundles WHERE label=?")
      .get(label) as { revision: number };
    return Number(row.revision);
  }

  importStaticBundle(
    bundle: StaticBundleRecord,
    segments: readonly StaticSegmentRecord[],
    terms: readonly StaticTermRecord[] = [],
  ): StaticBundleRecord {
    this.#assertOpen();
    return this.#database.transaction(() => {
      this.#database
        .query("UPDATE static_bundles SET active=0 WHERE label=? AND active=1")
        .run(bundle.label);
      this.#database
        .query(
          `INSERT INTO static_bundles(
             bundle_id,label,build_id,release_digest,status,revision,
             segment_count,imported_at,active
           ) VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          bundle.bundleId,
          bundle.label,
          bundle.buildId,
          bundle.releaseDigest,
          bundle.status,
          bundle.revision,
          segments.length,
          bundle.importedAt,
          bundle.active ? 1 : 0,
        );
      const insert = this.#database.query(
        `INSERT INTO static_segments(
           bundle_id,segment_id,doc_id,section_id,segment_set,text,
           source_locator_json,content_digest
         ) VALUES(?,?,?,?,?,?,?,?)`,
      );
      for (const segment of segments) {
        insert.run(
          bundle.bundleId,
          segment.segmentId,
          segment.docId,
          segment.sectionId,
          segment.segmentSet,
          segment.text,
          segment.sourceLocatorJson,
          segment.contentDigest,
        );
      }
      const insertTerm = this.#database.query(
        `INSERT INTO static_terms(
           bundle_id,term,segment_id,document_frequency
         ) VALUES(?,?,?,?)`,
      );
      for (const term of terms) {
        insertTerm.run(
          bundle.bundleId,
          term.term,
          term.segmentId,
          term.documentFrequency,
        );
      }
      return this.findStaticBundle(bundle.label, bundle.releaseDigest)!;
    }).immediate();
  }

  activeStaticDocumentCount(): number {
    this.#assertOpen();
    const row = this.#database
      .query(
        `SELECT COUNT(*) AS count FROM (
           SELECT s.bundle_id,s.doc_id
           FROM static_segments s
           JOIN static_bundles b ON b.bundle_id=s.bundle_id
           WHERE b.active=1 AND b.status='active'
           GROUP BY s.bundle_id,s.doc_id
         )`,
      )
      .get() as { count: number };
    return Number(row.count);
  }

  activeStaticBundleRevisions(): Array<{
    bundleId: string;
    revision: number;
    releaseDigest: string;
  }> {
    this.#assertOpen();
    return (
      this.#database
        .query(
          `SELECT bundle_id,revision,release_digest FROM static_bundles
           WHERE active=1 AND status='active' ORDER BY bundle_id`,
        )
        .all() as Array<{
        bundle_id: string;
        revision: number;
        release_digest: string;
      }>
    ).map((row) => ({
      bundleId: row.bundle_id,
      revision: row.revision,
      releaseDigest: row.release_digest,
    }));
  }

  queryStaticCandidates(terms: readonly string[]): StaticCandidateRecord[] {
    this.#assertOpen();
    if (terms.length === 0) return [];
    const placeholders = terms.map(() => "?").join(",");
    const rows = this.#database
      .query(
        `SELECT
           b.bundle_id,b.label,b.build_id,b.revision,
           s.segment_id,s.doc_id,s.section_id,s.segment_set,s.text,
           s.source_locator_json,s.content_digest,
           t.term,t.document_frequency
         FROM static_terms t
         JOIN static_bundles b ON b.bundle_id=t.bundle_id
         JOIN static_segments s
           ON s.bundle_id=t.bundle_id AND s.segment_id=t.segment_id
         WHERE b.active=1 AND b.status='active' AND t.term IN (${placeholders})
         ORDER BY b.bundle_id,s.doc_id,s.segment_id,t.term`,
      )
      .all(...terms) as Array<{
      bundle_id: string;
      label: string;
      build_id: string;
      revision: number;
      segment_id: string;
      doc_id: string;
      section_id: string;
      segment_set: string;
      text: string;
      source_locator_json: string;
      content_digest: string;
      term: string;
      document_frequency: number;
    }>;
    return rows.map((row) => ({
      bundleId: row.bundle_id,
      bundleLabel: row.label,
      buildId: row.build_id,
      bundleRevision: row.revision,
      segmentId: row.segment_id,
      docId: row.doc_id,
      sectionId: row.section_id,
      segmentSet: row.segment_set,
      text: row.text,
      sourceLocatorJson: row.source_locator_json,
      contentDigest: row.content_digest,
      term: row.term,
      documentFrequency: row.document_frequency,
    }));
  }

  recordKnowledgeQuery(input: {
    queryId: string;
    queryDigest: string;
    bundleRevisionsJson: string;
    selectedSegmentsJson: string;
    createdAt: number;
  }): void {
    this.#assertOpen();
    this.#database
      .query(
        `INSERT INTO knowledge_queries(
           query_id,query_digest,bundle_revisions_json,
           selected_segments_json,created_at
         ) VALUES(?,?,?,?,?)`,
      )
      .run(
        input.queryId,
        input.queryDigest,
        input.bundleRevisionsJson,
        input.selectedSegmentsJson,
        input.createdAt,
      );
  }

  disableStaticBundle(bundleId: string, expectedRevision: number): StaticBundleRecord {
    this.#assertOpen();
    const changed = this.#database
      .query(
        `UPDATE static_bundles SET status='disabled',active=0
         WHERE bundle_id=? AND revision=? AND status='active'`,
      )
      .run(bundleId, expectedRevision);
    if (Number(changed.changes) !== 1) {
      throw new Error(`knowledge bundle ${bundleId} revision conflict`);
    }
    const row = this.#database
      .query("SELECT * FROM static_bundles WHERE bundle_id=?")
      .get(bundleId) as StaticBundleRow;
    return this.#bundleFromRow(row);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("workspace store is closed");
  }

  #retainMessage(input: {
    messageId: string;
    inboxId: string | null;
    runtimeRunId: string | null;
    direction: "inbound" | "assistant";
    messageType: string;
    actorId: string;
    actorDisplayName: string;
    text: string;
    occurredAt: number;
    recordedAt: number;
  }): void {
    this.#assertOpen();
    if (
      input.messageType.trim() === "" ||
      input.actorId.trim() === "" ||
      input.text.length > 64_000 ||
      !Number.isSafeInteger(input.occurredAt) ||
      input.occurredAt < 0 ||
      !Number.isSafeInteger(input.recordedAt) ||
      input.recordedAt < 0
    ) {
      throw new Error("retained message is invalid");
    }
    const expiresAt = input.recordedAt + MESSAGE_RETENTION_MS;
    if (!Number.isSafeInteger(expiresAt)) throw new Error("retained message expiry is invalid");
    this.#database
      .query(
        `INSERT INTO conversation_messages(
           message_id,inbox_id,runtime_run_id,direction,message_type,
           actor_id,actor_display_name,text,occurred_at,recorded_at,expires_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT DO NOTHING`,
      )
      .run(
        input.messageId,
        input.inboxId,
        input.runtimeRunId,
        input.direction,
        input.messageType,
        input.actorId,
        input.actorDisplayName.slice(0, 500),
        input.text,
        input.occurredAt,
        input.recordedAt,
        expiresAt,
      );
  }

  #bundleFromRow(row: StaticBundleRow): StaticBundleRecord {
    return {
      bundleId: row.bundle_id,
      label: row.label,
      buildId: row.build_id,
      releaseDigest: row.release_digest,
      status: row.status,
      revision: row.revision,
      segmentCount: row.segment_count,
      importedAt: row.imported_at,
      active: row.active === 1,
    };
  }
}
