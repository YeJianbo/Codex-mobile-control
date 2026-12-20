// 最小模型选择解析，供 vendor subagent-model-label / workflowRunSettings 使用。
// 上游规范串为 providerId/modelId[$reasoningLevel]，这里只做字符串切分，不读模型目录。
export interface ModelSelection {
  providerId?: string;
  modelId?: string;
  reasoningLevel?: string;
}

export function parseModelPickerValue(value: string): ModelSelection {
  const raw = String(value || '');
  const [head, reasoningLevel] = raw.split('$');
  const slash = head.indexOf('/');
  if (slash < 0) return {modelId: head || undefined, ...(reasoningLevel ? {reasoningLevel} : {})};
  return {
    providerId: head.slice(0, slash) || undefined,
    modelId: head.slice(slash + 1) || undefined,
    ...(reasoningLevel ? {reasoningLevel} : {}),
  };
}

export function formatModelPickerValue(ref: ModelSelection | undefined): string {
  if (!ref) return '';
  const base = ref.providerId && ref.modelId ? `${ref.providerId}/${ref.modelId}` : ref.modelId || ref.providerId || '';
  return ref.reasoningLevel ? `${base}$${ref.reasoningLevel}` : base;
}
