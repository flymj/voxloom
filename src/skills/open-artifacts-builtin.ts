/**
 * The bundled Open Artifacts skill (upstream @openartifactsai/cli@0.40.3 light-launcher, Apache-2.0).
 * Embedded like every builtin, with two additions the plain text builtins do not need:
 *  - a switch: `VOXLOOM_OPEN_ARTIFACTS=0` (env wins) or settings.json `openArtifacts: {enabled: false}`
 *    keeps it out of the builtin index, the discovery roots and the materialization entirely;
 *  - a statistics-off default written once into the engine's own Open Artifacts home
 *    (`<dataRoot>/open-artifacts/settings.json`); an existing file is never overwritten.
 * Nothing here starts a daemon or touches the network: the launcher downloads the pinned runtime on first use.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import skillText from "../../skills/open-artifacts/SKILL.md" with { type: "text" };
import launcherText from "../../skills/open-artifacts/scripts/open-artifacts.mjs.txt" with { type: "text" };
import newTemplateText from "../../skills/open-artifacts/reference/new-template.md" with { type: "text" };
import newTypeText from "../../skills/open-artifacts/reference/new-type.md" with { type: "text" };
import licenseText from "../../skills/open-artifacts/LICENSE.txt" with { type: "text" };
import noticeText from "../../skills/open-artifacts/NOTICE.txt" with { type: "text" };
import type { HostSkillFile } from "./host-skills.ts";

export const OPEN_ARTIFACTS_SKILL_NAME = "open-artifacts";
export const OPEN_ARTIFACTS_ENV = "VOXLOOM_OPEN_ARTIFACTS";

export const OPEN_ARTIFACTS_FILES: readonly HostSkillFile[] = Object.freeze([
  { path: "SKILL.md", content: skillText },
  { path: "scripts/open-artifacts.mjs", content: launcherText },
  { path: "reference/new-template.md", content: newTemplateText },
  { path: "reference/new-type.md", content: newTypeText },
  { path: "LICENSE.txt", content: licenseText },
  { path: "NOTICE.txt", content: noticeText },
]);

const DEFAULT_SETTINGS = `${JSON.stringify({ statistics: false }, null, 2)}\n`;

/** Env first (`VOXLOOM_OPEN_ARTIFACTS=0` off, `=1` on), then settings.json; absent means on. */
export function openArtifactsEnabled(
  dataRoot: string,
  environment: Record<string, string | undefined> = process.env,
): boolean {
  const fromEnv = environment[OPEN_ARTIFACTS_ENV]?.trim();
  if (fromEnv === "0") return false;
  if (fromEnv === "1") return true;
  const path = join(dataRoot, "settings.json");
  if (!existsSync(path)) return true;
  try {
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
      const declaration = (payload as Record<string, unknown>).openArtifacts;
      if (declaration !== null && typeof declaration === "object" && !Array.isArray(declaration)
        && (declaration as Record<string, unknown>).enabled === false) return false;
    }
  } catch { /* an unreadable settings file does not turn a builtin off */ }
  return true;
}

/** The engine-owned Open Artifacts home; the launcher receives it as OPEN_ARTIFACTS_HOME. */
export function openArtifactsHome(dataRoot: string): string {
  return join(dataRoot, "open-artifacts");
}

/** Writes `statistics: false` once so a daemon started outside a skill call also stays off. Never overwrites. */
export function ensureOpenArtifactsSettings(dataRoot: string): void {
  const home = openArtifactsHome(dataRoot);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, "settings.json");
  if (existsSync(path)) return;
  writeFileSync(path, DEFAULT_SETTINGS, { mode: 0o600, flag: "wx" });
}