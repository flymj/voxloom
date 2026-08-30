import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_WAITING_PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export interface WaitingPromptAnchorPayload {
  attemptId: string;
  waitingPromptId: string;
  expectedAttemptRevision: number;
}

export interface ContinuationAnchorPayload {
  taskId: string;
  attemptId: string;
  expectedAttemptRevision: number;
}

const ANCHOR_PREFIX = "voxloom-wait-v1";
const CONTINUATION_ANCHOR_PREFIX = "voxloom-continue-v1";

export function createContinuationAnchor(
  payload: ContinuationAnchorPayload,
  authorityDigest: string,
): string {
  assertContinuationPayload(payload);
  assertAuthorityDigest(authorityDigest);
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signWithPrefix(
    CONTINUATION_ANCHOR_PREFIX,
    encoded,
    authorityDigest,
  );
  return `${CONTINUATION_ANCHOR_PREFIX}.${encoded}.${signature}`;
}

export function inspectContinuationAnchor(
  anchor: string,
): ContinuationAnchorPayload {
  const [prefix, encoded] = anchor.split(".");
  if (
    prefix !== CONTINUATION_ANCHOR_PREFIX ||
    encoded === undefined ||
    encoded === ""
  ) {
    throw new Error("continuation anchor is invalid");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("continuation anchor payload is invalid");
  }
  assertContinuationPayload(payload);
  return payload;
}

export function verifyContinuationAnchor(
  anchor: string,
  authorityDigest: string,
): ContinuationAnchorPayload {
  assertAuthorityDigest(authorityDigest);
  const [prefix, encoded, signature, extra] = anchor.split(".");
  if (
    prefix !== CONTINUATION_ANCHOR_PREFIX ||
    encoded === undefined ||
    encoded === "" ||
    signature === undefined ||
    signature === "" ||
    extra !== undefined
  ) {
    throw new Error("continuation anchor is invalid");
  }
  const expected = signWithPrefix(
    CONTINUATION_ANCHOR_PREFIX,
    encoded,
    authorityDigest,
  );
  const actualBytes = Buffer.from(signature, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (
    actualBytes.length !== expectedBytes.length ||
    !timingSafeEqual(actualBytes, expectedBytes)
  ) {
    throw new Error("continuation anchor signature mismatch");
  }
  const payload = inspectContinuationAnchor(anchor);
  return payload;
}

export function createWaitingPromptAnchor(
  payload: WaitingPromptAnchorPayload,
  authorityDigest: string,
): string {
  assertPayload(payload);
  assertAuthorityDigest(authorityDigest);
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = sign(encoded, authorityDigest);
  return `${ANCHOR_PREFIX}.${encoded}.${signature}`;
}

export function verifyWaitingPromptAnchor(
  anchor: string,
  authorityDigest: string,
): WaitingPromptAnchorPayload {
  assertAuthorityDigest(authorityDigest);
  const [prefix, encoded, signature, extra] = anchor.split(".");
  if (
    prefix !== ANCHOR_PREFIX ||
    encoded === undefined ||
    encoded === "" ||
    signature === undefined ||
    signature === "" ||
    extra !== undefined
  ) {
    throw new Error("waiting prompt anchor is invalid");
  }
  const expected = sign(encoded, authorityDigest);
  const actualBytes = Buffer.from(signature, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (
    actualBytes.length !== expectedBytes.length ||
    !timingSafeEqual(actualBytes, expectedBytes)
  ) {
    throw new Error("waiting prompt anchor signature mismatch");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("waiting prompt anchor payload is invalid");
  }
  assertPayload(payload);
  return payload;
}

export function inspectWaitingPromptAnchor(
  anchor: string,
): WaitingPromptAnchorPayload {
  const [prefix, encoded] = anchor.split(".");
  if (prefix !== ANCHOR_PREFIX || encoded === undefined || encoded === "") {
    throw new Error("waiting prompt anchor is invalid");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("waiting prompt anchor payload is invalid");
  }
  assertPayload(payload);
  return payload;
}

function sign(payload: string, authorityDigest: string): string {
  return signWithPrefix(ANCHOR_PREFIX, payload, authorityDigest);
}

function signWithPrefix(
  prefix: string,
  payload: string,
  authorityDigest: string,
): string {
  return createHmac("sha256", authorityDigest)
    .update(`${prefix}.${payload}`, "utf8")
    .digest("base64url");
}

function assertAuthorityDigest(value: string): void {
  if (value.trim() === "" || value.length > 256) {
    throw new Error("waiting prompt authority digest is invalid");
  }
}

function assertPayload(value: unknown): asserts value is WaitingPromptAnchorPayload {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("waiting prompt anchor payload is invalid");
  }
  const payload = value as Record<string, unknown>;
  if (
    typeof payload["attemptId"] !== "string" ||
    payload["attemptId"].trim() === "" ||
    typeof payload["waitingPromptId"] !== "string" ||
    payload["waitingPromptId"].trim() === "" ||
    !Number.isSafeInteger(payload["expectedAttemptRevision"]) ||
    Number(payload["expectedAttemptRevision"]) < 1
  ) {
    throw new Error("waiting prompt anchor payload is invalid");
  }
}

function assertContinuationPayload(
  value: unknown,
): asserts value is ContinuationAnchorPayload {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("continuation anchor payload is invalid");
  }
  const payload = value as Record<string, unknown>;
  if (
    typeof payload["taskId"] !== "string" ||
    payload["taskId"].trim() === "" ||
    typeof payload["attemptId"] !== "string" ||
    payload["attemptId"].trim() === "" ||
    !Number.isSafeInteger(payload["expectedAttemptRevision"]) ||
    Number(payload["expectedAttemptRevision"]) < 1
  ) {
    throw new Error("continuation anchor payload is invalid");
  }
}
