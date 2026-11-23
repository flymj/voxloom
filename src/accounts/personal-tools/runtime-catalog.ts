/**
 * Maps Vox's fixed personal-action catalog onto the Runtime's host-only inspection and policy API.
 * Inspection is read-only: it prepares summaries and reads cached readiness. It never executes,
 * approves, authenticates, or exposes credentials, admission refs or argv.
 */
import { createHash } from "node:crypto";
import {
  registerPersonalInspection,
  type GeneralAgentMode, type GeneralPersonalActionPolicyInput,
  type PersonalInspectionCatalog, type PersonalInspectionRegistration,
} from "@aerie/agent-core/general-personal-tools";
import { listPersonalActions, preparePersonalAction, type PreparedPersonalAction } from "./actions.ts";
import { catalogAction } from "./control-validation.ts";
import { PERSONAL_ACTION_CATALOG_REVISION, type PersonalActionId, type PersonalAccountView, type PersonalTaskPolicy } from "./model.ts";

export const PERSONAL_ADAPTER_ID = "voxloom.personal-actions";

/** Stable key-sorted JSON. Inputs must be JSON values (no undefined, functions or cycles). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/**
 * actions.ts keeps its adapter logic inside preparePersonalAction (a switch) and exposes no per-action
 * definition object. The definition is therefore derived from what is exposed: the descriptor (title,
 * provider, effect, capability, input schema) plus the preparer's output for fixed sentinel probes that
 * cover required-only and all-optional argument shapes. The output carries argv, executable and
 * target/effect summary rules, so any template or target-rule change changes the digest.
 * Sentinel values are constants: no credentials, user data or machine paths.
 */
const PROBES: Record<PersonalActionId, Array<{ label: string; args: Record<string, unknown> }>> = {
  "a1.workitem.get": [{ label: "required", args: { id: "Probe_1" } }],
  "a1.ci.run.get": [{ label: "required", args: { runId: "Probe_1", repository: "group/sub_group/project" } }],
  "acode.project.get": [{ label: "required", args: { repository: "group/project" } }],
  "dws.doc.search": [{ label: "required", args: { query: "probe query" } }, { label: "all", args: { query: "probe query", limit: 7 } }],
  "dws.doc.fetch": [{ label: "id", args: { node: "Probe_1" } }, { label: "url", args: { node: "https://alidocs.dingtalk.com/i/nodes/Probe_1" } }],
  "dws.chat.messages": [{ label: "required", args: { group: "cidProbe==", start: "2026-01-02T03:04:05Z", end: "2026-01-03T03:04:05Z" } },
    { label: "all", args: { group: "cidProbe==", start: "2026-01-02T03:04:05Z", end: "2026-01-03T03:04:05Z", limit: 50 } }],
  "dws.todo.self.create": [{ label: "required", args: { title: "probe title" } },
    { label: "all", args: { title: "probe title", dueAt: "2026-01-02T03:04:05Z" } }],
};

export interface PersonalAdapterDefinition {
  actionId: PersonalActionId;
  descriptor: { title: string; provider: string; effect: string; requiredCapability: string; inputSchema: unknown };
  probes: Array<{
    label: string; executable: string; provider: string; effect: string; argv: string[];
    targetSummary: string; effectSummary: string;
  }>;
}

type Prepare = (actionId: PersonalActionId, args: unknown) => PreparedPersonalAction;

export function personalAdapterDefinition(actionId: PersonalActionId, prepare: Prepare = preparePersonalAction): PersonalAdapterDefinition {
  const d = listPersonalActions().find((item) => item.actionId === actionId);
  if (!d) throw new Error("personal_inspection_invalid");
  return {
    actionId,
    descriptor: { title: d.title, provider: d.provider, effect: d.effect, requiredCapability: d.requiredCapability, inputSchema: d.inputSchema },
    probes: PROBES[actionId].map(({ label, args }) => {
      const p = prepare(actionId, args);
      return { label, executable: p.executable, provider: p.provider, effect: p.effect, argv: [...p.argv],
        targetSummary: p.targetSummary, effectSummary: p.effectSummary };
    }),
  };
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const PRODUCTION_PERSONAL_ACTION_IDS: readonly string[] = ["dws.chat.messages", "dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"];

export function personalInspectionCatalog(supportedActionIds?: readonly string[]): PersonalInspectionCatalog {
  return {
    revision: String(PERSONAL_ACTION_CATALOG_REVISION),
    actions: listPersonalActions().filter(a => supportedActionIds === undefined || supportedActionIds.includes(a.actionId)).map(({ actionId }) => {
      const semantic = catalogAction(actionId);
      return {
        semantic: json(semantic) as unknown as PersonalInspectionCatalog["actions"][number]["semantic"],
        executable: {
          actionId, adapterId: PERSONAL_ADAPTER_ID, adapterRevision: `catalog-${PERSONAL_ACTION_CATALOG_REVISION}`,
          requiredCapability: semantic.requiredCapability,
          implementationDigest: createHash("sha256").update(canonicalJson(personalAdapterDefinition(actionId))).digest("hex"),
        },
      };
    }),
  };
}

/** Trusted run identity from the Runtime host-capability context; never from model arguments. */
export interface PersonalTrustedRunIdentity { runId: string; clientRequestId: string; originClientRequestId: string }
/** Cached, credential-free readiness. Anything beyond these fields is dropped. */
export interface PersonalReadinessView {
  state: PersonalAccountView["state"] | "unknown";
  capabilityReady: boolean;
  reason: string | null;
}
export type PersonalReadinessReader =
  (trusted: PersonalTrustedRunIdentity, actionId: PersonalActionId) => Promise<PersonalReadinessView> | PersonalReadinessView;

export interface VoxInspectionOptions {
  supportedActionIds?: readonly string[];
  readiness: PersonalReadinessReader;
  /** Defaults to preparePersonalAction. Must be a pure preparer: no I/O, execution or credentials. */
  preview?: Prepare;
}
interface InvocationContext { run_id: string; client_request_id: string; origin_client_request_id: string }
type Method = (context: InvocationContext, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

const STATES = new Set(["not_connected", "connected", "expired", "revoking", "unsupported", "unknown"]);
const invalid = (): never => { throw new Error("personal_inspection_invalid"); };
function knownAction(value: unknown): PersonalActionId {
  const found = typeof value === "string" ? listPersonalActions().find((a) => a.actionId === value) : undefined;
  return found ? found.actionId : invalid();
}

/** Exposed for tests; registerVoxPersonalInspection wraps these. */
export function personalInspectionMethods(options: VoxInspectionOptions): { readiness: Method; preview: Method } {
  const prepare = options.preview ?? preparePersonalAction;
  return {
    async readiness(context, args) {
      const actionId = knownAction(args.actionId);
      const view = await options.readiness(
        { runId: context.run_id, clientRequestId: context.client_request_id, originClientRequestId: context.origin_client_request_id }, actionId);
      if (!view || typeof view !== "object" || !STATES.has(view.state) || typeof view.capabilityReady !== "boolean"
        || !(view.reason === null || (typeof view.reason === "string" && view.reason.length <= 512))) return invalid();
      return { actionId, provider: catalogAction(actionId).provider, state: view.state,
        capabilityReady: view.capabilityReady, reason: view.reason };
    },
    async preview(_context, args) {
      const actionId = knownAction(args.actionId);
      let prepared: PreparedPersonalAction;
      try { prepared = prepare(actionId, args.arguments); } catch { return { valid: false, actionId, reason: "invalid_arguments" }; }
      // Summaries only: no argv, argument digest or execution detail.
      return { valid: true, actionId, effect: prepared.effect, approvalClass: catalogAction(actionId).approvalClass,
        targetSummary: prepared.targetSummary, effectSummary: prepared.effectSummary };
    },
  };
}

export function registerVoxPersonalInspection(options: VoxInspectionOptions): PersonalInspectionRegistration {
  const methods = personalInspectionMethods(options);
  return registerPersonalInspection({
    catalog: personalInspectionCatalog(options.supportedActionIds),
    readiness: (context, args) => methods.readiness(context, args),
    preview: (context, args) => methods.preview(context, args),
  });
}

export function generalPolicyInput(policy: PersonalTaskPolicy, mode: GeneralAgentMode = "general", allowedActionIds: readonly string[] = policy.actionIds): GeneralPersonalActionPolicyInput {
  return {
    mode,
    revision: String(policy.revision),
    allowedActionIds: [...allowedActionIds],
    writeActionIds: mode === "controlled_write" ? allowedActionIds.filter((id) => catalogAction(id).effect === "write") : [],
  };
}

/** General default: every catalog action at the current revision. Writes still need caller_exact confirmation. */
export function defaultPersonalTaskPolicy(): PersonalTaskPolicy {
  return { revision: 1, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: listPersonalActions().map((a) => a.actionId).sort() };
}
