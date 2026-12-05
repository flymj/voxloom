/** Stable public causes. Never forward a CLI error, selector or account field to the picker. */
const issues = ["network", "session_expired", "unexpected_response", "identity_mismatch", "timeout", "unknown"] as const;
export type DwsDirectoryIssue = typeof issues[number];
export function dwsDirectoryIssue(value:unknown):DwsDirectoryIssue {
  return issues.find(reason => reason === value) ?? "unknown";
}
