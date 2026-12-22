// 引擎工具执行完、结果交给模型之前，问宿主要不要换成截短版。
import type { EngineToolOutput, HostServices } from '../contract.js';

export const RECALL_TOOL = 'mcp__cosyee__tool_result_search';

const LIMIT_MS = 3_000;
/** 低于宿主允许的最小门槛，一定不会截短，不必过一次宿主 */
const SMALL_CHARS = 1_600;

/**
 * 返回截短后的文字，null 表示用原结果。从不抛出，最多等 3 秒。
 * 只处理文字；图片等内容由调用方原样保留。调用前须确认本会话有回查工具。
 */
export async function shorten(host: HostServices, output: Omit<EngineToolOutput, 'content'> & { text: string },
  signal?: AbortSignal): Promise<string | null> {
  const { text, ...rest } = output;
  if (!host.toolResult || text.length < SMALL_CHARS || rest.storedPath || rest.toolName.startsWith('mcp__cosyee__')) return null;
  const own = new AbortController();
  const stop = () => own.abort();
  const timer = setTimeout(stop, LIMIT_MS);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (signal?.aborted) return null;
    const given = new Promise<null>(resolve => own.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const result = await Promise.race([
      host.toolResult({ ...rest, content: [{ type: 'text', text }] }, { signal: own.signal }), given]);
    const next = result?.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
    return next || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
