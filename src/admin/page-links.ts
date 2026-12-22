/**
 * The Agent's detail pages. An answer references a published page as `artifact://<revision_id>`; the model never
 * holds a working URL. The host turns that reference into a signed capability link when the reply is sent, only for
 * a revision the replying task itself may read, so a page travels exactly as far as the reply that names it.
 * Nothing the answer does not reference is ever added.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { artifactUrl, reportSigningKey } from "./report-link.ts";

const UUID_PART = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A Markdown link or image whose target is a page reference, or a bare reference. */
const REFERENCE = new RegExp(`(!?)\\[([^\\]\\n]*)\\]\\(artifact:(?://)?(${UUID_PART})\\)|<?artifact://(${UUID_PART})>?`, "giu");
/** Fenced blocks and inline code are quoted text, not references. */
const CODE = /(^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2[`~]*[ \t]*$|(?![\s\S]))|`[^`\n]*`)/mu;

export interface PageReader {
  userId: string;
  requestId: string;
}

/** Fails closed: an unreadable store, a foreign or revoked revision, or a non-text one yields null. */
function readableRevision(root: string, reader: PageReader, revisionId: string): boolean {
  const path = join(root, "control", "personal-tools.sqlite");
  if (!existsSync(path) || !existsSync(join(root, "artifacts", reader.userId, revisionId))) return false;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    return db.query(`SELECT 1 FROM agent_artifacts a JOIN agent_artifact_grants g ON g.revision_id=a.revision_id
      WHERE a.revision_id=? AND a.user_id=? AND a.state='available' AND g.grantee_request_id=? AND g.revoked_at IS NULL
        AND (a.media_type LIKE 'text/%' OR a.media_type='application/json')`).get(revisionId, reader.userId, reader.requestId) !== null;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function resolvePageLinks(input: { root: string; origin: string | undefined; reader: PageReader | null; text: string }): string {
  if (!input.text.includes("artifact:")) return input.text;
  const link = (revisionId: string): string | null => {
    const revision = revisionId.toLowerCase();
    if (input.origin === undefined || !/^https?:\/\//u.test(input.origin) || input.reader === null) return null;
    if (!readableRevision(input.root, input.reader, revision)) return null;
    return artifactUrl(input.origin, reportSigningKey(input.root), input.reader.userId, revision);
  };
  const replace = (text: string): string => text.replace(REFERENCE, (original, image: string | undefined, label: string | undefined, linked: string | undefined, bare: string | undefined) => {
    const url = link((linked ?? bare)!);
    // A reference that cannot be opened keeps its words and loses the dead target.
    if (url === null) return linked === undefined ? original : label!;
    return linked === undefined ? url : `${image}[${label}](${url})`;
  });
  // split() keeps both capture groups: [prose, code, fence marker, prose, ...].
  return input.text.split(new RegExp(CODE.source, "mu")).map((part, index) =>
    index % 3 === 0 ? replace(part) : index % 3 === 1 ? part : "").join("");
}
