export interface GenerationMetadataInput {
  modelId: string;
  startedAt: number;
  completedAt: number;
  content: string;
  timeZone?: string;
}

export function formatGenerationMetadata(input: GenerationMetadataInput): string {
  const model = input.modelId.trim() || "未知模型";
  const elapsedMs = Math.max(0, input.completedAt - input.startedAt);
  const duration = elapsedMs < 100
    ? "<0.1 秒"
    : `${(elapsedMs / 1_000).toFixed(1)} 秒`;
  const characters = Array.from(input.content).length;
  const speed = elapsedMs === 0
    ? 0
    : Math.round(characters / (elapsedMs / 1_000));
  const generatedAt = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
  }).format(new Date(input.completedAt));

  return `${model} · ${duration} · ${speed} 字/秒 · 生成于 ${generatedAt}`;
}
