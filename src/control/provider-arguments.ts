import { toolError, type ToolOutcome } from "./catalog.ts";

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const PROVIDER_SECRET_ARG_KEY = /^(?:api[_-]?key|secret|token|bearer[_-]?token|password)$/iu;
const TARGET_ALLOWED = ["providerId", "revision"];
export const PROVIDER_ID_ERROR = "providerId must be 1-128 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit.";

export function isProviderId(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ID.test(value);
}

export const clipProviderText = (value: string, max: number): string => {
  const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};
export const invalidProviderArgument = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

export function validateProviderBaseUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: ToolOutcome } {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 2000) return invalidProviderArgument("baseUrl must be 1-2000 characters.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return invalidProviderArgument("baseUrl must be an http or https URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return invalidProviderArgument("baseUrl must be an http or https URL.");
  if (url.username !== "" || url.password !== "") return invalidProviderArgument("baseUrl must not contain credentials; the API key is entered when you approve.");
  if (url.hash !== "") return invalidProviderArgument("baseUrl must not contain a fragment.");
  return { ok: true, value: raw.trim() };
}

export function parseProviderRevision(raw: unknown): { ok: true; value: number | undefined } | { ok: false; error: ToolOutcome } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) return invalidProviderArgument("revision must be a positive integer.");
  return { ok: true, value: raw };
}

export function checkTargetProviderArgs(args: Record<string, unknown>, toolName: string): { ok: true; value: { providerId: string; revision?: number } } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => !TARGET_ALLOWED.includes(key));
  if (unknown !== undefined) return invalidProviderArgument(`${clipProviderText(unknown, 40)} is not an argument of ${toolName}.`);
  const { providerId, revision } = args;
  if (!isProviderId(providerId)) return invalidProviderArgument(PROVIDER_ID_ERROR);
  const checkedRevision = parseProviderRevision(revision);
  if (!checkedRevision.ok) return checkedRevision;
  return { ok: true, value: { providerId, ...(checkedRevision.value === undefined ? {} : { revision: checkedRevision.value }) } };
}
