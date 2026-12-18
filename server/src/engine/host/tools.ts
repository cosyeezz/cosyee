import type { CosyeeToolCall, CosyeeToolResult, HostServices } from '../contract.js';
import { fault } from '../contract.js';

export type ToolHandler = (
  call: CosyeeToolCall, o?: { signal?: AbortSignal },
) => CosyeeToolResult | Promise<CosyeeToolResult>;

/** 把宿主工具名路由到处理器；未注册的工具抛 UNSUPPORTED，处理器异常转成工具错误结果。 */
export function createToolRouter(handlers: Record<string, ToolHandler>): HostServices['callTool'] {
  return async (call, o) => {
    const handler = Object.hasOwn(handlers, call.name) ? handlers[call.name] : undefined;
    if (!handler) throw fault('UNSUPPORTED', `不支持的工具：${call.name}`);
    try {
      return await handler(call, o);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  };
}
