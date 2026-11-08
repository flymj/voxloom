import { agentEditHash } from "../../core/routes.ts";
import { twinCopy } from "./twin-copy.ts";

export interface TwinConfigDraft {
  id: string;
  ownerAccountId: string;
  name: string;
  agentId: string;
  enabled: boolean;
  revision: number;
  defaultAliases: string[];
  additionalInstructions: string;
}

export interface TwinGroupDraft {
  id: string;
  name: string;
  revision: number;
  enabled: boolean;
  replyMode: "approval" | "automatic";
  hostExecutionAuthorized: boolean;
  selfTriggerEnabled: boolean;
  aliasOverride: string[] | null;
  defaultReceiver: boolean;
  role: "observe" | "mention" | "keyword";
  instructions: string;
  monitorEnabled: boolean;
  monitorAction: "owner" | "group" | "prompt";
}

export interface TwinOpenInput {
  owner: string;
  twinId: string;
  name: string;
  agentId: string;
  additionalInstructions: string;
  enabled?: boolean;
  revision?: number;
  defaultAliases?: string[];
  groups?: TwinGroupDraft[];
}

export interface TwinDraftState {
  owner: string;
  twinId: string;
  config: TwinConfigDraft;
  baselineConfig: TwinConfigDraft;
  groups: TwinGroupDraft[];
  baselineGroups: TwinGroupDraft[];
  selectedGroupId: string | null;
  activeTab: "runtime" | "telemetry" | "sharing" | "history";
  epoch: number;
}

export type TwinGroupEdit = Partial<Omit<TwinGroupDraft, "id" | "name" | "revision">>;

const emptyState = (input?: TwinOpenInput): TwinDraftState => {
  const config: TwinConfigDraft = {
    id: input?.twinId ?? "", ownerAccountId: input?.owner ?? "", name: input?.name ?? "",
    agentId: input?.agentId ?? "", enabled: input?.enabled ?? false, revision: input?.revision ?? 1, defaultAliases: structuredClone(input?.defaultAliases ?? []),
    additionalInstructions: input?.additionalInstructions ?? "",
  };
  const groups = structuredClone(input?.groups ?? []);
  return {
    owner: input?.owner ?? "", twinId: input?.twinId ?? "", config,
    baselineConfig: structuredClone(config), groups, baselineGroups: structuredClone(groups),
    selectedGroupId: groups[0]?.id ?? null, activeTab: "runtime", epoch: 0,
  };
};

const groupLabels: Record<keyof Omit<TwinGroupDraft, "id" | "name" | "revision">, string> = {
  enabled: "群消息接收",
  replyMode: "发送方式",
  hostExecutionAuthorized: "本地工作环境权限",
  selfTriggerEnabled: "本人消息",
  aliasOverride: "触发名",
  defaultReceiver: "默认接收分身",
  role: "回复方式",
  instructions: "监测说明",
  monitorEnabled: "内容监测",
  monitorAction: "命中动作",
};

export function createTwinDraftStore() {
  let state = emptyState();
  let suspended: TwinDraftState | null = null;
  const differs = (group: TwinGroupDraft, baseline: TwinGroupDraft | undefined, key: keyof typeof groupLabels): boolean =>
    !baseline || JSON.stringify(group[key]) !== JSON.stringify(baseline[key]);
  const dirtyGroups = (): TwinGroupDraft[] => state.groups.filter(group => {
    const baseline = state.baselineGroups.find(item => item.id === group.id);
    return (Object.keys(groupLabels) as Array<keyof typeof groupLabels>).some(key => differs(group, baseline, key));
  });
  const dirtyItemLabels = (): string[] => {
    const labels: string[] = [];
    if (state.config.name !== state.baselineConfig.name || state.config.agentId !== state.baselineConfig.agentId
      || state.config.enabled !== state.baselineConfig.enabled
      || JSON.stringify(state.config.defaultAliases) !== JSON.stringify(state.baselineConfig.defaultAliases)) {
      labels.push("分身基本设置");
    }
    if (state.config.additionalInstructions !== state.baselineConfig.additionalInstructions) labels.push("分身追加指令");
    for (const group of dirtyGroups()) {
      const baseline = state.baselineGroups.find(item => item.id === group.id);
      for (const key of Object.keys(groupLabels) as Array<keyof typeof groupLabels>) {
        if (differs(group, baseline, key)) labels.push(`${group.name}：${groupLabels[key]}`);
      }
    }
    return labels;
  };
  return {
    open(input: TwinOpenInput): void { state = emptyState(input); suspended = null; },
    isOpenFor(owner: string, twinId: string): boolean { return state.owner === owner && state.twinId === twinId; },
    hasSuspended(): boolean { return suspended !== null; },
    loadServer(input: TwinOpenInput): void {
      const preserve = dirtyItemLabels().length > 0;
      const next = emptyState(input);
      state.owner = next.owner;
      state.twinId = next.twinId;
      state.baselineConfig = next.baselineConfig;
      state.baselineGroups = next.baselineGroups;
      if (!preserve) {
        const selected = state.selectedGroupId && next.groups.some(group => group.id === state.selectedGroupId) ? state.selectedGroupId : next.selectedGroupId;
        state.config = next.config;
        state.groups = next.groups;
        state.selectedGroupId = selected;
        state.activeTab = state.activeTab ?? next.activeTab;
      }
    },
    editName(value: string): void { state.config.name = value; state.epoch++; },
    editAgent(value: string): void { state.config.agentId = value; state.epoch++; },
    editEnabled(value: boolean): void { state.config.enabled = value; state.epoch++; },
    editDefaultAliases(value: string[]): void { state.config.defaultAliases = [...value]; state.epoch++; },
    editAdditionalInstructions(value: string): void { state.config.additionalInstructions = value; state.epoch++; },
    editGroup(id: string, patch: TwinGroupEdit): void {
      const index = state.groups.findIndex(group => group.id === id);
      if (index < 0) throw Error("unknown twin group");
      state.groups[index] = { ...state.groups[index]!, ...patch };
      state.epoch++;
    },
    mergeServerGroup(group: TwinGroupDraft): void {
      const index = state.groups.findIndex(item => item.id === group.id);
      if (index >= 0) state.groups[index] = structuredClone(group);
      else state.groups.push(structuredClone(group));
      state.baselineGroups = [...state.baselineGroups.filter(item => item.id !== group.id), structuredClone(group)];
    },
    revertGroup(id: string): void {
      const index = state.groups.findIndex(group => group.id === id);
      const baseline = state.baselineGroups.find(group => group.id === id);
      if (index >= 0 && baseline) state.groups[index] = structuredClone(baseline);
      state.epoch++;
    },
    selectGroup(id: string): void { state.selectedGroupId = id; },
    selectTab(tab: TwinDraftState["activeTab"]): void { state.activeTab = tab; },
    suspendForAgentNavigation(): string { suspended = structuredClone(state); return agentEditHash(state.config.agentId); },
    restoreSuspended(): void { if (suspended !== null) { state = suspended; suspended = null; } },
    clear(owner: string, twinId: string): void { if (state.owner === owner && state.twinId === twinId) state = emptyState(); },
    dispose(owner: string, twinId: string): void {
      if (state.owner === owner && state.twinId === twinId && suspended === null) {
        state = emptyState();
        sharedDrafts.delete(`${owner}\u0000${twinId}`);
      }
    },
    snapshot(): Readonly<TwinDraftState> { return structuredClone(state); },
    dirtyGroups(): TwinGroupDraft[] { return structuredClone(dirtyGroups()); },
    dirtyItems(): string[] { return dirtyItemLabels(); },
    dirtyText(): string { const labels = dirtyItemLabels(); return labels.length === 0 ? twinCopy.noDirty : twinCopy.dirtySummary(labels); },
    applyAuthoritativeSave(saved: { instance: TwinConfigDraft; groups: TwinGroupDraft[] }): void {
      // The server canonicalizes (trims names, lowercases aliases). Adopt that
      // saved value so a successful save cannot leave a phantom dirty item.
      state.config = structuredClone(saved.instance);
      state.baselineConfig = structuredClone(saved.instance);
      const savedIds = new Set(saved.groups.map(group => group.id));
      state.baselineGroups = [...state.baselineGroups.filter(group => !savedIds.has(group.id)), ...structuredClone(saved.groups)];
      for (const group of saved.groups) {
        const index = state.groups.findIndex(item => item.id === group.id);
        if (index >= 0) state.groups[index] = structuredClone(group);
      }
    },
    /** After a read-only conflict diagnosis, advance the CAS base while keeping
     * every local value so the user's next explicit save can reapply. */
    rebase(input: { revision?: number; groups?: ReadonlyArray<{ id: string; revision: number }> }): void {
      if (input.revision !== undefined) state.config.revision = input.revision;
      for (const group of input.groups ?? []) {
        const current = state.groups.find(item => item.id === group.id);
        if (current) current.revision = group.revision;
      }
    },
    leaveDescription(): string {
      const labels = dirtyItemLabels();
      const lines = labels.slice(0, 3);
      if (labels.length > 3) lines.push(`另有 ${labels.length - 3} 项`);
      return [twinCopy.leavePrefix, ...lines].join("\n");
    },
  };
}

export type TwinDraftStore = ReturnType<typeof createTwinDraftStore>;
type DraftRegistry = typeof globalThis & { __voxloomTwinDraftStores?: Map<string, TwinDraftStore> };
const registry = globalThis as DraftRegistry;
const sharedDrafts = registry.__voxloomTwinDraftStores ??= new Map<string, TwinDraftStore>();
export function sharedTwinDraftStore(owner: string, twinId: string): TwinDraftStore {
  const key = `${owner}\u0000${twinId}`;
  let store = sharedDrafts.get(key);
  if (!store) { store = createTwinDraftStore(); sharedDrafts.set(key, store); }
  return store;
}
