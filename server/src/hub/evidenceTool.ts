import type { CosyeeToolResult, CapabilityToolSpec } from '../engine/contract.js';
import type { Artifact } from './contract.js';

type Kind = 'proposal' | 'run';
export type EvidenceTool = (kind: Kind, operationId: string, signal: AbortSignal, current: () => boolean) =>
  Promise<{ kind: Kind; artifact: unknown }>;

export const evidenceName = 'hub_capture';
export function evidenceDefinition(): CapabilityToolSpec {
  return {
    name: evidenceName, category: 'task',
    description: '由宿主采集并登记本任务的证据。提交契约或交付材料时原样引用返回的 artifact；登记不代表测试通过或复审通过。',
    inputSchema: {
      type: 'object', required: ['kind'], additionalProperties: false,
      properties: { kind: { type: 'string', enum: ['proposal', 'run'],
        description: '契约材料选 proposal；执行宿主预设验证并登记日志选 run。必填，不指定命令、路径或标识。' } },
    },
  };
}

export async function captureEvidence(tool: EvidenceTool, args: unknown, operationId: string,
  signal: AbortSignal, current: () => boolean): Promise<CosyeeToolResult> {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Reflect.ownKeys(args).length !== 1) throw new Error();
  const kind = Object.getOwnPropertyDescriptor(args, 'kind')?.value;
  if ((kind !== 'proposal' && kind !== 'run') || signal.aborted || !current()) throw new Error();
  const receipt = await tool(kind, operationId, signal, current);
  // 只投影登记引用，绝不序列化宿主的运行记录或原始日志。
  const { ref, digest } = receipt.artifact as Partial<Artifact>;
  if (receipt.kind !== kind || typeof ref !== 'string' || !ref || ref.trim() !== ref
    || typeof digest !== 'string' || !/^[a-f0-9]{64}$/i.test(digest) || signal.aborted || !current()) throw new Error();
  return { content: [{ type: 'text', text: JSON.stringify({ kind, artifact: { ref, digest } }) }] };
}
