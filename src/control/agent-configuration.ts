/** Configuration fields shared by create/update; validation and confirmation stay in AdminService. */
export const agentConfigurationProperties = {
  serviceProfile: { type: "object", properties: {
    portrait: { type: "string", enum: ["engineering", "project", "research", "panda", "fox", "cat", "robot"] },
    specialty: { type: "string", maxLength: 60 }, tagline: { type: "string", maxLength: 100 },
    intro: { type: "string", maxLength: 600 }, example: { type: "string", maxLength: 250 },
    strengths: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 40 } },
    whenToCall: { type: "string", maxLength: 300 }, notFor: { type: "string", maxLength: 300 },
    examples: { type: "array", maxItems: 3, items: { type: "string", maxLength: 250 } },
    cardFacts: { type: "string", enum: ["full", "profile"] },
  }, required: ["portrait", "specialty", "tagline", "intro", "example"], additionalProperties: false },
  knowloomKbs: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 256 } },
  mcpServers: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 128 } },
  workspaceDirectories: { type: "array", maxItems: 16, items: { type: "object", properties: {
    kind: { type: "string", enum: ["home", "path"] }, path: { type: "string", maxLength: 1024 },
    access: { type: "string", enum: ["read_only", "read_write"] }, isDefault: { type: "boolean" },
  }, additionalProperties: false } },
  limits: { type: "object", properties: {
    maxConcurrentTasks: { type: ["integer", "null"], minimum: 1 },
    maxChildAgentsPerTask: { type: ["integer", "null"], minimum: 1 },
    maxTaskRuntimeSeconds: { type: ["integer", "null"], minimum: 1 },
    maxChildRuntimeSeconds: { type: ["integer", "null"], minimum: 1 },
    maxToolCallsPerTask: { type: ["integer", "null"], minimum: 1 },
  }, additionalProperties: false },
  continuousTask: { type: "object", properties: { enabled: { type: "boolean" } }, required: ["enabled"], additionalProperties: false },
  discloseKnowledgeSources: { type: "boolean" }, discloseCodePaths: { type: "boolean" },
  thinkingEffort: { type: ["string", "null"], enum: ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", null] },
  memoryModelId: { type: ["string", "null"], maxLength: 200 },
  backupModelId: { type: ["string", "null"], maxLength: 200 },
};

// This order is also used by the v1 create_agent request digest.
const configurationKeys = Object.keys(agentConfigurationProperties);

/** Resolve configuration fields across the flat tool arguments and legacy nested configuration. */
export function agentConfiguration(
  args: Record<string, unknown>,
  options: { includeSkills?: boolean; preserveNested?: boolean } = {},
): Record<string, unknown> {
  const raw = args.configuration;
  const nested = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? raw as Record<string, unknown> : undefined;
  // Lifecycle approvals have historically carried the full nested object through their adapter.
  const patch: Record<string, unknown> = options.preserveNested === true ? { ...nested } : {};
  const fallback = options.preserveNested === true ? undefined : nested;
  const keys = options.includeSkills === true ? [...configurationKeys, "skills"] : configurationKeys;
  for (const key of keys) {
    const value = args[key] !== undefined ? args[key] : fallback?.[key];
    if (value !== undefined) patch[key] = value;
  }
  return patch;
}
