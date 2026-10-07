import { lstatSync } from "node:fs";
import { join } from "node:path";

export const DWS_SKILL_VERSION = "v1.0.58";
export const A1_SKILL_VERSION = "0.64.0";
export const DEFAULT_PROVIDER_SKILLS_VERSION = `dws-${DWS_SKILL_VERSION}+a1-${A1_SKILL_VERSION}`;

export const DWS_PROVIDER_SKILL_NAMES = [
  "dingtalk-aisearch",
  "dingtalk-aitable",
  "dingtalk-calendar",
  "dingtalk-chat",
  "dingtalk-contact",
  "dingtalk-doc",
  "dingtalk-drive",
  "dingtalk-event",
  "dingtalk-mail",
  "dingtalk-minutes",
  "dingtalk-misc",
  "dingtalk-shared",
  "dingtalk-todo",
  "dingtalk-wiki",
] as const;

export const A1_PROVIDER_SKILL_NAMES = ["a1"] as const;

export const DEFAULT_PROVIDER_SKILL_NAMES: readonly string[] = [
  ...DWS_PROVIDER_SKILL_NAMES,
  ...A1_PROVIDER_SKILL_NAMES,
];

/**
 * The single agent-facing guidance for native CLI work, composed from the pinned skill constants.
 * The executor injects it verbatim only while the parent native CLI bridge is available.
 */
export const NATIVE_CLI_EXECUTOR_GUIDANCE =
  `For a1/acode use the native a1 CLI through run_command, with the default a1 skill (a1@${A1_SKILL_VERSION}) or a1 --help. ` +
  `DWS skills (${DWS_SKILL_VERSION}) are readable without login, and dws runs natively through run_command too. ` +
  "The host supplies the requesting user’s bound account; do not invoke legacy a1.workitem.get/acode business wrappers or ask for Console approval to read. " +
  "A missing account or failed command returns a concrete error; report it accurately. " +
  "For GitHub use native gh through run_command (gh --help discovers commands), with the requesting user’s bound GitHub account. " +
  "Specify the repository explicitly with -R owner/repo or --repo owner/repo when needed; the host does not inherit a repository checkout. " +
  "Never run auth login/logout or request tokens inside a task; the user manages login in My accounts. " +
  "Confirmation and identity flags (--yes/-y/--assume-yes/--no-confirm/--skip-confirm/--auto-confirm/--profile/--config) are refused as native_cli_arg_forbidden with exit 5: retry without them. " +
  "A stderr line starting native_cli_fell_through means the run fell back to the ambient PATH CLI without your bound account: treat its output as unauthenticated and report the stated reason. " +
  "Exit 5 otherwise means the native route refused or its transport failed; exit 127 means no real CLI exists on PATH after such a fallback.";

function isDir(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

export function resolveDefaultProviderSkillRoots(bundleDir: string): string[] {
  if (!isDir(bundleDir)) {
    throw new Error(
      `Default provider skills are not deployed at ${bundleDir} (expected ${DEFAULT_PROVIDER_SKILLS_VERSION}); deploy the pinned DWS bundle (dws skill setup --mode multi, ${DWS_SKILL_VERSION}) and a1 skill (a1 skill install a1@${A1_SKILL_VERSION}).`,
    );
  }
  const missing: string[] = [];
  for (const name of DEFAULT_PROVIDER_SKILL_NAMES) {
    const skillDir = join(bundleDir, name);
    if (!isDir(skillDir) || !isFile(join(skillDir, "SKILL.md")) || !isDir(join(skillDir, "references"))) {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Default provider skills deployment is incomplete at ${bundleDir}: missing ${missing.join(", ")}; redeploy the pinned bundle ${DEFAULT_PROVIDER_SKILLS_VERSION}.`,
    );
  }
  return [bundleDir];
}

export function defaultProviderBundleDir(dataRoot: string, environment: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = environment.VOXLOOM_PROVIDER_SKILLS_DIR?.trim();
  if (override !== undefined && override !== "") return override;
  return join(dataRoot, "provider-skills", DEFAULT_PROVIDER_SKILLS_VERSION);
}

export function resolveDefaultProviderSkillRootsForRoot(dataRoot: string, environment: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return resolveDefaultProviderSkillRoots(defaultProviderBundleDir(dataRoot, environment));
}

export function mergeDefaultProviderScope(
  customRoots: readonly string[],
  defaultRoots: readonly string[],
): { schema_version: "flyclaw.runtime.skill-scope.v1"; roots: string[] } {
  const roots: string[] = [...customRoots];
  for (const root of defaultRoots) {
    if (!roots.includes(root)) roots.push(root);
  }
  return { schema_version: "flyclaw.runtime.skill-scope.v1", roots };
}
