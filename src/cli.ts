import { isAbsolute, join } from "node:path";
import { KnowledgeOfferService, listOwnerKnowledge } from "./knowledge/knowledge-offers.ts";
import {readPlatformModelSyncStatus,syncPlatformModels,readPlatformModelReferences} from "./config/platform-model-sync.ts";
import { readMaskedSecret } from "./cli/prompt.ts";
import {
  mkdirSync,
  readFileSync,
} from "node:fs";
import type { MemoryStatus, MemoryTier } from "./knowledge/memory-lifecycle.ts";
import type { RobotSecurityMode } from "./notify/dingtalk-robot.ts";
import { parseRobotAccessToken } from "./notify/robot-credentials.ts";

import { serveApp, waitForShutdownSignal } from "./app.ts";
import { COMPUTERS_HELP } from "./personal/computers/cli.ts";
import { BACKUP_HELP } from "./backup/cli.ts";
import { MIGRATE_HELP, MOVED_EXIT } from "./migrate/cli.ts";
import { commandRefusal } from "./migrate/state.ts";
import { ACCOUNT_SERVER_HELP } from "./account-server/cli.ts";
import { installProcessLogMirror, monitorLaunchdLogs } from "./observability/process-log.ts";
import { resolvePaths, setActiveDataDir, type VoxLoomPaths } from "./config/paths.ts";
import { DEFAULT_GIT_HOSTS, MCP_SERVER_ID_PATTERN } from "./config/settings.ts";
import {
  presentProvisions,
  readProvisionsRoot,
  withChannelProvision,
  withDefaultModel,
  withProviderProvision,
  withoutChannelProvision,
  withoutProviderProvision,
  type VoxLoomProvisions,
} from "./config/provisions.ts";
import { mutateProvisionsRoot } from "./config/provision-mutations.ts";
import type {
  AgentCreateInput,
  AgentLimits,
  ThinkingEffort,
  Provider,
} from "./domain.ts";
import { KB_QA_INSTRUCTIONS, thinkingEffortSchema } from "./domain.ts";
import { runDoctor } from "./doctor.ts";
import { FEATURE_DISABLED_MESSAGE, describeFeatures, enabledFeatures, featureEnabled, providerEnabled, type Feature } from "./config/features.ts";
import type { CodingTaskStatus } from "./coding/task-model.ts";
import { verifyCodingProjection } from "./coding/coding-projection-verifier.ts";
import {
  CredentialStore,
  installRedactingConsole,
  readInjectedDingTalkSecret,
  readInjectedFeishuSecret,
  readInjectedPzoneToken,
  redact,
} from "./secrets/credential-store.ts";
import { Registry } from "./storage/registry.ts";
import { GrantAdminService, GrantRequestError, skillGrantLevelsAt } from "./grants/http.ts";
import type { CapabilityGrant } from "./grants/model.ts";
import { GrantConfirmationRequired, GrantError, GrantStore, type GrantRevisionConflict } from "./grants/store.ts";
import type { InstallationBindingOptions } from "./storage/registry.ts";
import { WorkspaceManager } from "./workspaces/workspace-manager.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "./accounts/personal-tools/channel-ledger.ts";
import { createShareNotice, ledgerIdentityNotify, staffIdentitiesOf } from "./accounts/share-notice.ts";
import { pendingShareItems } from "./share-source.ts";
import type { McpMountHost } from "./mcp/mount-host.ts";
import { AdminConfirmationRequiredError, AdminService, AdminSharedMcpConfirmationError } from "./admin/admin-service.ts";
import {
  agentRevisionCommand,
  assertAcksMatch,
  confirmationResult,
  dryRunResult,
  extractAcks,
  previewOf,
} from "./agent-config-cli.ts";
import { agentAttentionCommand } from "./agent-attention-cli.ts";
import {
  agentWorkspaceCommand,
  parseBooleanOption,
  parseWorkspaceDirsJson,
  singleConfirmation,
  WORKSPACE_WITHOUT_SANDBOX_ACK,
  WORKSPACE_WRITE_ACK,
} from "./agent-workspace-cli.ts";
import { workspaceSandboxState, workspaceWriteDecision } from "./workspaces/write-isolation.ts";
import { startAdminConsole } from "./admin/console-server.ts";
import { connectCommand, CONNECT_HELP, parseApiFormat } from "./connect-cli.ts";
import {
  optionName,
  parseOptions,
  required,
  success,
  type CliResult,
  type ParsedOptions,
} from "./cli-support.ts";
import {
  listUserKnowledgeSources,
  removeUserKnowledgeSource,
  testUserKnowledgeSource,
  upsertUserKnowledgeSource,
} from "./knowledge/knowledge-sources.ts";
import { skillCommand } from "./skills/cli-skill.ts";
import { agentSkillCommand } from "./skills/agent-skill-cli.ts";
import { skillLibraryCommand } from "./skills/skill-library-cli.ts";
import { runAutomationTick } from "./automation/tick-host.ts";
import { ensureLocalAutomationResources } from "./automation/scheduler.ts";
import type { AutomationJobStatus } from "./automation/model.ts";
import { RuntimeHost } from "./runtime/runtime-host.ts";
import {
  RuntimeAnnouncementDraftPort,
  type AnnouncementDraftPort,
} from "./announcements/draft-service.ts";
import { resolveAgentRuntimeModel } from "./accounts/personal-tools/agent-run.ts";
import { BUILD_INFO } from "./build-info.ts";
import {
  downloadArtifact,
  fetchManifest,
  inspectUpdate,
  installTarget,
  persistUpdateUrl,
  replaceBinary,
  resolveUpdateUrl,
  UpdateError,
} from "./release/update.ts";

interface ParsedInvocation {
  paths: VoxLoomPaths;
  command: string[];
  json: boolean;
  /** `--data-dir` was given on the command line. */
  dataDirExplicit: boolean;
}

const HELP = `Usage:
  voxloom [--data-dir PATH] plugin install DIR|list [--json]
  voxloom [--data-dir PATH] plugin enable ID --version VERSION --expected-revision N [--json]
  voxloom [--data-dir PATH] plugin disable|remove ID --expected-revision N [--json]
  voxloom [--data-dir PATH] init [--json]
  voxloom [--data-dir PATH] agent add --name NAME --model MODEL [--preset kb|general] [--instructions TEXT] [--thinking-effort auto|none|minimal|low|medium|high|xhigh|max|ultra|default] [--knowloom-kb KB[,KB...]] [--mcp-server ID[,ID...]|none] [--dream-time HH:mm|none] [--memory-model MODEL|none] [--disclose-knowledge-sources true|false] [--disclose-code-paths true|false] [--continuous-task true|false] [limits] [--json]
  voxloom [--data-dir PATH] agent add|update ... [--read-only|--no-read-only]  # DEPRECATED and ignored (accepted for one release): 「仅问答」 is the conversation's task mode, see installation task-mode --mode answer_only. --preset kb = the 「知识库问答」 instruction template (use with --knowloom-kb); knowledge questions are answered on the QA lane
  voxloom [--data-dir PATH] agent list|show|update|enable|disable [options] [--skills NAME[,NAME...]] [--json]
  voxloom [--data-dir PATH] agent add|update ... [--backup-model MODEL|none]  # optional once-only model continuation; enabling or changing needs --ack backupModelId on update
  voxloom [--data-dir PATH] agent update --agent ID --expected-revision N [config options] [--ack KEY ...] [--dry-run] [--json]  # changes that widen capabilities (new KB/skill/MCP server, wider PZone, a2a publish, model, higher effort/limits, ...) need each key acknowledged with --ack; without it a preview is printed with the exact --ack flags, nothing is written, exit 3; --dry-run only previews (exit 0)
  voxloom [--data-dir PATH] agent revisions ID [--limit N] [--json]  # revision history, newest first: revision, time, source (CLI/console/assistant/restore), changed keys
  voxloom [--data-dir PATH] agent revision ID REV [--json]  # the stored definition of one revision
  voxloom [--data-dir PATH] agent attention get|set AGENT|OWNER/AGENT [--schedule ID] [--quiet-hours HH:MM-HH:MM|off] [--timezone TZ] [--repeat-window 24h|off] [--merge-window 10m|off] [--inherit FIELD,...|--reset] [--expected-revision N] [--json]  # pacing policy (通知节奏) of proactive schedule notifications; layered default, Agent, schedule; "agents attention" is an alias
  voxloom [--data-dir PATH] agent restore ID REV [--expected-revision N] [--ack KEY ...] [--json]  # restore a revision's configuration as a new revision; same --ack rule (preview + exit 3 when confirmation is missing); kind/qca/a2a connection/enabled are never restored and are listed as skipped
  voxloom [--data-dir PATH] agent workspace list --agent ID [--json]  # the Agent's working directories: label, path, configured->effective access, default, whether created, plus the sandbox state and why writes are or are not in effect
  voxloom [--data-dir PATH] agent workspace add --agent ID --path PATH [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]  # adding a directory needs --ack workspaceDirectories+:PATH; without it a preview is printed, nothing is written, exit 3; the directory is created if missing
  voxloom [--data-dir PATH] agent workspace set --agent ID (--path PATH | --home) [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]  # widening read_only to read_write or making a directory the default needs --ack workspaceDirectories~:PATH|home (preview + exit 3 otherwise); narrowing is direct; --home edits the automatic default working directory
  voxloom [--data-dir PATH] agent workspace remove --agent ID --path PATH --expected-revision N [--json]  # direct (no ack); the directory itself is left on disk
  voxloom [--data-dir PATH] agent add|update ... [--workspace-dirs JSON]  # full replacement; JSON is an array of {kind?,path?,access?,isDefault?}; update uses the same --ack rule as agent workspace
  voxloom [--data-dir PATH] node list|show|configure|enable|disable [options] [--json]
  voxloom [--data-dir PATH] workspace-pool add|list|show|configure|enable|disable [options] [--json]
  voxloom [--data-dir PATH] routine add|list|show|update|enable|disable|run-now [options] [--json]
  voxloom [--data-dir PATH] routine add|update ... [--workspace-write true|false] [--ack workspaceWrite]  # default false (read-only run); true lets the run modify the Agent's read_write working directories and needs --ack workspaceWrite (preview on stderr, nothing written, exit 3 otherwise)
  voxloom [--data-dir PATH] job list|show|plan|cancel|retry [options] [--json]
  voxloom [--data-dir PATH] lease list [--job ID] [--json]
  voxloom [--data-dir PATH] skill-root list|add|sync|refresh [options] [--json]
  voxloom [--data-dir PATH] skill list [--agent ID] [--json]
  voxloom [--data-dir PATH] skill install SOURCE [--agent ID | --root PATH] [--name NAME] [--force] [--json]
  voxloom [--data-dir PATH] skill remove NAME [--agent ID | --root PATH] [--json]
  voxloom [--data-dir PATH] skill-library list|install SOURCE|remove NAME (--account ID | --platform) [--force] [--json]  # account/platform skill library; SOURCE is a directory, .zip, .tar.gz/.tgz or SKILL.md; errors: skill_invalid|skill_exists|skill_source_denied|skill_archive_invalid|skill_not_found (exit 2)
  voxloom [--data-dir PATH] config show|set [--knowloom-mcp-url URL] [--max-concurrent-inbox N]
  voxloom [--data-dir PATH] integrations show|set [--brave-api-key-stdin | --exa-api-key-stdin | --qca-token-stdin] [--qca-endpoint URL] [--json]  # per-account search/QCA keys (secret read from stdin, never shown); the account worker restarts on change
  voxloom [--data-dir PATH] config set --workspace-write-without-sandbox true|false [--ack workspace-write-without-sandbox]  # allow Agent working-directory writes without the OS sandbox (commands then run with this system account's permissions); enabling needs --ack workspace-write-without-sandbox (risk printed, exit 3 otherwise), disabling is direct; config show reports the setting and workspaceSandbox
  voxloom [--data-dir PATH] config set --dingtalk-auto-provision on|off [--max-auto-accounts-per-corp N|none]  # a DingTalk staff identity on a trusted connection becomes a VoxLoom account on first contact (default on); the cap limits auto-created accounts per corporation
  voxloom [--data-dir PATH] config set --git-hosts a.com,b.com|default  # hosts a run's shell may clone from or push to (default github.com,gitlab.com,code.alibaba-inc.com; at most 32); local paths and file:// are always allowed; applies to the next run
  voxloom [--data-dir PATH] config set [--repo-cache-max-bytes N] [--repo-cache-max-age-days N]  # repository checkouts under each Agent home's projects/ are pruned hourly by age and total size (default 20 GiB / 30 days); dirty checkouts are never removed
  voxloom [--data-dir PATH] config set --web-access true|false  # platform default for VoxLoom Web (web_search/web_fetch); conversations follow it unless "installation web-access" overrides; applies to the next run, no restart
    [--agent-call-max-children N] [--agent-call-max-depth N] [--json]
  voxloom [--data-dir PATH] provider list|upsert|delete|discover|import [options] [--json]
  voxloom [--data-dir PATH] model list|upsert|delete|test [options] [--json]
  voxloom [--data-dir PATH] platform-models release-session-defaults --preview [--json]
  voxloom [--data-dir PATH] platform-models release-session-defaults --apply --expected-digest DIGEST [--json]
  voxloom [--data-dir PATH] platform-models migrate --preview [--json]
  voxloom [--data-dir PATH] platform-models migrate --apply --expected-digest DIGEST [--json]
  voxloom [--data-dir PATH] provisions list [--json]
  voxloom [--data-dir PATH] provisions add-provider --provider ID --label TEXT --base-url URL [--api-key KEY] [--format openai|openai-responses|anthropic] [--models ID,ID] [--no-share] [--json]
  voxloom [--data-dir PATH] provisions share --provider ID [--models ID,ID] [--json]
  voxloom [--data-dir PATH] provisions set-default-model --provider ID --model MODEL [--json]  # default model for Agent creation when the request omits modelId; must be a currently shared model
  voxloom [--data-dir PATH] provisions clear-default-model [--json]
  voxloom [--data-dir PATH] provisions remove-provider --provider ID [--json]
  voxloom [--data-dir PATH] provisions add-channel --key KEY --name NAME --client-id ID --robot-code CODE [--json]
  voxloom [--data-dir PATH] provisions remove-channel --key KEY [--json]
  voxloom [--data-dir PATH] channel add --name NAME [--provider dingtalk|feishu|workbench|pzone] [--client-id ID] [--robot-code CODE] [--json]
  voxloom [--data-dir PATH] channel list|show|enable|disable|status [options] [--json]
  voxloom [--data-dir PATH] channel configure --connection ID [--name NAME] [--client-id ID] [--robot-code CODE] [--streaming-card-template-id ID] [--coding-card-template-id ID] [--streaming-card-content-key KEY] [--reaction-emoji EMOJI] --expected-revision N [--json]
  voxloom [--data-dir PATH] channel rotate-secret --connection ID --expected-revision N [--json]
  voxloom [--data-dir PATH] channel default-agent --connection ID (--agent ID | --clear) --expected-revision N [--json]
  voxloom [--data-dir PATH] channel smoke --connection ID (--conversation ID | --user ID) [--json]
  ${CONNECT_HELP}
  voxloom [--data-dir PATH] conversation discovered|list|show [options] [--json]
  voxloom [--data-dir PATH] conversation bind --connection ID --conversation ID --agent ID [--revision-policy latest|pinned] [--agent-revision N] [--dream-time HH:mm|none|inherit] [--expected-revision N] [--json]
  voxloom [--data-dir PATH] conversation unbind --installation ID --expected-revision N [--json]
  voxloom [--data-dir PATH] conversation memory-steward add|remove|list --installation ID [--actor ID] [--json]
  voxloom [--data-dir PATH] conversation memory-prompts --installation ID [--mode immediate|digest|off] [--json]
  voxloom [--data-dir PATH] installation pause|resume|rebind|unbind [options] [--json]
  voxloom [--data-dir PATH] installation task-mode --installation ID --mode conversation|private_task|answer_only --expected-revision N [--json]  # answer_only: every sender (member or outsider, group or DM) gets a read-only answer from the bound knowledge bases and read tools; no task, no account, no login link, web off unless the installation turns it on
  voxloom [--data-dir PATH] installation web-access --installation ID --mode inherit|on|off --expected-revision N [--json]  # web_search/web_fetch (VoxLoom Web) for this conversation and the routines it owns; inherit follows the platform setting (--enabled true|false is accepted as on|off)
  voxloom [--data-dir PATH] installation shared-mcp-audit --installation ID [--json]  # latest 20 group-shared write calls: confirmation requests, decisions, upstream results
  voxloom [--data-dir PATH] installation group-sharing --installation ID --mode none|mcp|mcp_shared_only|account [--source ACCOUNT_ID] [--plugins a1,dws] --expected-revision N [--ack] [--json]  # how a DingTalk group shares capabilities: none, selected MCP tools (source = an account's MCP scope; omit for the platform's), or an account's installed plugins; the source account sees it and can withdraw; adding a source or plugin needs --ack (preview printed, nothing written, exit 2 otherwise); narrowing and none are direct
  voxloom [--data-dir PATH] installation share-source set --installation ID [--share-source JSON] [--source ACCOUNT_ID] [--plugin ID[:write|:high],…] --expected-revision N [--ack] [--ack-write] [--ack-high] [--json]  # the single sharing configuration: JSON {"accountId":null|"ACCOUNT_ID","plugins":[{"pluginId":"a1","requestedLevel":"read"}],"mcp":[{"serverId":"…","tools":[{"name":"…","requestedLevel":"read"|"write"|"high"}]}]}; --plugin (alone, it keeps the current source and MCP tools) sets the shared plugins and the level each may run at: a member without their own connection gets reads through the source account, writes only with the source's confirmed level and the member's own confirmation; a write/high request runs under the source account's identity only after that account confirms (immediately for the host scope or the platform owner); preview printed, nothing written, exit 2 without the matching --ack*
  voxloom [--data-dir PATH] installation share-source clear --installation ID --expected-revision N [--json]  # stop sharing (withdraws every confirmation)
  voxloom [--data-dir PATH] installation share-source show --installation ID [--json]  # the shareSource, each item's judged / requested / confirmed level and what waits for the source account
  voxloom [--data-dir PATH] installation shared-mcp --installation ID (--servers JSON | --clear) --expected-revision N [--ack] [--ack-write] [--json]  # share MCP tools with every member of a DingTalk group (JSON: [{"serverId":"…","tools":[{"name":"…","access":"read"|"write"}]}]; a plain string tool name means read); write tools need a writable server and run only after the initiator confirms in the group; adding servers or read tools needs --ack, adding or upgrading write tools needs --ack-write (preview printed, nothing written, exit 2 otherwise); shrinking and --clear are direct
  voxloom [--data-dir PATH] installation shared-skills --installation ID --source ACCOUNT_ID (--all | --skills a,b | --clear) [--ack] [--json]  # lend an account's skill library (all, or named skills) to a DingTalk group via a skill grant; creates or updates it, --clear revokes; a new or widened grant needs --ack (preview printed, exit 2 otherwise)
  voxloom [--data-dir PATH] grant list [--family F] [--audience installation:ID] [--principal account:ID|platform] [--status S] [--json]  # unified capability grants (phase 1: skill family only; mcp and plugin stay on installation group-sharing)
  voxloom [--data-dir PATH] grant show --id ID [--json]
  voxloom [--data-dir PATH] grant create --family skill --principal account:ID|platform --audience installation:ID --items JSON [--policy JSON] [--ack] [--json]  # a new grant needs --ack (preview printed, exit 2 otherwise)
  voxloom [--data-dir PATH] grant update --id ID [--items JSON] [--policy JSON] --expected-revision N [--ack] [--json]  # widening items or policy needs --ack
  voxloom [--data-dir PATH] grant suspend|resume|revoke --id ID --expected-revision N [--json]
  voxloom [--data-dir PATH] group ...  # compatibility alias for conversation
  voxloom [--data-dir PATH] knowledge import|list|show|disable|search [options] [--json]
  voxloom [--data-dir PATH] knowledge source list|remove|test [--id ID] [--json]  # alias of "mcp list|remove|test" for --profile knowloom servers
  voxloom [--data-dir PATH] knowledge source add --id ID --label TEXT --url URL (--token TOKEN | --token-file PATH) [--json]
  voxloom [--data-dir PATH] mcp list|remove|test [--id ID] [--json]  # generic remote MCP servers (streamable HTTP, bearer or OAuth); read-only by default
  voxloom [--data-dir PATH] mcp add --id ID --label TEXT --url URL [--auth none|bearer|oauth] [--bearer-stdin | --bearer-file PATH] [--oauth-resource URL] [--oauth-authorization-server URL] [--oauth-client-id ID] [--oauth-scope S ...] [--headless-endpoint URL] [--headless-tool NAME] [--headless-code-arg NAME] [--header NAME=VALUE ...] [--timeout-ms N] [--profile knowloom] [--allow-write --ack write] [--allow PATTERN ...] [--deny PATTERN ...] [--confirm PATTERN ...] [--json]  # --profile knowloom registers a KnowLoom knowledge source (bearer, read-only, URL ending /mcp; replaces "knowledge source add"); secrets only via stdin or file, never argv; --allow-write (readOnly=false) needs --ack write (preview on stderr, nothing written, exit 3 otherwise)
  voxloom [--data-dir PATH] mcp auth --id ID (--bearer-stdin | --bearer-file PATH | --code-stdin | --code-file PATH | --refresh | --browser) [--json]  # store a bearer token, redeem a one-time code at the headless endpoint, force a refresh, or print a PKCE URL and read the returned code from stdin
  voxloom [--data-dir PATH] knowledge candidate list|show|edit|confirm|reject|retire|supersede|restore|forget|promote [options] [--json]
  voxloom [--data-dir PATH] knowledge candidate confirm --installation ID --candidate ID --expected-revision N [--use profile|retrieval] [--json]
  voxloom [--data-dir PATH] knowledge candidate promote --installation ID --candidate ID [--use profile|retrieval] [--json]
  voxloom [--data-dir PATH] knowledge candidate list --installation ID [--status S] [--origin O] [--tier T] [--json]
  voxloom [--data-dir PATH] knowledge candidate retire --installation ID (--candidate ID | --tier legacy_auto [--origin dream]) [--json]
  voxloom [--data-dir PATH] knowledge forget --installation ID (--candidate ID [--cascade] | --cascade-from FORGET_ID | --subject ACTOR) [--json]
  voxloom [--data-dir PATH] knowledge forget-report --installation ID [--forget-id ID] [--json]
  voxloom [--data-dir PATH] knowledge member-setting --installation ID --actor ID --reply-language zh|en [--json]
  voxloom [--data-dir PATH] knowledge action list|propose|confirm|reject --installation ID [--status S] [--action retire|supersede|restore --candidates ID[,ID]] [--proposer ACTOR] [--id ACTION_ID] [--json]
  voxloom [--data-dir PATH] knowledge digest list|run --installation ID [--json]
  voxloom [--data-dir PATH] dream journal --installation ID [--limit N] [--json]
  voxloom [--data-dir PATH] dream journal rebuild --installation ID [--json]
  voxloom [--data-dir PATH] workspace status|purge|purge-all [options] [--json]
  voxloom [--data-dir PATH] task list [--installation ID] [--state STATE] [--json]
  voxloom [--data-dir PATH] task show --task ID [--json]
  voxloom [--data-dir PATH] task cancel|retry --task ID --expected-revision N --attempt ID --expected-attempt-revision N [--json]
  voxloom [--data-dir PATH] task retry-delivery --task ID --attempt ID --stage acceptance|terminal --expected-delivery-revision N [--json]
  voxloom [--data-dir PATH] task repair-summary --task ID --expected-revision N --summary TEXT [--json]
  voxloom [--data-dir PATH] announcement targets --agent ID [--json]
  voxloom [--data-dir PATH] announcement draft --agent ID (--installations ID,ID | --targets installation:ID,robot:ID) --prompt TEXT [--command-id ID] [--json]
  voxloom [--data-dir PATH] announcement list|show|edit|confirm|retry-target [options] [--json]
  voxloom [--data-dir PATH] robot add --name NAME --security sign|keyword [--keyword WORD] [--aliases A,B] [--rate N] [--json]
  voxloom [--data-dir PATH] robot list|show|test --robot ID [--yes] [--json]
  voxloom [--data-dir PATH] robot rotate --robot ID --expected-revision N [--security sign|keyword] [--keyword WORD] [--json]
  voxloom [--data-dir PATH] robot configure|enable|disable|remove --robot ID --expected-revision N [--name NAME] [--aliases A,B] [--rate N] [--yes] [--json]
  voxloom [--data-dir PATH] robot bind --agent ID --robot ID [--confirm intent|always] [--hourly N] [--daily N] [--json]
  voxloom [--data-dir PATH] robot bindings [--agent ID] [--robot ID] [--json]
  voxloom [--data-dir PATH] robot policy|unbind --binding ID --expected-revision N [--confirm intent|always] [--hourly N] [--daily N] [--enable|--disable] [--json]
  voxloom [--data-dir PATH] coding projection verify --installation ID [--json]
  voxloom [--data-dir PATH] console [--port N] [--host ADDR] [--public-origin ORIGIN]
  voxloom [--data-dir PATH] up [--port N] [--exit-with-parent] [--json] [--host-env|--isolated-cli] [--native-dws-profiles] [--no-web-ui]  # personal mode: one owner on this machine. Starts the console on 127.0.0.1 (--port 0 = any free port), creates or reuses the single owner account, mints a local key for voxloom ask/endpoint, starts and supervises a same-user executor and creates a default Agent; prints endpoint, executor/model/agent state. Host environment sharing (--host-env) is on by default so shell/CLIs inherit your user env directly; pass --isolated-cli for legacy isolated plugin shims (multi-account servers always use the isolated executor). --no-web-ui (or VOXLOOM_NO_WEB_UI=1) disables the built-in browser Console UI while keeping /api/agent/v1/* and /api/mcp/v1 active. Registration is closed while it runs; one instance per data directory (exit 7 if running). --exit-with-parent stops when stdin closes (for apps that spawn it); --json prints one {"event":"ready",...} line
  voxloom [--data-dir PATH] ${COMPUTERS_HELP}
  voxloom [--data-dir PATH] ${MIGRATE_HELP}
  voxloom [--data-dir PATH] ${BACKUP_HELP}
  voxloom [--data-dir PATH] ${ACCOUNT_SERVER_HELP}
  voxloom [--data-dir PATH] app [--port N] [--host ADDR] [--public-origin ORIGIN] [--no-open]
  voxloom [--data-dir PATH] serve [--workbench-port N] [--workbench-host ADDR] [--public-origin ORIGIN]
  voxloom [--data-dir PATH] tick [--until-idle] [--max-jobs N] [--json]
  voxloom [--data-dir PATH] trial check [--shell-env] [--json]  # read-only single-user trial preflight (uses the Console's own config; --shell-env forces the shell env); exit 0 only when ready
  voxloom login --server URL --username USER [--password-stdin]  # same complete flow as "my login": one active personal identity/origin, cookie + MCP; failure exits nonzero
  voxloom register --server URL --username USER [--display-name NAME] [--password-stdin]  # create a normal personal account and install the same cookie + MCP profile; omit --password-stdin for a masked terminal prompt
  voxloom my login --server URL --username USER [--password-stdin]  # signed-in personal commands against a running service; same profile as top-level login
  voxloom my register --server URL --username USER [--display-name NAME] [--password-stdin]  # same registration flow under "my"
  voxloom my discover [--server URL] [--query TEXT] [--json]  # one callable directory from the MCP bridge: @username:Agent handle, stable ref, service origin, entry audience and callable facts
  voxloom my knowledge list [--server URL] [--json]  # knowledge sources and queryable KB refs visible to the signed-in account
  voxloom my accounts list|authorize --provider a1|dws|github|check --provider ...|revoke --provider ... [--server URL] [--json]  # personal work-account connections for this signed-in identity
  voxloom my memory list|get|remember|recall|retire|restore|forget --agent ID [--status active|pending|all] [--limit N] [--candidate ID] [--text T] [--query Q] [--revision N] [--yes] [--json]  # personal Agent memory via the control plane; forget is irreversible and needs --yes or a terminal confirm
  voxloom my conversation list|open --agent ID|state --installation ID --revision N --action pause|resume|unbind|mode --installation ID --revision N [--task-mode M] [--reply-mode M] [--json]  # this account's channel conversations via the control plane
  voxloom my account connect|check|revoke --provider dws|a1|github [--json]  # MCP-backed connection flow (prints verification URL/code); "accounts" remains the cookie-based group
  voxloom my operator users|groups|channels|installations|settings|default-model|operator-accounts <verb> ... [--json]  # platform administration as an operator ACCOUNT (must be in operatorAccounts); run "voxloom my operator" for verbs
  voxloom my receipt revoke|forget --task ID [--server URL] [--json]  # revoke uses the local anonymous receipt to revoke that task server-side; forget only removes the local copy
  voxloom my agent inspect --agent ID [--json]  # owner-only definition: model source, KB/MCP/skills, continuousTask and published entry
  voxloom my agent skills --agent ID [--json]  # installed skills and the current selection for this Agent (the account skill library is separate)
  voxloom my agent skill install --agent ID --name NAME [--force] [--json]  # copy one account-library skill onto this Agent; select it with my agent configure --skill
  voxloom my agent configure --agent ID [--knowledge KB[,KB...]|none] [--mcp-server ID[,ID...]|none] [--skill NAME[,NAME...]|none] [--continuous-task true|false] [--dry-run] [--ack KEY ...] [--expected-revision N] [--json]  # same MCP update_agent rules: preview or exit 3 until the owner acknowledges widening keys
  voxloom mcp serve [--server URL] [--account ID]  # stdio bridge; rechecks the bound profile on every request, never starts local VoxLoom; explicit VOXLOOM_MCP_TOKEN requires matching VOXLOOM_MCP_ORIGIN and cannot combine with --account
  voxloom mcp serve --server URL --anonymous  # discovery only, no profile/env identity fallback; conflicts with --account or an explicit token
  voxloom [--data-dir PATH] mcp profiles [--json]  # read-only local discovery: {profiles:[{origin,accountId,username?}]}; no tokens, registry or business-directory creation
  voxloom ask [--agent NAME] [--server URL] [--context-file PATH]... [--note TEXT]... [--json] [--no-input] [PROMPT...]  # run one of your Agents from the shell and stream the answer; piped stdin is the prompt (or context); exit 0 done, 1 failed, 2 usage, 3 needs input, 4 needs approval, 5 not connected, 130 cancelled
  voxloom agent-bundle export --agent NAME --out FILE [--memory none|agent|agent+person] [--knowledge none|describe] | inspect FILE [--json] | import FILE [--model ID] [--kb INDEX=REF]... [--yes] [--json]  # move an Agent between machines as one .vxagent file (instructions, skills, MCP server definitions, optional memory; never credentials, knowledge content or sensitive memory); integrity-checked, not signed; import shows the plan first and always creates a NEW Agent; inspect is offline; needs a management key; exit 0 done, 1 failed, 2 usage, 5 not connected, 6 plan shown but not imported (add --yes)
  voxloom [--data-dir PATH] endpoint [--json] [--with-token] [--server URL]  # the running local server from endpoint.json and the saved login for it; the key is printed only with --with-token; exit 5 when no server runs or no login exists for the key
  voxloom my status|logout [--server URL] [--json]  # logout clears locally even offline; warns/nonzero if remote revocation is unconfirmed
  voxloom my team list|show --team ID|add --coordinator ID --member ID [--member ID ...] [--name NAME]|export --team ID|apply --file team.json [--team ID] [--expected-revision N] [--dry-run] [--ack KEY]|enable|disable|delete --team ID [--expected-revision N]
  voxloom my team check --team ID|preview --team ID [--revision N]|run --team ID --input TEXT [--expected-revision N] [--idempotency-key KEY]|runs --team ID [--limit N]|limits  # check exits 1 unless the team is ready
  voxloom my models list [--json]  # sanitized model catalog for this account (same data as the MCP list_models tool)
  voxloom my agent list|create --name NAME [--model MODEL] [--instructions TEXT|--instructions-file FILE]|show --agent ID|update --agent ID [--name NAME] [--model MODEL] [--instructions TEXT|--instructions-file FILE]|--ability TEXT|--profile-file FILE [--expected-revision N]|entries|publish --agent ID --expected-revision N --audience granted|registered|public [--anonymous-execution] [--plugins ID:LEVEL,...] [--mcp SERVER:TOOL:LEVEL,...] [--knowledge KB_REF,...]|unpublish --agent ID --expected-revision N|loop list|loop pause|resume|stop --loop ID --expected-revision N|mcp list|mcp add --id ID --label TEXT --url HTTPS_URL|mcp remove --id ID|mcp test --id ID
  voxloom my grants list|withdraw --id ID  # grants where you are the source (read-only list) and withdraw
  voxloom my skill-library list|install SOURCE [--force]|remove NAME  # your own skill library; SOURCE is a directory, .zip, .tar.gz/.tgz or SKILL.md (uploaded to the running service)
  voxloom my capability-shares list|withdraw --installation ID  # groups that borrow your capabilities (read-only) and withdraw
  voxloom my task create --agent REF|@USERNAME:AGENT --input TEXT|--input-file FILE [--team ID --team-revision N] [--idempotency-key KEY]  # submitted through the same MCP tool as Aerie: published entries win, the Agent revision is resolved server-side, and a generated idempotency key is printed
  voxloom my task list [--limit N] [--team ID] [--filter all|attention|running|done]
  voxloom my task events --task ID [--after N] [--limit N]|watch --task ID [--interval-ms N] [--max-seconds N]  # watch polls until a terminal state or timeout (default 60s, 0 = no limit); it never cancels the task
  voxloom my task show|collaboration|cancel --task ID|artifact --task ID --revision ID --out FILE [--force]|reply --task ID --input TEXT|approve|reject --task ID --approval ID [--expected-revision N]
  voxloom operator login --server URL --token-stdin  # platform operator commands against a running service; the Bearer token is stored separately from "my" sessions
  voxloom operator status|logout [--server URL] [--json]
  voxloom operator provisions list|models list|users list|agents list|health [--server URL] [--json]
  voxloom [--data-dir PATH] personal twin-upgrade [--preserve-runtime-fences]  # offline; stop all managed services; preservation is only additive 36/37→38
  voxloom [--data-dir PATH] personal twin-quarantine prepare --claims-file FILE --manifest-out FILE [--json]
  voxloom [--data-dir PATH] personal twin-quarantine apply --manifest FILE --confirm-digest SHA256 [--json]
  voxloom [--data-dir PATH] personal twin-quarantine resume --nonce UUID [--json]
  voxloom [--data-dir PATH] personal recover --user UUID --provider dws [--dry-run] [--json]  # admin uid only; a real run needs the console stopped, --dry-run does not
  voxloom [--data-dir PATH] personal trace [--task UUID] [--user UUID] [--after N] [--limit N] [--errors] [--json]  # read-only; without --task lists recent trace files, with it prints that task's step trace; --correlation ID prints every trace file of one message (task and installation layouts) and the trace.append_failed counter
  voxloom [--data-dir PATH] channel inspect <message_id|intake_id|correlation_id|delivery_id> [--json]  # read-only; one timeline: inbox, intake, task, trace steps, outbox rows and per-attempt delivery records (HTTP status, DingTalk code)
  voxloom [--data-dir PATH] personal intake [--limit N] [--json]  # read-only; recent DingTalk private-task intake rows with reason codes, intake/correlation/delivery ids and deliveries, never message text or sender/conversation ids
  voxloom [--data-dir PATH] channel users list|enable ID|disable ID [--json]  # the DingTalk task permission of each account (default enabled; the account row is the only source)
  voxloom [--data-dir PATH] isolation show|set [--mode shared_host|dedicated_executors] [--local-execution allowed|disabled] [--json]  # operator isolation; dedicated_executors applies the technical gates to DingTalk private tasks; restart serve and Console after set
  voxloom [--data-dir PATH] ops cache-report [--since 90m|24h|7d] [--json]  # read-only prompt-cache report: per agent/provider/model requests, cache read/write tokens, hit ratio, unavailable share, and stable-prefix reuse rate of consecutive runs; counters and identifiers only
  voxloom [--data-dir PATH] doctor [--deep] [--json]
  voxloom version [--json]
  voxloom update [--check] [--yes] [--url URL] [--family-root PATH] [--set-url URL] [--json]`;

function collectCliSecrets(argv: readonly string[], names: readonly string[]): string[] {
  const accepted = new Set(names);
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const name = optionName(token);
    if (!accepted.has(name)) continue;
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : null;
    const value = inline ?? argv[index + 1];
    if (value !== undefined && value !== "" && !value.startsWith("--")) {
      values.push(value);
    }
  }
  return values;
}

function parseInvocation(argv: readonly string[]): ParsedInvocation {
  for (const token of argv) {
    const name = optionName(token);
    if (name === "--client-secret" || name === "--access-token") {
      throw new Error(`unknown option ${name}`);
    }
  }

  const args = [...argv];
  let dataDir: string | undefined;
  if (args[0] === "--data-dir") {
    if (args.length < 2 || args[1]?.startsWith("--")) {
      throw new Error("--data-dir requires a value");
    }
    dataDir = args.splice(0, 2)[1];
  }
  const json = args.includes("--json");
  const command = args.filter((item) => item !== "--json");
  const paths = resolvePaths(dataDir);
  if (dataDir !== undefined) setActiveDataDir(paths.root);
  return { paths, command, json, dataDirExplicit: dataDir !== undefined };
}

/** `--plugin a1,dws:write,github:high`: plugin ids with the level each is asked to be shared at (default read). */
export function parsePluginSpecs(raw: string): Array<{ pluginId: string; requestedLevel: "read" | "write" | "high" }> {
  const seen = new Set<string>();
  const plugins: Array<{ pluginId: string; requestedLevel: "read" | "write" | "high" }> = [];
  for (const part of raw.split(",").map((item) => item.trim()).filter((item) => item !== "")) {
    const [pluginId = "", level = "read", ...rest] = part.split(":");
    if (rest.length > 0 || pluginId === "" || (level !== "read" && level !== "write" && level !== "high")) throw new Error(`--plugin entries are ID[:write|:high], got ${part}`);
    if (seen.has(pluginId)) throw new Error(`--plugin names ${pluginId} twice`);
    seen.add(pluginId);
    plugins.push({ pluginId, requestedLevel: level });
  }
  if (plugins.length === 0) throw new Error("--plugin requires at least one plugin id");
  return plugins;
}

function integer(options: ParsedOptions, name: string, requiredValue = true): number | null {
  const raw = options.values.get(name);
  if (raw === undefined && !requiredValue) return null;
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be positive`);
  return value;
}

const AGENT_CONFIG_OPTIONS = [
  "--skills",
  "--name",
  "--model",
  "--memory-model",
  "--backup-model",
  "--instructions",
  "--capabilities",
  "--coding-execution-mode",
  "--thinking-effort",
  "--knowloom-kb",
  "--dream-time",
  "--disclose-knowledge-sources",
  "--disclose-code-paths",
  "--continuous-task",
  "--max-concurrent-tasks",
  "--max-child-agents",
  "--max-task-runtime-seconds",
  "--max-child-runtime-seconds",
  "--max-tool-calls",
  "--workspace-dirs",
  "--mcp-server",
  "--preset",
] as const;

// Deprecated flags of `agent add|update` (QA-lane S4): accepted for one release, ignored, and answered with a hint.
// 「仅问答」 is the conversation's task mode (`installation task-mode --mode answer_only`); --preset kb is the instruction template only.
const AGENT_READ_ONLY_FLAGS = ["--read-only", "--no-read-only"] as const;
const READ_ONLY_FLAG_DEPRECATED = "--read-only / --no-read-only 已弃用且被忽略：只回答、不执行任务是会话的任务模式，请使用 `voxloom installation task-mode --installation ID --mode answer_only --expected-revision N`。\n";
function agentReadOnlyFlag(options: ParsedOptions): boolean | undefined {
  const on = options.flags.has("--read-only"), off = options.flags.has("--no-read-only");
  if (on && off) throw new Error("--read-only and --no-read-only cannot be used together");
  if (on) return true;
  if (off) return false;
  return undefined;
}
function agentPreset(options: ParsedOptions): "kb" | undefined {
  const raw = options.values.get("--preset");
  if (raw === undefined) return undefined;
  if (raw === "kb") return "kb";
  if (raw === "general") return undefined;
  throw new Error("--preset must be kb or general");
}

// A value rather than a bare flag, so `agent update` can tell "leave it alone"
// from "turn it off".
function agentDisclosure(
  options: ParsedOptions,
  name: string,
): boolean | undefined {
  const value = options.values.get(name);
  if (value === undefined) return undefined;
  if (value !== "true" && value !== "false") {
    throw new Error(`${name} must be true or false`);
  }
  return value === "true";
}

// "none" clears the binding on update; comma-separated selectors set many.
function agentKnowloomKbs(options: ParsedOptions): string[] | undefined {
  const raw = options.values.get("--knowloom-kb");
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "" || value === "none") return [];
  const items = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  if (items.some((item) => item.length > 512)) {
    throw new Error("--knowloom-kb entries must be at most 512 characters");
  }
  return items;
}

// Settings `mcpServers` ids to mount on the Agent; "none" clears. Existence is checked where the write happens.
function agentMcpServers(options: ParsedOptions): string[] | undefined {
  const raw = options.values.get("--mcp-server");
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "" || value === "none") return [];
  const items = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  if (items.some((item) => !MCP_SERVER_ID_PATTERN.test(item))) {
    throw new Error("--mcp-server entries must be MCP server ids (lowercase letters, digits and hyphens)");
  }
  return items;
}

// R11: the Agent no longer has capability packs or a coding execution mode.
function rejectRemovedAgentOptions(options: ParsedOptions): void {
  if (options.values.has("--capabilities") || options.values.has("--coding-execution-mode")) {
    throw new Error("该参数已移除：Agent 不再区分能力包");
  }
}

function agentThinkingEffort(options: ParsedOptions): ThinkingEffort | null | undefined {
  const value = options.values.get("--thinking-effort");
  if (value === undefined) return undefined;
  if (value === "default") return null;
  const parsed = thinkingEffortSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error("--thinking-effort must be auto, none, minimal, low, medium, high, xhigh, max, ultra, or default");
}

const DREAM_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** M5: observer and Dream model; "none" falls back to --model. */
function agentMemoryModel(options: ParsedOptions): string | null | undefined {
  const raw = options.values.get("--memory-model");
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "") throw new Error("--memory-model must be a model ID or none");
  return value === "none" ? null : value;
}

function agentBackupModel(options: ParsedOptions): string | null | undefined {
  const value = options.values.get("--backup-model")?.trim();
  if (value === "") throw new Error("--backup-model must be a model ID or none");
  return value === "none" ? null : value;
}

function agentDreamTime(options: ParsedOptions): string | null | undefined {
  const raw = options.values.get("--dream-time");
  if (raw === undefined) return undefined;
  if (raw === "none") return null;
  if (!DREAM_TIME_PATTERN.test(raw)) {
    throw new Error("--dream-time must be HH:mm or none");
  }
  return raw;
}

function dreamTimeOverrideOption(options: ParsedOptions): string | null | undefined {
  const raw = options.values.get("--dream-time");
  if (raw === undefined) return undefined;
  if (raw === "inherit") return null;
  if (raw === "none") return "none";
  if (!DREAM_TIME_PATTERN.test(raw)) {
    throw new Error("--dream-time must be HH:mm, none, or inherit");
  }
  return raw;
}

function unboundedInteger(
  options: ParsedOptions,
  name: string,
): number | null | undefined {
  const raw = options.values.get(name);
  if (raw === undefined) return undefined;
  if (raw === "unbounded") return null;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer or unbounded`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer or unbounded`);
  }
  return value;
}

function agentLimits(options: ParsedOptions): Partial<AgentLimits> | undefined {
  const entries = [
    ["maxConcurrentTasks", "--max-concurrent-tasks"],
    ["maxChildAgentsPerTask", "--max-child-agents"],
    ["maxTaskRuntimeSeconds", "--max-task-runtime-seconds"],
    ["maxChildRuntimeSeconds", "--max-child-runtime-seconds"],
    ["maxToolCallsPerTask", "--max-tool-calls"],
  ] as const;
  const result: Partial<AgentLimits> = {};
  for (const [field, option] of entries) {
    const value = unboundedInteger(options, option);
    if (value !== undefined) result[field] = value;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function labels(options: ParsedOptions, name = "--labels"): string[] | undefined {
  const raw = options.values.get(name);
  if (raw === undefined) return undefined;
  const values = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return values;
}

async function updateCommand(args: readonly string[], json: boolean): Promise<CliResult> {
  const options = parseOptions(
    args,
    ["--url", "--family-root", "--set-url"],
    ["--check", "--yes"],
  );
  const setUrl = options.values.get("--set-url");
  if (setUrl !== undefined) persistUpdateUrl(setUrl);
  const flaggedUrl = options.values.get("--url");
  const flaggedFamily = options.values.get("--family-root");
  const url = resolveUpdateUrl({
    ...(flaggedUrl === undefined ? {} : { url: flaggedUrl }),
    ...(flaggedFamily === undefined ? {} : { familyRoot: flaggedFamily }),
  });
  if (setUrl !== undefined && options.values.get("--url") === undefined && !options.flags.has("--check")) {
    return success(
      json ? { url, text: `OTA manifest: ${url}` } : `OTA manifest: ${url}`,
      json,
    );
  }
  const manifest = await fetchManifest(url);
  const check = inspectUpdate(manifest, url);
  const size = check.artifact?.size
    ? `  ${Math.round(check.artifact.size / 1024 / 1024)}MB`
    : "";
  const summary = [
    `current: ${check.current}`,
    `latest:  ${check.latest}`,
    `source:  ${url}`,
    `target:  ${check.platform}${size}`,
    check.notes === "" ? "" : `notes:   ${check.notes}`,
  ].filter(Boolean).join("\n");
  if (!check.newer) {
    return success(
      json ? { ...check, text: `${summary}\nAlready up to date.` } : `${summary}\nAlready up to date.`,
      json,
    );
  }
  if (check.artifact === null) {
    throw new Error(`Update ${check.latest} has no artifact for ${check.platform}`);
  }
  if (options.flags.has("--check")) {
    return success(
      json
        ? { ...check, text: `${summary}\nUpdate available. Run \`voxloom update\` to install.` }
        : `${summary}\nUpdate available. Run \`voxloom update\` to install.`,
      json,
    );
  }
  if (!options.flags.has("--yes")) {
    return success(
      json ? { ...check, text: `${summary}\nPass --yes to install ${check.latest}.` } : `${summary}\nPass --yes to install ${check.latest}.`,
      json,
    );
  }
  const bytes = await downloadArtifact(check.artifact);
  const target = installTarget();
  replaceBinary(target, bytes);
  return success(
    json
      ? { ...check, path: target, text: `Updated ${target} to ${check.latest}. Restart voxloom to use it.` }
      : `Updated ${target} to ${check.latest}. Restart voxloom to use it.`,
    json,
  );
}

function notFound(label: string): never {
  throw new Error(`${label} not found`);
}

function channelProviderOption(options: ParsedOptions): Provider {
  const value = options.values.get("--provider") ?? "dingtalk";
  if (
    value !== "dingtalk" && value !== "feishu" &&
    value !== "workbench" && value !== "pzone"
  ) {
    throw new Error("--provider must be dingtalk, feishu, workbench, or pzone");
  }
  return value;
}

// Consumes the injected secret exactly once (dropping it from the process
// environment) and falls back to a masked TTY prompt, per provider.
async function channelSecretInput(
  provider: Provider,
  knownSecrets: string[],
): Promise<string> {
  const injected = provider === "feishu"
    ? readInjectedFeishuSecret()
    : provider === "pzone"
    ? readInjectedPzoneToken()
    : readInjectedDingTalkSecret();
  delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;
  delete process.env.VOXLOOM_FEISHU_CLIENT_SECRET;
  delete process.env.VOXLOOM_PZONE_BOT_TOKEN;
  const prompt = provider === "feishu"
    ? "Feishu App Secret: "
    : provider === "pzone"
    ? "PZone Bot Token: "
    : "DingTalk ClientSecret: ";
  const secret = injected ?? (await readMaskedSecret(prompt));
  if (secret === null || secret.trim() === "") {
    throw new Error(
      provider === "feishu"
        ? "Feishu App Secret is required through VOXLOOM_FEISHU_CLIENT_SECRET or masked TTY input"
        : provider === "pzone"
        ? "PZone bot token is required through VOXLOOM_PZONE_BOT_TOKEN or masked TTY input"
        : "DingTalk ClientSecret is required through VOXLOOM_DINGTALK_CLIENT_SECRET or masked TTY input",
    );
  }
  knownSecrets.push(secret);
  return secret;
}

async function agentCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
  paths: VoxLoomPaths,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const options = parseOptions(args.slice(1), AGENT_CONFIG_OPTIONS, AGENT_READ_ONLY_FLAGS);
    if ((options.values.get("--skills") ?? "").trim() !== "") {
      throw new Error("Create the Agent first, then install its skills and select them with agent update --skills");
    }
    rejectRemovedAgentOptions(options);
    const thinkingEffort = agentThinkingEffort(options);
    const limits = agentLimits(options);
    const knowloomKbs = agentKnowloomKbs(options);
    const dreamTime = agentDreamTime(options);
    const discloseKnowledgeSources = agentDisclosure(options, "--disclose-knowledge-sources");
    const discloseCodePaths = agentDisclosure(options, "--disclose-code-paths");
    const input: AgentCreateInput = {
      displayName: required(options, "--name"),
      modelId: required(options, "--model"),
    };
    const preset = agentPreset(options);
    const deprecatedFlag = agentReadOnlyFlag(options) !== undefined;
    // --preset kb applies the 「知识库问答」 template unless --instructions says otherwise.
    const instructions = options.values.get("--instructions") ?? (preset === "kb" ? KB_QA_INSTRUCTIONS : undefined);
    if (instructions !== undefined) input.instructions = instructions;
    const memoryModelId = agentMemoryModel(options);
    if (memoryModelId !== undefined) input.memoryModelId = memoryModelId;
    const backupModelId = agentBackupModel(options);
    if (backupModelId !== undefined) input.backupModelId = backupModelId;
    if (thinkingEffort !== undefined) input.thinkingEffort = thinkingEffort;
    if (limits !== undefined) input.limits = limits;
    if (knowloomKbs !== undefined) input.knowloomKbs = knowloomKbs;
    if (dreamTime !== undefined) input.dreamTime = dreamTime;
    if (discloseKnowledgeSources !== undefined) input.discloseKnowledgeSources = discloseKnowledgeSources;
    if (discloseCodePaths !== undefined) input.discloseCodePaths = discloseCodePaths;
    const continuousTask = agentDisclosure(options, "--continuous-task");
    if (continuousTask !== undefined) input.continuousTask = { enabled: continuousTask };
    const workspaceDirs = options.values.get("--workspace-dirs");
    if (workspaceDirs !== undefined) input.workspaceDirectories = parseWorkspaceDirsJson(workspaceDirs);
    const mcpServers = agentMcpServers(options);
    if (mcpServers !== undefined) input.mcpServers = mcpServers;
    return success(
      admin.createAgent(input),
      json,
      deprecatedFlag ? READ_ONLY_FLAG_DEPRECATED : "",
    );
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listAgents(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--agent"]);
    const agentId = required(options, "--agent");
    return success(
      { ...admin.agent(agentId), workspaceStatus: admin.agentWorkspaceStatus(agentId) },
      json,
    );
  }
  if (action === "attention") {
    return agentAttentionCommand(admin, paths, args.slice(1), json);
  }
  if (action === "workspace") {
    return agentWorkspaceCommand(admin, args.slice(1), json);
  }
  if (action === "revisions" || action === "revision" || action === "restore") {
    return agentRevisionCommand(admin, action, args.slice(1), json);
  }
  if (action === "update") {
    const { rest: updateArgs, acks } = extractAcks(args.slice(1));
    const options = parseOptions(updateArgs, [
      "--agent",
      "--expected-revision",
      ...AGENT_CONFIG_OPTIONS,
    ], ["--dry-run", ...AGENT_READ_ONLY_FLAGS]);
    const patch: Partial<AgentCreateInput> = {};
    if (options.values.has("--preset")) throw new Error("--preset applies to agent add only");
    const deprecatedFlag = agentReadOnlyFlag(options) !== undefined;
    const deprecation = deprecatedFlag ? READ_ONLY_FLAG_DEPRECATED : "";
    if (options.values.has("--skills")) {
      const names = (options.values.get("--skills") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
      patch.skills = admin.resolveAgentSkills(required(options, "--agent"), names);
    }
    const displayName = options.values.get("--name");
    const modelId = options.values.get("--model");
    const instructions = options.values.get("--instructions");
    rejectRemovedAgentOptions(options);
    const thinkingEffort = agentThinkingEffort(options);
    const limits = agentLimits(options);
    const knowloomKbs = agentKnowloomKbs(options);
    const dreamTime = agentDreamTime(options);
    const discloseKnowledgeSources = agentDisclosure(options, "--disclose-knowledge-sources");
    const discloseCodePaths = agentDisclosure(options, "--disclose-code-paths");
    if (displayName !== undefined) patch.displayName = displayName;
    if (modelId !== undefined) patch.modelId = modelId;
    const memoryModelId = agentMemoryModel(options);
    if (memoryModelId !== undefined) patch.memoryModelId = memoryModelId;
    const backupModelId = agentBackupModel(options);
    if (backupModelId !== undefined) patch.backupModelId = backupModelId;
    if (instructions !== undefined) patch.instructions = instructions;
    if (thinkingEffort !== undefined) patch.thinkingEffort = thinkingEffort;
    if (limits !== undefined) patch.limits = limits;
    if (knowloomKbs !== undefined) patch.knowloomKbs = knowloomKbs;
    if (dreamTime !== undefined) patch.dreamTime = dreamTime;
    if (discloseKnowledgeSources !== undefined) patch.discloseKnowledgeSources = discloseKnowledgeSources;
    if (discloseCodePaths !== undefined) patch.discloseCodePaths = discloseCodePaths;
    const continuousTask = agentDisclosure(options, "--continuous-task");
    if (continuousTask !== undefined) patch.continuousTask = { enabled: continuousTask };
    const workspaceDirs = options.values.get("--workspace-dirs");
    if (workspaceDirs !== undefined) patch.workspaceDirectories = parseWorkspaceDirsJson(workspaceDirs);
    const mcpServers = agentMcpServers(options);
    if (mcpServers !== undefined) patch.mcpServers = mcpServers;
    const agentId = required(options, "--agent");
    const dryRun = options.flags.has("--dry-run");
    if (dryRun && !options.values.has("--expected-revision")) {
      return dryRunResult(previewOf(admin.classifyAgentPatch(agentId, patch).items, acks), json);
    }
    const expectedRevision = integer(options, "--expected-revision")!;
    if (Object.keys(patch).length === 0) {
      if (dryRun) return dryRunResult(previewOf([], acks), json);
      // Only the deprecated flag was given: nothing to write; answer with the current definition and the hint.
      if (deprecatedFlag) return success(admin.agent(agentId), json, deprecation);
      return success(admin.updateAgent(agentId, expectedRevision, patch), json);
    }
    const { items } = admin.classifyAgentPatch(agentId, patch);
    assertAcksMatch(items, acks);
    const preview = previewOf(items, acks);
    if (dryRun) return dryRunResult(preview, json);
    if (preview.missing.length > 0) return confirmationResult("update", preview, json);
    try {
      return success(
        admin.updateAgentConfirmed({ agentId, expectedRevision, patch, acknowledged: acks, actor: "cli" }).agent,
        json,
        deprecation,
      );
    } catch (error) {
      if (error instanceof AdminConfirmationRequiredError) {
        return confirmationResult("update", previewOf(error.items, acks), json);
      }
      throw error;
    }
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), ["--agent", "--expected-revision"]);
    return success(
      admin.setAgentEnabled(
        required(options, "--agent"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown agent command");
}

async function channelCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
  knownSecrets: string[],
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const options = parseOptions(args.slice(1), [
      "--name",
      "--client-id",
      "--robot-code",
      "--provider",
    ]);
    const provider = channelProviderOption(options);
    if (provider === "workbench") {
      return success(
        admin.createChannel({
          provider,
          displayName: options.values.get("--name")?.trim() || "本地工作台",
          clientId: options.values.get("--client-id") ?? "",
          robotCode: options.values.get("--robot-code") ?? "",
          clientSecret: "",
        }),
        json,
      );
    }
    const clientId = required(options, "--client-id");
    const secret = await channelSecretInput(provider, knownSecrets);
    return success(
      admin.createChannel({
        provider,
        displayName: required(options, "--name"),
        clientId,
        // Feishu connections default the robot code to the App ID inside
        // AdminService; DingTalk keeps it mandatory and PZone stores the
        // bot handle there.
        robotCode: provider === "feishu"
          ? options.values.get("--robot-code") ?? ""
          : required(options, "--robot-code"),
        clientSecret: secret,
      }),
      json,
    );
  }
  if (action === "list" || action === "status") {
    parseOptions(args.slice(1), []);
    return success(admin.listChannels(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--connection"]);
    return success(
      admin.channel(required(options, "--connection")),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--expected-revision",
    ]);
    return success(
      admin.setChannelEnabled(
        required(options, "--connection"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  if (action === "configure") {
    const options = parseOptions(
      args.slice(1),
      [
        "--connection",
        "--name",
        "--client-id",
        "--robot-code",
        "--streaming-card-template-id",
        "--coding-card-template-id",
        "--streaming-card-content-key",
        "--reaction-emoji",
        "--expected-revision",
      ],
      ["--clear-streaming-card-template", "--clear-coding-card-template"],
    );
    if (
      options.flags.has("--clear-streaming-card-template") &&
      options.values.has("--streaming-card-template-id")
    ) {
      throw new Error(
        "--streaming-card-template-id conflicts with --clear-streaming-card-template",
      );
    }
    if (
      options.flags.has("--clear-coding-card-template") &&
      options.values.has("--coding-card-template-id")
    ) {
      throw new Error(
        "--coding-card-template-id conflicts with --clear-coding-card-template",
      );
    }
    const connectionId = required(options, "--connection");
    const current = admin.channel(connectionId);
    return success(
      admin.configureChannel({
        connectionId,
        expectedRevision: integer(options, "--expected-revision")!,
        displayName: options.values.get("--name") ?? current.displayName,
        clientId: options.values.get("--client-id") ?? current.clientId,
        robotCode: options.values.get("--robot-code") ?? current.robotCode,
        streamingCardTemplateId: options.flags.has("--clear-streaming-card-template")
          ? null
          : options.values.get("--streaming-card-template-id") ??
            current.streamingCardTemplateId,
        codingCardTemplateId: options.flags.has("--clear-coding-card-template")
          ? null
          : options.values.get("--coding-card-template-id") ??
            current.codingCardTemplateId,
        streamingCardContentKey:
          options.values.get("--streaming-card-content-key") ??
          current.streamingCardContentKey,
        reactionEmoji:
          options.values.get("--reaction-emoji") ?? current.reactionEmoji,
      }),
      json,
    );
  }
  if (action === "rotate-secret") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--expected-revision",
    ]);
    const connectionId = required(options, "--connection");
    const current = admin.channel(connectionId);
    const secret = await channelSecretInput(current.provider, knownSecrets);
    return success(
      admin.configureChannel({
        connectionId,
        expectedRevision: integer(options, "--expected-revision")!,
        clientSecret: secret,
        streamingCardTemplateId: current.streamingCardTemplateId,
        codingCardTemplateId: current.codingCardTemplateId,
        streamingCardContentKey: current.streamingCardContentKey,
        reactionEmoji: current.reactionEmoji,
      }),
      json,
    );
  }
  if (action === "default-agent") {
    const options = parseOptions(
      args.slice(1),
      ["--connection", "--agent", "--expected-revision"],
      ["--clear"],
    );
    const clear = options.flags.has("--clear");
    const agentId = options.values.get("--agent") ?? null;
    if (clear === (agentId !== null)) {
      throw new Error("channel default-agent needs exactly one of --agent or --clear");
    }
    return success(
      admin.setChannelDefaultAgent({
        connectionId: required(options, "--connection"),
        expectedRevision: integer(options, "--expected-revision")!,
        defaultAgentId: clear ? null : agentId,
      }),
      json,
    );
  }
  if (action === "smoke") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--conversation",
      "--user",
    ]);
    return success(
      await admin.smokeTestChannel({
        connectionId: required(options, "--connection"),
        conversationId: options.values.get("--conversation") ?? null,
        userId: options.values.get("--user") ?? null,
      }),
      json,
    );
  }
  throw new Error("unknown channel command");
}

const REMOVED_REPOSITORY_OPTION_MESSAGE = "该参数已移除：仓库由 Agent 在工作目录里自行管理";

/** R12: conversation-level repository configuration no longer exists. */
function rejectRemovedRepositoryOptions(options: ParsedOptions): void {
  if (
    options.values.has("--coding-workspace") ||
    options.values.has("--repositories") ||
    options.flags.has("--clear-coding-workspace")
  ) {
    throw new Error(REMOVED_REPOSITORY_OPTION_MESSAGE);
  }
}

function robotSecurityOption(options: ParsedOptions, fallback?: RobotSecurityMode): RobotSecurityMode {
  const value = options.values.get("--security") ?? fallback;
  if (value !== "sign" && value !== "keyword") throw new Error("--security must be sign or keyword");
  return value;
}

function robotAliasesOption(options: ParsedOptions): string[] | undefined {
  const raw = options.values.get("--aliases");
  return raw === undefined ? undefined : raw.split(",").map((value) => value.trim()).filter(Boolean);
}

/**
 * Robot webhook credentials come from VOXLOOM_ROBOT_WEBHOOK / VOXLOOM_ROBOT_SECRET
 * or masked TTY input, never from argv, and are scrubbed from the environment.
 */
async function robotCredentialInput(mode: RobotSecurityMode, knownSecrets: string[]): Promise<{ accessToken: string; secret?: string }> {
  const injectedWebhook = process.env.VOXLOOM_ROBOT_WEBHOOK?.trim() || null;
  const injectedSecret = process.env.VOXLOOM_ROBOT_SECRET?.trim() || null;
  delete process.env.VOXLOOM_ROBOT_WEBHOOK;
  delete process.env.VOXLOOM_ROBOT_SECRET;
  const accessToken = injectedWebhook ?? (await readMaskedSecret("DingTalk robot webhook URL or access_token: "));
  if (accessToken === null || accessToken.trim() === "") {
    throw new Error("Robot webhook is required through VOXLOOM_ROBOT_WEBHOOK or masked TTY input");
  }
  knownSecrets.push(accessToken.trim());
  try { knownSecrets.push(parseRobotAccessToken(accessToken)); } catch { /* validated by RobotAdmin */ }
  if (mode !== "sign") return { accessToken: accessToken.trim() };
  const secret = injectedSecret ?? (await readMaskedSecret("DingTalk robot signing secret (SEC...): "));
  if (secret === null || secret.trim() === "") {
    throw new Error("Robot signing secret is required through VOXLOOM_ROBOT_SECRET or masked TTY input");
  }
  knownSecrets.push(secret.trim());
  return { accessToken: accessToken.trim(), secret: secret.trim() };
}

function robotConfirmOption(options: ParsedOptions): "intent" | "always" | undefined {
  const value = options.values.get("--confirm");
  if (value === undefined) return undefined;
  if (value !== "intent" && value !== "always") throw new Error("--confirm must be intent or always");
  return value;
}

async function robotCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
  knownSecrets: string[],
): Promise<CliResult> {
  const robots = admin.robots();
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(robots.list(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--robot"]);
    const robotId = required(options, "--robot");
    return success({ robot: robots.get(robotId), bindings: robots.bindings({ robotId }) }, json);
  }
  if (action === "add") {
    const options = parseOptions(args.slice(1), ["--name", "--security", "--keyword", "--aliases", "--rate"]);
    const securityMode = robotSecurityOption(options);
    const keyword = options.values.get("--keyword");
    const credential = await robotCredentialInput(securityMode, knownSecrets);
    const aliases = robotAliasesOption(options);
    const rate = integer(options, "--rate", false);
    return success(robots.add({
      displayName: required(options, "--name"),
      securityMode,
      ...credential,
      ...(keyword === undefined ? {} : { keyword }),
      ...(aliases === undefined ? {} : { aliases }),
      ...(rate === null ? {} : { ratePerMinute: rate }),
    }), json);
  }
  if (action === "rotate") {
    const options = parseOptions(args.slice(1), ["--robot", "--expected-revision", "--security", "--keyword"]);
    const robotId = required(options, "--robot");
    const current = robots.get(robotId);
    const securityMode = robotSecurityOption(options, current.securityMode);
    const keyword = options.values.get("--keyword");
    const credential = await robotCredentialInput(securityMode, knownSecrets);
    return success(robots.rotate(robotId, integer(options, "--expected-revision")!, {
      securityMode,
      ...credential,
      ...(keyword === undefined ? {} : { keyword }),
    }), json);
  }
  if (action === "configure" || action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), action === "configure"
      ? ["--robot", "--expected-revision", "--name", "--aliases", "--rate"]
      : ["--robot", "--expected-revision"]);
    const name = options.values.get("--name");
    const aliases = robotAliasesOption(options);
    const rate = integer(options, "--rate", false);
    return success(robots.update(required(options, "--robot"), integer(options, "--expected-revision")!, {
      ...(action === "configure" ? {} : { enabled: action === "enable" }),
      ...(name === undefined ? {} : { displayName: name }),
      ...(aliases === undefined ? {} : { aliases }),
      ...(rate === null ? {} : { ratePerMinute: rate }),
    }), json);
  }
  if (action === "remove") {
    const options = parseOptions(args.slice(1), ["--robot", "--expected-revision"], ["--yes"]);
    if (!options.flags.has("--yes")) {
      return { code: 1, stdout: "", stderr: "robot remove requires --yes because it deletes the webhook credential and every Agent binding" };
    }
    return success(robots.remove(required(options, "--robot"), integer(options, "--expected-revision")!), json);
  }
  if (action === "test") {
    const options = parseOptions(args.slice(1), ["--robot"], ["--yes"]);
    if (!options.flags.has("--yes")) {
      return { code: 1, stdout: "", stderr: "robot test requires --yes because it posts a message to the DingTalk group" };
    }
    return success(await robots.test(required(options, "--robot")), json);
  }
  if (action === "bind") {
    const options = parseOptions(args.slice(1), ["--agent", "--robot", "--confirm", "--hourly", "--daily"]);
    const confirmMode = robotConfirmOption(options);
    const hourly = integer(options, "--hourly", false);
    const daily = integer(options, "--daily", false);
    const bound = robots.bind({
      agentId: required(options, "--agent"),
      robotId: required(options, "--robot"),
      ...(confirmMode === undefined ? {} : { confirmMode }),
      ...(hourly === null ? {} : { requesterHourlyQuota: hourly }),
      ...(daily === null ? {} : { dailyCap: daily }),
    });
    return success(bound, json, json ? "" : `${bound.impact.message}\n`);
  }
  if (action === "bindings") {
    const options = parseOptions(args.slice(1), ["--agent", "--robot"]);
    const agentId = options.values.get("--agent");
    const robotId = options.values.get("--robot");
    return success(robots.bindings({
      ...(agentId === undefined ? {} : { agentId }),
      ...(robotId === undefined ? {} : { robotId }),
    }), json);
  }
  if (action === "policy") {
    const options = parseOptions(args.slice(1), ["--binding", "--expected-revision", "--confirm", "--hourly", "--daily"], ["--enable", "--disable"]);
    if (options.flags.has("--enable") && options.flags.has("--disable")) throw new Error("choose at most one of --enable or --disable");
    const confirmMode = robotConfirmOption(options);
    const hourly = integer(options, "--hourly", false);
    const daily = integer(options, "--daily", false);
    return success(robots.updateBinding(required(options, "--binding"), integer(options, "--expected-revision")!, {
      ...(options.flags.has("--enable") ? { enabled: true } : options.flags.has("--disable") ? { enabled: false } : {}),
      ...(confirmMode === undefined ? {} : { confirmMode }),
      ...(hourly === null ? {} : { requesterHourlyQuota: hourly }),
      ...(daily === null ? {} : { dailyCap: daily }),
    }), json);
  }
  if (action === "unbind") {
    const options = parseOptions(args.slice(1), ["--binding", "--expected-revision"]);
    return success(robots.unbind(required(options, "--binding"), integer(options, "--expected-revision")!), json);
  }
  throw new Error("unknown robot command");
}

async function announcementCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "targets") {
    const options = parseOptions(args.slice(1), ["--agent"]);
    return success(
      admin.listAnnouncementTargets(required(options, "--agent")),
      json,
    );
  }
  if (action === "draft") {
    const options = parseOptions(args.slice(1), [
      "--agent",
      "--installations",
      "--targets",
      "--prompt",
      "--command-id",
    ]);
    const list = (name: string) => (options.values.get(name) ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const installationIds = list("--installations");
    const targets = list("--targets");
    if (installationIds.length === 0 && targets.length === 0) {
      throw new Error("announcement draft needs --installations or --targets");
    }
    return success(await admin.createAnnouncementDraft({
      commandId: options.values.get("--command-id") ?? crypto.randomUUID(),
      agentId: required(options, "--agent"),
      ...(installationIds.length === 0 ? {} : { installationIds }),
      ...(targets.length === 0 ? {} : { targets }),
      prompt: required(options, "--prompt"),
    }), json);
  }
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--agent"]);
    const agentId = options.values.get("--agent") ?? null;
    const announcements = admin.listAnnouncements();
    return success(
      agentId === null
        ? announcements
        : announcements.filter((item) => item.agentId === agentId),
      json,
    );
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--announcement"]);
    return success(
      admin.announcement(required(options, "--announcement")),
      json,
    );
  }
  if (action === "edit") {
    const options = parseOptions(args.slice(1), [
      "--announcement",
      "--expected-revision",
      "--body",
      "--command-id",
    ]);
    return success(admin.editAnnouncement({
      commandId: options.values.get("--command-id") ?? crypto.randomUUID(),
      announcementId: required(options, "--announcement"),
      expectedRevision: integer(options, "--expected-revision")!,
      body: required(options, "--body"),
    }), json);
  }
  if (action === "confirm") {
    const options = parseOptions(args.slice(1), [
      "--announcement",
      "--expected-revision",
      "--command-id",
    ], ["--yes"]);
    if (!options.flags.has("--yes")) {
      return {
        code: 1,
        stdout: "",
        stderr: "announcement confirm requires --yes because it sends an external message",
      };
    }
    return success(admin.confirmAnnouncement({
      commandId: options.values.get("--command-id") ?? crypto.randomUUID(),
      announcementId: required(options, "--announcement"),
      expectedRevision: integer(options, "--expected-revision")!,
    }), json);
  }
  if (action === "retry-target") {
    const options = parseOptions(args.slice(1), [
      "--announcement",
      "--target",
      "--command-id",
    ], ["--yes"]);
    if (!options.flags.has("--yes")) {
      return {
        code: 1,
        stdout: "",
        stderr: "announcement retry-target requires --yes because it resends an external message",
      };
    }
    return success(admin.retryAnnouncementTarget({
      commandId: options.values.get("--command-id") ?? crypto.randomUUID(),
      announcementId: required(options, "--announcement"),
      targetId: required(options, "--target"),
    }), json);
  }
  throw new Error("unknown announcement command");
}

async function nodeCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listExecutionNodes(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--node"]);
    return success(admin.executionNode(required(options, "--node")), json);
  }
  if (action === "configure") {
    const options = parseOptions(args.slice(1), [
      "--node",
      "--name",
      "--labels",
      "--max-concurrent-runs",
      "--expected-revision",
    ]);
    const nodeId = required(options, "--node");
    const current = admin.executionNode(nodeId);
    return success(
      admin.updateExecutionNode(
        nodeId,
        integer(options, "--expected-revision")!,
        {
          displayName: options.values.get("--name") ?? current.displayName,
          labels: labels(options) ?? current.labels,
          maxConcurrentRuns:
            integer(options, "--max-concurrent-runs", false) ??
            current.maxConcurrentRuns,
        },
      ),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--node",
      "--expected-revision",
    ]);
    return success(
      admin.setExecutionNodeEnabled(
        required(options, "--node"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown node command");
}

async function workspacePoolCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const options = parseOptions(args.slice(1), [
      "--node",
      "--name",
      "--path",
      "--labels",
      "--max-concurrent-leases",
    ]);
    const local = admin.listExecutionNodes().find((node) => node.local);
    const nodeId = options.values.get("--node") ?? local?.nodeId;
    if (nodeId === undefined) throw new Error("local execution node is not initialized");
    return success(
      admin.createWorkspacePool({
        nodeId,
        displayName: required(options, "--name"),
        rootPath: required(options, "--path"),
        labels: labels(options) ?? [],
        maxConcurrentLeases:
          integer(options, "--max-concurrent-leases", false) ?? 1,
      }),
      json,
    );
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listWorkspacePools(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--workspace-pool"]);
    return success(
      admin.workspacePool(required(options, "--workspace-pool")),
      json,
    );
  }
  if (action === "configure") {
    const options = parseOptions(args.slice(1), [
      "--workspace-pool",
      "--name",
      "--labels",
      "--max-concurrent-leases",
      "--expected-revision",
    ]);
    const workspacePoolId = required(options, "--workspace-pool");
    const current = admin.workspacePool(workspacePoolId);
    return success(
      admin.updateWorkspacePool(
        workspacePoolId,
        integer(options, "--expected-revision")!,
        {
          displayName: options.values.get("--name") ?? current.displayName,
          labels: labels(options) ?? current.labels,
          maxConcurrentLeases:
            integer(options, "--max-concurrent-leases", false) ??
            current.maxConcurrentLeases,
        },
      ),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--workspace-pool",
      "--expected-revision",
    ]);
    return success(
      admin.setWorkspacePoolEnabled(
        required(options, "--workspace-pool"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown workspace pool command");
}

/** Enabling the routine write switch needs --ack workspaceWrite; returns the exit-3 preview, or null to proceed. */
function routineWorkspaceWriteGate(
  requested: boolean | undefined,
  currentlyOn: boolean,
  acks: readonly string[],
  json: boolean,
): CliResult | null {
  const unknown = acks.filter((key) => key !== WORKSPACE_WRITE_ACK);
  if (unknown.length > 0) {
    throw new Error(`--ack ${unknown.join(", ")} does not match a confirm-tier change in this request; acknowledge each key explicitly (no blanket ack)`);
  }
  if (acks.length > 0 && requested !== true) {
    throw new Error(`--ack ${WORKSPACE_WRITE_ACK} only applies together with --workspace-write true`);
  }
  if (requested !== true || currentlyOn || acks.includes(WORKSPACE_WRITE_ACK)) return null;
  return singleConfirmation(
    WORKSPACE_WRITE_ACK,
    "定时任务将获得 Agent 工作目录写权限：每次运行都可在该 Agent 配置为读写的工作目录内修改文件、运行命令（仍受沙箱/无沙箱写入设置约束）。",
    "same command",
    json,
  );
}

async function routineCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const { rest: addArgs, acks } = extractAcks(args.slice(1));
    const options = parseOptions(addArgs, [
      "--name",
      "--agent",
      "--message",
      "--every-seconds",
      "--workspace-pool",
      "--first-run-at",
      "--workspace-write",
    ]);
    const workspaceWrite = parseBooleanOption(options.values.get("--workspace-write"), "--workspace-write");
    const blocked = routineWorkspaceWriteGate(workspaceWrite, false, acks, json);
    if (blocked !== null) return blocked;
    return success(
      admin.createRoutine({
        ...(workspaceWrite === undefined ? {} : { workspaceWrite }),
        displayName: required(options, "--name"),
        agentId: required(options, "--agent"),
        message: required(options, "--message"),
        everySeconds: integer(options, "--every-seconds")!,
        workspacePoolId: options.values.get("--workspace-pool") ?? null,
        firstRunAt:
          integer(options, "--first-run-at", false) ?? Date.now(),
      }),
      json,
    );
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listRoutines(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--routine"]);
    return success(admin.routine(required(options, "--routine")), json);
  }
  if (action === "update") {
    const { rest: updateArgs, acks } = extractAcks(args.slice(1));
    const options = parseOptions(
      updateArgs,
      [
        "--workspace-write",
        "--routine",
        "--name",
        "--agent",
        "--message",
        "--every-seconds",
        "--workspace-pool",
        "--next-run-at",
        "--expected-revision",
      ],
      ["--auto-workspace"],
    );
    if (
      options.flags.has("--auto-workspace") &&
      options.values.has("--workspace-pool")
    ) {
      throw new Error("--workspace-pool conflicts with --auto-workspace");
    }
    const routineId = required(options, "--routine");
    const current = admin.routine(routineId);
    const workspaceWrite = parseBooleanOption(options.values.get("--workspace-write"), "--workspace-write");
    const blocked = routineWorkspaceWriteGate(workspaceWrite, current.workspaceWrite === true, acks, json);
    if (blocked !== null) return blocked;
    return success(
      admin.updateRoutine(
        routineId,
        integer(options, "--expected-revision")!,
        {
          ...(workspaceWrite === undefined ? {} : { workspaceWrite }),
          displayName: options.values.get("--name") ?? current.displayName,
          agentId: options.values.get("--agent") ?? current.agentId,
          message: options.values.get("--message") ?? current.message,
          everySeconds:
            integer(options, "--every-seconds", false) ?? current.everySeconds,
          workspacePoolId: options.flags.has("--auto-workspace")
            ? null
            : options.values.get("--workspace-pool") ?? current.workspacePoolId,
          nextRunAt:
            integer(options, "--next-run-at", false) ?? current.nextRunAt,
        },
      ),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--routine",
      "--expected-revision",
    ]);
    return success(
      admin.setRoutineEnabled(
        required(options, "--routine"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  if (action === "run-now") {
    const options = parseOptions(args.slice(1), ["--routine"]);
    return success(admin.runRoutineNow(required(options, "--routine")), json);
  }
  throw new Error("unknown routine command");
}

const AUTOMATION_JOB_STATES = new Set<AutomationJobStatus>([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

async function automationJobCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--routine", "--state"]);
    const rawState = options.values.get("--state");
    if (
      rawState !== undefined &&
      !AUTOMATION_JOB_STATES.has(rawState as AutomationJobStatus)
    ) {
      throw new Error("--state is not a valid automation job state");
    }
    return success(
      admin.listAutomationJobs({
        routineId: options.values.get("--routine") ?? null,
        status: (rawState as AutomationJobStatus | undefined) ?? null,
      }),
      json,
    );
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--job"]);
    return success(admin.automationJob(required(options, "--job")), json);
  }
  if (action === "plan") {
    const options = parseOptions(args.slice(1), ["--job", "--node"]);
    const local = admin.listExecutionNodes().find((node) => node.local);
    const nodeId = options.values.get("--node") ?? local?.nodeId;
    if (nodeId === undefined) throw new Error("local execution node is not initialized");
    return success(
      admin.planAutomationJob(required(options, "--job"), nodeId),
      json,
    );
  }
  if (action === "cancel" || action === "retry") {
    const options = parseOptions(args.slice(1), [
      "--job",
      "--expected-revision",
    ]);
    const jobId = required(options, "--job");
    const expectedRevision = integer(options, "--expected-revision")!;
    return success(
      action === "cancel"
        ? admin.cancelAutomationJob(jobId, expectedRevision)
        : admin.retryAutomationJob(jobId, expectedRevision),
      json,
    );
  }
  throw new Error("unknown automation job command");
}

async function leaseCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--job"]);
    return success(
      admin.listResourceLeases(options.values.get("--job") ?? null),
      json,
    );
  }
  throw new Error("unknown lease command");
}

async function skillRootCommand(
  runtime: RuntimeHost,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(await runtime.config("runtime.config.skill_roots"), json);
  }
  if (action === "add") {
    const options = parseOptions(args.slice(1), ["--path"]);
    return success(
      await runtime.config("runtime.config.add_skill_root", {
        path: required(options, "--path"),
      }),
      json,
    );
  }
  if (action === "sync") {
    const options = parseOptions(
      args.slice(1),
      ["--source", "--paths"],
      ["--clear"],
    );
    if (
      options.flags.has("--clear") === options.values.has("--paths")
    ) {
      throw new Error("skill-root sync needs exactly one of --paths or --clear");
    }
    const paths = options.flags.has("--clear")
      ? []
      : required(options, "--paths")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
    return success(
      await runtime.config("runtime.config.sync_skill_roots", {
        source: required(options, "--source"),
        paths,
      }),
      json,
    );
  }
  if (action === "refresh") {
    parseOptions(args.slice(1), []);
    return success(await runtime.config("runtime.config.refresh_skills"), json);
  }
  throw new Error("unknown skill root command");
}

async function integrationsCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  const withChain = (value: ReturnType<AdminService["integrations"]>) => ({
    ...value,
    // Order web_search tries (keyless → Exa → Brave); the first is the reported mode.
    webSearchChain: [
      "keyless",
      ...(value.exaApiKeyConfigured ? ["exa"] : []),
      ...(value.braveApiKeyConfigured ? ["brave"] : []),
    ],
  });
  if (action === "show") {
    parseOptions(args.slice(1), []);
    return success(withChain(admin.integrations()), json);
  }
  if (action === "set") {
    // Secrets come only from stdin, never argv; an empty line clears the key.
    const options = parseOptions(args.slice(1), ["--qca-endpoint"], ["--brave-api-key-stdin", "--exa-api-key-stdin", "--qca-token-stdin"]);
    const secretFlags = ["--brave-api-key-stdin", "--exa-api-key-stdin", "--qca-token-stdin"].filter((flag) => options.flags.has(flag));
    if (secretFlags.length > 1) throw new Error("set one secret per invocation (stdin carries a single value)");
    const patch: { qcaEndpoint?: string; qcaToken?: string; exaApiKey?: string; braveApiKey?: string } = {};
    const endpoint = options.values.get("--qca-endpoint");
    if (endpoint !== undefined) patch.qcaEndpoint = endpoint;
    if (secretFlags.length === 1) {
      const value = (await new Response(Bun.stdin.stream()).text()).trim();
      const key = secretFlags[0] === "--brave-api-key-stdin" ? "braveApiKey" : secretFlags[0] === "--exa-api-key-stdin" ? "exaApiKey" : "qcaToken";
      patch[key] = value;
    }
    if (Object.keys(patch).length === 0) throw new Error("integrations set requires --brave-api-key-stdin, --exa-api-key-stdin, --qca-token-stdin or --qca-endpoint");
    return success(withChain(admin.updateIntegrations(patch)), json);
  }
  throw new Error("unknown integrations command");
}

async function configCommand(
  paths: VoxLoomPaths,
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "show") {
    parseOptions(args.slice(1), []);
    return success({ ...admin.settings(), workspaceSandbox: workspaceSandboxState() }, json);
  }
  if (action === "set") {
    const { rest: setArgs, acks } = extractAcks(args.slice(1));
    const options = parseOptions(setArgs, [
      "--workspace-write-without-sandbox",
      "--knowloom-mcp-url",
      "--max-concurrent-inbox",
      "--agent-call-max-children",
      "--agent-call-max-depth",
      "--web-access",
      "--dingtalk-auto-provision",
      "--max-auto-accounts-per-corp",
      "--git-hosts",
      "--repo-cache-max-bytes",
      "--repo-cache-max-age-days",
    ]);
    const knowloomMcpUrl = options.values.get("--knowloom-mcp-url");
    const maxConcurrentInboxText = options.values.get("--max-concurrent-inbox");
    const patch: {
      knowloomMcpUrl?: string;
      maxConcurrentInbox?: number;
      webAccessEnabled?: boolean;
      workspaceWriteWithoutSandbox?: boolean;
      agentCallLimits?: { maxChildrenPerTask?: number; maxDepth?: number };
      dingtalkAutoProvision?: { enabled?: boolean; maxAccountsPerCorp?: number | null };
      gitHosts?: string[];
      repoCache?: { maxBytes?: number; maxAgeDays?: number };
    } = {};
    const limitOption = (flag: string, label: string): number | undefined => {
      const text = options.values.get(flag);
      if (text === undefined) return undefined;
      const value = Number(text);
      if (!Number.isSafeInteger(value)) throw new Error(`${label} must be an integer`);
      return value;
    };
    const maxChildren = limitOption("--agent-call-max-children", "agent call max children");
    const maxDepth = limitOption("--agent-call-max-depth", "agent call max depth");
    if (maxChildren !== undefined || maxDepth !== undefined) {
      patch.agentCallLimits = {
        ...(maxChildren === undefined ? {} : { maxChildrenPerTask: maxChildren }),
        ...(maxDepth === undefined ? {} : { maxDepth }),
      };
    }
    if (knowloomMcpUrl !== undefined) patch.knowloomMcpUrl = knowloomMcpUrl;
    const autoProvision = options.values.get("--dingtalk-auto-provision");
    const autoCap = options.values.get("--max-auto-accounts-per-corp");
    if (autoProvision !== undefined || autoCap !== undefined) {
      if (autoProvision !== undefined && autoProvision !== "on" && autoProvision !== "off") throw new Error("--dingtalk-auto-provision must be on or off");
      let cap: number | null | undefined;
      if (autoCap !== undefined) {
        if (autoCap === "none") cap = null;
        else {
          cap = Number(autoCap);
          if (!/^[0-9]+$/u.test(autoCap) || !Number.isSafeInteger(cap) || cap < 1) throw new Error("--max-auto-accounts-per-corp must be a positive integer or none");
        }
      }
      patch.dingtalkAutoProvision = {
        ...(autoProvision === undefined ? {} : { enabled: autoProvision === "on" }),
        ...(cap === undefined ? {} : { maxAccountsPerCorp: cap }),
      };
    }
    const gitHosts = options.values.get("--git-hosts");
    if (gitHosts !== undefined) {
      patch.gitHosts = gitHosts.trim() === "default" ? [...DEFAULT_GIT_HOSTS] : gitHosts.split(",").map((host) => host.trim()).filter((host) => host !== "");
    }
    const repoCacheBytes = limitOption("--repo-cache-max-bytes", "repo cache max bytes");
    const repoCacheDays = limitOption("--repo-cache-max-age-days", "repo cache max age days");
    if (repoCacheBytes !== undefined || repoCacheDays !== undefined) {
      patch.repoCache = {
        ...(repoCacheBytes === undefined ? {} : { maxBytes: repoCacheBytes }),
        ...(repoCacheDays === undefined ? {} : { maxAgeDays: repoCacheDays }),
      };
    }
    const webAccess = options.values.get("--web-access");
    if (webAccess !== undefined) {
      if (webAccess !== "true" && webAccess !== "false") throw new Error("--web-access must be true or false");
      patch.webAccessEnabled = webAccess === "true";
    }
    if (maxConcurrentInboxText !== undefined) {
      const maxConcurrentInbox = Number(maxConcurrentInboxText);
      if (!Number.isSafeInteger(maxConcurrentInbox)) {
        throw new Error("max concurrent inbox must be an integer");
      }
      patch.maxConcurrentInbox = maxConcurrentInbox;
    }
    const withoutSandbox = parseBooleanOption(options.values.get("--workspace-write-without-sandbox"), "--workspace-write-without-sandbox");
    if (withoutSandbox !== undefined) patch.workspaceWriteWithoutSandbox = withoutSandbox;
    const unknownAcks = acks.filter((key) => key !== WORKSPACE_WITHOUT_SANDBOX_ACK);
    if (unknownAcks.length > 0) {
      throw new Error(`--ack ${unknownAcks.join(", ")} does not match a confirm-tier change in this request; acknowledge each key explicitly (no blanket ack)`);
    }
    if (withoutSandbox === true && !acks.includes(WORKSPACE_WITHOUT_SANDBOX_ACK)) {
      const decision = workspaceWriteDecision(paths);
      return singleConfirmation(
        WORKSPACE_WITHOUT_SANDBOX_ACK,
        `${decision.reason}。允许后，Agent 命令将以当前系统账号权限运行，可访问该账号能访问的一切。`,
        "same command",
        json,
      );
    }
    if (Object.keys(patch).length === 0) {
      throw new Error("config set requires --knowloom-mcp-url, --max-concurrent-inbox, --web-access, --workspace-write-without-sandbox, --agent-call-max-children, --agent-call-max-depth, --dingtalk-auto-provision, --max-auto-accounts-per-corp, --git-hosts, --repo-cache-max-bytes or --repo-cache-max-age-days");
    }
    return success(admin.updateSettings(patch), json);
  }
  throw new Error("unknown config command");
}

function provisionResult(paths:VoxLoomPaths,payload:VoxLoomProvisions,json:boolean):CliResult{
 const modelSync=readPlatformModelSyncStatus(paths.root),result=success({...presentProvisions(payload),modelSync},json);
 return {...result,code:modelSync.state==="pending"||modelSync.state==="failed"?1:0};
}

async function provisionsCommand(
  paths: VoxLoomPaths,
  args: readonly string[],
  json: boolean,
  knownSecrets: string[],
): Promise<CliResult> {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") {
    throw new Error("provisions are managed on the platform root, not inside account workers");
  }
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    await syncPlatformModels({root:paths.root,references:readPlatformModelReferences(paths.root)});
    return provisionResult(paths,readProvisionsRoot(paths.root),json);
  }
  if (action === "add-provider") {
    const options = parseOptions(args.slice(1), [
      "--provider",
      "--label",
      "--base-url",
      "--api-key",
      "--format",
      "--models",
    ], ["--no-share"], ["--api-key"]);
    const format = options.values.get("--format") ?? "openai";
    if (format !== "openai" && format !== "openai-responses" && format !== "anthropic") {
      throw new Error("--format must be openai, openai-responses, or anthropic");
    }
    const models = (options.values.get("--models") ?? "")
      .split(",")
      .map((model) => model.trim())
      .filter((model) => model !== "");
    const providerId = required(options, "--provider");
    let sharedModels: string[] = [];
    let dropped: string[] = [];
    const payload = await mutateProvisions(paths, (current) => {
      const existing = current.providers.find(
        (provider) => provider.providerId === providerId,
      );
      sharedModels = options.flags.has("--no-share")
        ? []
        : existing === undefined
          ? models
          : existing.sharedModels.filter((model) => models.includes(model));
      dropped =
        existing?.sharedModels.filter((model) => !models.includes(model)) ?? [];
      return withProviderProvision(current, {
        providerId,
        label: required(options, "--label"),
        baseUrl: required(options, "--base-url"),
        apiKey: options.values.get("--api-key")?.trim() || existing?.apiKey || "",
        apiFormat: format,
        models,
        sharedModels,
      });
    });
    let note = "";
    if (!json && sharedModels.length === 0 && models.length > 0) {
      note += `note: provider ${providerId} is registered without shared models; account tenants see it only after: voxloom provisions share --provider ${providerId} --models ${models.join(",")}\n`;
    }
    if (!json && dropped.length > 0) {
      note += `note: provider ${providerId} share no longer covers ${dropped.join(", ")}; re-authorize with: voxloom provisions share --provider ${providerId} --models ${dropped.join(",")}\n`;
    }
    return {...provisionResult(paths,payload,json),stderr:note};
  }
  if (action === "remove-provider") {
    const options = parseOptions(args.slice(1), ["--provider"]);
    const payload = await mutateProvisions(paths, (current) => withoutProviderProvision(
      current,
      required(options, "--provider"),
    ));
    return provisionResult(paths,payload,json);
  }
  if (action === "share") {
    const options = parseOptions(args.slice(1), ["--provider", "--models"]);
    const providerId = required(options, "--provider");
    const sharedModels = (options.values.get("--models") ?? "")
      .split(",")
      .map((model) => model.trim())
      .filter((model) => model !== "");
    const payload = await mutateProvisions(paths, (current) => {
      const existing = current.providers.find((provider) => provider.providerId === providerId);
      if (existing === undefined) throw new Error(`provider provision ${providerId} not found`);
      return withProviderProvision(current, { ...existing, sharedModels });
    });
    const note =
      json || sharedModels.length > 0
        ? ""
        : `note: share withdrawn for provider ${providerId}; account tenants lose its models on their next sync\n`;
    return {...provisionResult(paths,payload,json),stderr:note};
  }
  if (action === "set-default-model") {
    const options = parseOptions(args.slice(1), ["--provider", "--model"]);
    const providerId = required(options, "--provider");
    const model = required(options, "--model");
    const payload = await mutateProvisions(paths, (current) => withDefaultModel(current, { providerId, model }));
    return provisionResult(paths,payload,json);
  }
  if (action === "clear-default-model") {
    parseOptions(args.slice(1), []);
    const payload = await mutateProvisions(paths, (current) => withDefaultModel(current, null));
    return provisionResult(paths,payload,json);
  }
  if (action === "add-channel") {
    const options = parseOptions(args.slice(1), [
      "--key",
      "--name",
      "--client-id",
      "--robot-code",
    ]);
    const secret = await channelSecretInput("dingtalk", knownSecrets);
    const payload = await mutateProvisions(paths, (current) => withChannelProvision(current, {
      key: required(options, "--key"),
      displayName: required(options, "--name"),
      clientId: required(options, "--client-id"),
      robotCode: required(options, "--robot-code"),
      clientSecret: secret,
    }));
    return provisionResult(paths,payload,json);
  }
  if (action === "remove-channel") {
    const options = parseOptions(args.slice(1), ["--key"]);
    const payload = await mutateProvisions(paths, (current) => withoutChannelProvision(
      current,
      required(options, "--key"),
    ));
    return provisionResult(paths,payload,json);
  }
  throw new Error("unknown provisions command");
}

async function mutateProvisions(
  paths: VoxLoomPaths,
  mutate: (current: VoxLoomProvisions) => VoxLoomProvisions,
): Promise<VoxLoomProvisions> {
  const result = await mutateProvisionsRoot(paths.root, (current) => ({
    status: 200 as const,
    payload: mutate(current),
  }));
  if (!("payload" in result)) {
    const failure=result.failure as {code?:string;references?:Array<{kind:string;id:string;modelId:string}>};
    throw new Error(failure.code ? failure.code+": "+(failure.references??[]).map(r=>`${r.kind}:${r.id} (${r.modelId})`).join("; ") : "provisions mutation failed");
  }
  return result.payload;
}

async function providerCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(await admin.modelConfig(), json);
  }
  if (action === "upsert") {
    const options = parseOptions(args.slice(1), [
      "--provider",
      "--label",
      "--base-url",
      "--api-key",
      "--format",
    ], [], ["--api-key"]);
    const format = options.values.get("--format") ?? "openai";
    if (format !== "openai" && format !== "openai-responses" && format !== "anthropic") {
      throw new Error("--format must be openai, openai-responses, or anthropic");
    }
    return success(
      await admin.upsertModelProvider({
        providerId: required(options, "--provider"),
        label: required(options, "--label"),
        baseUrl: required(options, "--base-url"),
        apiKey: options.values.get("--api-key")?.trim() ?? "",
        apiFormat: format,
      }),
      json,
    );
  }
  if (action === "delete") {
    const options = parseOptions(args.slice(1), ["--provider"]);
    return success(
      await admin.deleteModelProvider(required(options, "--provider")),
      json,
    );
  }
  if (action === "discover") {
    const options = parseOptions(args.slice(1), ["--provider"]);
    return success(
      await admin.discoverProviderModels(required(options, "--provider")),
      json,
    );
  }
  if (action === "import") {
    const options = parseOptions(args.slice(1), ["--provider"], ["--refresh"]);
    return success(
      await admin.importProviderModels(
        required(options, "--provider"),
        options.flags.has("--refresh"),
      ),
      json,
    );
  }
  throw new Error("unknown provider command");
}

async function modelCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(await admin.modelConfig(), json);
  }
  if (action === "upsert") {
    const options = parseOptions(args.slice(1), [
      "--model",
      "--provider",
      "--upstream-model",
      "--label",
      "--format",
    ]);
    const apiFormat = parseApiFormat(options.values.get("--format") ?? "");
    return success(
      await admin.upsertModel({
        modelId: required(options, "--model"),
        providerId: required(options, "--provider"),
        upstreamModel: required(options, "--upstream-model"),
        label: required(options, "--label"),
        ...(apiFormat ? { apiFormat } : {}),
      }),
      json,
    );
  }
  if (action === "delete" || action === "test") {
    const options = parseOptions(args.slice(1), ["--model"]);
    const modelId = required(options, "--model");
    return success(
      action === "delete"
        ? await admin.deleteModel(modelId)
        : await admin.testModel(modelId),
      json,
    );
  }
  throw new Error("unknown model command");
}

function bindingOptions(
  options: ParsedOptions,
  defaultToLatest: boolean,
): InstallationBindingOptions {
  const rawPolicy = options.values.get("--revision-policy");
  const rawRevision = options.values.get("--agent-revision");
  if (rawPolicy === undefined && !defaultToLatest) {
    if (rawRevision !== undefined) {
      throw new Error("--agent-revision requires --revision-policy pinned");
    }
    return {};
  }
  const policy = rawPolicy ?? "latest";
  if (policy !== "latest" && policy !== "pinned") {
    throw new Error("--revision-policy must be latest or pinned");
  }
  if (policy === "latest") {
    if (rawRevision !== undefined) {
      throw new Error("latest revision policy cannot use --agent-revision");
    }
    return { agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null };
  }
  return {
    agentRevisionPolicy: "pinned",
    pinnedAgentRevision: integer(options, "--agent-revision")!,
  };
}

async function conversationCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "discovered") {
    parseOptions(args.slice(1), []);
    return success(admin.listDiscoveredConversations(), json);
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listInstallations(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    return success(
      admin.installation(required(options, "--installation")),
      json,
    );
  }
  if (action === "bind") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--conversation",
      "--agent",
      "--revision-policy",
      "--agent-revision",
      "--coding-workspace",
      "--dream-time",
      "--repositories",
      "--expected-revision",
    ]);
    rejectRemovedRepositoryOptions(options);
    const binding = bindingOptions(options, true);
    return success(
      admin.bindInstallation({
        connectionId: required(options, "--connection"),
        conversationId: required(options, "--conversation"),
        agentId: required(options, "--agent"),
        agentRevisionPolicy:
          binding.agentRevisionPolicy ?? "follow_latest",
        pinnedAgentRevision: binding.pinnedAgentRevision ?? null,
        dreamTimeOverride: dreamTimeOverrideOption(options) ?? null,
        expectedRevision: integer(options, "--expected-revision", false),
      }),
      json,
    );
  }
  if (action === "unbind") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--expected-revision",
    ]);
    return success(
      admin.setInstallationState(
        required(options, "--installation"),
        "unbind",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  if (action === "memory-steward") {
    // Plan M3 "管理人配置": every write is audited in the registry.
    const stewardAction = args[1] ?? "";
    const options = parseOptions(args.slice(2), ["--installation", "--actor"]);
    const installationId = required(options, "--installation");
    if (stewardAction === "list") return success(admin.listMemoryStewards(installationId), json);
    if (stewardAction === "add") return success(admin.addMemorySteward({ installationId, actorId: required(options, "--actor") }), json);
    if (stewardAction === "remove") return success(admin.removeMemorySteward({ installationId, actorId: required(options, "--actor") }), json);
    throw new Error("unknown memory-steward command");
  }
  if (action === "memory-prompts") {
    // Plan M5: immediate (default) | digest | off, set by the operator per installation.
    const options = parseOptions(args.slice(1), ["--installation", "--mode"]);
    const installationId = required(options, "--installation");
    const mode = options.values.get("--mode");
    if (mode === undefined) return success(admin.memoryPrompts(installationId), json);
    if (mode !== "immediate" && mode !== "digest" && mode !== "off") throw new Error("--mode must be immediate, digest or off");
    return success(admin.setMemoryPrompts({ installationId, mode }), json);
  }
  throw new Error("unknown conversation command");
}

function grantJson(raw: string | undefined, name: string): unknown {
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw); } catch { throw new Error(`${name} must be valid JSON`); }
}

function grantLine(grant: CapabilityGrant): string {
  const who = grant.principal.kind === "platform" ? "platform" : `account:${grant.principal.accountId}`;
  const items = grant.items.map((i) => i.kind === "mcp_tool" ? `${i.serverId}/${i.tool}:${i.access}` : i.kind === "plugin" ? i.pluginId : i.kind === "skill" ? i.name : "*").join(",");
  return `${grant.grantId}  ${grant.family}  ${grant.status}  rev=${grant.revision}  principal=${who}  audience=${grant.audience.kind}:${grant.audience.ref}  items=${items}`;
}

async function grantCommand(service: GrantAdminService, args: readonly string[], json: boolean): Promise<CliResult> {
  const action = args[0] ?? "";
  const rest = args.slice(1);
  try {
    if (action === "list") {
      const options = parseOptions(rest, ["--family", "--audience", "--principal", "--status"]);
      const grants = service.list({ family: options.values.get("--family"), audience: options.values.get("--audience"),
        principal: options.values.get("--principal"), status: options.values.get("--status") });
      if (json) return success({ grants }, true);
      return success(grants.length === 0 ? "no grants" : grants.map(grantLine).join("\n"), false);
    }
    if (action === "show") {
      const options = parseOptions(rest, ["--id"]);
      return success(service.get(required(options, "--id")), json);
    }
    if (action === "create") {
      const options = parseOptions(rest, ["--family", "--principal", "--audience", "--items", "--policy"], ["--ack"]);
      const family = required(options, "--family");
      const grant = service.create({
        family, principal: required(options, "--principal"), audience: required(options, "--audience"),
        items: grantJson(required(options, "--items"), "--items"), policy: grantJson(options.values.get("--policy"), "--policy"),
        // A skill grant may also need the level keys (P2); --ack means the operator read the preview, so send them all.
        acknowledged: options.flags.has("--ack") ? (family === "skill" ? ["grant:skill", "grant:skill:write", "grant:skill:high"] : [`grant:${family}`]) : [],
      });
      return success(json ? { grant } : grantLine(grant), json);
    }
    if (action === "update") {
      const options = parseOptions(rest, ["--id", "--items", "--policy", "--expected-revision"], ["--ack"]);
      const id = required(options, "--id");
      const items = grantJson(options.values.get("--items"), "--items");
      const policy = grantJson(options.values.get("--policy"), "--policy");
      if (items === undefined && policy === undefined) throw new Error("pass --items and/or --policy");
      const family = service.get(id).grant.family;
      const grant = service.update(id, { items, policy }, integer(options, "--expected-revision")!, options.flags.has("--ack") ? [`grant:${family}`] : []);
      return success(json ? { grant } : grantLine(grant), json);
    }
    if (action === "suspend" || action === "resume" || action === "revoke") {
      const options = parseOptions(rest, ["--id", "--expected-revision"]);
      const id = required(options, "--id");
      const revision = integer(options, "--expected-revision")!;
      const grant = action === "suspend" ? service.suspend(id, revision) : action === "resume" ? service.resume(id, revision) : service.revoke(id, revision);
      return success(json ? { grant } : grantLine(grant), json);
    }
  } catch (error) {
    if (error instanceof GrantConfirmationRequired) {
      if (json) return { code: 2, stdout: JSON.stringify({ code: error.code, details: error.details }), stderr: "" };
      return { code: 2, stdout: "", stderr: `${error.details.preview}\n${error.details.changes.map((c) => `  - ${c}`).join("\n")}\n需要确认：加上 --ack 重新执行。\n` };
    }
    if (error instanceof GrantError || error instanceof GrantRequestError) {
      const code = error instanceof GrantError ? error.code : error.code;
      throw new Error(`${code}: ${error.message}${error instanceof GrantError && error.code === "grant_revision_conflict" ? ` (current revision ${(error as GrantRevisionConflict).currentRevision})` : ""}`);
    }
    throw error;
  }
  throw new Error("usage: grant list|show|create|update|suspend|resume|revoke");
}

/** `installation shared-skills`: create, update or revoke the skill grant one source account lends to one group installation. */
async function sharedSkillsCommand(service: GrantAdminService, args: readonly string[], json: boolean): Promise<CliResult> {
  const options = parseOptions(args, ["--installation", "--source", "--skills"], ["--all", "--clear", "--ack"]);
  const installation = required(options, "--installation");
  const source = required(options, "--source");
  const skills = options.values.get("--skills");
  const modes = [options.flags.has("--all"), skills !== undefined, options.flags.has("--clear")].filter(Boolean).length;
  if (modes !== 1) throw new Error("pass exactly one of --all, --skills a,b or --clear");
  const principal = `account:${source}`;
  try {
    const existing = service.list({ family: "skill", audience: `installation:${installation}`, principal }).find((grant) => grant.status !== "revoked");
    if (options.flags.has("--clear")) {
      if (existing === undefined) return success(json ? { cleared: false } : "nothing to clear", json);
      const grant = service.revoke(existing.grantId, existing.revision);
      return success(json ? { cleared: true, grant } : `revoked ${grant.grantId}`, json);
    }
    const names = skills === undefined ? [] : [...new Set(skills.split(",").map((name) => name.trim()).filter((name) => name !== ""))];
    if (skills !== undefined && names.length === 0) throw new Error("--skills needs at least one skill name");
    const items = skills === undefined ? [{ kind: "skill_library", all: true }] : names.map((name) => ({ kind: "skill", name }));
    const acknowledged = options.flags.has("--ack") ? ["grant:skill", "grant:skill:write", "grant:skill:high"] : [];
    const grant = existing === undefined
      ? service.create({ family: "skill", principal, audience: `installation:${installation}`, items, acknowledged })
      : service.update(existing.grantId, { items }, existing.revision, acknowledged);
    return success(json ? { grant } : grantLine(grant), json);
  } catch (error) {
    if (error instanceof GrantConfirmationRequired) {
      if (json) return { code: 2, stdout: JSON.stringify({ code: error.code, details: error.details }), stderr: "" };
      return { code: 2, stdout: "", stderr: `${error.details.preview}\n${error.details.changes.map((c) => `  - ${c}`).join("\n")}\n需要确认：加上 --ack 重新执行。\n` };
    }
    if (error instanceof GrantError || error instanceof GrantRequestError) throw new Error(`${error.code}: ${error.message}`);
    throw error;
  }
}

function memoryUseOption(value: string | undefined): "profile" | "retrieval" | undefined {
  if (value === undefined) return undefined;
  if (value !== "profile" && value !== "retrieval") throw new Error("--use must be profile or retrieval");
  return value;
}

async function installationCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "shared-mcp-audit") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    const writes = admin.installationSharedMcpAudit(required(options, "--installation"), 20);
    if (json) return success({ writes }, true);
    return success(writes.length === 0 ? "no shared write calls recorded" : writes.map((row) =>
      `${new Date(row.createdAt).toISOString()} ${row.outcome} ${row.serverId}/${row.tool} sender=${row.senderId ?? "-"} run=${row.inboxId ?? "-"}`).join("\n"), false);
  }
  if (action === "group-sharing") {
    const options = parseOptions(args.slice(1), ["--installation", "--mode", "--source", "--plugins", "--expected-revision"], ["--ack"]);
    const plugins = options.values.get("--plugins");
    const source = options.values.get("--source");
    try {
      const updated = await admin.setInstallationGroupSharing(required(options, "--installation"), {
        mode: required(options, "--mode"),
        sourceAccountId: source === undefined || source === "" ? null : source,
        pluginIds: plugins === undefined ? [] : plugins.split(",").map((id) => id.trim()).filter((id) => id !== ""),
        expectedRevision: integer(options, "--expected-revision")!,
        acknowledged: options.flags.has("--ack") ? ["account_share"] : [],
      });
      return success(updated, json);
    } catch (error) {
      if (error instanceof AdminSharedMcpConfirmationError) {
        return { code: 2, stdout: "", stderr: `${error.details.preview}\n需要确认：加上 --ack 重新执行以启用共享。\n` };
      }
      throw error;
    }
  }
  if (action === "share-source") {
    const sub = args[1] ?? "";
    if (sub === "show") {
      const options = parseOptions(args.slice(2), ["--installation"]);
      const installation = admin.installation(required(options, "--installation"));
      const view = { shareSource: installation.shareSource, pending: pendingShareItems(installation.shareSource), revision: installation.revision };
      if (json) return success(view, true);
      const source = installation.shareSource;
      if (source === null) return success(`nothing shared (revision ${installation.revision})`, false);
      const lines = [`source: ${source.accountId ?? "host scope"} (revision ${installation.revision})`];
      for (const plugin of source.plugins) lines.push(`plugin ${plugin.pluginId}: confirmed ${plugin.confirmedLevel}${plugin.requestedLevel === undefined ? "" : ` requested ${plugin.requestedLevel}`}`);
      for (const entry of source.mcp) for (const tool of entry.tools) {
        lines.push(`mcp ${entry.serverId}/${tool.name}: judged ${tool.level} requested ${tool.requestedLevel} confirmed ${tool.confirmedLevel}${tool.requestedLevel !== tool.confirmedLevel ? " (pending source confirmation)" : ""}`);
      }
      for (const entry of source.knowledge ?? []) lines.push(`knowledge ${entry.kbIds.join(",")}: ${entry.shareId === undefined ? "pending owner confirmation" : `confirmed (share ${entry.shareId})`}`);
      return success(lines.join("\n"), false);
    }
    if (sub !== "set" && sub !== "clear") throw new Error("installation share-source requires set, clear or show");
    const options = parseOptions(args.slice(2), sub === "set" ? ["--installation", "--share-source", "--source", "--plugin", "--knowledge", "--expected-revision"] : ["--installation", "--expected-revision"], ["--ack", "--ack-write", "--ack-high"]);
    let shareSource: unknown = null;
    if (sub === "set") {
      const rawJson = options.values.get("--share-source");
      const rawPlugins = options.values.get("--plugin");
      const rawKnowledge = options.values.get("--knowledge");
      if (rawJson === undefined && rawPlugins === undefined && rawKnowledge === undefined) throw new Error("pass --share-source JSON and/or --plugin and/or --knowledge");
      let base: Record<string, unknown>;
      if (rawJson !== undefined) {
        try { base = JSON.parse(rawJson) as Record<string, unknown>; } catch { throw new Error("--share-source must be valid JSON"); }
        if (typeof base !== "object" || base === null || Array.isArray(base)) throw new Error("--share-source must be a JSON object");
      } else {
        // Plugins alone: keep the current source and MCP tools, replace the plugin list.
        const current = admin.installation(required(options, "--installation")).shareSource;
        base = { accountId: current?.accountId ?? null, ...(current?.sharedOnly === true ? { sharedOnly: true } : {}),
          mcp: (current?.mcp ?? []).map((entry) => ({ serverId: entry.serverId, tools: entry.tools.map((tool) => ({ name: tool.name, requestedLevel: tool.requestedLevel })) })) };
      }
      const source = options.values.get("--source");
      if (source !== undefined) base.accountId = source === "" ? null : source;
      if (rawPlugins !== undefined) base.plugins = parsePluginSpecs(rawPlugins);
      if (rawKnowledge !== undefined) {
        // Ask the source account for these KBs (read/search only, pending its confirmation); confirmed entries stay as they are.
        const current = admin.installation(required(options, "--installation")).shareSource;
        const kept = (current?.accountId === (base.accountId ?? null) ? current?.knowledge ?? [] : []).filter((entry) => entry.shareId !== undefined).map((entry) => ({ shareId: entry.shareId, kbIds: entry.kbIds }));
        const kbIds = rawKnowledge.split(",").map((id) => id.trim()).filter((id) => id !== "");
        base.knowledge = [...kept, ...(kbIds.length === 0 ? [] : [{ kbIds }])];
      }
      shareSource = base;
    }
    try {
      const updated = await admin.setInstallationShareSource(required(options, "--installation"), {
        shareSource,
        expectedRevision: integer(options, "--expected-revision")!,
        acknowledged: [...(options.flags.has("--ack") ? ["account_share", "group_share"] : []), ...(options.flags.has("--ack-write") ? ["group_share_write"] : []), ...(options.flags.has("--ack-high") ? ["group_share_high"] : [])],
      });
      return success(updated, json);
    } catch (error) {
      if (error instanceof AdminSharedMcpConfirmationError) {
        const flag = error.details.changes.includes("group_share_high") ? "--ack-high" : error.details.changes.includes("group_share_write") ? "--ack-write" : "--ack";
        return { code: 2, stdout: "", stderr: `${error.details.preview}\n需要确认：加上 ${flag} 重新执行以启用共享。\n` };
      }
      throw error;
    }
  }
  if (action === "shared-mcp") {
    const options = parseOptions(args.slice(1), ["--installation", "--servers", "--expected-revision"], ["--clear", "--ack", "--ack-write"]);
    const clear = options.flags.has("--clear");
    const raw = options.values.get("--servers");
    if (clear === (raw !== undefined)) throw new Error("pass exactly one of --servers JSON or --clear");
    let servers: unknown = [];
    if (raw !== undefined) {
      try {
        servers = JSON.parse(raw);
      } catch {
        throw new Error("--servers must be valid JSON");
      }
    }
    try {
      const updated = await admin.setInstallationSharedMcp(required(options, "--installation"), {
        servers,
        expectedRevision: integer(options, "--expected-revision")!,
        acknowledged: [...(options.flags.has("--ack") ? ["group_share"] : []), ...(options.flags.has("--ack-write") ? ["group_share_write"] : [])],
      });
      return success(updated, json);
    } catch (error) {
      if (error instanceof AdminSharedMcpConfirmationError) {
        return { code: 2, stdout: "", stderr: `${error.details.preview}\n需要确认：加上 ${error.details.changes.includes("group_share_write") ? "--ack-write" : "--ack"} 重新执行以启用共享。\n` };
      }
      throw error;
    }
  }
  if (action === "pause" || action === "resume" || action === "unbind") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--expected-revision",
    ]);
    const installationId = required(options, "--installation");
    const expectedRevision = integer(options, "--expected-revision")!;
    const result = admin.setInstallationState(
      installationId,
      action,
      expectedRevision,
    );
    return success(result, json);
  }
  if (action === "task-mode") {
    const options = parseOptions(args.slice(1), ["--installation", "--mode", "--expected-revision"]);
    const mode = options.values.get("--mode");
    if (mode !== "conversation" && mode !== "private_task" && mode !== "answer_only") throw new Error("--mode must be conversation, private_task or answer_only");
    return success(admin.setInstallationTaskMode(required(options, "--installation"), mode, integer(options, "--expected-revision")!), json);
  }
  if (action === "web-access") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--mode",
      "--enabled",
      "--expected-revision",
    ]);
    const mode = options.values.get("--mode");
    const legacy = options.values.get("--enabled");
    if ((mode === undefined) === (legacy === undefined)) throw new Error("installation web-access requires exactly one of --mode inherit|on|off or --enabled true|false");
    if (mode !== undefined && mode !== "inherit" && mode !== "on" && mode !== "off") throw new Error("--mode must be inherit, on or off");
    if (legacy !== undefined && legacy !== "true" && legacy !== "false") throw new Error("--enabled must be true or false");
    return success(
      admin.setInstallationWebAccess(
        required(options, "--installation"),
        mode ?? (legacy === "true" ? "on" : "off"),
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  if (action === "rebind") {
    const options = parseOptions(
      args.slice(1),
      [
        "--installation",
        "--agent",
        "--revision-policy",
        "--agent-revision",
        "--coding-workspace",
        "--dream-time",
        "--repositories",
        "--expected-revision",
      ],
      ["--clear-coding-workspace"],
    );
    rejectRemovedRepositoryOptions(options);
    const binding = bindingOptions(options, false);
    const dreamTimeOverride = dreamTimeOverrideOption(options);
    if (dreamTimeOverride !== undefined) {
      binding.dreamTimeOverride = dreamTimeOverride;
    }
    return success(
      admin.rebindInstallation({
        installationId: required(options, "--installation"),
        agentId: required(options, "--agent"),
        expectedRevision: integer(options, "--expected-revision")!,
        ...binding,
      }),
      json,
    );
  }
  throw new Error("unknown installation command");
}

async function dreamCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "journal" && args[1] === "rebuild") {
    const options = parseOptions(args.slice(2), ["--installation"]);
    return success(admin.rebuildDreamJournal(required(options, "--installation")), json);
  }
  if (action === "journal") {
    const options = parseOptions(args.slice(1), ["--installation", "--limit"]);
    return success(
      admin.dreamJournal(
        required(options, "--installation"),
        integer(options, "--limit", false) ?? 30,
      ),
      json,
    );
  }
  throw new Error("unknown dream command");
}

function memoryStatus(value: string): MemoryStatus {
  if (!["pending", "active", "rejected", "retired", "superseded", "forgotten"].includes(value)) {
    throw new Error("--status must be pending, active, rejected, retired, superseded or forgotten");
  }
  return value as MemoryStatus;
}

function memoryTier(value: string): MemoryTier {
  if (!["confirmed", "observation", "legacy_auto"].includes(value)) {
    throw new Error("--tier must be confirmed, observation or legacy_auto");
  }
  return value as MemoryTier;
}

const KNOWLEDGE_SOURCE_DEPRECATION = "note: `knowledge source` is an alias for `voxloom mcp ... --profile knowloom` (see `voxloom mcp list`); prefer `voxloom mcp`.\n";

async function knowledgeSourceCommand(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const result = await knowledgeSourceAlias(paths, credentials, args, json);
  return { ...result, stderr: `${KNOWLEDGE_SOURCE_DEPRECATION}${result.stderr}` };
}

async function knowledgeSourceAlias(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(listUserKnowledgeSources(paths, credentials), json);
  }
  if (action === "add") {
    const options = parseOptions(args.slice(1), ["--id", "--label", "--url", "--token", "--token-file"]);
    const inlineToken = options.values.get("--token");
    const tokenFile = options.values.get("--token-file");
    if ((inlineToken === undefined) === (tokenFile === undefined)) {
      throw new Error("knowledge source add requires exactly one of --token or --token-file");
    }
    const token = inlineToken ?? readFileSync(tokenFile as string, "utf8").trim();
    return success(upsertUserKnowledgeSource(paths, credentials, {
      sourceId: required(options, "--id"),
      label: required(options, "--label"),
      url: required(options, "--url"),
      token,
    }), json);
  }
  if (action === "remove") {
    const options = parseOptions(args.slice(1), ["--id"]);
    const sourceId = required(options, "--id");
    removeUserKnowledgeSource(paths, credentials, sourceId);
    return success({ removed: sourceId }, json);
  }
  if (action === "test") {
    const options = parseOptions(args.slice(1), ["--id"]);
    const result = await testUserKnowledgeSource(paths, credentials, required(options, "--id"));
    const rendered = success(result, json);
    return result.ok ? rendered : { ...rendered, code: 1 };
  }
  throw new Error("unknown knowledge source command");
}

async function knowledgeCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "action") {
    // Plan M5 operation proposals; the operator executes with operator authority.
    const sub = args[1] ?? "";
    const options = parseOptions(args.slice(2), ["--installation", "--status", "--action", "--candidates", "--proposer", "--id"]);
    const installationId = required(options, "--installation");
    if (sub === "list") {
      const status = options.values.get("--status");
      if (status !== undefined && !["pending", "applied", "rejected", "stale"].includes(status)) throw new Error("--status must be pending, applied, rejected or stale");
      return success(admin.listMemoryActions({ installationId, ...(status === undefined ? {} : { status: status as "pending" }) }), json);
    }
    if (sub === "propose") {
      const kind = required(options, "--action");
      if (kind !== "retire" && kind !== "supersede" && kind !== "restore") throw new Error("--action must be retire, supersede or restore");
      const candidateIds = required(options, "--candidates").split(",").map(id => id.trim()).filter(Boolean);
      return success(admin.proposeMemoryAction({ installationId, action: kind, candidateIds, proposerActorId: options.values.get("--proposer") ?? null }), json);
    }
    if (sub === "confirm") return success(admin.confirmMemoryAction({ installationId, actionId: required(options, "--id") }), json);
    if (sub === "reject") return success(admin.rejectMemoryAction({ installationId, actionId: required(options, "--id") }), json);
    throw new Error("unknown knowledge action command");
  }
  if (action === "digest") {
    const sub = args[1] ?? "";
    const options = parseOptions(args.slice(2), ["--installation"]);
    const installationId = required(options, "--installation");
    if (sub === "list") return success(admin.memoryDigests(installationId), json);
    if (sub === "run") return success(admin.runMemoryDigest(installationId), json);
    throw new Error("unknown knowledge digest command");
  }
  if (action === "candidate") {
    const candidateAction = args[1] ?? "";
    const optionNames = [
      "--installation",
      "--candidate",
      "--title",
      "--content",
      "--expected-revision",
      "--status",
      "--origin",
      "--tier",
      "--use",
    ];
    const options = parseOptions(args.slice(2), optionNames, ["--restore", "--cascade"]);
    const installationId = required(options, "--installation");
    if (candidateAction === "list") {
      const status = options.values.get("--status");
      const origin = options.values.get("--origin");
      const tier = options.values.get("--tier");
      if (status === undefined && origin === undefined && tier === undefined) {
        return success(admin.installationKnowledge(installationId).dynamicCandidates, json);
      }
      return success(admin.listMemoryEntries({
        installationId,
        ...(status === undefined ? {} : { status: memoryStatus(status) }),
        ...(origin === undefined ? {} : { origin }),
        ...(tier === undefined ? {} : { tier: memoryTier(tier) }),
      }), json);
    }
    if (candidateAction === "retire") {
      if (!options.values.has("--candidate")) {
        const tier = options.values.get("--tier");
        const origin = options.values.get("--origin");
        return success(admin.retireMemoryEntries({
          installationId,
          ...(tier === undefined ? {} : { tier: memoryTier(tier) }),
          ...(origin === undefined ? {} : { origin }),
        }), json);
      }
      return success(admin.retireMemoryEntry({ installationId, candidateId: required(options, "--candidate") }), json);
    }
    if (candidateAction === "supersede") {
      return success(admin.supersedeMemoryEntry({
        installationId,
        candidateId: required(options, "--candidate"),
        title: required(options, "--title"),
        content: required(options, "--content"),
        restore: options.flags.has("--restore"),
      }), json);
    }
    if (candidateAction === "restore") {
      return success(admin.restoreMemoryEntry({ installationId, candidateId: required(options, "--candidate") }), json);
    }
    if (candidateAction === "forget") {
      return success(admin.forgetMemoryEntry({
        installationId,
        candidateId: required(options, "--candidate"),
        cascade: options.flags.has("--cascade"),
      }), json);
    }
    if (candidateAction === "show") {
      return success(
        admin.dynamicKnowledgeCandidate(
          installationId,
          required(options, "--candidate"),
        ),
        json,
      );
    }
    if (candidateAction === "edit") {
      const candidateId = required(options, "--candidate");
      if (admin.dynamicKnowledgeCandidate(installationId, candidateId).status === "active") {
        // Editing active text writes an edited tombstone for the old body.
        return success(admin.editActiveMemoryEntry({
          installationId,
          candidateId,
          expectedRevision: integer(options, "--expected-revision")!,
          title: required(options, "--title"),
          content: required(options, "--content"),
        }), json);
      }
      return success(
        admin.editDynamicKnowledge({
          via: "cli",
          installationId,
          candidateId: required(options, "--candidate"),
          expectedRevision: integer(options, "--expected-revision")!,
          title: required(options, "--title"),
          content: required(options, "--content"),
        }),
        json,
      );
    }
    if (candidateAction === "confirm") {
      const use = memoryUseOption(options.values.get("--use"));
      return success(
        admin.confirmDynamicKnowledge({
          via: "cli",
          installationId,
          candidateId: required(options, "--candidate"),
          expectedRevision: integer(options, "--expected-revision")!,
          ...(use === undefined ? {} : { use }),
        }),
        json,
      );
    }
    if (candidateAction === "promote") {
      const use = memoryUseOption(options.values.get("--use"));
      return success(admin.promoteMemoryEntry({
        installationId,
        candidateId: required(options, "--candidate"),
        ...(use === undefined ? {} : { use }),
      }), json);
    }
    if (candidateAction === "reject") {
      return success(
        admin.rejectDynamicKnowledge({
          via: "cli",
          installationId,
          candidateId: required(options, "--candidate"),
          expectedRevision: integer(options, "--expected-revision")!,
        }),
        json,
      );
    }
    throw new Error("unknown dynamic candidate command");
  }
  if (action === "forget") {
    const options = parseOptions(args.slice(1), ["--installation", "--candidate", "--cascade-from", "--subject"], ["--cascade"]);
    const installationId = required(options, "--installation");
    const modes = ["--candidate", "--cascade-from", "--subject"].filter((name) => options.values.has(name));
    if (modes.length !== 1) throw new Error("knowledge forget requires exactly one of --candidate, --cascade-from, --subject");
    if (options.values.has("--cascade-from")) {
      return success(admin.cascadeForget({ installationId, forgetId: required(options, "--cascade-from") }), json);
    }
    if (options.values.has("--subject")) {
      return success(admin.forgetMemorySubject({ installationId, subjectActorId: required(options, "--subject") }), json);
    }
    return success(admin.forgetMemoryEntry({
      installationId,
      candidateId: required(options, "--candidate"),
      cascade: options.flags.has("--cascade"),
    }), json);
  }
  if (action === "forget-report") {
    const options = parseOptions(args.slice(1), ["--installation", "--forget-id"]);
    const forgetId = options.values.get("--forget-id");
    return success(admin.memoryForgetReports({
      installationId: required(options, "--installation"),
      ...(forgetId === undefined ? {} : { forgetId }),
    }), json);
  }
  if (action === "member-setting") {
    const options = parseOptions(args.slice(1), ["--installation", "--actor", "--reply-language"]);
    const language = required(options, "--reply-language");
    if (language !== "zh" && language !== "en") throw new Error("--reply-language must be zh or en");
    return success(admin.setMemberSetting({
      installationId: required(options, "--installation"),
      actorId: required(options, "--actor"),
      replyLanguage: language,
    }), json);
  }
  if (action === "import") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--release",
      "--label",
    ]);
    return success(admin.importStaticKnowledge({
      installationId: required(options, "--installation"),
      releaseDir: required(options, "--release"),
      label: required(options, "--label"),
    }), json);
  }
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    return success(
      admin.installationKnowledge(required(options, "--installation")).staticBundles,
      json,
    );
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--installation", "--bundle"]);
    return success(
      admin.staticKnowledgeBundle(
        required(options, "--installation"),
        required(options, "--bundle"),
      ),
      json,
    );
  }
  if (action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--bundle",
      "--expected-revision",
    ]);
    return success(
      admin.disableStaticKnowledge({
        installationId: required(options, "--installation"),
        bundleId: required(options, "--bundle"),
        expectedRevision: integer(options, "--expected-revision")!,
      }),
      json,
    );
  }
  if (action === "search") {
    const options = parseOptions(args.slice(1), ["--installation", "--query"]);
    return success(
      admin.searchKnowledge(
        required(options, "--installation"),
        required(options, "--query"),
      ),
      json,
    );
  }
  throw new Error("unknown knowledge command");
}

async function workspaceCommand(
  registry: Registry,
  workspaces: WorkspaceManager,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "status") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    const installation = registry.getInstallation(required(options, "--installation")) ??
      notFound("Conversation installation");
    const store = workspaces.open(installation);
    return success(
      {
        installationId: installation.installationId,
        workspaceId: installation.workspaceId,
        enabled: installation.enabled,
        messageCount: store.count("conversation_messages"),
        bundleCount: store.count("static_bundles"),
        activeBundleCount: store.listStaticBundles().filter((bundle) => bundle.active).length,
        queryTraceCount: store.count("knowledge_queries"),
      },
      json,
    );
  }
  if (action === "purge") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    const installation = registry.getInstallation(required(options, "--installation")) ??
      notFound("Conversation installation");
    return success(
      {
        installationId: installation.installationId,
        purgedMessages: workspaces.open(installation).purgeExpiredMessages(Date.now()),
      },
      json,
    );
  }
  if (action === "purge-all") {
    parseOptions(args.slice(1), []);
    let purgedMessages = 0;
    let workspaceCount = 0;
    let failedWorkspaces = 0;
    for (const installation of registry.listInstallations()) {
      try {
        purgedMessages += workspaces
          .open(installation)
          .purgeExpiredMessages(Date.now());
        workspaceCount += 1;
      } catch {
        failedWorkspaces += 1;
      }
    }
    return success({ workspaceCount, purgedMessages, failedWorkspaces }, json);
  }
  throw new Error("unknown workspace command");
}

const CODING_TASK_STATES = new Set<CodingTaskStatus>([
  "queued",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);

function taskState(options: ParsedOptions): CodingTaskStatus | null {
  const raw = options.values.get("--state");
  if (raw === undefined) return null;
  if (!CODING_TASK_STATES.has(raw as CodingTaskStatus)) {
    throw new Error("--state is not a valid coding task state");
  }
  return raw as CodingTaskStatus;
}

async function taskCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--installation", "--state"]);
    const selectedState = taskState(options);
    const installationId = options.values.get("--installation");
    if (installationId === undefined) {
      return success(
        admin.listTasks({ installationId: null, state: selectedState }),
        json,
      );
    }
    return success(
      admin.listTasks({ installationId, state: selectedState }),
      json,
    );
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--task"]);
    return success(admin.taskDetail(required(options, "--task")), json);
  }
  if (action === "cancel" || action === "retry") {
    const options = parseOptions(args.slice(1), [
      "--task",
      "--expected-revision",
      "--attempt",
      "--expected-attempt-revision",
    ]);
    const taskId = required(options, "--task");
    const expectedRevision = integer(options, "--expected-revision")!;
    const expectedAttemptId = required(options, "--attempt");
    const expectedAttemptRevision = integer(
      options,
      "--expected-attempt-revision",
    )!;
    return success(
      action === "cancel"
        ? admin.cancelTask(
            taskId,
            expectedRevision,
            expectedAttemptId,
            expectedAttemptRevision,
          )
        : admin.retryTask(
            taskId,
            expectedRevision,
            expectedAttemptId,
            expectedAttemptRevision,
          ),
      json,
    );
  }
  if (action === "repair-summary") {
    const options = parseOptions(args.slice(1), [
      "--task",
      "--expected-revision",
      "--summary",
    ]);
    return success(
      admin.repairTaskProjection(
        required(options, "--task"),
        integer(options, "--expected-revision")!,
        required(options, "--summary"),
      ),
      json,
    );
  }
  if (action === "retry-delivery") {
    const options = parseOptions(args.slice(1), [
      "--task",
      "--attempt",
      "--stage",
      "--expected-delivery-revision",
    ]);
    const stage = required(options, "--stage");
    if (stage !== "acceptance" && stage !== "terminal") {
      throw new Error("--stage must be acceptance or terminal");
    }
    return success(
      admin.retryTaskDelivery(
        required(options, "--task"),
        required(options, "--attempt"),
        stage,
        integer(options, "--expected-delivery-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown task command");
}

async function codingCommand(
  registry: Registry,
  workspaces: WorkspaceManager,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  if (args[0] !== "projection" || args[1] !== "verify") {
    throw new Error("unknown coding command");
  }
  const options = parseOptions(args.slice(2), ["--installation"]);
  const installation = registry.getInstallation(
    required(options, "--installation"),
  ) ?? notFound("Conversation installation");
  const report = verifyCodingProjection(workspaces.open(installation));
  const rendered = success(report, json);
  return report.matches ? rendered : { ...rendered, code: 1 };
}

// Commands whose whole surface belongs to one non-main-line feature.
function cliCommandFeatures(command: string, args: readonly string[]): Feature[] {
  // R11: the coding pipeline owns the coding task, repository workspace, node, pool, job and lease groups.
  if (command === "coding") return ["coding-pipeline"];
  if (command === "job" || command === "lease" || command === "node" || command === "workspace-pool") return ["routines", "coding-pipeline"];
  const single = cliCommandFeature(command, args);
  return single === undefined ? [] : [single];
}

function cliCommandFeature(command: string, args: readonly string[]): Feature | undefined {
  if (command === "routine" || command === "tick") {
    return "routines";
  }
  if (command === "announcement") return "announcements";
  // R13: candidates, forget, digests, actions and member settings are the group-memory feature; KB search/import/sources are not.
  // group-memory-basic keeps `knowledge candidate list` (profile entries), `knowledge forget` and `forget-report` for the operator.
  if (command === "knowledge" && (args[0] === "forget" || args[0] === "forget-report" || (args[0] === "candidate" && args[1] === "list"))) return "group-memory-basic";
  if (command === "knowledge" && ["candidate", "forget", "forget-report", "member-setting", "action", "digest"].includes(args[0] ?? "")) return "group-memory";
  if ((command === "conversation" || command === "group") && (args[0] === "memory-steward" || args[0] === "memory-prompts")) return "group-memory";
  if (command === "my" && args[0] === "team") return "teams";
  const flags = args.filter((arg) => arg.startsWith("--"));
  if (command === "integrations" && flags.some((flag) => flag.startsWith("--qca-"))) return "qca";
  if (command === "channel" && args[0] === "add") {
    const provider = args[args.indexOf("--provider") + 1];
    if (args.includes("--provider") && provider !== undefined && !providerEnabled(provider)) {
      return provider === "feishu" ? "channel:feishu" : provider === "pzone" ? "channel:pzone" : provider === "chat" ? "channel:chat" : "channel:board";
    }
  }
  return undefined;
}

export async function runCli(
  argv: readonly string[],
  seams: { announcementDraft?: AnnouncementDraftPort } = {},
): Promise<CliResult> {
  monitorLaunchdLogs();
  const knownSecrets = collectCliSecrets(argv, ["--api-key", "--password"]);
  try {
    const invocation = parseInvocation(argv);
    const [command, ...args] = invocation.command;
    if (command === undefined || command === "help" || command === "--help" || command === "-h") {
      return success(HELP, false);
    }
    if (command === "version" || command === "--version" || command === "-V") {
      parseOptions(args, []);
      const compiled = BUILD_INFO.binaryMode === "compiled";
      return success(
        invocation.json
          ? {
            version: BUILD_INFO.version,
            binary: BUILD_INFO.binaryMode,
            sourceRevision: BUILD_INFO.voxloomSourceRevision,
            sourceDirty: BUILD_INFO.voxloomSourceDirty,
            runtimeRevision: BUILD_INFO.runtimeSourceRevision,
            runtimeDirty: BUILD_INFO.runtimeSourceDirty,
            features: enabledFeatures(),
          }
          : `voxloom ${BUILD_INFO.version}${compiled ? " (self-contained)" : ""}\nfeatures: ${describeFeatures()}`,
        invocation.json,
      );
    }
    if (command === "migrate") {
      const { runMigrate } = await import("./migrate/cli.ts");
      // Like computer-agent, it owns the process: an open pipe to the other server must not keep it alive.
      process.exit(await runMigrate(invocation.paths.root, [...args, ...(invocation.json ? ["--json"] : [])]));
    }
    // Two servers on copies of the same data would both answer for the same accounts. The computer agent only keeps its id here.
    const moved = command === "computer-agent" ? null : commandRefusal(invocation.paths.root, command, args);
    if (moved !== null) return { code: MOVED_EXIT, stdout: "", stderr: `voxloom ${command}: ${moved}` };
    const gatedFeature = cliCommandFeatures(command, args).find((feature) => !featureEnabled(feature));
    if (gatedFeature !== undefined) {
      return { code: 2, stdout: "", stderr: FEATURE_DISABLED_MESSAGE };
    }
    if (command === "backup") {
      const { runBackup } = await import("./backup/cli.ts");
      return await runBackup(invocation.paths.root, args, invocation.json);
    }
    if (command === "platform-models") {
      if (!["migrate","release-session-defaults"].includes(args[0]??"")) throw new Error("unknown platform-models command");
      const options = parseOptions(args.slice(1), ["--expected-digest"], ["--preview", "--apply"]);
      if (options.flags.has("--preview") === options.flags.has("--apply")) throw new Error("choose --preview or --apply");
      if(args[0]==="release-session-defaults"){
        const release=await import("./config/platform-session-release.ts");
        return success(options.flags.has("--preview")?await release.previewLegacySessionDefaults(invocation.paths.root):await release.releaseLegacySessionDefaults(invocation.paths.root,required(options,"--expected-digest")),invocation.json);
      }
      const migration = await import("./config/platform-model-migration.ts");
      return success(options.flags.has("--preview")
        ? await migration.previewPlatformModelMigration(invocation.paths.root)
        : await migration.applyPlatformModelMigration(invocation.paths.root, required(options, "--expected-digest")), invocation.json);
    }
    if (command === "update") {
      return await updateCommand(args, invocation.json);
    }
    if (command === "agent-executor") {
      // The executor owns the process (runtime handles must not keep it alive): it never returns to the caller.
      if (args[0] === "verify-boundary") {
        // Operator qualification probe, run as the executor account; writes a report and exits (see boundary-check.ts).
        const { runVerifyBoundary } = await import("./executor/boundary-check.ts");
        process.exit(await runVerifyBoundary(args.slice(1)));
      }
      const { runAgentExecutor } = await import("./executor/executor-main.ts");
      process.exit(await runAgentExecutor(args));
    }
    if (command === "account-worker") {
      const options = parseOptions(args, ["--kind"]);
      const kind = required(options, "--kind");
      if (kind !== "console" && kind !== "serve") throw new Error("--kind must be console or serve");
      if (typeof process.send !== "function" || !process.connected) {
        throw new Error("account-worker requires parent IPC");
      }
      const { runAccountWorker } = await import("./accounts/worker-entry.ts");
      await runAccountWorker(invocation.paths, kind);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "ops" && args[0] === "cache-report") {
      // Read-only: opens telemetry.sqlite and the registry read-only and creates nothing.
      const options = parseOptions(args.slice(1), ["--since"], []);
      const { parseSince, runCacheReport, renderCacheReport } = await import("./telemetry/cache-report.ts");
      const report = runCacheReport({ root: invocation.paths.root, registryDb: invocation.paths.registryDb, sinceMs: parseSince(options.values.get("--since")) });
      return success(invocation.json ? report : renderCacheReport(report), invocation.json);
    }
    if (command === "trial") {
      // Before the mkdir below: the preflight is strictly read-only and must not create the data directory.
      if (args[0] !== "check") throw new Error("unknown trial command");
      const options = parseOptions(args.slice(1), ["--data-dir"], ["--shell-env"]);
      const { renderTrialReport, runTrialCheck } = await import("./trial/check.ts");
      const dataDir = options.values.get("--data-dir");
      const report = await runTrialCheck(dataDir === undefined ? invocation.paths.root : resolvePaths(dataDir).root, {},
        { shellEnv: options.flags.has("--shell-env"), dataDirExplicit: dataDir !== undefined || invocation.dataDirExplicit });
      return {
        code: report.ready ? 0 : 1,
        stdout: invocation.json ? JSON.stringify(report) : renderTrialReport(report),
        stderr: "",
      };
    }
    if (command === "channel" && args[0] === "inspect") {
      // Read-only like `personal intake`: creates nothing, so it runs before the mkdir below.
      const reference = args[1];
      if (reference === undefined || reference.startsWith("--")) throw new Error("usage: channel inspect <message_id|intake_id|correlation_id|delivery_id> [--json]");
      const { runChannelInspect, renderChannelInspect } = await import("./accounts/personal-tools/channel-cli.ts");
      const report = runChannelInspect({ root: invocation.paths.root, registryDb: invocation.paths.registryDb, reference });
      return success(invocation.json ? report : renderChannelInspect(report), invocation.json);
    }
    if (command === "channel" && args[0] === "users") {
      const action = args[1];
      if (action !== "list" && action !== "enable" && action !== "disable") throw new Error("usage: channel users list|enable ID|disable ID");
      const { runChannelUsers, renderChannelUsers } = await import("./accounts/personal-tools/channel-cli.ts");
      const report = runChannelUsers({ paths: invocation.paths, action, user: args[2] });
      return success(invocation.json ? report : renderChannelUsers(report), invocation.json);
    }
    if (command === "isolation") {
      const action = args[0];
      if (action !== "show" && action !== "set") throw new Error("usage: isolation show|set [--mode shared_host|dedicated_executors] [--local-execution allowed|disabled]");
      const options = parseOptions(args.slice(1), ["--mode", "--local-execution"], []);
      const { runIsolation, renderIsolation } = await import("./accounts/personal-tools/isolation-cli.ts");
      const report = runIsolation({ paths: invocation.paths, action, mode: options.values.get("--mode"), localExecution: options.values.get("--local-execution") });
      return success(invocation.json ? report : renderIsolation(report), invocation.json);
    }
    if (command === "personal") {
      // Before the mkdir below: recover (notably --dry-run) and trace must not create a missing data directory.
      if (args[0] === "twin-quarantine") {
        const {executeQuarantineMaintenance,readQuarantineSelection,QuarantinePostFenceFailure} = await import("./accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts");
        const {withOfflineTwinMaintenance} = await import("./accounts/personal-tools/digital-twin/offline-upgrade-gate.ts");
        const {personalTwinQuarantineMigration} = await import("./accounts/personal-tools/control-store.ts");
        const action=args[1];
        let maintenanceCommand: import("./accounts/personal-tools/digital-twin/runtime-quarantine-cli.ts").RuntimeQuarantineCommand;
        if(action==="prepare") {
          const options=parseOptions(args.slice(2),["--claims-file","--manifest-out"],[]);
          maintenanceCommand={action,selected:readQuarantineSelection(required(options,"--claims-file")),manifestPath:required(options,"--manifest-out")};
        } else if(action==="apply") {
          const options=parseOptions(args.slice(2),["--manifest","--confirm-digest"],[]);
          maintenanceCommand={action,manifestPath:required(options,"--manifest"),confirmedDigest:required(options,"--confirm-digest")};
        } else if(action==="resume") {
          const options=parseOptions(args.slice(2),["--nonce"],[]);
          maintenanceCommand={action,nonce:required(options,"--nonce")};
        } else throw Error("twin-quarantine requires prepare, apply or resume");
        const {takeNoSystemdEvidenceAudit} = await import("./accounts/personal-tools/digital-twin/offline-upgrade-gate.ts");
        try {
          const outcome=withOfflineTwinMaintenance(join(invocation.paths.root,"control","personal-tools.sqlite"),session=>executeQuarantineMaintenance(session,maintenanceCommand),personalTwinQuarantineMigration);
          return success(outcome,invocation.json);
        } catch(error) {
          if(!(error instanceof QuarantinePostFenceFailure))throw error;
          const report={code:"runtime_quarantine_post_fence_failure",authority:"revoked",physicalCleanup:"unknown",receiptNonce:error.receiptNonce,backup:error.backup};
          return {code:2,stdout:invocation.json?JSON.stringify(report):"",stderr:`历史请求已永久撤权，物理清理仍未知。请保留隔离凭证 ${error.receiptNonce}，仅从撤权后备份恢复：${error.backup?.path??"备份尚未完成；保持离线，先重试备份。"}`};
         } finally { const audit = takeNoSystemdEvidenceAudit(); if (audit) process.stderr.write(`AUDIT ${audit}\n`); }
      }
      if (args[0] === "twin-upgrade") {
        const options=parseOptions(args.slice(1), [], ["--preserve-runtime-fences"]);
        const { upgradePersonalTwinDatabase } = await import("./accounts/personal-tools/control-store.ts");
        const { takeNoSystemdEvidenceAudit } = await import("./accounts/personal-tools/digital-twin/offline-upgrade-gate.ts");
        try {
          upgradePersonalTwinDatabase(invocation.paths.root,{preserveRuntimeFences:options.flags.has("--preserve-runtime-fences")});
        } catch (error) { const failed = takeNoSystemdEvidenceAudit(); if (failed) process.stderr.write(`AUDIT ${failed}\n`); throw error; }
        const audit = takeNoSystemdEvidenceAudit();
        return success(invocation.json ? { migrated: true, ...(audit ? { evidenceAudit: audit } : {}) } : `Personal digital twin schema upgraded.${audit ? `\nAUDIT ${audit}` : ""}`, invocation.json);
      }
      if (args[0] === "trace") {
        const options = parseOptions(args.slice(1), ["--task", "--user", "--after", "--limit", "--correlation"], ["--errors"]);
        const { runPersonalTrace, renderPersonalTrace, runPersonalTraceByCorrelation, renderCorrelationTrace } = await import("./trace/trace-cli.ts");
        const correlation = options.values.get("--correlation");
        if (correlation !== undefined) {
          const report = runPersonalTraceByCorrelation({ root: invocation.paths.root, correlationId: correlation, errorsOnly: options.flags.has("--errors") });
          return success(invocation.json ? report : renderCorrelationTrace(report), invocation.json);
        }
        const report = runPersonalTrace({
          root: invocation.paths.root, taskId: options.values.get("--task"), userId: options.values.get("--user"),
          after: integer(options, "--after", false) ?? undefined, limit: integer(options, "--limit", false) ?? undefined,
          errorsOnly: options.flags.has("--errors"),
        });
        return success(invocation.json ? report : renderPersonalTrace(report), invocation.json);
      }
      if (args[0] === "intake") {
        const options = parseOptions(args.slice(1), ["--limit"], []);
        const { runPersonalIntake, renderPersonalIntake } = await import("./accounts/personal-tools/channel-cli.ts");
        const report = runPersonalIntake({ root: invocation.paths.root, limit: integer(options, "--limit", false) ?? undefined });
        return success(invocation.json ? report : renderPersonalIntake(report), invocation.json);
      }
      if (args[0] !== "recover") throw new Error("unknown personal command");
      const options = parseOptions(args.slice(1), ["--user", "--provider"], ["--dry-run"]);
      const { runPersonalRecover, renderPersonalRecover } = await import("./accounts/personal-tools/recover.ts");
      const report = runPersonalRecover({
        root: invocation.paths.root, userId: required(options, "--user"), provider: required(options, "--provider"),
        dryRun: options.flags.has("--dry-run"),
      });
      const rendered = success(invocation.json ? report : renderPersonalRecover(report), invocation.json);
      return report.ok || report.code === "nothing_to_recover" ? rendered : { ...rendered, code: 1 };
    }
    if (command === "plugin") {
      const { pluginCommand } = await import("./plugins/cli.ts");
      return await pluginCommand(invocation.paths, args, invocation.json);
    }
    if (command === "mcp" && (args[0] === "serve" || args[0] === "profiles")) {
      // Credential-only host entry points must precede Registry and business-directory creation.
      const { runMcpServe, runMcpProfiles } = await import("./cli/mcp-bridge/command.ts");
      return args[0] === "serve"
        ? await runMcpServe(args.slice(1), { paths: invocation.paths })
        : runMcpProfiles(args.slice(1), { paths: invocation.paths, json: invocation.json });
    }
    if (command === "endpoint") {
      // Reads endpoint.json and the saved login only; never opens the Registry.
      const { runEndpoint } = await import("./cli/endpoint.ts");
      return runEndpoint(args, { paths: invocation.paths, json: invocation.json });
    }
    if (command === "ask") {
      // Streams live to the process streams, so nothing is left for main.ts to print.
      const { runAskCommand } = await import("./cli/ask-command.ts");
      return { code: await runAskCommand(args, { paths: invocation.paths, json: invocation.json }), stdout: "", stderr: "" };
    }
    if (command === "agent-bundle") {
      // Streams to the process streams like `ask`; `inspect` needs no server and no login.
      const { runAgentBundleCommand } = await import("./cli/agent-bundle-command.ts");
      return { code: await runAgentBundleCommand(args, { paths: invocation.paths, json: invocation.json }), stdout: "", stderr: "" };
    }
    if (command === "my") {
      // Signed-in personal commands: talk to a running service, keep the session under the data dir. Creates the root itself (0700).
      const { runMy } = await import("./cli/my/commands.ts");
      return runMy(args, { paths: invocation.paths, json: invocation.json });
    }
    if (command === "login" || command === "register") {
      // One personal login/register for the CLI and the stdio MCP bridge; keeps the existing `my login` compatibility.
      const { runLogin } = await import("./cli/login.ts");
      return command === "login"
        ? runLogin(args, { paths: invocation.paths, json: invocation.json })
        : (await import("./cli/my/commands.ts")).runMy(["register", ...args], { paths: invocation.paths, json: invocation.json });
    }
    if (command === "operator") {
      // Platform operator commands: Bearer token + exact Origin, stored apart from the `my` cookie sessions.
      const { runOperator } = await import("./cli/operator/commands.ts");
      return runOperator(args, { paths: invocation.paths, json: invocation.json });
    }
    mkdirSync(invocation.paths.root, { recursive: true });
    if (command === "serve" || command === "app") {
      installRootProcessLogging(invocation.paths);
      const application = command === "app";
      const options = parseOptions(
        args,
        application
          ? ["--port", "--host", "--public-origin"]
          : ["--workbench-port", "--workbench-host", "--public-origin"],
        application ? ["--no-open"] : [],
      );
      const workbenchPort = integer(
        options,
        application ? "--port" : "--workbench-port",
        false,
      ) ?? 47_823;
      const hostname = options.values.get(application ? "--host" : "--workbench-host");
      const publicOrigin = options.values.get("--public-origin");
      await serveApp(invocation.paths, waitForShutdownSignal, {
        workbench: {
          port: workbenchPort,
          application,
          open: application && !options.flags.has("--no-open"),
          ...(hostname === undefined ? {} : { hostname }),
          ...(publicOrigin === undefined ? {} : { publicOrigin }),
        },
      });
      return success(application ? "VoxLoom app stopped" : "VoxLoom stopped", false);
    }
    if (command === "console") {
      installRootProcessLogging(invocation.paths);
      const options = parseOptions(args, ["--port", "--host", "--public-origin"]);
      const hostname = options.values.get("--host");
      const publicOrigin = options.values.get("--public-origin");
      const { consoleA2aIngress } = await import("./personal/a2a-ingress.ts");
      const a2aIngress = consoleA2aIngress(process.env, hostname ?? "127.0.0.1");
      const console = await startAdminConsole({
        paths: invocation.paths,
        port: options.values.get("--port") === "0" ? 0 : integer(options, "--port", false) ?? 47_821,
        ...(hostname === undefined ? {} : { hostname }),
        ...(publicOrigin === undefined ? {} : { publicOrigin }),
        ...(a2aIngress === undefined ? {} : { a2aIngress }),
      });
      process.stdout.write(`VoxLoom console: ${console.openUrl}\n`);
      try {
        await waitForShutdownSignal();
      } finally {
        await console.stop();
      }
      return success("VoxLoom console stopped", false);
    }
    if (command === "up") {
      // Personal mode: one owner, one machine. Everything is in src/personal/; only the console server starts (never `serve`).
      installRootProcessLogging(invocation.paths);
      const options = parseOptions(args, ["--port", "--dws-binary"], ["--exit-with-parent", "--json", "--host-env", "--isolated-cli", "--no-web-ui", "--native-dws-profiles"]);
      if (options.flags.has("--host-env") && options.flags.has("--isolated-cli")) {
        throw new Error("--host-env and --isolated-cli cannot be used together");
      }
      const rawPort = options.values.get("--port");
      if (rawPort !== undefined && (!/^\d+$/u.test(rawPort) || Number(rawPort) > 65_535)) throw new Error("--port must be an integer from 0 to 65535");
      const rawDwsBinary = options.values.get("--dws-binary");
      const dwsBinary = rawDwsBinary === undefined ? undefined : rawDwsBinary.trim();
      if (dwsBinary !== undefined && (dwsBinary === "" || !isAbsolute(dwsBinary))) {
        throw new Error("--dws-binary must be an absolute path to a dws binary or executable script");
      }
      const { runUp } = await import("./personal/up.ts");
      const result = await runUp({
        paths: invocation.paths, json: invocation.json || options.flags.has("--json"), exitWithParent: options.flags.has("--exit-with-parent"),
        hostEnv: !options.flags.has("--isolated-cli"),
        nativeDwsProfiles: options.flags.has("--native-dws-profiles"),
        ...(dwsBinary === undefined ? {} : { dwsBinary }),
        ...(options.flags.has("--no-web-ui") ? { serveWebUi: false } : {}),
        ...(rawPort === undefined ? {} : { port: Number(rawPort) }), shutdown: waitForShutdownSignal,
      });
      return { code: result.code, stdout: "", stderr: "" };
    }
    if (command === "account-server") {
      const { runAccountServer } = await import("./account-server/cli.ts");
      return await runAccountServer(args, { paths: invocation.paths, json: invocation.json });
    }
    if (command === "computer-link" || command === "computer-agent") {
      const { runComputerAgent, runComputerLink } = await import("./personal/computers/cli.ts");
      const root = invocation.paths.root;
      // Like agent-executor, both own their process: an open transport must not keep it alive once they are done.
      process.exit(command === "computer-link" ? await runComputerLink(root) : await runComputerAgent(root, args, waitForShutdownSignal));
    }
    if (command === "relay") {
      const { runRelayCommand } = await import("./p2p/relay-server.ts");
      const code = await runRelayCommand(args);
      return { code, stdout: "", stderr: "" };
    }
    if (command === "tick") {
      const options = parseOptions(args, ["--max-jobs"], ["--until-idle"]);
      const result = await runAutomationTick(invocation.paths, {
        untilIdle: options.flags.has("--until-idle"),
        maxJobs: integer(options, "--max-jobs", false) ?? 1_000,
      });
      return success(result, invocation.json);
    }
    const credentials = CredentialStore.open(invocation.paths.credentialsFile);
    const registry = Registry.open(invocation.paths.registryDb);
    const workspaces = new WorkspaceManager(invocation.paths.workspacesDir);
    // Only `installation shared-mcp` lists upstream tools; the host (a loopback proxy it never starts here) is made on demand.
    const mcpHost: { current: Promise<McpMountHost> | null } = { current: null };
    const sharedHost = (): Promise<McpMountHost> =>
      mcpHost.current ??= import("./mcp/mount-host.ts").then((module) => module.createMcpMountHost({ paths: invocation.paths, credentials }));
    const admin = new AdminService({
      registry,
      workspaces,
      credentials,
      paths: invocation.paths,
      sharedMcpTools: {
        ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID,
        list: () => { throw new Error("not supported in the CLI"); },
        tools: async (owner, serverId) => (await sharedHost()).tools(owner, serverId),
      },
      // A pending shared write asks its source account in DingTalk (through the ledger; no sign-in link without a Console origin).
      shareNotice: createShareNotice({
        conversationName: (item) => registry.getDiscovered(item.connectionId, item.conversationId)?.displayName ?? item.conversationId,
        identities: (accountId) => staffIdentitiesOf(registry.accounts().dingtalkBindings(), accountId),
        notify: (identity, key, text) => {
          let ledger: ChannelTaskLedger | null = null;
          try { ledger = ChannelTaskLedger.open(invocation.paths.root); return ledgerIdentityNotify(ledger)(identity, key, text); } catch { return false; } finally { try { ledger?.close(); } catch { /* best effort */ } }
        },
      }),
      groupSharing: {
        accountEnabled: (id) => registry.accounts().getUser(id)?.enabled === true,
        displayName: (id) => registry.accounts().getUser(id)?.displayName ?? null,
        installedPlugins: async (id) => {
          const { openPluginDocumentStore } = await import("./accounts/personal-tools/control-store.ts");
          const store = openPluginDocumentStore(invocation.paths.root, (userId) => registry.accounts().getUser(userId)?.enabled === true);
          try { return store.installed(id).map(({ pluginId }) => ({ id: pluginId, label: pluginId })); } finally { store.close(); }
        },
        knowledgeBases: (id) => new KnowledgeOfferService({ registry, listOwnKbs: owner => listOwnerKnowledge(invocation.paths, owner) }).discover(id),
        knowledgeRequestAllowed: (id, kbIds) => registry.accounts().getUser(id)?.enabled === true
          && kbIds.every(kbId => registry.knowledgeOffers().isDiscoverable(id, kbId)),
        listCandidates: () => registry.accounts().listUsers().filter((user) => user.enabled).map((user) => ({ accountId: user.userId, displayName: user.displayName })),
        mcpServers: () => [],
      },
      ...(seams.announcementDraft === undefined
        ? {}
        : { announcementDraft: seams.announcementDraft }),
    });
    try {
      if (command === "init") {
        parseOptions(args, []);
        const resources = ensureLocalAutomationResources(
          registry,
          invocation.paths,
        );
        return success(
          {
            initialized: true,
            dataDir: invocation.paths.root,
            ...resources,
          },
          invocation.json,
        );
      }
      if (command === "agent" || (command === "agents" && args[0] === "attention")) {
        return await agentCommand(admin, args, invocation.json, invocation.paths);
      }
      if (command === "connect") {
        return await connectCommand(invocation.paths, registry, admin, args, invocation.json);
      }
      if (command === "node") {
        return await nodeCommand(admin, args, invocation.json);
      }
      if (command === "workspace-pool") {
        return await workspacePoolCommand(admin, args, invocation.json);
      }
      if (command === "routine") {
        return await routineCommand(admin, args, invocation.json);
      }
      if (command === "job") {
        return await automationJobCommand(admin, args, invocation.json);
      }
      if (command === "lease") {
        return await leaseCommand(admin, args, invocation.json);
      }
      if (
        command === "skill" ||
        command === "skill-root" ||
        command === "provider" ||
        command === "model"
      ) {
        if (command === "skill" && args.some((arg) => optionName(arg) === "--agent")) {
          return agentSkillCommand(admin, args, invocation.json);
        }
        const runtime = await RuntimeHost.start({
          paths: invocation.paths,
          sessionStore: registry,
        });
        try {
          if (command === "skill") {
            return await skillCommand(runtime, args, invocation.json);
          }
          if (command === "skill-root") {
            return await skillRootCommand(runtime, args, invocation.json);
          }
          const runtimeAdmin = new AdminService({
            registry,
            workspaces,
            credentials,
            paths: invocation.paths,
            runtimeConfig: async (method, params) =>
              await runtime.config(method, params ?? {}),
          });
          return command === "provider"
            ? await providerCommand(runtimeAdmin, args, invocation.json)
            : await modelCommand(runtimeAdmin, args, invocation.json);
        } finally {
          await runtime.close();
        }
      }
      if (command === "provisions") {
        return await provisionsCommand(
          invocation.paths,
          args,
          invocation.json,
          knownSecrets,
        );
      }
      if (command === "integrations") {
        return await integrationsCommand(admin, args, invocation.json);
      }
      if (command === "config") {
        return await configCommand(invocation.paths, admin, args, invocation.json);
      }
      if (command === "channel") {
        return await channelCommand(
          admin,
          args,
          invocation.json,
          knownSecrets,
        );
      }
      if (command === "conversation" || command === "group") {
        return await conversationCommand(admin, args, invocation.json);
      }
      if (command === "robot") {
        return await robotCommand(admin, args, invocation.json, knownSecrets);
      }
      if (command === "announcement") {
        if (args[0] !== "draft" || seams.announcementDraft !== undefined) {
          return await announcementCommand(admin, args, invocation.json);
        }
        const runtime = await RuntimeHost.start({
          paths: invocation.paths,
          sessionStore: registry,
        });
        try {
          return await announcementCommand(new AdminService({
            registry,
            workspaces,
            credentials,
            paths: invocation.paths,
            announcementDraft: new RuntimeAnnouncementDraftPort(runtime, agent => resolveAgentRuntimeModel(invocation.paths, agent, agent.modelId)),
          }), args, invocation.json);
        } finally {
          await runtime.close();
        }
      }
      if (command === "installation" && args[0] === "shared-skills") {
        const grants = GrantStore.open(invocation.paths.root);
        try { return await sharedSkillsCommand(new GrantAdminService(grants, registry, skillGrantLevelsAt(invocation.paths.root)), args.slice(1), invocation.json); } finally { grants.close(); }
      }
      if (command === "installation") {
        return await installationCommand(admin, args, invocation.json);
      }
      if (command === "skill-library") {
        return skillLibraryCommand(invocation.paths, registry.accounts(), args, invocation.json);
      }
      if (command === "grant") {
        const grants = GrantStore.open(invocation.paths.root);
        try { return await grantCommand(new GrantAdminService(grants, registry, skillGrantLevelsAt(invocation.paths.root)), args, invocation.json); } finally { grants.close(); }
      }
      if (command === "mcp") {
        return await (await import("./mcp/cli.ts")).mcpCommand(invocation.paths, credentials, args, invocation.json);
      }
      if (command === "knowledge" && args[0] === "source") {
        return await knowledgeSourceCommand(invocation.paths, credentials, args.slice(1), invocation.json);
      }
      if (command === "knowledge") {
        return await knowledgeCommand(admin, args, invocation.json);
      }
      if (command === "dream") {
        return await dreamCommand(admin, args, invocation.json);
      }
      if (command === "workspace") {
        return await workspaceCommand(registry, workspaces, args, invocation.json);
      }
      if (command === "task") {
        return await taskCommand(admin, args, invocation.json);
      }
      if (command === "coding") {
        return await codingCommand(registry, workspaces, args, invocation.json);
      }
      if (command === "doctor") {
        const options = parseOptions(args, [], ["--deep"]);
        const report = await runDoctor(
          invocation.paths,
          registry,
          credentials,
          options.flags.has("--deep"),
        );
        return {
          code: report.ok ? 0 : 1,
          stdout: JSON.stringify(report, null, invocation.json ? 0 : 2),
          stderr: "",
        };
      }
      throw new Error(`unknown command ${command}`);
    } finally {
      await (await mcpHost.current?.catch(() => null))?.close().catch(() => {});
      workspaces.close();
      registry.close();
    }
  } catch (error) {
    return {
      code: error instanceof UpdateError ? 1 : 2,
      stdout: "",
      stderr: String(redact(error instanceof Error ? error.message : String(error), knownSecrets)),
    };
  }
}

/**
 * The root process's logging: structured lines and console output are mirrored into `logs/voxloom.log`, and the console redacts
 * every stored credential value plus VoxLoom token shapes. The mirror goes first so the redacting console wraps it.
 */
function installRootProcessLogging(paths: VoxLoomPaths): void {
  installProcessLogMirror(paths.root);
  const secrets = (): string[] => { try { return CredentialStore.open(paths.credentialsFile).secretValues(); } catch { return []; } };
  installRedactingConsole(secrets());
  // Credentials added while the process runs (an MCP token pasted in the Console) are picked up within a minute.
  const timer = setInterval(() => installRedactingConsole(secrets()), 60_000);
  (timer as { unref?: () => void }).unref?.();
}

export { HELP as CLI_HELP };
