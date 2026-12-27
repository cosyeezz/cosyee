/** 短于此长度的多为占位值（如 `g`），按子串过滤会误伤 `gpt-4o` 这类正常模型，只比对整串。 */
const MIN_SECRET = 8;

/** 上游成功响应中的模型 ID 也可能回显请求地址或认证值。 */
export function safeModelId(id: string, apiKey: string): boolean {
  if (id.includes('://') || id === apiKey) return false;
  return apiKey.length < MIN_SECRET || !id.includes(apiKey);
}
