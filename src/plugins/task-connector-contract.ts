/**
 * Task connector contract: the third plugin adapter kind next to `auth` and
 * `commands`. A connector lets the host (never the model) discover tasks in an
 * external task system, take them, follow their activity and write back.
 *
 * Nothing here names a concrete system. Raw statuses are opaque strings; the
 * host maps them to the five execution states with per-instance configuration.
 * A package declares `taskConnector.adapter` in plugin.json and exports
 * `createTaskConnector()` from that module.
 */

/** The only status vocabulary the host core understands. `unknown` never executes. */
export const TASK_EXECUTION_STATES = ["claimable", "in_progress", "waiting_input", "closed", "unknown"] as const;
export type TaskExecutionState = (typeof TASK_EXECUTION_STATES)[number];

/**
 * A capability is what the adapter can do AND whether that was proven against
 * the real system. An unverified capability is still usable; the host reports
 * it and takes the weaker path where the difference matters.
 */
export interface TaskConnectorCapability<Support extends string> {
  support: Support;
  verified: boolean;
  note?: string;
}

export interface TaskConnectorCapabilities {
  /**
   * `atomic`: the external system rejects the write when the expected status or
   * version no longer holds. `detect`: write, read back, report a conflict after
   * the fact (not atomic). `none`: the adapter cannot take tasks; the host only observes.
   */
  claim: TaskConnectorCapability<"atomic" | "detect" | "none">;
  /** `stable`: the system issues activity IDs. `derived`: the adapter derives them from content and time. */
  activityIds: TaskConnectorCapability<"stable" | "derived" | "none">;
  /** Whether a written comment can carry a marker the adapter can find again. */
  operationMarkers: TaskConnectorCapability<"readable" | "none">;
  /** Whether a progress comment can be updated in place instead of appended. */
  commentEdit: TaskConnectorCapability<"supported" | "none">;
  /** Whether the adapter can name the account it writes as (needed to filter its own echo by author). */
  identity: TaskConnectorCapability<"supported" | "none">;
  createTask: TaskConnectorCapability<"supported" | "none">;
}

export interface ExternalActor {
  id: string;
  displayName: string | null;
}

export interface ExternalTaskSnapshot {
  externalId: string;
  url: string | null;
  title: string;
  body: string;
  /** Opaque status as the external system names it. */
  rawStatus: string;
  /** Opaque optimistic-concurrency token, when the system has one. */
  version: string | null;
  creator: ExternalActor | null;
  assignee: ExternalActor | null;
  /** Who last changed the task, when the system reports it. */
  updatedBy: ExternalActor | null;
  updatedAt: number | null;
}

export type ExternalActivityKind = "comment" | "status_change" | "other";

export interface ExternalActivity {
  /** Unique within one external task. Stability is declared by `capabilities().activityIds`. */
  activityId: string;
  kind: ExternalActivityKind;
  author: ExternalActor | null;
  occurredAt: number | null;
  /** Comment text, or a short description for other kinds. Untrusted input. */
  body: string;
  /** For `status_change`: the raw status the task moved to. */
  toRawStatus: string | null;
  /** Opaque reference for humans debugging (never interpreted by the host). */
  rawRef: string | null;
}

export type ConnectorFailureCode =
  /** Credentials missing or expired: polling cannot continue until a person signs in again. */
  | "auth_required"
  /** The system could not be reached or throttled the call; retry later. */
  | "unavailable"
  /** The adapter does not support this call. */
  | "unsupported"
  /** The call was refused for a reason retrying will not fix. */
  | "rejected";

export class TaskConnectorError extends Error {
  constructor(readonly code: ConnectorFailureCode, message?: string) {
    super(message ?? code);
    this.name = "TaskConnectorError";
  }
}

/**
 * Result of an external write.
 * - `applied`: the system accepted it.
 * - `conflict`: a conditional write found another state; nothing was written.
 * - `failed`: definitely not written (refused before any side effect).
 * - `unknown`: the write may or may not have happened (timeout, lost reply).
 *   The host must reconcile before deciding anything else.
 */
export type ConnectorWriteOutcome = "applied" | "conflict" | "failed" | "unknown";

export interface ConnectorWriteResult {
  outcome: ConnectorWriteOutcome;
  /** External reference of what was written (comment ID, task ID), when known. */
  externalRef: string | null;
  /** Fresh snapshot after the write, when the adapter read one back. */
  snapshot?: ExternalTaskSnapshot | null;
  detail?: string;
}

export interface ConnectorClaimInput {
  externalId: string;
  /** What the host saw when it decided to take the task. */
  expectedRawStatus: string;
  expectedVersion: string | null;
  /** Raw status that means "being worked on" for this instance. */
  targetRawStatus: string;
  /** Stable host operation ID; the adapter leaves it as a marker when it can. */
  operationId: string;
  /** Marker text the adapter should embed so the claim can be found again. */
  marker: string;
}

export interface ConnectorCommentInput {
  externalId: string;
  body: string;
  operationId: string;
  marker: string;
  /** External reference of an earlier comment to update in place, when `commentEdit` is supported. */
  updateRef?: string | null;
}

export interface ConnectorStatusInput {
  externalId: string;
  targetRawStatus: string;
  operationId: string;
}

export interface ConnectorCreateInput {
  title: string;
  body: string;
  /** Raw status to create the task in, when the instance configures one. */
  initialRawStatus: string | null;
  operationId: string;
  marker: string;
}

export type ConnectorOperationKind = "claim" | "comment" | "status" | "create";

export interface ConnectorFindOperationInput {
  kind: ConnectorOperationKind;
  /** Null only for `create`, where the task itself is what is being looked for. */
  externalId: string | null;
  operationId: string;
  marker: string;
  /** For `claim` and `status`: the raw status the write was meant to leave. */
  targetRawStatus?: string | null;
}

/**
 * Answer to "did that write happen?".
 * `unknown` means the adapter cannot tell; the host then stops and asks a person.
 */
export interface ConnectorFindOperationResult {
  state: "present" | "absent" | "unknown";
  externalRef: string | null;
}

export interface ConnectorCliResult {
  status: "completed" | "failed" | "timeout" | "cancelled";
  returncode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Host refusal reason (account not connected, busy, launch refused); null when the process ran. */
  reason: string | null;
}

/**
 * What the host gives an adapter. An adapter that talks to its system through
 * the package's native CLI uses `exec`; the host launches it under the
 * configured account with the package's own command adapter. An adapter with no
 * CLI ignores it.
 */
export interface TaskConnectorHost {
  /** Per-instance, operator-edited settings. Opaque to the host core. */
  readonly settings: Readonly<Record<string, unknown>>;
  exec(argv: readonly string[], options?: { stdin?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<ConnectorCliResult>;
  now(): number;
}

export interface ConnectorListInput {
  /** Adapter-defined page cursor from the previous call; null for the first page. */
  cursor: string | null;
  limit: number;
}

export interface ConnectorListResult {
  items: ExternalTaskSnapshot[];
  /** Null when there are no more pages in this sweep. */
  nextCursor: string | null;
}

export interface ConnectorActivitiesInput {
  externalId: string;
  /** Adapter-defined cursor: activities after this point only. Null reads from the beginning. */
  after: string | null;
  limit: number;
}

export interface ConnectorActivitiesResult {
  /** Oldest first. */
  items: ExternalActivity[];
  /** Cursor to store once every returned item is persisted. */
  cursor: string | null;
}

/**
 * All read methods throw `TaskConnectorError`. Write methods never throw for an
 * uncertain outcome: they return `outcome: "unknown"` so the host can reconcile.
 */
export interface TaskConnector {
  capabilities(): TaskConnectorCapabilities;
  /** The account external writes are made as; null when the system does not say. */
  whoami(): Promise<ExternalActor | null>;
  /** Tasks in the configured project space that the instance settings select. */
  listTasks(input: ConnectorListInput): Promise<ConnectorListResult>;
  getTask(externalId: string): Promise<ExternalTaskSnapshot | null>;
  listActivities(input: ConnectorActivitiesInput): Promise<ConnectorActivitiesResult>;
  claim(input: ConnectorClaimInput): Promise<ConnectorWriteResult>;
  comment(input: ConnectorCommentInput): Promise<ConnectorWriteResult>;
  setStatus(input: ConnectorStatusInput): Promise<ConnectorWriteResult>;
  createTask(input: ConnectorCreateInput): Promise<ConnectorWriteResult>;
  findOperation(input: ConnectorFindOperationInput): Promise<ConnectorFindOperationResult>;
}

export type TaskConnectorFactory = (host: TaskConnectorHost) => TaskConnector;

/** Marker the host embeds in external writes so they can be recognised as its own. */
export function operationMarker(operationId: string): string {
  return `[voxloom-op:${operationId}]`;
}

const MARKER_PATTERN = /\[voxloom-op:([A-Za-z0-9_-]{8,64})\]/g;

/** Operation IDs carried by a piece of external text. */
export function operationMarkersIn(text: string): string[] {
  return [...text.matchAll(MARKER_PATTERN)].map(match => match[1]!);
}
