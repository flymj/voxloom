import type { Database } from "bun:sqlite";

import type { DomainEventEnvelope, EventProjector } from "./domain-event.ts";
import type { SqliteDomainEventStore } from "./sqlite-event-store.ts";

export class ProjectionRunner {
  readonly #database: Database;
  readonly #events: SqliteDomainEventStore;

  constructor(database: Database, events: SqliteDomainEventStore) {
    this.#database = database;
    this.#events = events;
  }

  applyInline(
    projector: EventProjector,
    events: readonly DomainEventEnvelope[],
  ): { applied: number; position: number } {
    if (events.length === 0) {
      throw new Error("inline projection requires at least one event");
    }
    const existing = this.#events.loadCheckpoint(projector.name);
    if (existing !== null && existing.projectionVersion !== projector.version) {
      throw new Error("projection version changed without a rebuild");
    }
    let position = existing?.globalPosition ?? 0;
    for (const event of events) {
      if (event.globalPosition !== position + 1) {
        throw new Error("inline projection is not caught up to the event stream");
      }
      projector.apply(this.#database, event);
      position = event.globalPosition;
    }
    this.#events.saveCheckpoint({
      projectionName: projector.name,
      projectionVersion: projector.version,
      globalPosition: position,
      stateDigest: projector.digest(this.#database),
    });
    return { applied: events.length, position };
  }

  catchUp(
    projector: EventProjector,
    batchSize = 200,
  ): { applied: number; position: number } {
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new Error("projection batch size must be a positive integer");
    }
    const existing = this.#events.loadCheckpoint(projector.name);
    if (existing !== null && existing.projectionVersion !== projector.version) {
      throw new Error("projection version changed without a rebuild");
    }
    let position = existing?.globalPosition ?? 0;
    let applied = 0;
    while (true) {
      const page = this.#events.readAfter(position, batchSize);
      if (page.length === 0) break;
      this.#events.transaction(() => {
        for (const event of page) {
          if (event.globalPosition !== position + 1) {
            throw new Error("domain event global position is not contiguous");
          }
          projector.apply(this.#database, event);
          position = event.globalPosition;
          applied += 1;
        }
        this.#events.saveCheckpoint({
          projectionName: projector.name,
          projectionVersion: projector.version,
          globalPosition: position,
          stateDigest: projector.digest(this.#database),
        });
      });
    }
    return { applied, position };
  }

  rebuild(projector: EventProjector, batchSize = 200): {
    position: number;
    digest: string;
  } {
    this.#events.transaction(() => {
      projector.reset(this.#database);
      this.#database.query(
        "DELETE FROM projection_checkpoints WHERE projection_name=?",
      ).run(projector.name);
    });
    const result = this.catchUp(projector, batchSize);
    return { position: result.position, digest: projector.digest(this.#database) };
  }
}
