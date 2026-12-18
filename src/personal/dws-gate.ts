/**
 * Physical outbound-message gate for the local native `dws` CLI in personal `--host-env` mode.
 *
 * Design:
 * 1. Inside `agent-executor`, a per-run `dws` gate shim (prepended via `hostProcessPath`) routes every `dws`
 *    invocation over the authenticated executor link to the VoxLoom parent process, never falling through.
 * 2. On macOS, `agent-executor` is additionally launched under a minimal deny-only Seatbelt profile blocking
 *    `process-exec` and `file-read-data` on discovered real `dws` binaries and `~/.dws` credential files, so an
 *    Agent or Digital Twin cannot bypass the shim by absolute path, binary copy, or direct token theft.
 * 3. The VoxLoom parent process runs outside that Seatbelt profile and executes allowed/approved commands using
 *    the user's real native `dws` binary and native `~/.dws` login — zero extra VoxLoom Console login required.
 */
import { accessSync, closeSync, constants, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { NATIVE_CLI_MAX_OUTPUT_BYTES, type NativeCliWireResult } from "../executor/native-cli-contract.ts";

export type DwsCommandTier = "read" | "workspace_write" | "outbound_send" | "escape_hatch";

export interface DwsCommandClassification {
  tier: DwsCommandTier;
  service: string;
  /** Short tool identifier shown in approval cards and traces, e.g. `chat.message.send`, `mail.send`, `api`. */
  toolName: string;
  /** Human-readable reason for why this tier was selected. */
  reason: string;
}

export interface HostDwsDiscovery {
  /** Best native `dws` binary for the VoxLoom parent process to run (prefers real native binary over shell wrapper). */
  parentBinary: string | null;
  /** All real `dws` executable paths (and helper cores like `dws-core-*`) to block inside `agent-executor`. */
  blockedExecutables: string[];
  /** Credential/config directories (`~/.dws`, `~/.config/dws`) to deny read/write inside `agent-executor`. */
  blockedCredentialPaths: string[];
}

const SHIM_DIR_NAMES = new Set(["native-cli-bin", "plugin-command-bins", "dws-gate-bin", "dws-gate-bins"]);

const GLOBAL_VALUE_FLAGS = new Set([
  "--client-id",
  "--client-secret",
  "--fields",
  "-f",
  "--format",
  "--jq",
  "--profile",
  "--timeout",
  "--config",
  "--output",
  "-o",
]);

const GLOBAL_BOOL_FLAGS = new Set([
  "--debug",
  "--dry-run",
  "--mock",
  "-v",
  "--verbose",
  "-y",
  "--yes",
  "-h",
  "--help",
  "--version",
  "-V",
]);

const SENSITIVE_GLOBAL_FLAGS = new Set(["--client-id", "--client-secret", "--config"]);

const STRICT_READ_VERBS = new Set([
  "list", "ls", "get", "info", "search", "query", "view", "show", "read", "export", "download",
  "status", "stats", "summary", "count", "diff", "check", "inspect", "schema", "help", "version",
  "whoami", "current", "members", "freebusy", "rooms", "find", "fetch", "describe", "history",
  "versions", "transcript", "keywords", "insights", "validate", "discover", "listen", "subscribe",
  "list-groups", "list-conversations", "search-groups", "conversation-info", "list-members",
  "list-by-time", "query-send-status", "read-status", "read-list", "download-media",
  "+chat-search", "+chat-messages",
  // Read-only shortcuts & domain queries across doc, sheet, drive, minutes, calendar, todo, contact, aisearch, aitable, wiki, report, agoal, attendance
  "review", "recent", "cover", "detail", "latest", "action-items", "audio-memo", "formula-verify",
  "today", "tomorrow", "week", "busy", "suggest-time", "suggestion",
  "agenda", "conflicts", "free", "free-slots", "my-free", "next-event", "room-find", "room-groups",
  "created-todos", "due-today", "overdue",
  "by-mobile", "dept-members", "lookup", "me", "org", "resolve-dept", "team",
  "ask", "entity", "behavior", "enterprise", "person",
  "record-query", "role-query-user", "resolve-base", "resolve-table", "resolve-space", "url-resolve",
  "chart-templates", "datasource-get-config", "datasource-get-fields", "datasource-list-sources", "section-list-nodes",
  "mindmap", "speaker-insights", "report-latest",
  "contract-fields", "report-submit-detail", "user-rules", "calculate-approve-duration",
]);

const STRICT_READ_PREFIXES = ["list-", "get-", "search-", "query-", "view-", "show-", "read-", "find-", "fetch-", "download-", "export-", "check-", "describe-"];
const STRICT_READ_SUFFIXES = ["-get", "-list", "-read", "-search", "-info", "-history", "-status", "-download", "-preview", "-csv", "-query", "-find", "-mget"];
const NON_READ_OVERRIDES = new Set(["show-gridline", "export-submit", "download-overwrite", "+summary"]);
const MUTATION_TOKEN_RE = /(?:^|-)(?:set|duplicate|create|delete|remove|update|add|put|write|patch|insert|replace|rename|move|copy|clear|revert|restore|grant|share|send|reply|recall|cancel|upload|import|sync|bootstrap|dismiss|mute|hide|mark)(?:-|$)/u;

const OUTBOUND_KEYWORDS = new Set([
  "send", "reply", "reply-all", "forward", "combine-forward", "forward-topic",
  "send-by-bot", "send-by-webhook", "send-card", "update-card", "recall", "recall-by-bot",
  "add-emoji", "add-text-emotion", "set-pin-msg", "set-top-msg",
  "remind", "urge", "notify", "ding", "dial", "call", "outbound", "broadcast", "push",
  "+share-doc", "+grant-and-share", "+upload-and-notify", "+friend-request-send",
]);

const WORKSPACE_SERVICES = new Set([
  "todo", "doc", "drive", "wiki", "aitable", "sheet", "calendar", "minutes",
  "report", "oa", "attendance", "agoal", "mind", "whiteboard", "contract",
  "hrbrain", "sport", "health", "dingtalk-tag", "tag",
]);

const READ_MOSTLY_SERVICES = new Set(["contact", "aisearch", "devdoc", "live"]);

function isReadVerb(verb: string): boolean {
  if (!verb) return false;
  if (NON_READ_OVERRIDES.has(verb)) return false;
  const normalized = verb.startsWith("+") ? verb.slice(1) : verb;
  if (!normalized || NON_READ_OVERRIDES.has(normalized)) return false;
  if (STRICT_READ_VERBS.has(verb) || STRICT_READ_VERBS.has(normalized)) return true;
  if (MUTATION_TOKEN_RE.test(normalized)) return false;
  if (STRICT_READ_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return STRICT_READ_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function isOutboundVerb(verb: string): boolean {
  if (!verb) return false;
  if (OUTBOUND_KEYWORDS.has(verb)) return true;
  return verb.startsWith("send-") || verb.startsWith("+messages-send") || verb.startsWith("+messages-reply") || verb.startsWith("+messages-update") || verb.endsWith("-send") || verb.endsWith("-notify");
}

/**
 * Fail-closed classification of a `dws` CLI invocation.
 *
 * - `read`: strictly read-only queries / help / version / status (allowed in interactive and digital_twin runs).
 * - `workspace_write`: non-messaging productivity mutations (allowed in interactive runs, HARD BLOCKED in digital_twin runs).
 * - `outbound_send`: sending/replying/forwarding/recalling/modifying messages, mail, DING, voice calls, group admin
 *   (REQUIRES explicit Flybots owner approval in interactive runs, HARD BLOCKED in digital_twin runs).
 * - `escape_hatch`: raw OpenAPI (`api`), auth/config/profile/credential mutations, or ANY unrecognized command
 *   (REQUIRES explicit Flybots owner approval in interactive runs, HARD BLOCKED in digital_twin runs).
 */
export function classifyDwsCommand(argv: readonly string[]): DwsCommandClassification {
  const positionals: string[] = [];
  let sawHelp = false;
  let sawVersion = false;
  let sawSensitiveFlag: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    const eqIndex = token.indexOf("=");
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    if (SENSITIVE_GLOBAL_FLAGS.has(flagName)) {
      sawSensitiveFlag = flagName;
      if (eqIndex < 0 && i + 1 < argv.length) i += 1;
      continue;
    }
    if (flagName === "--help" || flagName === "-h") {
      sawHelp = true;
      continue;
    }
    if (flagName === "--version" || flagName === "-V") {
      sawVersion = true;
      continue;
    }
    if (GLOBAL_VALUE_FLAGS.has(flagName)) {
      if (eqIndex < 0 && i + 1 < argv.length) i += 1;
      continue;
    }
    if (GLOBAL_BOOL_FLAGS.has(flagName)) continue;
    if (token.startsWith("-")) {
      // Command-specific flag (e.g. --cid, --text, -m). If it has no '=', skip its following value when it does not look like a flag.
      // Only start skipping command-specific flag values AFTER we already have at least one positional service token,
      // so an unknown leading flag before the service cannot swallow the service name!
      if (positionals.length > 0 && eqIndex < 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) {
        i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  const service = (positionals[0] ?? "").toLowerCase();
  const sub1 = (positionals[1] ?? "").toLowerCase();
  const sub2 = (positionals[2] ?? "").toLowerCase();
  const sub3 = (positionals[3] ?? "").toLowerCase();
  const toolName = [service, sub1, sub2].filter(Boolean).join(".") || "dws";

  if (sawSensitiveFlag !== null) {
    return { tier: "escape_hatch", service: service || "dws", toolName, reason: `disallowed_credential_flag:${sawSensitiveFlag}` };
  }
  if (sawHelp || sawVersion || positionals.length === 0) {
    return { tier: "read", service: service || "help", toolName: sawHelp ? `${toolName}.help` : sawVersion ? "version" : "help", reason: "help_or_version" };
  }

  // Always read-only utilities
  if (["help", "version", "doctor", "schema", "completion", "recovery"].includes(service)) {
    return { tier: "read", service, toolName, reason: "readonly_utility" };
  }

  // Raw OpenAPI escape hatch — always fail closed
  if (service === "api") {
    return { tier: "escape_hatch", service, toolName, reason: "raw_openapi_escape_hatch" };
  }

  // Profile / auth / config / audit / pat / plugin / skill / dev / upgrade
  if (service === "profile") {
    if (sub1 === "" || ["list", "ls", "show", "current", "get", "status", "help"].includes(sub1)) {
      return { tier: "read", service, toolName, reason: "profile_read" };
    }
    return { tier: "escape_hatch", service, toolName, reason: "profile_mutation" };
  }
  if (service === "auth") {
    if (["status", "whoami", "info", "check", "list", "help"].includes(sub1)) {
      return { tier: "read", service, toolName, reason: "auth_status" };
    }
    return { tier: "escape_hatch", service, toolName, reason: "auth_mutation" };
  }
  if (service === "config") {
    if (["get", "list", "ls", "show", "view", "help"].includes(sub1)) {
      return { tier: "read", service, toolName, reason: "config_read" };
    }
    return { tier: "escape_hatch", service, toolName, reason: "config_mutation" };
  }
  if (["audit", "pat", "plugin", "skill", "dev", "upgrade"].includes(service)) {
    const leaf = sub2 || sub1;
    if (service !== "upgrade" && isReadVerb(leaf)) {
      return { tier: "read", service, toolName, reason: `${service}_read` };
    }
    return { tier: "escape_hatch", service, toolName, reason: `${service}_mutation` };
  }
  if (service === "event") {
    const leaf = sub2 || sub1;
    if (["send", "emit", "publish", "push"].includes(sub1) || ["send", "emit", "publish", "push"].includes(sub2)) {
      return { tier: "outbound_send", service, toolName, reason: "event_send" };
    }
    if (isReadVerb(leaf)) return { tier: "read", service, toolName, reason: "event_read" };
    return { tier: "escape_hatch", service, toolName, reason: "event_unknown" };
  }

  // Chat / IM — strict read allowlist; everything else is outbound_send (or escape_hatch for chmod/data-auth)
  if (service === "chat" || service === "im") {
    if (sub1 === "chmod" || sub1 === "data-auth") {
      return { tier: "escape_hatch", service, toolName, reason: "chat_auth_mutation" };
    }
    if ([
      "list-groups", "list-conversations", "list-all-conversations", "list-top-conversations",
      "list", "ls", "search", "search-groups", "search-common",
      "conversation-info", "info", "get", "members", "list-members", "help",
      // Read-only `+` shortcuts documented by dingtalk-chat skills
      "+chat-search", "+chat-messages", "+search-msg", "+at-me",
      "+bot-find", "+bot-search", "+chat-bots",
      "+category-list", "+category-list-conversations",
      "+chat-list-mine", "+chat-members-get", "+chat-members-list",
      "+conversation-info", "+conversation-list", "+conversation-list-top",
      "+flag-list", "+messages-mget", "+messages-query-send-status",
      "+messages-resource-download", "+messages-resource-folder",
      "+my-groups", "+recent-conversations", "+thread-replies", "+unread-chats",
    ].includes(sub1)) {
      return { tier: "read", service, toolName, reason: "chat_read" };
    }
    if (sub1 === "message" || sub1 === "messages" || sub1 === "msg") {
      if (
        !isOutboundVerb(sub2)
        && (
          [
            "list", "ls", "list-all", "list-by-ids", "list-by-sender", "list-by-time",
            "list-emotion-replies", "list-favorites", "list-focused", "list-mentions",
            "list-pin-msg", "list-topic-replies", "list-unread-conversations",
            "search", "search-advanced", "get", "query-send-status",
            "read-status", "read-list", "download-media", "download", "info", "help",
          ].includes(sub2)
          || sub2.startsWith("list-")
          || sub2.startsWith("search-")
          || sub2.startsWith("query-")
          || sub2.startsWith("read-")
          || sub2.startsWith("download-")
          || sub2.startsWith("get-")
        )
      ) {
        return { tier: "read", service, toolName, reason: "chat_message_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_message_outbound" };
    }
    if (sub1 === "group" || sub1 === "groups") {
      if (sub2 === "members") {
        if (sub3 === "" || ["list", "ls", "list-by-ids", "get", "info", "search", "help"].includes(sub3)) {
          return { tier: "read", service, toolName, reason: "chat_group_members_read" };
        }
        return { tier: "outbound_send", service, toolName, reason: "chat_group_members_outbound" };
      }
      if (sub2 === "notice") {
        if (sub3 === "" || ["get", "list", "ls", "info", "view", "show", "help"].includes(sub3)) {
          return { tier: "read", service, toolName, reason: "chat_group_notice_read" };
        }
        return { tier: "outbound_send", service, toolName, reason: "chat_group_notice_outbound" };
      }
      if ([
        "list", "ls", "list-all", "list-my-groups", "list-join-validations",
        "get", "get-by-group-id", "bots", "info", "search", "list-members", "help",
      ].includes(sub2)) {
        return { tier: "read", service, toolName, reason: "chat_group_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_group_outbound" };
    }
    if (sub1 === "bot" || sub1 === "robot" || sub1 === "webhook") {
      if (["list", "ls", "get", "info", "status", "find", "search", "help"].includes(sub2)) {
        return { tier: "read", service, toolName, reason: "chat_bot_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_bot_outbound" };
    }
    if (sub1 === "category") {
      if (["list", "list-conversations", "get", "info", "help"].includes(sub2)) {
        return { tier: "read", service, toolName, reason: "chat_category_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_category_outbound" };
    }
    if (sub1 === "group-role") {
      if (["list", "query-user", "get", "info", "help"].includes(sub2)) {
        return { tier: "read", service, toolName, reason: "chat_group_role_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_group_role_outbound" };
    }
    if (sub1 === "text" && ["translate", "help"].includes(sub2)) {
      return { tier: "read", service, toolName, reason: "chat_text_read" };
    }
    if (sub1 === "file" || sub1 === "media") {
      if (["download", "get", "info", "list", "help"].includes(sub2)) {
        return { tier: "read", service, toolName, reason: "chat_media_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_media_outbound" };
    }
    if (sub1 === "card" || sub1 === "aicard") {
      if (["get", "info", "list", "validate", "schema", "help"].includes(sub2)) {
        return { tier: "read", service, toolName, reason: "chat_card_read" };
      }
      return { tier: "outbound_send", service, toolName, reason: "chat_card_outbound" };
    }
    return { tier: "outbound_send", service, toolName, reason: "chat_unknown_fail_closed" };
  }

  // DING urgent messages
  if (service === "ding") {
    if (sub1 === "+receiver-status" || (sub1 === "message" && ["get", "list", "status", "receiver-status", "info", "help"].includes(sub2))) {
      return { tier: "read", service, toolName, reason: "ding_read" };
    }
    return { tier: "outbound_send", service, toolName, reason: "ding_outbound" };
  }

  // Outbound AI voice calls
  if (service === "outbound-call" || service === "call" || service === "voice") {
    if (["get", "status", "list", "info", "minutes", "transcript", "help"].includes(sub1)
      || (sub1 !== "" && ["get", "status", "list", "info", "minutes", "transcript", "help"].includes(sub2))) {
      return { tier: "read", service, toolName, reason: "outbound_call_read" };
    }
    return { tier: "outbound_send", service, toolName, reason: "outbound_call_initiate" };
  }

  // Enterprise Mail
  if (service === "mail") {
    if (isOutboundVerb(sub1) || isOutboundVerb(sub2) || isOutboundVerb(sub3)) {
      return { tier: "outbound_send", service, toolName, reason: "mail_outbound" };
    }
    const leaf = sub3 || sub2 || sub1;
    if (isReadVerb(leaf) || ["verify", "+message", "+messages", "+thread"].includes(leaf)) {
      return { tier: "read", service, toolName, reason: "mail_read" };
    }
    return { tier: "workspace_write", service, toolName, reason: "mail_workspace_write" };
  }

  // Read-mostly directory / search services
  if (READ_MOSTLY_SERVICES.has(service)) {
    const leaf = sub3 || sub2 || sub1;
    if (isOutboundVerb(sub1) || isOutboundVerb(sub2) || isOutboundVerb(sub3)) {
      return { tier: "outbound_send", service, toolName, reason: `${service}_outbound` };
    }
    if (leaf === "" || isReadVerb(leaf) || ["user", "users", "dept", "department", "departments", "role", "roles", "me", "self", "mobile", "phone"].includes(sub1)) {
      // Only treat bare noun subcommands as read if there is no explicit mutating sub2.
      if (sub2 === "" || isReadVerb(sub2) || ["by-mobile", "by-phone", "by-id", "detail", "details", "members", "sub", "children", "parent"].includes(sub2)) {
        return { tier: "read", service, toolName, reason: `${service}_read` };
      }
    }
    return { tier: "workspace_write", service, toolName, reason: `${service}_write` };
  }

  // Productivity workspace services
  if (WORKSPACE_SERVICES.has(service)) {
    if (isOutboundVerb(sub1) || isOutboundVerb(sub2) || isOutboundVerb(sub3)) {
      return { tier: "outbound_send", service, toolName, reason: `${service}_outbound` };
    }
    const leaf = sub3 || sub2 || sub1;
    if (isReadVerb(leaf)) {
      return { tier: "read", service, toolName, reason: `${service}_read` };
    }
    return { tier: "workspace_write", service, toolName, reason: `${service}_write` };
  }

  // Anything unknown fails closed!
  return { tier: "escape_hatch", service, toolName, reason: "unknown_service_fail_closed" };
}

const SECRET_FLAG_PATTERNS = /secret|token|password|passwd|auth|cookie|key|credential/iu;
const TARGET_FLAGS = new Set(["--cid", "--conversation-id", "--open-conversation-id", "--chat-id", "--group-id", "--to", "--recipient", "--recipients", "--user", "--user-id", "--userid", "--phone", "--mobile", "--webhook", "--url", "--path"]);
const CONTENT_FLAGS = new Set(["--text", "--content", "--body", "--message", "-m", "--msg", "--markdown", "--title", "--subject", "--card", "--data"]);

function clip(value: string, max: number): string {
  const singleLine = value.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, Math.max(0, max - 1))}…`;
}

/** Secret-scrubbed, bounded summary shown in Flybots' ApprovalCard when an outbound `dws` command parks for confirmation. */
export function formatDwsApprovalSummary(argv: readonly string[], classification: DwsCommandClassification): string {
  let target: string | null = null;
  let content: string | null = null;
  let profile: string | null = null;
  const scrubbedTokens: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    const eqIndex = token.indexOf("=");
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;
    if (flag.startsWith("-") && SECRET_FLAG_PATTERNS.test(flag)) {
      scrubbedTokens.push(`${flag}=[REDACTED]`);
      if (inlineValue === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) i += 1;
      continue;
    }
    if (flag === "--profile") {
      const val = inlineValue ?? (i + 1 < argv.length ? argv[++i] : undefined);
      if (val) profile = val;
      scrubbedTokens.push(`--profile=${val ?? ""}`);
      continue;
    }
    if (TARGET_FLAGS.has(flag)) {
      const val = inlineValue ?? (i + 1 < argv.length ? argv[++i] : undefined);
      if (val && target === null) target = val;
      scrubbedTokens.push(`${flag} ${clip(val ?? "", 48)}`);
      continue;
    }
    if (CONTENT_FLAGS.has(flag)) {
      const val = inlineValue ?? (i + 1 < argv.length ? argv[++i] : undefined);
      if (val && content === null) content = val;
      scrubbedTokens.push(`${flag} ${clip(val ?? "", 64)}`);
      continue;
    }
    scrubbedTokens.push(clip(token, 48));
  }

  const parts: string[] = [];
  if (target !== null) parts.push(`目标：${clip(target, 64)}`);
  if (content !== null) parts.push(`内容：${clip(content, 100)}`);
  if (profile !== null) parts.push(`组织：${clip(profile, 40)}`);
  const cmdPreview = clip(`dws ${scrubbedTokens.join(" ")}`, 160);
  if (parts.length === 0) return `命令：${cmdPreview}（${classification.reason}）`.slice(0, 295);
  return `${parts.join(" · ")} | ${cmdPreview}`.slice(0, 295);
}

export function isVoxLoomShimPath(dir: string): boolean {
  if (!dir) return false;
  if (SHIM_DIR_NAMES.has(basename(dir))) return true;
  return dir.split(/[/\\]/u).some((segment) => SHIM_DIR_NAMES.has(segment));
}

function isNativeCompiledBinary(filePath: string, platform: NodeJS.Platform): boolean {
  const signatures = platform === "linux"
    ? ["7f454c46"]
    : ["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"];
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const magic = Buffer.alloc(4);
    if (readSync(fd, magic, 0, 4, 0) !== 4) return false;
    return signatures.includes(magic.toString("hex"));
  } catch {
    return false;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers all real host `dws` binaries, wrappers, `dws-core-*` helper binaries, and `~/.dws` credential paths
 * so the parent can run `dws` natively while `agent-executor` is physically prevented from bypassing the gate.
 */
export function discoverHostDwsBinaries(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): HostDwsDiscovery {
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
  const sep = platform === "win32" ? ";" : delimiter;
  const candidateFiles = new Set<string>();

  const explicitRaw = env.VOXLOOM_DWS_BINARY?.trim();
  const hasExplicit = explicitRaw !== undefined && explicitRaw !== "";
  let explicitBinary: string | null = null;
  if (hasExplicit && isAbsolute(explicitRaw) && !isVoxLoomShimPath(dirname(explicitRaw)) && isExecutableFile(explicitRaw, platform)) {
    explicitBinary = explicitRaw;
    candidateFiles.add(explicitRaw);
  }
  const searchDirs = new Set<string>([
    ...(env.PATH ?? "").split(sep).filter((dir) => isAbsolute(dir) && !isVoxLoomShimPath(dir)),
    join(home, ".local", "bin"),
    join(home, ".qoderwork", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]);
  for (const dir of searchDirs) {
    const candidate = join(dir, platform === "win32" ? "dws.exe" : "dws");
    if (isExecutableFile(candidate, platform)) candidateFiles.add(candidate);
  }

  const blocked = new Set<string>();
  let nativeBinary: string | null = null;
  let fallbackBinary: string | null = null;

  for (const file of candidateFiles) {
    if (!isExecutableFile(file, platform)) continue;
    blocked.add(file);
    let real = file;
    try {
      real = realpathSync(file);
      blocked.add(real);
    } catch { /* keep original path */ }

    if (fallbackBinary === null) fallbackBinary = real;
    if (nativeBinary === null && isNativeCompiledBinary(real, platform)) {
      nativeBinary = real;
    }

    // If this is a dispatcher directory like ~/.qoderwork/bin/dws with ext/dws-core-*, also block those core binaries!
    for (const baseDir of new Set([dirname(file), dirname(real)])) {
      const extDir = join(baseDir, "ext");
      try {
        for (const entry of readdirSync(extDir)) {
          if (entry.startsWith("dws-core") || entry === "dws") {
            const corePath = join(extDir, entry);
            blocked.add(corePath);
            try { blocked.add(realpathSync(corePath)); } catch { /* ignore */ }
          }
        }
      } catch { /* no ext dir */ }
    }
  }

  const credentialPaths = new Set<string>();
  for (const dir of [join(home, ".dws"), join(home, ".config", "dws")]) {
    credentialPaths.add(dir);
    try { credentialPaths.add(realpathSync(dir)); } catch { /* may not exist yet — still deny literal/subpath */ }
  }

  return {
    parentBinary: hasExplicit ? explicitBinary : (nativeBinary ?? fallbackBinary),
    blockedExecutables: [...blocked].sort(),
    blockedCredentialPaths: [...credentialPaths].sort(),
  };
}

function escapeSeatbeltString(value: string): string | null {
  if (value.length === 0 || /[\x00-\x1f\x7f]/u.test(value)) return null;
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
}

/**
 * Generates a minimal deny-only macOS Seatbelt profile that leaves all normal host developer tools untouched
 * (`(allow default)`) while physically denying execution/reading of real `dws` binaries and `~/.dws` credentials.
 */
export function buildMacOsDwsSeatbeltProfile(discovery: Pick<HostDwsDiscovery, "blockedExecutables" | "blockedCredentialPaths">): string | null {
  const rules: string[] = ["(version 1)", "(allow default)"];
  let added = 0;

  for (const binPath of discovery.blockedExecutables) {
    const escaped = escapeSeatbeltString(binPath);
    if (escaped === null) continue;
    rules.push(`(deny process-exec (literal "${escaped}"))`);
    rules.push(`(deny file-read-data (literal "${escaped}"))`);
    added += 1;
  }

  for (const credPath of discovery.blockedCredentialPaths) {
    const escaped = escapeSeatbeltString(credPath);
    if (escaped === null) continue;
    rules.push(`(deny file-read-data (subpath "${escaped}"))`);
    rules.push(`(deny file-write* (subpath "${escaped}"))`);
    added += 1;
  }

  return added === 0 ? null : rules.join("\n");
}

export function wrapCommandWithMacOsDwsSeatbelt(
  command: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "darwin") return [...command];
  if (env.VOXLOOM_DISABLE_DWS_SEATBELT === "1") return [...command];
  if (!isExecutableFile("/usr/bin/sandbox-exec", platform)) return [...command];
  const discovery = discoverHostDwsBinaries(env, platform);
  if (discovery.parentBinary === null && discovery.blockedExecutables.length === 0) return [...command];
  const profile = buildMacOsDwsSeatbeltProfile(discovery);
  if (profile === null) return [...command];
  return ["/usr/bin/sandbox-exec", "-p", profile, ...command];
}

const PARENT_DWS_BLOCKED_ENV_PREFIXES = ["VOXLOOM_", "FLYBOTS_", "ELECTRON_", "CHROME_", "AERIE_"];

function parentDwsEnvironment(source: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): Record<string, string> {
  const sep = platform === "win32" ? ";" : delimiter;
  const cleanPath = (source.PATH ?? "")
    .split(sep)
    .filter((entry) => entry.length > 0 && !isVoxLoomShimPath(entry))
    .join(sep);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key === "" || key.includes("\0") || key.includes("=") || value.includes("\0")) continue;
    const upper = key.toUpperCase();
    if (PARENT_DWS_BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    env[key] = value;
  }
  env.PATH = cleanPath;
  env.HOME = source.HOME && isAbsolute(source.HOME) ? source.HOME : homedir();
  return env;
}

const DWS_PARENT_DEFAULT_TIMEOUT_MS = 120_000;

async function readBoundedStream(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (stream === null) return { text: "", truncated: false };
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total < limit) {
        const remaining = limit - total;
        const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
        chunks.push(Buffer.from(slice));
        total += slice.byteLength;
        if (value.byteLength > remaining) truncated = true;
      } else {
        truncated = true;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks, total).toString("utf8"), truncated };
}

/**
 * Executes the user's real native `dws` binary directly from the VoxLoom parent process (reusing native `~/.dws`
 * login without any separate VoxLoom Console login) with bounded output, cancellation, and deadline enforcement.
 */
export async function executeHostDwsBinary(input: {
  argv: readonly string[];
  stdinBase64?: string | undefined;
  signal: AbortSignal;
  deadlineAt?: number | null | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  binaryOverride?: string | undefined;
  timeoutMs?: number | undefined;
}): Promise<NativeCliWireResult> {
  const sourceEnv = input.env ?? process.env;
  const binary = input.binaryOverride ?? discoverHostDwsBinaries(sourceEnv).parentBinary;
  if (!binary) {
    const configured = sourceEnv.VOXLOOM_DWS_BINARY?.trim();
    return {
      status: "failed",
      stdout: "",
      stderr: configured
        ? `[VoxLoom DWS 门禁] 指定的 DWS 路径不存在或不可执行（${configured}），无法执行命令。\n`
        : "[VoxLoom DWS 门禁] 未在本机找到原生 dws 可执行文件，无法执行命令。\n",
      returncode: 127,
      truncated: false,
      reason: "dws_gate_binary_missing",
    };
  }
  if (input.signal.aborted) {
    return { status: "cancelled", stdout: "", stderr: "", returncode: null, truncated: false, reason: "dws_gate_cancelled" };
  }

  const stdinBytes = input.stdinBase64 === undefined ? undefined : Buffer.from(input.stdinBase64, "base64");
  const childEnv = parentDwsEnvironment(sourceEnv, process.platform);
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([binary, ...input.argv], {
      env: childEnv,
      stdin: stdinBytes === undefined ? "ignore" : new Blob([stdinBytes]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: "failed",
      stdout: "",
      stderr: `[VoxLoom DWS 门禁] 无法启动 DWS（${binary}）：${detail}。若为脚本，请确认具备可执行权限且首行包含 #!/bin/sh 等 shebang。\n`,
      returncode: 126,
      truncated: false,
      reason: "dws_gate_spawn_failed",
    };
  }

  let timedOut = false;
  let cancelled = false;
  const killChild = () => {
    try { child.kill("SIGTERM"); } catch { /* gone */ }
    const force = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 2_000);
    force.unref?.();
  };
  const onAbort = () => { cancelled = true; killChild(); };
  input.signal.addEventListener("abort", onAbort, { once: true });

  const remainingMs = input.deadlineAt != null ? Math.max(1_000, input.deadlineAt - Date.now()) : (input.timeoutMs ?? DWS_PARENT_DEFAULT_TIMEOUT_MS);
  const effectiveTimeoutMs = Math.min(input.timeoutMs ?? DWS_PARENT_DEFAULT_TIMEOUT_MS, remainingMs);
  const timer = setTimeout(() => { timedOut = true; killChild(); }, effectiveTimeoutMs);
  timer.unref?.();

  try {
    const perStreamLimit = Math.floor(NATIVE_CLI_MAX_OUTPUT_BYTES / 2);
    const [stdout, stderr, exitCode] = await Promise.all([
      readBoundedStream(child.stdout as ReadableStream<Uint8Array> | null, perStreamLimit),
      readBoundedStream(child.stderr as ReadableStream<Uint8Array> | null, perStreamLimit),
      child.exited,
    ]);
    const truncated = stdout.truncated || stderr.truncated;
    if (cancelled) {
      return { status: "cancelled", stdout: stdout.text, stderr: stderr.text, returncode: null, truncated, reason: "dws_gate_cancelled" };
    }
    if (timedOut) {
      return { status: "timeout", stdout: stdout.text, stderr: stderr.text, returncode: null, truncated, reason: "dws_gate_timeout" };
    }
    return {
      status: exitCode === 0 ? "completed" : "failed",
      stdout: stdout.text,
      stderr: stderr.text,
      returncode: exitCode,
      truncated,
      reason: null,
    };
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
  }
}
