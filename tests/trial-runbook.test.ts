// Doc-consistency guard for docs/trial/SINGLE-USER-TRIAL.md: every command, flag, env var, code, path and UI label the
// runbook names must still exist in the code or scripts. It greps source text only; it runs nothing.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const runbook = read("docs/trial/SINGLE-USER-TRIAL.md");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(root, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) walk(rel, out);
    else if (/\.(ts|sh|plist|md|json)$/u.test(name)) out.push(rel);
  }
  return out;
}
const textOf = (dirs: string[]) => dirs.flatMap((d) => walk(d)).map(read).join("\n");
// Everything a runbook name may legitimately live in.
const SRC = textOf(["src"]);
const ALL = `${SRC}\n${textOf(["deploy", "scripts"])}`;
const CLIENT = textOf(["src/admin/console/client"]);

/** Logical lines of the runbook: shell continuations (`\` at end of line) are joined. */
const lines = runbook.replace(/\\\n\s*/gu, " ").split("\n");

const unique = (values: Iterable<string>) => [...new Set(values)];
const matches = (re: RegExp) => unique([...runbook.matchAll(re)].map((m) => m[1]!));

describe("single-user trial runbook stays in sync with the code", () => {
  test("it exists and names the sections", () => {
    expect(runbook.length).toBeGreaterThan(5000);
    for (const heading of ["## 0.", "## 1.", "## 2.", "## 3.", "## 4.", "## 5.", "## 6.", "## 7.", "## 8.", "## 9.", "## 10.", "## 11.", "## 12."]) {
      expect(runbook).toContain(heading);
    }
  });

  test("every `voxloom <command>` exists in the CLI", () => {
    const cli = read("src/cli.ts");
    // Not preceded by a path/word character, so `voxloom-agent`, `/usr/local/lib/voxloom-agent/voxloom` and `com.voxloom.x` are skipped.
    const re = /(?<![\w./-])voxloom (?:--data-dir \S+ )?([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/gu;
    const found: Array<[string, string | undefined]> = [];
    for (const line of lines) for (const m of line.matchAll(re)) found.push([m[1]!, m[2]]);
    expect(found.length).toBeGreaterThan(5);
    // Two-level commands: the second word must be a real subcommand.
    const SUB = new Set(["trial", "personal", "provisions", "agent-executor", "channel", "isolation"]);
    // Words after `voxloom` that are prose, not commands (checked in a sentence like "voxloom 单用户"; ASCII only here).
    const ALLOW = new Set<string>([]);
    for (const [command, sub] of found) {
      if (ALLOW.has(command)) continue;
      expect(cli.includes(`command === "${command}"`) || cli.includes(`voxloom [--data-dir PATH] ${command}`) || cli.includes(`voxloom ${command}`))
        .toBe(true);
      if (SUB.has(command) && sub !== undefined) {
        expect(cli.includes(`"${sub}"`) || cli.includes(`${command} ${sub}`)).toBe(true);
      }
    }
  });

  test("every --flag exists in the script or CLI it is used with", () => {
    const sources = {
      macosInstall: `${read("deploy/agent-executor/common.sh")}\n${read("deploy/agent-executor/macos/install.sh")}`,
      verify: read("scripts/verify-agent-boundary.sh"),
      launchd: read("deploy/launchd/install.sh"),
      cli: read("src/cli.ts"),
      sanitize: read("scripts/dws-capture-sanitize.ts"),
    };
    const unionAll = Object.values(sources).join("\n");
    let checked = 0;
    for (const line of lines) {
      // Flags of tools that are not part of this repository (bun, git); they cannot be grepped here.
      if (/^\s*(bun (install|run)|git )/u.test(line)) continue;
      // `systemctl --user` is the OS tool's flag, not ours.
      const flags = [...line.replaceAll("systemctl --user", "systemctl").matchAll(/(?<![\w-])(--[a-z][a-z0-9-]*)/gu)].map((m) => m[1]!);
      if (flags.length === 0) continue;
      // A flag may belong to any tool the line mentions; a line that mentions none falls back to "exists somewhere".
      const named: string[] = [];
      if (line.includes("verify-agent-boundary.sh")) named.push(sources.verify);
      if (line.includes("agent-executor/macos/install.sh") || line.includes("agent-executor/linux/install.sh")) named.push(sources.macosInstall);
      if (line.includes("launchd/install.sh")) named.push(sources.launchd);
      if (/(?<![\w./-])voxloom /u.test(line)) named.push(sources.cli);
      if (line.includes("dws-capture-sanitize")) named.push(sources.sanitize);
      const haystack = named.length > 0 ? named.join("\n") : unionAll;
      for (const flag of flags) {
        // Quoted so that `--dws` can never match inside `--dws-binary`.
        const found = new RegExp(`${flag}(?![a-z0-9-])`, "u").test(haystack);
        if (!found) throw new Error(`flag ${flag} not found for runbook line: ${line}`);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(15);
  });

  test("every VOXLOOM_* variable is read or written by the code or scripts", () => {
    const names = matches(/\b(VOXLOOM_[A-Z0-9_]+)\b/gu);
    expect(names.length).toBeGreaterThan(8);
    for (const name of names) expect(ALL.includes(name)).toBe(true);
  });

  test("every snake_case code in backticks (dws_*, trial item ids, recover and boundary codes) exists in the source", () => {
    const codes = matches(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/gu);
    expect(codes.filter((c) => c.startsWith("dws_")).length).toBeGreaterThan(15);
    for (const code of codes) expect(SRC.includes(code)).toBe(true);
    // The trial item ids in the table are exactly the ones check.ts defines.
    const check = read("src/trial/check.ts");
    for (const id of ["executor_code", "executor_unit", "executor_console_config", "executor_link_dir", "executor_secret",
      "executor_session", "boundary_report", "dws_binary", "dws_version", "dws_run_mode", "workspace_write", "model_provisions", "dws_account", "personal_gate"]) {
      expect(runbook.includes(`\`${id}\``)).toBe(true);
      expect(check.includes(`"${id}"`)).toBe(true);
    }
  });

  test("every 「UI label」 is a literal string in the Console client or the trial check", () => {
    const labels = matches(/「([^」]+)」/gu);
    expect(labels.length).toBeGreaterThan(40);
    // Composed at runtime in the code (prefix + value), so they cannot be grepped whole. Keep this list tiny and explained.
    const COMPOSED = new Set<string>([]);
    const haystack = `${CLIENT}\n${read("src/trial/check.ts")}\n${read("src/accounts/personal-tools/rehearsal-driver.ts")}`;
    for (const label of labels) {
      if (COMPOSED.has(label)) continue;
      if (!haystack.includes(label)) throw new Error(`UI label not found in the code: 「${label}」`);
    }
  });

  test("every file path in backticks exists", () => {
    const paths = matches(/`((?:scripts|deploy|src|docs|tests)\/[A-Za-z0-9._/-]+)`/gu);
    expect(paths.length).toBeGreaterThan(5);
    for (const path of paths) expect(existsSync(join(root, path))).toBe(true);
  });

  test("the summary lines and fixed messages quoted in the runbook match check.ts", () => {
    const check = read("src/trial/check.ts");
    for (const text of ["可以开始单用户试用", "还不能试用：", "仅可演练，不能真实试用", "VoxLoom 单用户试用预检（只读，不会改动任何内容）"]) {
      expect(runbook.includes(text)).toBe(true);
      expect(check.includes(text)).toBe(true);
    }
    // Pinned DWS version and commit.
    expect(check.includes('EXPECTED_DWS_VERSION = "1.0.62"')).toBe(true);
    expect(check.includes('EXPECTED_DWS_COMMIT = "70323e14"')).toBe(true);
    expect(runbook.includes("v1.0.62")).toBe(true);
    expect(runbook.includes("70323e14")).toBe(true);
  });

  test("the linked runbook pointers exist", () => {
    for (const file of ["deploy/personal-providers/DWS-LIVE-CHECK.md", "deploy/agent-executor/README.md", "docs/superpowers/handoffs/2026-10-05/dws-progress.md"]) {
      expect(read(file).includes("docs/trial/SINGLE-USER-TRIAL.md")).toBe(true);
    }
  });
});
