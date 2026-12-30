import { expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { Configuration, type ConfigPorts } from './configure.js';
import { decide, type Held } from './occupancy.js';

function fixture(facts: Held[] = []) {
  let current: SessionConfig = { model: 'sonnet', effort: 'medium' };
  const p: ConfigPorts = {
    guard: () => () => true, read: () => current, engine: vi.fn(() => 'claude' as const), models: vi.fn(),
    save: vi.fn((_, config) => { current = config; }), live: vi.fn(),
    tools: async () => ({ effective: 'next-start', enforced: false }),
  };
  const config = new Configuration(p, () => {
    const decision = decide(facts, 'configure');
    return decision.action === 'reject' ? decision.error : undefined;
  });
  return { p, config };
}

it.each<Held>(['turn', 'compact', 'native-compact', 'handoff', 'switch-account', 'drain', 'replace', { exclusive: '回退' }, 'unknown'])('单改权限不查账号模型，冷会话仅记下次启动配置：%j', async held => {
  const { p, config } = fixture([held]);
  expect(await config.run('s', { permissionMode: 'auto' })).toMatchObject({ status: 'done', configured: {
    fields: { permissionMode: { actual: 'auto', ok: true, effective: 'next-start' } },
  } });
  expect(p.models).not.toHaveBeenCalled();
  expect(p.engine).not.toHaveBeenCalled();
  expect(p.read('s')).toEqual({ model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
});

it.each<Held>(['quota-compact', 'purge'])('多项占用取严：%s', async held => {
  const { p, config } = fixture(['turn', 'switch-account', held]);
  expect(await config.run('s', { model: 'opus' })).toMatchObject({ status: 'failed', code: 409 });
  expect(p.live).not.toHaveBeenCalled();
  expect(p.save).not.toHaveBeenCalled();
});

it.each(['readOnly', 'account', 'title', 'engine', 'systemPrompt', 'resources', 'skills', 'mcp'])('不接收外部字段 %s', async key => {
  const { p, config } = fixture();
  expect(await config.run('s', { model: 'opus', [key]: true })).toMatchObject({ status: 'failed', code: key === 'systemPrompt' ? 422 : 400 });
  expect(p.save).not.toHaveBeenCalled();
});

it('运行中按逐项实际值、错误和生效时机回写，未强制工具不报已生效', async () => {
  const { p, config } = fixture(['turn']);
  p.live = async () => ({ revision: 7, fields: {
    model: { actual: 'opus', effective: 'next-turn' },
    effort: { effective: 'now', error: { code: 'INVALID_ARGUMENT', message: '不支持', retryable: false } },
  } });
  const result = await config.run('s', { model: 'haiku', effort: 'high', tools: { tools: { Read: false } } });
  expect(result).toMatchObject({ status: 'done', configured: { fields: {
    model: { actual: 'opus', ok: true, effective: 'next-turn' }, effort: { ok: false },
    tools: { effective: 'next-start', enforced: false },
  } } });
  expect(p.read('s')).toEqual({ model: 'opus', effort: 'medium' });
});

it('提交前失去会话所有权时不写迟到回执', async () => {
  const { p, config } = fixture();
  let current = true;
  p.guard = () => () => current;
  p.live = async () => {
    current = false;
    return { revision: 3, fields: { model: { actual: 'opus', effective: 'now' } } };
  };
  expect(await config.run('s', { model: 'opus' })).toMatchObject({ status: 'failed', code: 409 });
  expect(p.save).not.toHaveBeenCalled();
});

it('连续修改按会话串行，恢复默认不覆盖刚确认的模型', async () => {
  const { p, config } = fixture();
  const a = config.run('s', { model: 'opus' });
  const b = config.run('s', { effort: null });
  expect(await a).toMatchObject({ configured: { revision: 1 } });
  expect(await b).toMatchObject({ configured: { revision: 2, fields: { effort: { actual: null } } } });
  expect(p.read('s')).toEqual({ model: 'opus', effort: 'default' });
});
