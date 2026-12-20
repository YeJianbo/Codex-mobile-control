// 最小 provider/模型文案，供 vendor subagent-model-label 使用。
// 上游会过滤 Z.ai/BigModel 内置连接名前缀；本地模型形如 harness::model，这里只做展示拼接。
export function formatProviderModelLabel(
  providerId: string | undefined,
  providerName: string | undefined,
  modelName: string,
): string {
  const name = String(modelName || '');
  const provider = String(providerName || '').trim();
  if (!provider) return name;
  // 内置通道名不拼进文案，避免重复。
  if (providerId && /^(zai|bigmodel)[-_]/i.test(providerId)) return name;
  return `${provider}/${name}`;
}
