/**
 * Parent-side service of agent_artifacts: executes publish / list / describe / read / handoff for one running task against the
 * ArtifactStore with link-level shapes (a file's bytes travel as `bytes_base64` + `sha256`; the executor owns workspace
 * paths). Permission is "the task's own request id has a read grant"; an unreadable revision is indistinguishable from a
 * missing one. Every thrown error is an AgentArtifactError with a fixed code.
 */
import {
  AGENT_ARTIFACT_LIMITS, AgentArtifactError, agentArtifactArgsSchemas, agentArtifactLinkReadResultSchema, agentArtifactHandoffResultSchema, agentArtifactListResultSchema,
  agentArtifactPublishResultSchema, type AgentArtifactExecutionPort, type AgentArtifactOperation,
} from "./agent-artifact-protocol.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { z } from "zod";

export interface AgentArtifactTask { userId: string; requestId: string; isLive: () => boolean }

const fail = (code: ConstructorParameters<typeof AgentArtifactError>[0]): never => { throw new AgentArtifactError(code); };
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const LINK_FILE = z.object({ bytes_base64: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), path: z.string() }).passthrough();

export class AgentArtifactService {
  readonly #store: ArtifactStore;
  readonly #now: () => number;
  constructor(options: { store: ArtifactStore; now?: () => number }) { this.#store = options.store; this.#now = options.now ?? Date.now; }

  port(task: AgentArtifactTask): AgentArtifactExecutionPort {
    return {
      invoke: async (operation, args, context) => {
        try {
          if (context.signal.aborted) fail("agent_artifact_cancelled");
          // Artifacts are written for live tasks only; reads of what a finished task could read stay a store matter.
          if (!task.isLive()) fail("agent_artifact_unavailable");
          return this.#invoke(task, operation, args);
        } catch (error) {
          if (error instanceof AgentArtifactError) throw error;
          throw new AgentArtifactError("agent_artifact_failed");
        }
      },
    };
  }

  #invoke(task: AgentArtifactTask, operation: AgentArtifactOperation, rawArgs: Record<string, unknown>): Record<string, unknown> {
    const store = this.#store;
    switch (operation) {
      case "publish": return this.#publish(task, rawArgs);
      case "list": {
        const parsed = agentArtifactArgsSchemas.list.safeParse(rawArgs);
        if (!parsed.success) return fail("agent_artifact_invalid_input");
        const found = store.list(task.requestId, { ...(parsed.data.call_id === undefined ? {} : { callId: parsed.data.call_id }),
          ...(parsed.data.artifact_id === undefined ? {} : { artifactId: parsed.data.artifact_id }), limit: parsed.data.limit ?? 50 });
        return this.#parse(agentArtifactListResultSchema, { artifacts: found.map(record => store.toView(record, task.requestId)) });
      }
      case "describe": {
        const parsed = agentArtifactArgsSchemas.describe.safeParse(rawArgs);
        if (!parsed.success) return fail("agent_artifact_invalid_input");
        const found = store.describe(task.requestId, parsed.data.revision_id) ?? fail("agent_artifact_not_found");
        return this.#parse(agentArtifactPublishResultSchema, { artifact: store.toView(found, task.requestId) });
      }
      case "handoff": {
        const parsed = agentArtifactArgsSchemas.handoff.safeParse(rawArgs);
        if (!parsed.success) return fail("agent_artifact_invalid_input");
        const handed = store.handoff(task.requestId, parsed.data.revision_ids, this.#now());
        // Views as the receiving caller sees them, so the model learns what its caller will be able to cite.
        return this.#parse(agentArtifactHandoffResultSchema, { handed: handed.records.map(record => store.toView(record, handed.parentRequestId)) });
      }
      case "read": {
        const parsed = agentArtifactArgsSchemas.read.safeParse(rawArgs);
        if (!parsed.success) return fail("agent_artifact_invalid_input");
        const id = parsed.data.revision_id;
        const found = store.describe(task.requestId, id) ?? fail("agent_artifact_not_found");
        const artifact = store.toView(found, task.requestId);
        if (found.kind === "text") return this.#parse(agentArtifactLinkReadResultSchema, { artifact, text: store.readText(task.requestId, id).text });
        if (found.kind === "json") return this.#parse(agentArtifactLinkReadResultSchema, { artifact, data: store.readJson(task.requestId, id).data });
        return this.#parse(agentArtifactLinkReadResultSchema, { artifact, bytes_base64: Buffer.from(store.readBytes(task.requestId, id).bytes).toString("base64") });
      }
    }
  }

  #publish(task: AgentArtifactTask, rawArgs: Record<string, unknown>): Record<string, unknown> {
    const a = rawArgs as Record<string, any>;
    // Validate the shared fields with the model-level schema; a file's link-level payload is checked separately.
    const isFile = a?.kind === "file";
    let file: z.infer<typeof LINK_FILE> | null = null;
    let shared: Record<string, unknown> = a;
    if (isFile) {
      const link = LINK_FILE.safeParse(a);
      if (!link.success) return fail("agent_artifact_invalid_input");
      file = link.data;
      const { bytes_base64: _b, sha256: _s, ...rest } = a;
      shared = rest;
    }
    const parsed = agentArtifactArgsSchemas.publish.safeParse(shared);
    if (!parsed.success) return fail(parsed.error.issues.some(issue => issue.message === "agent_artifact_path_invalid") ? "agent_artifact_path_invalid" : "agent_artifact_invalid_input");
    const args = parsed.data;
    // `remote` is the host's own provenance key for imported content; a model cannot claim it.
    if (args.source !== undefined && Object.hasOwn(args.source, "remote")) return fail("agent_artifact_invalid_input");
    let content: Parameters<ArtifactStore["publish"]>[0]["content"];
    if (args.kind === "text") content = { text: args.text };
    else if (args.kind === "json") content = { data: args.data };
    else {
      const b64 = file!.bytes_base64;
      // Refuse before decoding: base64 expands by 4/3, so the encoded length already bounds the decoded size.
      if (b64.length > Math.ceil(AGENT_ARTIFACT_LIMITS.fileMaxBytes / 3) * 4 + 4 || b64.length % 4 !== 0 || !BASE64.test(b64)) return fail(b64.length > AGENT_ARTIFACT_LIMITS.fileMaxBytes * 2 ? "agent_artifact_too_large" : "agent_artifact_invalid_input");
      const bytes = new Uint8Array(Buffer.from(b64, "base64"));
      if (bytes.byteLength > AGENT_ARTIFACT_LIMITS.fileMaxBytes) return fail("agent_artifact_too_large");
      content = { bytes, sha256: file!.sha256 };
    }
    const record = this.#store.publish({
      userId: task.userId, producerRequestId: task.requestId, kind: args.kind, name: args.name, ...(args.description === undefined ? {} : { description: args.description }),
      mediaType: args.media_type, content, ...(args.source === undefined ? {} : { source: args.source }),
      ...(args.supersedes_revision_id === undefined ? {} : { supersedesRevisionId: args.supersedes_revision_id }),
      ...(args.derived_from_revision_id === undefined ? {} : { derivedFromRevisionId: args.derived_from_revision_id }), now: this.#now(),
    });
    return this.#parse(agentArtifactPublishResultSchema, { artifact: this.#store.toView(record, task.requestId) });
  }

  #parse(schema: z.ZodTypeAny, value: unknown): Record<string, unknown> {
    const result = schema.safeParse(value);
    return result.success ? result.data as Record<string, unknown> : fail("agent_artifact_failed");
  }
}
