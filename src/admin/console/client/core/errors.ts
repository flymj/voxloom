export interface ApiMutationDetails {
  readonly draftPreserved: true;
  readonly selectionChanged: false;
  readonly installedUnselected: readonly { readonly name: string; readonly digest: string }[];
  readonly currentRevision?: number;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: ApiMutationDetails, readonly index?: number, readonly extra?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "ApiError";
  }
}

export function staleScope(): DOMException {
  return new DOMException("请求已失效，请重试。", "AbortError");
}

const messages = Object.freeze({
  platform_models_managed_by_provisions: "请在平台模型供给中管理该配置。",
  shared_provider_managed_by_platform: "平台共享模型及供应商只能在平台供给中管理。",
  model_id_invalid: "模型 ID 须以英文字母或数字开头，只能包含英文字母、数字、点、下划线、冒号和连字符，最多 128 个字符。",
  model_provider_missing: "供应商已不存在，请重新选择供应商。",
  model_upstream_invalid: "请填写上游模型名，最多 500 个字符。",
  model_label_invalid: "显示名称最多 200 个字符。",
  model_format_invalid: "请选择有效的模型 API 格式。",
  model_capabilities_invalid: "模型最多可选 32 项能力，每项标识须为 1 至 64 个字符。",
  model_catalog_unavailable: "暂时无法读取模型目录，本次未提交保存。请重新读取后重试。",
  model_save_unconfirmed: "服务端未能确认保存结果。",
  account_service_unavailable: "账号服务暂时不可用。",
  platform_models_pending: "模型配置尚未生效，请重新读取核对。",
  provider_discovery_failed: "无法读取上游模型列表，请检查地址、凭据及模型列表接口；现有模型未改变。",
  provider_discovery_empty: "上游未返回可识别的模型；现有模型未改变，可手动添加。",
  invalid_default_model: "默认模型不可用，请选择已授权的模型。",
  unauthorized: "登录已失效，请重新登录。",
  account_changed: "帐号已在其他窗口切换，请重新登录。",
  agent_delete_enabled: "请先停用 Agent，再删除。",
  agent_delete_referenced: "Agent 仍被会话、连接、团队、用户组或定时任务引用，请先解除关联。",
  operator_required: "此操作仅供平台操作者使用。",
  revision_conflict: "内容已变化，请核对最新版本。",
  conflict: "内容已变化，请核对最新版本。",
  twin_group_limit: "当前身份最多选择 500 个群；请联系管理员检查群配置。",
  twin_contract_unavailable: "钉钉 DWS 版本不匹配：缺少数字分身所需的命令，请更新或重连 DWS。",
  twin_dws_not_connected: "钉钉 DWS 未连接或身份已变化，请先重新连接 DWS。",
  twin_dws_not_ready: "钉钉 DWS 命令尚未就绪，请稍后重试。",
  twin_dws_busy: "钉钉 DWS 正在处理其他操作，请稍后重试。",
  twin_dws_authority_invalid: "钉钉 DWS 授权已失效，请重新连接 DWS。",
  twin_dws_command_failed: "钉钉 DWS 探测命令执行失败，请检查连接与权限。",
  twin_configuration_committed_unrefreshed: "配置已保存，但运行状态尚未刷新。请刷新运行状态；不要重复提交相同修改。",
  not_found: "请求的资源已不存在。",
  CONFLICT: "内容已变化，请核对最新版本。",
  NOT_FOUND: "请求的资源已不存在。",
  UNAVAILABLE: "操作暂时不可用，请稍后重试。",
  USERNAME_TAKEN: "用户名已被使用，请换一个。",
  INVALID_CREDENTIALS: "用户名或密码不正确，请重新登录。",
  INVALID_INPUT: "请检查输入内容。",
  BINDING_NOT_FOUND: "该钉钉绑定已不存在，请重新读取绑定状态。",
  BINDING_CONFLICT: "该钉钉身份已关联其他账号，请先在原账号中解绑。",
  last_identity: "钉钉自动创建的帐号不能解除最后一个钉钉身份；如需停用请联系管理员。",
  skill_root_invalid_path: "路径必须是规范的绝对路径。",
  skill_root_missing: "目录不存在。",
  skill_root_not_directory: "该路径不是目录。",
  skill_root_symlink: "路径含符号链接，不允许使用。",
  skill_root_private: "不能使用 VoxLoom 私有数据目录或其子目录。",
  skill_root_duplicate: "ID 或路径与其他根目录重复。",
  BINDING_OPERATION_FAILED: "绑定操作结果未确认，请重新读取绑定状态，不要直接重发。",
  skill_invalid: "Skill 内容无效：需要根目录有 SKILL.md（含 name 与 description），且文件数与大小在限制内。",
  skill_exists: "库里已有同名 Skill；在预览中勾选该项的「覆盖」后再安装。",
  skill_source_denied: "该来源不允许使用：主机不在允许列表、协议不是 https，或发生了跨主机跳转。",
  skill_link_invalid: "无法识别这个链接：请粘贴仓库、目录（tree）或 SKILL.md（blob）的 https 链接。",
  skill_ref_not_found: "链接中的分支或标签不存在，请核对后重试。",
  skill_link_not_skill_md: "这个文件链接没有指向 SKILL.md，请改为指向 SKILL.md 或它所在的目录。",
  skill_source_unreachable: "无法访问这个来源，可能是私有仓库。可以下载 ZIP 后改用「上传」。",
  skill_source_unavailable: "无法读取来源：请确认链接、分支和子目录；私有仓库可以下载 ZIP 后改用「上传」。",
  preview_expired: "预览已过期（5 分钟有效），请重新预览。",
  preview_changed: "来源内容在预览之后发生了变化，请重新预览。",
  skill_update_unavailable: "这个 Skill 没有可更新的来源（不是从链接导入，或来源中已找不到它），请重新导入。",
  skill_archive_invalid: "压缩包无效：只支持 .zip、.tar.gz、.tgz，且不能含越界路径、符号链接或过大的文件。",
  skill_not_found: "库里没有这个 Skill，请重新读取。",
  payload_too_large: "上传内容超过 64 MiB 上限。",
  upload_invalid: "上传内容无法识别，请重新选择文件。",
  multipart_required: "上传格式不正确，请重试。",
  owner_forbidden: "只能管理自己的 Skill 库。",
  owner_invalid: "库的归属无效，请重新选择。",
  grant_invalid: "共享的 Skill 设置无效，请重新选择。",
  grant_not_found: "该共享已不存在，请重新读取。",
  grant_conflict: "该群已有来自同一来源的 Skill 共享，请重新读取。",
  grant_revision_conflict: "该共享已被修改，请重新读取后再试。",
  grant_audience_invalid: "仅钉钉群会话（非单聊、未解绑）可共享 Skill。",
  grant_principal_invalid: "来源必须是已启用的账号。",
  grant_family_not_enforced: "暂不支持这种共享类型。",
  grant_forbidden: "没有权限执行这个共享操作。",
  // --- V4 我的账号 / 设置 ---
  invalid_request: "填写的内容无效，请检查后重试。",
  settings_unavailable: "设置暂时无法读取，请重新读取。",
  integrations_unavailable: "个人集成暂时无法读取，请重新读取。",
  // --- end V4 ---
});

const skillMessages = Object.freeze({
  invalid_request: "技能配置参数无效，请检查后重试。",
  agent_not_found: "Agent 已不存在，请重新读取。",
  local_skills_unsupported: "该 Agent 不支持本地 Skill。",
  source_denied: "来源不在当前账号的授权范围内。",
  source_unavailable: "来源目录不可用，请重新浏览。",
  source_changed: "来源内容已变化，请重新扫描并确认版本。",
  skill_conflict: "存在同名不同版本的 Skill，请明确选择。",
  skill_limit: "已选 Skill 超过上限，请减少选择。",
  overwrite_required: "覆盖同名 Skill 需要明确确认。",
  retained_invalid: "保留的 Skill 快照不可用，请重新读取。",
  inspection_limit: "来源扫描超过上限，请缩小范围。",
  request_cancelled: "技能应用已中止，草稿已保留。",
  prepare_failed: "技能准备失败，选择未保存。",
  install_failed: "技能安装未全部完成，请核对已安装但未启用的项目。",
  scope_invalid: "技能选择未通过校验，请重新读取。",
  revision_conflict: "内容已变化，请核对最新版本。",
  apply_failed: "技能配置未保存，草稿已保留。",
});

function skillMutationError(status: number, value: unknown): ApiError | null {
  if (status < 400 || status > 599 || status === 401 || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.code !== "string" || !Object.hasOwn(skillMessages, row.code) || row.draftPreserved !== true ||
    row.selectionChanged !== false || !Array.isArray(row.installedUnselected) || row.installedUnselected.length > 64) return null;
  const refs: Array<{ name: string; digest: string }> = [];
  const seen = new Set<string>();
  for (const item of row.installedUnselected) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const ref = item as Record<string, unknown>;
    if (typeof ref.name !== "string" || ref.name.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(ref.name) ||
      typeof ref.digest !== "string" || !/^[0-9a-f]{64}$/u.test(ref.digest) || seen.has(ref.name)) return null;
    seen.add(ref.name); refs.push(Object.freeze({ name: ref.name, digest: ref.digest }));
  }
  if (row.currentRevision !== undefined && (typeof row.currentRevision !== "number" || !Number.isSafeInteger(row.currentRevision) || row.currentRevision < 1)) return null;
  const details: ApiMutationDetails = Object.freeze({
    draftPreserved: true, selectionChanged: false, installedUnselected: Object.freeze(refs),
    ...(row.currentRevision === undefined ? {} : { currentRevision: row.currentRevision as number }),
  });
  return new ApiError(status, row.code, skillMessages[row.code as keyof typeof skillMessages], details);
}

/** Agent configuration assistant codes. Their bodies carry facts the page renders itself (`items`, `fields`), kept as inert data. */
const assistantMessages = Object.freeze({
  confirmation_required: "这次修改包含需要确认的项目，请逐项确认。",
  assistant_field_not_allowed: "修改包含配置助手不能修改的字段。",
  assistant_unavailable: "配置助手在当前环境不可用。",
  assistant_model_unavailable: "该 Agent 的模型无法用于配置助手。",
  assistant_failed: "配置助手调用模型失败，请稍后重试。",
});
function assistantError(status: number, payload: unknown): ApiError | null {
  if (status < 400 || status > 599 || status === 401 || !payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  if (typeof row.code !== "string" || !Object.hasOwn(assistantMessages, row.code)) return null;
  const extra: Record<string, unknown> = {};
  if (Array.isArray(row.items)) extra.items = structuredClone(row.items.slice(0, 200));
  if (Array.isArray(row.fields)) extra.fields = row.fields.filter((item): item is string => typeof item === "string").slice(0, 50);
  if (Array.isArray(row.changes)) extra.changes = row.changes.filter((item): item is string => typeof item === "string" && item.length <= 300).slice(0, 50);
  return new ApiError(status, row.code, assistantMessages[row.code as keyof typeof assistantMessages], undefined, undefined, Object.freeze(extra));
}

/** MCP service codes. Server text is never shown; `agents` names the Agents blocking a delete. */
const mcpMessages = Object.freeze({
  in_use: "该 MCP 服务仍被助手使用，请先在助手中取消关联。",
  flow_expired: "授权流程已过期，请重新开始授权。",
  already_exists: "该标识的 MCP 服务已存在。",
  limit_reached: "MCP 服务数量已达上限。",
  unsupported: "该 MCP 服务不支持此操作（例如没有配置无头授权端点）。",
  mcp_server_unknown: "所选 MCP 服务不存在或不可用，请刷新后重新选择。",
  headless_code_rejected: "授权码被拒绝，请确认授权码有效且未被使用过。",
  headless_response_unrecognised: "授权服务的响应无法识别，请检查无头授权端点配置。",
  invalid_code: "授权码无效，请重新开始授权。",
  unreachable: "无法连接到 MCP 服务，请检查地址和网络。",
});
function mcpError(status: number, payload: unknown): ApiError | null {
  if (status < 400 || status > 599 || status === 401 || !payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  if (typeof row.code !== "string") return null;
  if (Object.hasOwn(mcpMessages, row.code)) {
    const extra: Record<string, unknown> = {};
    if (Array.isArray(row.agents)) extra.agents = row.agents.slice(0, 50).map(item => {
      const agent = item as { displayName?: unknown; agentId?: unknown } | null;
      return String(typeof item === "string" ? item : agent?.displayName || agent?.agentId || "").slice(0, 200);
    }).filter(Boolean);
    return new ApiError(status, row.code, mcpMessages[row.code as keyof typeof mcpMessages], undefined, undefined, Object.freeze(extra));
  }
  if (status === 422 && /^[a-z_]{1,48}$/u.test(row.code)) return new ApiError(422, row.code, "凭证验证失败，请检查后重试。");
  return null;
}

/** Group-shared MCP tool codes. A confirmation carries the server's preview text as inert data. */
const sharedMcpMessages = Object.freeze({
  shared_mcp_invalid: "共享设置无效，请检查所选服务与工具。",
  shared_mcp_server_unknown: "所选 MCP 服务不存在或不可共享，请刷新后重选。",
  shared_mcp_not_authenticated: "所选 MCP 服务尚未授权，请先在 MCP 页面完成授权。",
  shared_mcp_upstream_unavailable: "无法读取该服务当前的工具列表，请稍后重试。",
  shared_mcp_tool_unknown: "所选工具已不在该服务的工具列表中，请重新读取工具。",
  shared_mcp_tool_not_read_only: "只能共享只读工具；所选工具不是只读。",
  shared_mcp_tool_not_write: "所选工具不是可在群内确认后执行的写工具。",
  shared_mcp_server_read_only: "该服务为只读，需先在「MCP 服务」中开启写入，才能共享其写工具。",
  shared_mcp_direct_conversation: "单聊不能启用群共享工具。",
  group_share_invalid: "群共享设置无效，请重新选择共享方式。",
  group_share_source_invalid: "来源账号无效或已停用，请重新选择。",
  group_share_source_must_be_host: "账号自己的会话只能共享本人的能力。",
  group_share_plugin_not_installed: "所选插件未被来源账号安装，请刷新后重选。",
  group_share_direct_conversation: "单聊不能启用群共享。",
  group_share_provider_unsupported: "仅钉钉群会话支持群共享。",
  group_share_unavailable: "当前环境无法解析共享的来源账号，不能启用群共享。",
  shared_mcp_provider_unsupported: "仅钉钉群会话支持群共享工具。",
});
function sharedMcpError(status: number, payload: unknown): ApiError | null {
  if (status < 400 || status > 599 || status === 401 || !payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  if (typeof row.code !== "string") return null;
  if (Object.hasOwn(sharedMcpMessages, row.code)) return new ApiError(status, row.code, sharedMcpMessages[row.code as keyof typeof sharedMcpMessages]);
  const details = row.details as Record<string, unknown> | null | undefined;
  if (row.code === "confirmation_required" && status === 409 && details && typeof details === "object" && typeof details.preview === "string") {
    const changes = Array.isArray(details.changes) ? details.changes.filter((item): item is string => typeof item === "string" && item.length <= 300).slice(0, 50) : [];
    return new ApiError(409, "confirmation_required", "需要先确认群共享的影响。", undefined, undefined, Object.freeze({ preview: details.preview.slice(0, 2000), changes }));
  }
  return null;
}

/** One-click knowledge base creation codes (src/knowledge/kb-create). `received`, `details` and `limits` ride along as inert data. */
const kbCreateMessages = Object.freeze({
  limit_exceeded: "超过上限：总量 1 GiB、5000 个文件、单个文件 16 MiB。",
  unsupported_type: "有文件格式暂不支持，请取消勾选或移除后重试。",
  insufficient_disk: "服务器磁盘空间不足，暂时无法接收这批文件。",
  job_active: "已有一个知识库正在创建，请等它完成后再新建。",
  offset_mismatch: "上传位置与服务器不一致，将从服务器已收到的位置继续。",
  upload_incomplete: "还有文件没有传完，请继续上传。",
  dws_login_required: "需要先登录钉钉（DWS）才能读取文档。",
  dingtalk_unavailable: "钉钉文档来源暂不可用，请稍后重试或改用上传。",
  dingtalk_failed: "读取钉钉失败，请稍后重试。",
});
function kbCreateError(status: number, payload: unknown): ApiError | null {
  if (status < 400 || status > 599 || status === 401 || !payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  if (typeof row.code !== "string" || !Object.hasOwn(kbCreateMessages, row.code)) return null;
  const extra: Record<string, unknown> = {};
  if (typeof row.received === "number" && Number.isSafeInteger(row.received) && row.received >= 0) extra.received = row.received;
  if (Array.isArray(row.details)) extra.details = row.details.slice(0, 200).flatMap(item => {
    const d = item as { relPath?: unknown; reason?: unknown } | null;
    return d && typeof d.relPath === "string" && typeof d.reason === "string" ? [{ relPath: d.relPath.slice(0, 1024), reason: d.reason.slice(0, 64) }] : [];
  });
  return new ApiError(status, row.code, kbCreateMessages[row.code as keyof typeof kbCreateMessages], undefined, undefined, Object.freeze(extra));
}

export function responseError(status: number, payload: unknown): ApiError {
  if (payload && typeof payload === "object" && (payload as {code?:unknown}).code === "platform_model_in_use") {
    const refs = (payload as {references?:unknown}).references;
    const labels = Array.isArray(refs) ? refs.slice(0,50).flatMap(ref => {
      if(!ref || typeof ref!=="object" || !["agent","session","queued_attempt","pinned_agent_revision","tenant_agent"].includes(ref.kind) || typeof ref.id!=="string" || typeof ref.modelId!=="string")return [];
      return [`${ref.kind}: ${ref.id.slice(0,200)}（${ref.modelId.slice(0,200)}）`];
    }) : [];
    const references = Array.isArray(refs) ? refs.flatMap(ref => {
      if (!ref || typeof ref !== "object" || !["agent","session","queued_attempt","pinned_agent_revision","tenant_agent"].includes(ref.kind) || typeof ref.id !== "string" || typeof ref.modelId !== "string") return [];
      return [{kind:ref.kind,id:ref.id,modelId:ref.modelId}];
    }) : [];
    return new ApiError(status,"platform_model_in_use","模型仍被引用，请先调整："+labels.join("；"),undefined,undefined,Object.freeze({references}));
  }

  const kbCreate = kbCreateError(status, payload);
  if (kbCreate !== null) return kbCreate;
  const shared = sharedMcpError(status, payload);
  if (shared !== null) return shared;
  const assistant = assistantError(status, payload);
  if (assistant !== null) return assistant;
  const mcp = mcpError(status, payload);
  if (mcp !== null) return mcp;
  const skillError = skillMutationError(status, payload);
  if (skillError !== null) return skillError;
  const raw = payload !== null && typeof payload === "object" ? (payload as { code?: unknown }).code : undefined;
  const rawIndex = payload !== null && typeof payload === "object" ? (payload as { index?: unknown }).index : undefined;
  const index = typeof rawIndex === "number" && Number.isSafeInteger(rawIndex) && rawIndex >= 0 ? rawIndex : undefined;
  // An allowlisted server code wins over the 401 default: the auth endpoints
  // report wrong passwords at status 401, and telling the
  // user their login expired when the password was wrong misdirects them.
  const allowlisted = typeof raw === "string" && Object.hasOwn(messages, raw) ? raw : undefined;
  const code = allowlisted ?? (status === 401 ? "unauthorized" : raw);
  if (typeof code === "string" && Object.hasOwn(messages, code)) {
    return new ApiError(status, code, messages[code as keyof typeof messages], undefined, index);
  }
  return new ApiError(status, "request_failed", "操作未完成，请稍后重试。");
}
