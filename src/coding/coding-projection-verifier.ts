import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AggregateAppend, DomainEventEnvelope } from "../events/domain-event.ts";
import { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { intakeEventProjector } from "../intake/intake-events.ts";
import { codingEventProjector } from "./coding-projection.ts";

export interface CodingProjectionVerification {
  schemaVersion: "voxloom.coding-projection-verification.v1";
  installationId: string;
  livePosition: number;
  shadowPosition: number;
  liveDigest: string;
  shadowDigest: string;
  orphanExecutionEventCount: number;
  intakeProjection: {
    livePosition: number;
    shadowPosition: number;
    liveDigest: string;
    shadowDigest: string;
    matches: boolean;
  };
  matches: boolean;
}

function readAllEvents(store: WorkspaceStore): DomainEventEnvelope[] {
  const events: DomainEventEnvelope[] = [];
  let position = 0;
  while (true) {
    const page = store.domainEvents().readAfter(position, 500);
    if (page.length === 0) return events;
    events.push(...page);
    position = page.at(-1)!.globalPosition;
  }
}

function replayIntoShadow(
  events: readonly DomainEventEnvelope[],
  shadow: WorkspaceStore,
): void {
  let index = 0;
  while (index < events.length) {
    const commandId = events[index]!.commandId;
    const commandEvents: DomainEventEnvelope[] = [];
    while (index < events.length && events[index]!.commandId === commandId) {
      commandEvents.push(events[index]!);
      index += 1;
    }
    const appends: AggregateAppend[] = [];
    for (const item of commandEvents) {
      const previous = appends.at(-1);
      if (
        previous !== undefined &&
        previous.aggregateType === item.aggregateType &&
        previous.aggregateId === item.aggregateId
      ) {
        (previous.events as Array<AggregateAppend["events"][number]>).push({
          eventId: item.eventId,
          eventType: item.eventType,
          eventSchemaVersion: item.eventSchemaVersion,
          occurredAt: item.occurredAt,
          actor: item.actor,
          causationEventId: item.causationEventId,
          payload: item.payload,
        });
        continue;
      }
      appends.push({
        aggregateType: item.aggregateType,
        aggregateId: item.aggregateId,
        expectedSequence: item.aggregateSequence - 1,
        events: [{
          eventId: item.eventId,
          eventType: item.eventType,
          eventSchemaVersion: item.eventSchemaVersion,
          occurredAt: item.occurredAt,
          actor: item.actor,
          causationEventId: item.causationEventId,
          payload: item.payload,
        }],
      });
    }
    shadow.domainEvents().appendCommand({
      commandId,
      correlationId: commandEvents[0]!.correlationId,
      appends,
      result: { importedEventIds: commandEvents.map((event) => event.eventId) },
    });
  }
}

export function verifyCodingProjection(
  source: WorkspaceStore,
): CodingProjectionVerification {
  const identity = source.identity();
  source.projectionRunner().catchUp(codingEventProjector);
  const intakeLive = source.projectionRunner().catchUp(intakeEventProjector);
  const allEvents = readAllEvents(source);
  const createdAttempts = new Set(
    allEvents
      .filter((event) => event.eventType === "CodingAttemptCreated")
      .map((event) => event.aggregateId),
  );
  const orphanExecutionEventCount = allEvents.filter((event) =>
    (event.eventType === "CodingRunStarted" ||
      event.eventType === "CodingRunTerminalObserved") &&
    !createdAttempts.has(event.aggregateId)
  ).length;
  const livePosition = allEvents.at(-1)?.globalPosition ?? 0;
  const liveDigest = source.projectionDigest(codingEventProjector);
  const liveIntakeDigest = source.projectionDigest(intakeEventProjector);
  const root = mkdtempSync(join(tmpdir(), "voxloom-coding-shadow-"));
  let shadow: WorkspaceStore | null = null;
  try {
    shadow = WorkspaceStore.open({
      workspacesDir: join(root, "workspaces"),
      workspaceId: crypto.randomUUID(),
      installationId: identity.installationId,
      now: () => Date.now(),
    });
    replayIntoShadow(allEvents, shadow);
    const caughtUp = shadow.projectionRunner().catchUp(codingEventProjector);
    const intakeCaughtUp = shadow.projectionRunner().catchUp(intakeEventProjector);
    const shadowDigest = shadow.projectionDigest(codingEventProjector);
    const shadowIntakeDigest = shadow.projectionDigest(intakeEventProjector);
    const codingMatches = livePosition === caughtUp.position && liveDigest === shadowDigest;
    const intakeMatches =
      livePosition === intakeLive.position &&
      livePosition === intakeCaughtUp.position &&
      liveIntakeDigest === shadowIntakeDigest;
    return {
      schemaVersion: "voxloom.coding-projection-verification.v1",
      installationId: identity.installationId,
      livePosition,
      shadowPosition: caughtUp.position,
      liveDigest,
      shadowDigest,
      orphanExecutionEventCount,
      intakeProjection: {
        livePosition: intakeLive.position,
        shadowPosition: intakeCaughtUp.position,
        liveDigest: liveIntakeDigest,
        shadowDigest: shadowIntakeDigest,
        matches: intakeMatches,
      },
      matches: codingMatches && intakeMatches && orphanExecutionEventCount === 0,
    };
  } finally {
    shadow?.close();
    rmSync(root, { recursive: true, force: true });
  }
}
