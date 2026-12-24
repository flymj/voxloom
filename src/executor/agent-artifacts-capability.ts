import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { inProcess } from "@aerie/agent-core";
import {
  AGENT_ARTIFACT_ERROR_CODES, AGENT_ARTIFACT_LIMITS, AGENT_ARTIFACT_NAMESPACE, AGENT_ARTIFACT_OPERATIONS, AGENT_ARTIFACT_PROVIDER_ID,
  agentArtifactInvocationSchema, agentArtifactLinkReadResultSchema, agentArtifactReadResultSchema, agentArtifactResultSchemaFor,
  type AgentArtifactErrorCode, type AgentArtifactOperation,
} from "../accounts/personal-tools/agent-artifact-protocol.ts";

const messages: Record<AgentArtifactErrorCode, string> = {
  agent_artifact_invalid_input: "产物操作的参数无效。",
  agent_artifact_unavailable: "本次运行不能使用产物功能。",
  agent_artifact_not_found: "找不到该产物版本。",
  agent_artifact_not_permitted: "你没有权限访问该产物。",
  agent_artifact_too_large: "产物超过大小上限。",
  agent_artifact_quota_exceeded: "产物数量或总容量已达上限。",
  agent_artifact_path_invalid: "文件路径无效：只能使用本任务工作目录内的普通文件。",
  agent_artifact_cancelled: "产物操作已取消。",
  agent_artifact_timed_out: "产物操作超时。",
  agent_artifact_failed: "产物操作失败。",
};
export function agentArtifactRefusalMessage(code: AgentArtifactErrorCode): string { return messages[code]; }
function refusal(code: AgentArtifactErrorCode): inProcess.HostCapabilityError {
  return new inProcess.HostCapabilityError(code, messages[code]);
}

export interface AgentArtifactCapabilityRun {
  runRef: string;
  personal: unknown | null;
  artifactsEnabled: boolean;
  deadlineAt: number | null;
  final: boolean;
  cancelled: boolean;
  artifactsBinding: inProcess.HostCapabilityBinding | null;
}
export interface AgentArtifactCapabilityOptions {
  runForClientRequestId(id: string): AgentArtifactCapabilityRun | undefined;
  /** The run's own workspace directory, or null when it has none yet; the only place files are read from or written to. */
  workspaceDirFor(runRef: string): string | null;
  invoke(runRef: string, operation: AgentArtifactOperation, args: Record<string, unknown>, context: {
    toolCallId: string; signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}
export function agentArtifactBindingForDispatch(input: {
  enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    // Same subject as the self, machine and agent_call bindings so their grants merge into the one binding the Runtime accepts.
    subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision,
    grants: [{ provider_id: AGENT_ARTIFACT_PROVIDER_ID, operations: [...AGENT_ARTIFACT_OPERATIONS] }],
  };
}

// The Runtime's schema validator has no "uuid" format; an explicit pattern is equivalent for these ids.
const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const uuid = { type: "string", pattern: UUID_PATTERN } as const;
const MEDIA_TYPE_PATTERN = "^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$";

/** Media types a reply can offer as a page. The host signs the reference when the reply is sent, never the model. */
function withPageLink(result: { artifact: { revision_id: string; media_type: string } }): Record<string, unknown> {
  const media = result.artifact.media_type.toLowerCase();
  if (!media.startsWith("text/") && media !== "application/json") return result;
  return { ...result, link: `artifact://${result.artifact.revision_id}`,
    note: "只有你在回复里写出这个链接（例如 [查看详情](artifact://…)），对方才看得到这份页面；不引用就不会出现在任何地方。" };
}

// One object schema with a `kind` enum rather than oneOf: the Runtime validator is simplest and the invocation
// schema (a discriminated union) enforces the exact per-kind field set.
const publishParameters = {
  type: "object", additionalProperties: false, required: ["kind", "name"],
  properties: {
    kind: { type: "string", enum: ["text", "json", "file"] },
    name: { type: "string", minLength: 1, maxLength: AGENT_ARTIFACT_LIMITS.nameMaxChars },
    description: { type: "string", maxLength: AGENT_ARTIFACT_LIMITS.descriptionMaxChars },
    media_type: { type: "string", minLength: 3, maxLength: 120, pattern: MEDIA_TYPE_PATTERN },
    text: { type: "string", minLength: 1 },
    data: { type: "object" },
    path: { type: "string", minLength: 1, maxLength: 1024 },
    source: { type: "object" },
    supersedes_revision_id: uuid,
    derived_from_revision_id: uuid,
  },
} as const;

const INLINE_TEXT_MAX_BYTES = 256 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Reads a regular file strictly inside the run workspace. Every failure collapses to a fixed code; no path is echoed. */
function readWorkspaceFile(workspace: string | null, relative: string): Buffer {
  if (workspace === null) throw refusal("agent_artifact_path_invalid");
  let fd: number | null = null;
  try {
    const root = realpathSync(workspace);
    const real = realpathSync(join(root, relative));
    if (!real.startsWith(root + sep)) throw refusal("agent_artifact_path_invalid");
    // O_NOFOLLOW closes the window between the checks above and the open; lstat rejects a symlink leaf outright.
    if (lstatSync(join(root, relative)).isSymbolicLink()) throw refusal("agent_artifact_path_invalid");
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) throw refusal("agent_artifact_path_invalid");
    if (st.size > AGENT_ARTIFACT_LIMITS.fileMaxBytes) throw refusal("agent_artifact_too_large");
    const buffer = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buffer, offset, st.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== st.size) throw refusal("agent_artifact_path_invalid");
    return buffer;
  } catch (error) {
    if (error instanceof inProcess.HostCapabilityError) throw error;
    throw refusal("agent_artifact_path_invalid");
  } finally { if (fd !== null) closeSync(fd); }
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 100);
  return cleaned === "" ? "artifact" : cleaned;
}

/** A run without a workspace (chat-only) can still read what its caller attached, when that is a small text file. */
function inlineText(mediaType: string, bytes: Buffer): string | null {
  if (!/^(text\/|application\/(json|xml|yaml|x-yaml|csv)$|image\/svg\+xml$)/u.test(mediaType) || bytes.length > INLINE_TEXT_MAX_BYTES) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

/** Writes verified bytes under <workspace>/artifacts and returns the relative path. Never replaces a different file. */
function materialize(workspace: string | null, revisionId: string, name: string, bytes: Buffer): string {
  if (workspace === null) throw refusal("agent_artifact_failed");
  const relative = `artifacts/${revisionId.toLowerCase()}-${safeFileName(name)}`;
  try {
    const root = realpathSync(workspace);
    const dir = join(root, "artifacts");
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw refusal("agent_artifact_failed");
    } catch (error) {
      if (error instanceof inProcess.HostCapabilityError) throw error;
      mkdirSync(dir, { mode: 0o700 });
    }
    chmodSync(dir, 0o700);
    const target = join(root, relative);
    try {
      const st = lstatSync(target);
      // Same revision id and same content: already materialized.
      if (st.isFile() && !st.isSymbolicLink() && st.size === bytes.length && sha256Hex(readFileSync(target)) === sha256Hex(bytes)) return relative;
      throw refusal("agent_artifact_failed");
    } catch (error) {
      if (error instanceof inProcess.HostCapabilityError) throw error;
    }
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
      renameSync(temp, target);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* temp may not exist */ }
      throw error;
    }
    return relative;
  } catch (error) {
    if (error instanceof inProcess.HostCapabilityError) throw error;
    throw refusal("agent_artifact_failed");
  }
}

export function createAgentArtifactCapabilityProvider(options: AgentArtifactCapabilityOptions): inProcess.HostCapabilityProvider {
  return {
    provider_id: AGENT_ARTIFACT_PROVIDER_ID, revision: "1", namespace: AGENT_ARTIFACT_NAMESPACE,
    operations: {
      publish: {
        description: "把一份文本、结构化 JSON 或本任务工作目录内的文件登记为不可变的产物版本，返回 artifact 元信息（含 revision_id、sha256）。kind=text 用 text；kind=json 用 data；kind=file 用 path（相对工作目录的路径，只能是普通文件，最大 8 MiB）。修订旧版本用 supersedes_revision_id，派生自某证据用 derived_from_revision_id；source 记录来源（机器、进程、采集时间等）。要给对方一个可打开的详情页时，发布 Markdown（media_type text/markdown）或完整 HTML（text/html，只支持内联样式，不执行脚本）：结果里带 link，把它写进回复即可。详情页适合对方需要慢慢查阅的长证据、大表格或会反复打开的报告；几句话能答清的问题不需要页面。",
        parameters: publishParameters,
      },
      list: {
        description: "列出本任务可读的产物版本（自己发布的、调用方交给你的、你调用的 Agent 返回的）。可按 call_id 或 artifact_id 过滤，limit 最大 200。",
        parameters: { type: "object", additionalProperties: false, properties: { call_id: uuid, artifact_id: uuid, limit: { type: "integer", minimum: 1, maximum: 200 } } },
      },
      describe: {
        description: "查看某个产物版本的元信息（名称、类型、大小、sha256、来源、状态），不读取内容。",
        parameters: { type: "object", additionalProperties: false, required: ["revision_id"], properties: { revision_id: uuid } },
      },
      read: {
        description: "读取某个产物版本：文本返回 text，JSON 返回 data；文件一律会写入本任务工作目录的 artifacts/ 下并返回相对 path（文件无法内联返回，所以即使不传 materialize 也会落盘），之后再用普通工具处理。",
        parameters: { type: "object", additionalProperties: false, required: ["revision_id"], properties: { revision_id: uuid, materialize: { type: "boolean" } } },
      },
      handoff: {
        description: "把你可读的产物版本（你自己发布的、调用方交给你的、你调用的 Agent 返回给你的）交给调用你的任务读取，让它直接拿到原始证据。revision_ids 为 1 到 32 个 revision_id；已交接的重复交接无副作用；没有调用方（你是根任务）或有版本不可读时会被拒绝。返回调用方将看到的版本元信息。",
        parameters: { type: "object", additionalProperties: false, required: ["revision_ids"], properties: { revision_ids: { type: "array", minItems: 1, maxItems: 32, items: uuid } } },
      },
    },
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("agent_artifact_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const originId = context.origin_client_request_id || context.client_request_id;
      const origin = options.runForClientRequestId(originId);
      const record = origin ?? current;
      if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== AGENT_ARTIFACT_PROVIDER_ID ||
        record.personal === null || !record.artifactsEnabled || record.final || record.artifactsBinding === null ||
        record.artifactsBinding.subject_id !== context.subject_id || record.artifactsBinding.subject_revision !== context.subject_revision) {
        throw refusal("agent_artifact_unavailable");
      }
      if (record.cancelled) throw refusal("agent_artifact_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("agent_artifact_timed_out");
      const invocation = agentArtifactInvocationSchema.safeParse({ operation, args });
      if (!invocation.success) {
        // A bad workspace path (absolute, "..") is reported as such; the same call with a plain path would have been valid.
        const a = args as Record<string, unknown>;
        const pathOnly = operation === "publish" && a.kind === "file" && typeof a.path === "string" &&
          agentArtifactInvocationSchema.safeParse({ operation, args: { ...a, path: "x" } }).success;
        throw refusal(pathOnly ? "agent_artifact_path_invalid" : "agent_artifact_invalid_input");
      }
      if (!record.artifactsBinding.grants.some(grant => grant.provider_id === AGENT_ARTIFACT_PROVIDER_ID && grant.operations.includes(operation))) throw refusal("agent_artifact_unavailable");
      const op = invocation.data.operation;
      try {
        let linkArgs: Record<string, unknown> = invocation.data.args;
        if (invocation.data.operation === "publish" && invocation.data.args.kind === "file") {
          const bytes = readWorkspaceFile(options.workspaceDirFor(record.runRef), invocation.data.args.path);
          linkArgs = { ...invocation.data.args, bytes_base64: bytes.toString("base64"), sha256: sha256Hex(bytes) };
        }
        const result = await options.invoke(record.runRef, op, linkArgs, {
          toolCallId: context.call_id, signal: context.signal, deadlineAt: record.deadlineAt,
        });
        if (context.signal.aborted || record.cancelled) throw refusal("agent_artifact_cancelled");
        if (op !== "read") {
          const safe = agentArtifactResultSchemaFor(op).safeParse(result);
          if (!safe.success) throw refusal("agent_artifact_failed");
          if (op !== "publish") return safe.data as Record<string, unknown>;
          return withPageLink(safe.data as { artifact: { revision_id: string; media_type: string } });
        }
        const read = agentArtifactLinkReadResultSchema.safeParse(result);
        if (!read.success) throw refusal("agent_artifact_failed");
        const { artifact, text, data, bytes_base64 } = read.data;
        let out: Record<string, unknown>;
        if (artifact.kind === "file") {
          if (bytes_base64 === undefined) throw refusal("agent_artifact_failed");
          const bytes = Buffer.from(bytes_base64, "base64");
          // The parent's metadata is the reference: bytes that do not match it are never written.
          if (!SHA256.test(artifact.sha256) || bytes.length !== artifact.size_bytes || sha256Hex(bytes) !== artifact.sha256) throw refusal("agent_artifact_failed");
          const workspace = options.workspaceDirFor(record.runRef);
          const inline = workspace === null ? inlineText(artifact.media_type, bytes) : null;
          out = inline === null ? { artifact, path: materialize(workspace, artifact.revision_id, artifact.name, bytes) } : { artifact, text: inline };
        } else if (artifact.kind === "text") {
          if (text === undefined) throw refusal("agent_artifact_failed");
          out = { artifact, text };
        } else {
          if (data === undefined) throw refusal("agent_artifact_failed");
          out = { artifact, data };
        }
        const safe = agentArtifactReadResultSchema.safeParse(out);
        if (!safe.success) throw refusal("agent_artifact_failed");
        return safe.data as Record<string, unknown>;
      } catch (error) {
        if (context.signal.aborted || record.cancelled) throw refusal("agent_artifact_cancelled");
        if (error instanceof inProcess.HostCapabilityError) throw error;
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string" && (AGENT_ARTIFACT_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as AgentArtifactErrorCode);
        if (code === "link_aborted") throw refusal("agent_artifact_cancelled");
        if (code === "link_deadline_exceeded") throw refusal("agent_artifact_timed_out");
        if (code === "link_closed" || code === "link_method_unknown" || code === "link_not_ready" || code === "link_heartbeat_lost") throw refusal("agent_artifact_unavailable");
        throw refusal("agent_artifact_failed");
      }
    },
  };
}
