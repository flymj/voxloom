import { basename } from "node:path";

export type SkillSourceKind = "git" | "archive" | "raw" | "upload" | "path";
export interface SkillSourceDisplay { kind: SkillSourceKind; display: string }

const lastSegment = (path: string): string => {
  const name = basename(path.replace(/\/+$/u, ""));
  return name === "" || name === "." || name === ".." ? "本地目录" : name;
};
const withoutQuery = (value: string): string => {
  try { const url = new URL(value); return `${url.host}${url.pathname}`; } catch { return value.replace(/[?#].*$/u, ""); }
};

/**
 * What a library or Agent skill `source` string means, for people: never an absolute server path (a path source shows only
 * its last segment), never a query string.
 */
export function describeSkillSource(source: string): SkillSourceDisplay {
  if (source.startsWith("git:")) {
    const body = source.slice(4);
    const at = body.lastIndexOf("@");
    const repo = (at > 0 ? body.slice(0, at) : body).replace(/\.git$/u, "");
    const commit = at > 0 ? body.slice(at + 1, at + 8) : "";
    return { kind: "git", display: `${withoutQuery(repo)}${commit === "" ? "" : ` @${commit}`}` };
  }
  if (source.startsWith("archive:")) return { kind: "archive", display: withoutQuery(source.slice(8).replace(/#.*$/u, "")) };
  if (source.startsWith("raw:")) return { kind: "raw", display: withoutQuery(source.slice(4).replace(/#.*$/u, "")) };
  if (source.startsWith("upload:folder:")) return { kind: "upload", display: `文件夹 ${source.slice(14)}` };
  if (source.startsWith("upload:")) return { kind: "upload", display: source.slice(7) };
  const path = source.startsWith("path:") ? source.slice(5) : source;
  return { kind: "path", display: path.startsWith("/") || source.startsWith("path:") ? lastSegment(path) : "本地目录" };
}

/** The original `source` string with any absolute path reduced to its last segment (existing clients keep parsing a string). */
export function publicSkillSource(source: string): string {
  if (source.startsWith("path:")) return `path:${lastSegment(source.slice(5))}`;
  if (source.startsWith("/")) return `path:${lastSegment(source)}`;
  return source;
}
