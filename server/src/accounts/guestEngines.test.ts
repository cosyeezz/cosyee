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

it('CodeBuddy 只投影身份摘要、昵称和类型，拒绝异常值', async () => {
  const row = { loggedIn: true, identityHash: 'b'.repeat(64), nickname: '小明', type: 'pro' };
  expect(await probe('identity', { ...row, token: 'hidden', authMode: 'apiKey' }, 'codebuddy')).toEqual(row);
  expect(await probe('identity', { ...row, loggedIn: false }, 'codebuddy')).toEqual({ loggedIn: false });
  for (const bad of [{ nickname: 1 }, { nickname: 'x'.repeat(41) }, { type: {} }, { type: 'x'.repeat(31) }, { identityHash: 'bad' }])
    await expect(probe('identity', { ...row, ...bad }, 'codebuddy')).rejects.toThrow('虚拟机账号探测失败');
});

it('Codex 与 Agy 的身份结果保留认证方式和退出状态', async () => {
  const identityHash = 'b'.repeat(64);
  expect(await probe('identity', { loggedIn: true, authMode: 'apiKey', key: 'hidden' }, 'codex')).toEqual({ loggedIn: true, authMode: 'apiKey' });
  expect(await probe('identity', { loggedIn: true, authMode: 'chatgpt', identityHash }, 'codex')).toEqual({ loggedIn: true, authMode: 'chatgpt', identityHash });
  expect(await probe('identity', { loggedIn: false, email: 'hidden' }, 'agy')).toEqual({ loggedIn: false });
  await expect(probe('identity', { loggedIn: true, authMode: 'chatgpt' }, 'codex')).rejects.toThrow('虚拟机账号探测失败');
  await expect(probe('identity', { loggedIn: true, authMode: 'other', identityHash }, 'codex')).rejects.toThrow('虚拟机账号探测失败');
});

it('Pi 与 DSH 只放行声明的模型范围和余额字段', async () => {
  const identityHash = 'c'.repeat(64);
  expect(await probe('identity', { loggedIn: true, key: 'hidden' }, 'pi')).toEqual({ loggedIn: true });
  expect(await probe('identity', { loggedIn: true, identityHash }, 'pi')).toEqual({ loggedIn: true, identityHash });
  expect(await probe('models', { range: 'specified', models: ['a/b'], key: 'hidden' }, 'pi')).toEqual({ range: 'specified', models: ['a/b'] });
  await expect(probe('models', { models: ['a'] }, 'pi')).rejects.toThrow('虚拟机账号探测失败');
  const info = { currency: 'CNY', total_balance: '1.50', granted_balance: null, topped_up_balance: '1.50' };
  expect(await probe('quota', { loggedIn: true, key: 'hidden', balance: { is_available: true, balance_infos: [{ ...info, note: 'hidden' }] } }, 'dsh'))
    .toEqual({ loggedIn: true, balance: { is_available: true, balance_infos: [info] } });
  expect(await probe('quota', { loggedIn: false }, 'dsh')).toEqual({ loggedIn: false });
  await expect(probe('quota', { loggedIn: true, balance: { is_available: true, balance_infos: [{ ...info, total_balance: 'sk-hidden' }] } }, 'dsh')).rejects.toThrow('虚拟机账号探测失败');
});

it('拒绝错误类型、格式、超限及被截断的尾部', async () => {
  for (const [op, data] of [
    ['identity', { loggedIn: true, identityHash: 'z'.repeat(64) }], ['identity', { loggedIn: 1 }],
    ['test', { ok: 'true' }], ['test', { ok: true, extra: '界'.repeat(65536) }], ['quota', []],
    ['models', { models: Array(501).fill('model') }], ['models', { models: ['a'.repeat(161)] }],
    ['models', { models: [42] }], ['quota', { five_hour: { utilization: 2, resets_at: 'invalid' } }],
  ] as const) await expect(probe(op, data)).rejects.toThrow('虚拟机账号探测失败');
});
