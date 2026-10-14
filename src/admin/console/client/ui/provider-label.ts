/** Use catalog metadata, never infer a provider from a model ID or alias. */
export function providerLabel(id: string, label?: string): string {
  if (!id.trim()) return "供应商未知";
  const name = label?.trim();
  return name && name !== id ? `${name}（${id}）` : id;
}
