import { expect, it, vi } from 'vitest';
import { captureEvidence, evidenceDefinition } from './evidenceTool.js';

const signal = new AbortController().signal;
const artifact = { ref: 'item', digest: 'b'.repeat(64) };

it('清单与执行都仅接受必填 kind，非法输入不启动宿主', async () => {
  expect(evidenceDefinition()).toMatchObject({ name: 'hub_capture', inputSchema: {
    required: ['kind'], additionalProperties: false, properties: { kind: { enum: ['proposal', 'run'] } },
  } });
  const port = vi.fn();
  for (const args of [null, {}, [], { kind: 'other' }, { kind: 'run', command: 'x' },
    { kind: 'proposal', path: 'x' }, { kind: 'run', operationId: 'x' }, { kind: 'run', taskId: 1 }]) {
    await expect(captureEvidence(port, args, 'id', signal, () => true)).rejects.toThrow();
  }
  expect(port).not.toHaveBeenCalled();
});

it.each(['proposal', 'run'] as const)('%s 只返回登记引用，不转发日志或额外字段', async kind => {
  const port = async () => ({ kind, log: 'private', artifact: { ...artifact, bytes: 'private' } });
  expect(await captureEvidence(port, { kind }, 'id', signal, () => true)).toEqual({
    content: [{ type: 'text', text: JSON.stringify({ kind, artifact }) }],
  });
});

it('证据类型不匹配、缺失或登记引用不完整均不报成功', async () => {
  for (const receipt of [{ kind: 'proposal' as const, artifact }, { kind: 'run' as const, artifact: null },
    { kind: 'run' as const, artifact: { ref: 'item' } }]) {
    await expect(captureEvidence(async () => receipt, { kind: 'run' }, 'id', signal, () => true)).rejects.toThrow();
  }
});
