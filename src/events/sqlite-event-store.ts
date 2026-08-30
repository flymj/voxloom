import type { Database } from "bun:sqlite";

import { canonicalDigest } from "../coding/canonical-digest.ts";
import type {
  AppendCommand,
  AppendCommandResult,
  DomainAggregateType,
  DomainEventActor,
  DomainEventEnvelope,
  ProjectionCheckpoint,
} from "./domain-event.ts";

interface EventStoreOptions {
  installationId: string;
  now?: () => number;
}

interface CommandRow {
  command_digest: string;
  result_json: string;
  first_global_position: number;
  last_global_position: number;
}

interface EventRow {
  global_position: number;
  event_id: string;
  aggregate_type: DomainAggregateType;
  aggregate_id: string;
  aggregate_sequence: number;
  event_type: string;
  event_schema_version: number;
  occurred_at: number;
  recorded_at: number;
  command_id: string;
  correlation_id: string;
  causation_event_id: string | null;
  installation_id: string;
  actor_json: string;
  payload_json: string;
  payload_digest: string;
}

interface CheckpointRow {
  projection_name: string;
  projection_version: number;
  global_position: number;
  state_digest: string;
  updated_at: number;
}

export function ensureDomainEventSchema(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS domain_events(
      global_position INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_type TEXT NOT NULL CHECK(aggregate_type IN (
        'intake','coding_task','coding_attempt','coding_delivery','coding_feedback'
      )),
      aggregate_id TEXT NOT NULL,
      aggregate_sequence INTEGER NOT NULL CHECK(aggregate_sequence > 0),
      event_type TEXT NOT NULL,
      event_schema_version INTEGER NOT NULL CHECK(event_schema_version > 0),
      occurred_at INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      command_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      causation_event_id TEXT,
      installation_id TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      UNIQUE(aggregate_type,aggregate_id,aggregate_sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_domain_events_command
      ON domain_events(command_id,global_position);
    CREATE INDEX IF NOT EXISTS idx_domain_events_correlation
      ON domain_events(correlation_id,global_position);
    CREATE TABLE IF NOT EXISTS domain_commands(
      command_id TEXT PRIMARY KEY,
      command_digest TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      result_json TEXT NOT NULL,
      first_global_position INTEGER NOT NULL,
      last_global_position INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projection_checkpoints(
      projection_name TEXT PRIMARY KEY,
      projection_version INTEGER NOT NULL,
      global_position INTEGER NOT NULL,
      state_digest TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  upgradeDomainEventAggregateTypes(database);
}

export function upgradeDomainEventAggregateTypes(database: Database): void {
  const row = database.query(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='domain_events'",
  ).get() as { sql: string } | null;
  if (row === null || row.sql.includes("'intake'")) return;
  database.exec(`
    DROP INDEX IF EXISTS idx_domain_events_command;
    DROP INDEX IF EXISTS idx_domain_events_correlation;
    ALTER TABLE domain_events RENAME TO domain_events_before_intake;
    CREATE TABLE domain_events(
      global_position INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_type TEXT NOT NULL CHECK(aggregate_type IN (
        'intake','coding_task','coding_attempt','coding_delivery','coding_feedback'
      )),
      aggregate_id TEXT NOT NULL,
      aggregate_sequence INTEGER NOT NULL CHECK(aggregate_sequence > 0),
      event_type TEXT NOT NULL,
      event_schema_version INTEGER NOT NULL CHECK(event_schema_version > 0),
      occurred_at INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      command_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      causation_event_id TEXT,
      installation_id TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      UNIQUE(aggregate_type,aggregate_id,aggregate_sequence)
    );
    INSERT INTO domain_events(
      global_position,event_id,aggregate_type,aggregate_id,aggregate_sequence,
      event_type,event_schema_version,occurred_at,recorded_at,command_id,
      correlation_id,causation_event_id,installation_id,actor_json,payload_json,
      payload_digest
    ) SELECT
      global_position,event_id,aggregate_type,aggregate_id,aggregate_sequence,
      event_type,event_schema_version,occurred_at,recorded_at,command_id,
      correlation_id,causation_event_id,installation_id,actor_json,payload_json,
      payload_digest
    FROM domain_events_before_intake ORDER BY global_position;
    DROP TABLE domain_events_before_intake;
    CREATE INDEX idx_domain_events_command
      ON domain_events(command_id,global_position);
    CREATE INDEX idx_domain_events_correlation
      ON domain_events(correlation_id,global_position);
  `);
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required`);
  return normalized;
}

function nonnegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative integer`);
  }
  return value;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function parseJson<T>(value: string, label: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`${label} contains invalid JSON`);
  }
}

function eventFromRow(row: EventRow): DomainEventEnvelope {
  return {
    eventId: row.event_id,
    globalPosition: Number(row.global_position),
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateSequence: Number(row.aggregate_sequence),
    eventType: row.event_type,
    eventSchemaVersion: Number(row.event_schema_version),
    occurredAt: Number(row.occurred_at),
    recordedAt: Number(row.recorded_at),
    commandId: row.command_id,
    correlationId: row.correlation_id,
    causationEventId: row.causation_event_id,
    installationId: row.installation_id,
    actor: parseJson<DomainEventActor>(row.actor_json, "domain event actor"),
    payload: parseJson<unknown>(row.payload_json, "domain event payload"),
    payloadDigest: row.payload_digest,
  };
}

export class SqliteDomainEventStore {
  readonly #database: Database;
  readonly #installationId: string;
  readonly #now: () => number;

  constructor(database: Database, options: EventStoreOptions) {
    this.#database = database;
    this.#installationId = requiredText(options.installationId, "installation id");
    this.#now = options.now ?? Date.now;
    ensureDomainEventSchema(database);
  }

  appendCommand<T>(
    command: AppendCommand<T>,
    inlineProject?: (events: readonly DomainEventEnvelope[]) => void,
  ): AppendCommandResult<T> {
    const commandId = requiredText(command.commandId, "domain command id");
    const correlationId = requiredText(
      command.correlationId,
      "domain command correlation id",
    );
    if (command.appends.length === 0) {
      throw new Error("domain command must append at least one aggregate");
    }
    const commandDigest = canonicalDigest({
      correlationId,
      appends: command.appends,
      result: command.result,
    });
    const existing = this.#database.query(
      `SELECT command_digest,result_json,first_global_position,last_global_position
       FROM domain_commands WHERE command_id=?`,
    ).get(commandId) as CommandRow | null;
    if (existing !== null) {
      if (existing.command_digest !== commandDigest) {
        throw new Error("domain command idempotency collision");
      }
      return {
        replayed: true,
        result: parseJson<T>(existing.result_json, "domain command result"),
        events: this.#eventsForPositionRange(
          existing.first_global_position,
          existing.last_global_position,
        ),
      };
    }

    return this.#database.transaction(() => {
      const raced = this.#database.query(
        "SELECT command_digest,result_json,first_global_position,last_global_position FROM domain_commands WHERE command_id=?",
      ).get(commandId) as CommandRow | null;
      if (raced !== null) {
        if (raced.command_digest !== commandDigest) {
          throw new Error("domain command idempotency collision");
        }
        return {
          replayed: true,
          result: parseJson<T>(raced.result_json, "domain command result"),
          events: this.#eventsForPositionRange(
            raced.first_global_position,
            raced.last_global_position,
          ),
        };
      }

      const now = nonnegativeInteger(this.#now(), "domain event recorded time");
      const appended: DomainEventEnvelope[] = [];
      const seenEventIds = new Set<string>();
      for (const aggregate of command.appends) {
        const aggregateId = requiredText(aggregate.aggregateId, "aggregate id");
        const expectedSequence = nonnegativeInteger(
          aggregate.expectedSequence,
          "expected aggregate sequence",
        );
        if (aggregate.events.length === 0) {
          throw new Error("aggregate append must include at least one event");
        }
        const row = this.#database.query(
          `SELECT COALESCE(MAX(aggregate_sequence),0) AS sequence
           FROM domain_events WHERE aggregate_type=? AND aggregate_id=?`,
        ).get(aggregate.aggregateType, aggregateId) as { sequence: number };
        if (Number(row.sequence) !== expectedSequence) {
          throw new Error("event stream concurrency conflict");
        }
        for (const [index, event] of aggregate.events.entries()) {
          const eventId = requiredText(event.eventId, "domain event id");
          if (seenEventIds.has(eventId)) {
            throw new Error("domain command contains a duplicate event id");
          }
          seenEventIds.add(eventId);
          const eventType = requiredText(event.eventType, "domain event type");
          const eventSchemaVersion = positiveInteger(
            event.eventSchemaVersion,
            "domain event schema version",
          );
          const occurredAt = nonnegativeInteger(
            event.occurredAt,
            "domain event occurred time",
          );
          const actor = {
            kind: event.actor.kind,
            id: requiredText(event.actor.id, "domain event actor id"),
          };
          const aggregateSequence = expectedSequence + index + 1;
          const payloadDigest = canonicalDigest(event.payload);
          const inserted = this.#database.query(
            `INSERT INTO domain_events(
               event_id,aggregate_type,aggregate_id,aggregate_sequence,event_type,
               event_schema_version,occurred_at,recorded_at,command_id,
               correlation_id,causation_event_id,installation_id,actor_json,
               payload_json,payload_digest
             ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            eventId,
            aggregate.aggregateType,
            aggregateId,
            aggregateSequence,
            eventType,
            eventSchemaVersion,
            occurredAt,
            now,
            commandId,
            correlationId,
            event.causationEventId,
            this.#installationId,
            JSON.stringify(actor),
            JSON.stringify(event.payload),
            payloadDigest,
          );
          const globalPosition = Number(inserted.lastInsertRowid);
          appended.push({
            eventId,
            globalPosition,
            aggregateType: aggregate.aggregateType,
            aggregateId,
            aggregateSequence,
            eventType,
            eventSchemaVersion,
            occurredAt,
            recordedAt: now,
            commandId,
            correlationId,
            causationEventId: event.causationEventId,
            installationId: this.#installationId,
            actor,
            payload: event.payload,
            payloadDigest,
          });
        }
      }
      inlineProject?.(appended);
      const firstPosition = appended[0]!.globalPosition;
      const lastPosition = appended.at(-1)!.globalPosition;
      this.#database.query(
        `INSERT INTO domain_commands(
           command_id,command_digest,correlation_id,result_json,
           first_global_position,last_global_position,recorded_at
         ) VALUES(?,?,?,?,?,?,?)`,
      ).run(
        commandId,
        commandDigest,
        correlationId,
        JSON.stringify(command.result),
        firstPosition,
        lastPosition,
        now,
      );
      return { replayed: false, result: command.result, events: appended };
    }).immediate();
  }

  readAggregate(
    aggregateType: DomainAggregateType,
    aggregateId: string,
  ): DomainEventEnvelope[] {
    return (this.#database.query(
      `SELECT * FROM domain_events
       WHERE aggregate_type=? AND aggregate_id=?
       ORDER BY aggregate_sequence`,
    ).all(aggregateType, aggregateId) as EventRow[]).map(eventFromRow);
  }

  readCommand(commandId: string): DomainEventEnvelope[] {
    return (this.#database.query(
      `SELECT * FROM domain_events WHERE command_id=? ORDER BY global_position`,
    ).all(requiredText(commandId, "domain command id")) as EventRow[])
      .map(eventFromRow);
  }

  readCorrelation(correlationId: string): DomainEventEnvelope[] {
    return (this.#database.query(
      `SELECT * FROM domain_events WHERE correlation_id=? ORDER BY global_position`,
    ).all(requiredText(correlationId, "domain event correlation id")) as EventRow[])
      .map(eventFromRow);
  }

  latestPosition(): number {
    const row = this.#database.query(
      "SELECT COALESCE(MAX(global_position),0) AS position FROM domain_events",
    ).get() as { position: number };
    return Number(row.position);
  }

  readAfter(globalPosition: number, limit: number): DomainEventEnvelope[] {
    nonnegativeInteger(globalPosition, "domain event cursor");
    positiveInteger(limit, "domain event page size");
    return (this.#database.query(
      `SELECT * FROM domain_events WHERE global_position>?
       ORDER BY global_position LIMIT ?`,
    ).all(globalPosition, limit) as EventRow[]).map(eventFromRow);
  }

  loadCheckpoint(projectionName: string): ProjectionCheckpoint | null {
    const row = this.#database.query(
      "SELECT * FROM projection_checkpoints WHERE projection_name=?",
    ).get(projectionName) as CheckpointRow | null;
    return row === null ? null : {
      projectionName: row.projection_name,
      projectionVersion: Number(row.projection_version),
      globalPosition: Number(row.global_position),
      stateDigest: row.state_digest,
      updatedAt: Number(row.updated_at),
    };
  }

  saveCheckpoint(checkpoint: Omit<ProjectionCheckpoint, "updatedAt">): void {
    const now = nonnegativeInteger(this.#now(), "projection checkpoint time");
    this.#database.query(
      `INSERT INTO projection_checkpoints(
         projection_name,projection_version,global_position,state_digest,updated_at
       ) VALUES(?,?,?,?,?)
       ON CONFLICT(projection_name) DO UPDATE SET
         projection_version=excluded.projection_version,
         global_position=excluded.global_position,
         state_digest=excluded.state_digest,
         updated_at=excluded.updated_at`,
    ).run(
      requiredText(checkpoint.projectionName, "projection name"),
      positiveInteger(checkpoint.projectionVersion, "projection version"),
      nonnegativeInteger(checkpoint.globalPosition, "projection position"),
      requiredText(checkpoint.stateDigest, "projection state digest"),
      now,
    );
  }

  transaction<T>(operation: () => T): T {
    return this.#database.transaction(operation).immediate();
  }

  #eventsForPositionRange(first: number, last: number): DomainEventEnvelope[] {
    return (this.#database.query(
      `SELECT * FROM domain_events
       WHERE global_position BETWEEN ? AND ? ORDER BY global_position`,
    ).all(first, last) as EventRow[]).map(eventFromRow);
  }
}
