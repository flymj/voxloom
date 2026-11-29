export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
}

export type WebSearchErrorCode =
  | "missing_key"
  | "auth"
  | "rate_limited"
  | "upstream"
  | "timeout"
  | "invalid_input"
  | "network";

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;

  constructor(code: WebSearchErrorCode, message: string) {
    super(message);
    this.name = "WebSearchError";
    this.code = code;
  }
}

const MIN_COUNT = 1;
const MAX_COUNT = 10;
const DEFAULT_COUNT = 5;

export function clampSearchCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_COUNT;
  return Math.min(MAX_COUNT, Math.max(MIN_COUNT, Math.trunc(value)));
}
