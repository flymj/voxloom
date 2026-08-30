export type DomainAggregateType =
  | "intake"
  | "coding_task"
  | "coding_attempt"
  | "coding_delivery"
  | "coding_feedback";

export type DomainActorKind =
  | "user"
  | "agent"
  | "scheduler"
  | "executor"
  | "provider"
  | "operator";

export interface DomainEventActor {
  kind: DomainActorKind;
  id: string;
}

export interface DomainEventEnvelope<T = unknown> {
  eventId: string;
  globalPosition: number;
  aggregateType: DomainAggregateType;
  aggregateId: string;
  aggregateSequence: number;
  eventType: string;
  eventSchemaVersion: number;
  occurredAt: number;
  recordedAt: number;
  commandId: string;
  correlationId: string;
  causationEventId: string | null;
  installationId: string;
  actor: DomainEventActor;
  payload: T;
  payloadDigest: string;
}

export interface NewDomainEvent<T = unknown> {
  eventId: string;
  eventType: string;
  eventSchemaVersion: number;
  occurredAt: number;
  actor: DomainEventActor;
  causationEventId: string | null;
  payload: T;
}

export interface AggregateAppend {
  aggregateType: DomainAggregateType;
  aggregateId: string;
  expectedSequence: number;
  events: readonly NewDomainEvent[];
}

export interface AppendCommand<T> {
  commandId: string;
  correlationId: string;
  appends: readonly AggregateAppend[];
  result: T;
}

export interface AppendCommandResult<T> {
  replayed: boolean;
  result: T;
  events: readonly DomainEventEnvelope[];
}

export interface ProjectionCheckpoint {
  projectionName: string;
  projectionVersion: number;
  globalPosition: number;
  stateDigest: string;
  updatedAt: number;
}

export interface EventProjector {
  name: string;
  version: number;
  reset(database: import("bun:sqlite").Database): void;
  apply(
    database: import("bun:sqlite").Database,
    event: DomainEventEnvelope,
  ): void;
  digest(database: import("bun:sqlite").Database): string;
}
