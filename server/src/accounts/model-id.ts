/** 上游成功响应中的模型 ID 也可能回显请求地址或认证值。 */
export function safeModelId(id: string, apiKey: string): boolean {
  return !id.includes('://') && !id.includes(apiKey);
}
