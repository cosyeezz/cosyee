/** agy 冷启动竞态：会话建立时模型配置为空，prompt 立即以文字报这个错 */
const MODEL_NOT_READY = /^(?:⚠️?\s*)?(?:failed to construct executor:\s*(?:unknown model key MODEL_PLACEHOLDER_M\d+:\s*model not found|plan model not specified\b.*)|plan model not specified)$/i;

export function agyModelNotReady(text: string): boolean {
  const lines = text.trim().split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => MODEL_NOT_READY.test(line));
}
