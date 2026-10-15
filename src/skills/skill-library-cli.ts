import { statSync } from "node:fs";
import { basename, resolve } from "node:path";

import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { AccountStore } from "../accounts/store.ts";
import { parseOptions, success, type CliResult } from "../cli-support.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { skillArchiveKind } from "./skill-archive.ts";
import { SkillLibrary, SkillLibraryError, type SkillLibrarySource } from "./skill-library.ts";

function fail(error: SkillLibraryError, json: boolean): CliResult {
  return {
    code: 2,
    stdout: json ? JSON.stringify({ code: error.code, message: error.message }) : "",
    stderr: `${error.code}: ${error.message}`,
  };
}

function sourceFor(value: string): SkillLibrarySource {
  const path = resolve(value);
  let isFile = false;
  try { isFile = statSync(path).isFile(); } catch { /* reported by install */ }
  if (!isFile) return { kind: "path", path };
  // A SKILL.md on disk means "the skill in this directory", like `skill install`; archives are extracted.
  if (basename(path) === "SKILL.md") return { kind: "path", path };
  if (skillArchiveKind(path) !== null) return { kind: "archive", file: path };
  throw new SkillLibraryError("skill_archive_invalid", "Source must be a directory, .zip, .tar.gz, .tgz or SKILL.md");
}

/** `skill-library list|install SOURCE|remove NAME (--account ID | --platform) [--force] [--json]` */
export function skillLibraryCommand(
  paths: VoxLoomPaths,
  accounts: Pick<AccountStore, "getUser">,
  args: readonly string[],
  json: boolean,
): CliResult {
  const action = args[0];
  if (action !== "list" && action !== "install" && action !== "remove") {
    throw new Error("usage: skill-library list|install SOURCE|remove NAME (--account ID | --platform) [--force] [--json]");
  }
  const operand = action === "list" ? undefined : args[1];
  if (action !== "list" && (operand === undefined || operand.startsWith("--"))) {
    throw new Error(`skill-library ${action} needs a ${action === "install" ? "SOURCE" : "NAME"}`);
  }
  const options = parseOptions(args.slice(action === "list" ? 1 : 2), ["--account"], ["--platform", "--force"]);
  const platform = options.flags.has("--platform");
  const account = options.values.get("--account");
  if (platform === (account !== undefined)) throw new Error("skill-library needs exactly one of --account ID or --platform");
  if (options.flags.has("--force") && action !== "install") throw new Error("--force applies only to install");

  let root: string;
  let actor: string;
  let owner: string;
  if (account !== undefined) {
    const user = accounts.getUser(account);
    if (user === undefined || user === null) throw new Error(`unknown account ${account}`);
    if (user.enabled !== true) throw new Error(`account ${account} is disabled`);
    root = prepareAccountTenant(paths, account).paths.root;
    actor = "cli:operator";
    owner = `account:${account}`;
  } else {
    root = paths.root;
    actor = "cli:operator";
    owner = "platform";
  }
  try {
    const library = SkillLibrary.open(root);
    if (action === "list") {
      const skills = library.list();
      if (json) return success({ owner, skills, skill_count: skills.length }, true);
      return success(skills.length === 0 ? "no skills" : skills.map((s) => `${s.name}\t${s.digest.slice(0, 12)}\t${s.description}`).join("\n"), false);
    }
    if (action === "install") {
      const installed = library.install(sourceFor(operand!), { force: options.flags.has("--force"), actor });
      return success(json ? { owner, installed } : `installed ${installed.name} (${installed.digest.slice(0, 12)})`, json);
    }
    library.remove(operand!, actor);
    return success(json ? { owner, removed: { name: operand } } : `removed ${operand}`, json);
  } catch (error) {
    if (error instanceof SkillLibraryError) return fail(error, json);
    throw error;
  }
}
