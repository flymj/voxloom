import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter as pathDelimiter, dirname, isAbsolute, join } from "node:path";

export interface HostToolSpec {
  readonly id: "dws" | "a1" | "github" | "gitlab" | "gerrit";
  readonly cli: "dws" | "a1" | "gh" | "glab" | "gerrit";
}

export const KNOWN_HOST_TOOLS: readonly HostToolSpec[] = [
  { id: "dws", cli: "dws" },
  { id: "a1", cli: "a1" },
  { id: "github", cli: "gh" },
  { id: "gitlab", cli: "glab" },
  { id: "gerrit", cli: "gerrit" },
] as const;

export interface HostToolProbeResult {
  id: HostToolSpec["id"];
  cli: HostToolSpec["cli"];
  binary: string | null;
  found: boolean;
}

export interface DetectedHostTool {
  id: string;
  cli: string;
  binary: string;
}

export interface HostEnvironmentInfo {
  mode: "host" | "isolated";
  detectedTools: DetectedHostTool[];
}

function isVoxLoomShimDir(dir: string): boolean {
  const leaf = basename(dir);
  if (leaf === "native-cli-bin" || leaf === "plugin-command-bins" || leaf === "dws-gate-bin" || leaf === "dws-gate-bins") return true;
  const parts = dir.split(/[/\\]/u);
  return parts.includes("plugin-command-bins") || parts.includes("native-cli-bin") || parts.includes("dws-gate-bin") || parts.includes("dws-gate-bins");
}

function isExecutableCandidate(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) return false;
    accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableInPathDirs(cli: string, dirs: readonly string[], platform: NodeJS.Platform): string | null {
  const candidates = platform === "win32" ? [cli, `${cli}.exe`, `${cli}.cmd`, `${cli}.bat`] : [cli];
  for (const dir of dirs) {
    for (const fileName of candidates) {
      const candidate = join(dir, fileName);
      if (isExecutableCandidate(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * Read-only scan of `PATH` for known personal developer CLIs (honoring explicit `VOXLOOM_DWS_BINARY` for `dws`).
 * Never executes binaries and never inspects credential stores or config files.
 */
export function probeHostTools(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): HostToolProbeResult[] {
  const delimiter = platform === "win32" ? ";" : pathDelimiter;
  const dirs = (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0 && !isVoxLoomShimDir(dir));

  return KNOWN_HOST_TOOLS.map((spec) => {
    if (spec.id === "dws") {
      const explicit = env.VOXLOOM_DWS_BINARY?.trim();
      if (explicit !== undefined && explicit !== "") {
        const usable = isAbsolute(explicit) && !isVoxLoomShimDir(dirname(explicit)) && isExecutableCandidate(explicit, platform);
        return {
          id: spec.id,
          cli: spec.cli,
          binary: usable ? explicit : null,
          found: usable,
        };
      }
    }
    const binary = findExecutableInPathDirs(spec.cli, dirs, platform);
    return {
      id: spec.id,
      cli: spec.cli,
      binary,
      found: binary !== null,
    };
  });
}

export function detectedHostTools(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): DetectedHostTool[] {
  return probeHostTools(env, platform)
    .filter((entry): entry is HostToolProbeResult & { binary: string } => entry.found && entry.binary !== null)
    .map((entry) => ({
      id: entry.id,
      cli: entry.cli,
      binary: entry.binary,
    }));
}

export function inspectHostEnvironment(options: {
  hostEnv: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
}): HostEnvironmentInfo {
  if (!options.hostEnv) {
    return { mode: "isolated", detectedTools: [] };
  }
  return {
    mode: "host",
    detectedTools: detectedHostTools(options.env, options.platform),
  };
}

export function hostEnvCliGuidance(detectedTools: ReadonlyArray<{ id: string; cli: string }>): string {
  const detectedLine = detectedTools.length === 0
    ? "未在 PATH 中检测到常用内置 CLI（dws、a1、gh、glab、gerrit）；你仍可通过 run_command 检查并使用用户本机已安装的工具。"
    : `已在本机 PATH 中检测到：${detectedTools.map((tool) => `${tool.cli}（用法技能 ${tool.id}:usage）`).join("、")}。`;
  return [
    "本轮运行在用户本机宿主环境（--host-env）：除 dws 外，run_command 直接继承用户的 PATH、HOME、代理变量、SSH Agent 与本地 CLI 凭证。",
    "远程机器访问（SSH）：需要登录或操作远程机器时，直接通过 run_command 使用本机 ssh / scp / rsync（自动复用 ~/.ssh/config、SSH Agent 与免密密钥）。任何能通过 SSH 连通的远程机器都可以直接使用，无需预先在 Flybots「远程机器」或 VoxLoom Console 中显式配置，也无需在目标机部署 Flybots/VoxLoom；不要在对话里索要密码或私钥。",
    "安全门禁（dws）：所有 dws 命令都会经过 VoxLoom 本地物理门禁，复用用户本机已登录的原生 dws 身份（无需在 VoxLoom Console 额外登录）。只读查询会直接执行；向钉钉群/人发消息、发邮件、发 DING、发起语音外呼、调用原始 OpenAPI（dws api）或修改群/认证配置时，会自动暂停并在 Flybots 弹出待确认卡片，等主人亲自批准后才会真正发出。调用 dws 时务必直接写 dws（不要写 ~/.local/bin/dws 或 ~/.qoderwork/bin/dws 绝对路径，也不要用 bash -lc / zsh -l 登录 shell 重置 PATH，以免触发门禁拦截）。严禁试图绕过 dws 门禁。",
    detectedLine,
    "如需了解 CLI 参数或子命令，可先用 skill.load 加载对应的 `<id>:usage` 技能（例如 dws:usage、github:usage、a1:usage），或直接运行 `<cli> --help`；随后直接在 run_command 中执行本机 CLI。",
    "不要要求用户运行 connect_account 或打开 VoxLoom Console 绑定账号。若某个 CLI 报错提示未登录或凭据失效，请直接告知用户运行该 CLI 的原生登录命令（如 gh auth login、a1 login、dws login / dws auth login、glab auth login）。",
  ].join("\n");
}
