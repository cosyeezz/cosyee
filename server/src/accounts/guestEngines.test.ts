import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { guestProbe } from './guestEngines.js';

function probe(op: Parameters<typeof guestProbe>[1], data: unknown, kind: Parameters<typeof guestProbe>[0] = 'claude') {
  return guestProbe(kind, op, async () => {
    const stdout = new PassThrough();
    const exited = new Promise(resolve => stdout.on('end', () => resolve({ code: 0 })));
    stdout.end(JSON.stringify(data));
    return { child: { stdout }, exited } as never;
  });
}

it('只返回对应操作的字段，额度窗口也重新投影', async () => {
  const identityHash = 'a'.repeat(64);
  const window = { utilization: 50, resets_at: new Date(0).toISOString() };
  const raw = { loggedIn: true, identityHash, secret: 'hidden', ok: true, models: ['foo/bar'], five_hour: { ...window, secret: true } };
  expect(await probe('identity', raw)).toEqual({ loggedIn: true, identityHash });
  expect(await probe('identity', raw, 'api')).toEqual({ loggedIn: true });
  expect(await probe('test', raw)).toEqual({ ok: true });
  expect(await probe('models', raw)).toEqual({ models: raw.models });
  expect(await probe('quota', raw)).toEqual({ five_hour: window });
});

it('Codex 与 Agy 的身份结果保留认证方式和退出状态', async () => {
  const identityHash = 'b'.repeat(64);
  expect(await probe('identity', { loggedIn: true, authMode: 'apiKey', key: 'hidden' }, 'codex')).toEqual({ loggedIn: true, authMode: 'apiKey' });
  expect(await probe('identity', { loggedIn: true, authMode: 'chatgpt', identityHash }, 'codex')).toEqual({ loggedIn: true, authMode: 'chatgpt', identityHash });
  expect(await probe('identity', { loggedIn: false, email: 'hidden' }, 'agy')).toEqual({ loggedIn: false });
  await expect(probe('identity', { loggedIn: true, authMode: 'chatgpt' }, 'codex')).rejects.toThrow('虚拟机账号探测失败');
  await expect(probe('identity', { loggedIn: true, authMode: 'other', identityHash }, 'codex')).rejects.toThrow('虚拟机账号探测失败');
});

it('拒绝错误类型、格式、超限及被截断的尾部', async () => {
  for (const [op, data] of [
    ['identity', { loggedIn: true, identityHash: 'z'.repeat(64) }], ['identity', { loggedIn: 1 }],
    ['test', { ok: 'true' }], ['test', { ok: true, extra: '界'.repeat(65536) }], ['quota', []],
    ['models', { models: Array(501).fill('model') }], ['models', { models: ['a'.repeat(161)] }],
    ['models', { models: [42] }], ['quota', { five_hour: { utilization: 2, resets_at: 'invalid' } }],
  ] as const) await expect(probe(op, data)).rejects.toThrow('虚拟机账号探测失败');
});
