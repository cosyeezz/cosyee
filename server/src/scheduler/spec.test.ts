import { describe, expect, it } from 'vitest';
import { ScheduleError, parseJudge, parsePayload, parseSpec } from './spec.js';
import { specInput } from './fixtures.js';

function fails(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ScheduleError);
    expect((error as ScheduleError).code).toBe(code);
    expect((error as ScheduleError).status).toBe(400);
    return;
  }
  throw new Error('应当抛出 ' + code);
}

describe('parseSpec', () => {
  it('最小输入补全默认值', () => {
    expect(parseSpec(specInput())).toMatchObject({
      name: '测试任务', enabled: true, missed: 'skip', judge: { type: 'exit' },
      notify: { on: [], channels: [] }, stop: {},
      payload: { kind: 'script', shell: 'bash', command: 'echo hi' },
    });
  });

  it('missed 默认值：interval 为 skip，cron/once 为 once', () => {
    expect(parseSpec(specInput({ trigger: { type: 'cron', expr: '*/5 * * * *' } })).missed).toBe('once');
    expect(parseSpec(specInput({ trigger: { type: 'once', at: Date.now() + 1000 } })).missed).toBe('once');
    expect(parseSpec(specInput({ missed: 'skip', trigger: { type: 'cron', expr: '0 * * * *' } })).missed).toBe('skip');
  });

  it('非法 cron 返回 bad_cron；其它字段错误返回 bad_spec', () => {
    fails(() => parseSpec(specInput({ trigger: { type: 'cron', expr: 'not a cron' } })), 'bad_cron');
    fails(() => parseSpec(null), 'bad_spec');
    fails(() => parseSpec(specInput({ name: '  ' })), 'bad_spec');
    fails(() => parseSpec(specInput({ trigger: { type: 'weekly' } })), 'bad_spec');
    fails(() => parseSpec(specInput({ trigger: { type: 'interval', everyMs: 1000 } })), 'bad_spec');
    fails(() => parseSpec(specInput({ trigger: { type: 'once', at: 0 } })), 'bad_spec');
    fails(() => parseSpec(specInput({ missed: 'later' })), 'bad_spec');
    fails(() => parseSpec(specInput({ timeoutMs: 0 })), 'bad_spec');
    fails(() => parseSpec(specInput({ enabled: 'yes' })), 'bad_spec');
    fails(() => parseSpec(specInput({ machine: 'bad name!' })), 'bad_spec');
    fails(() => parseSpec(specInput({ stop: { maxRuns: 0 } })), 'bad_spec');
    fails(() => parseSpec(specInput({ notify: { on: ['boom'], channels: [] } })), 'bad_spec');
  });

  it('窗口：HH:MM 格式、星期范围、不可为空数组', () => {
    expect(parseSpec(specInput({ window: { start: '22:00', end: '06:00', days: [1, 2] } })).window)
      .toEqual({ start: '22:00', end: '06:00', days: [1, 2] });
    fails(() => parseSpec(specInput({ window: { start: '9:00', end: '10:00' } })), 'bad_spec');
    fails(() => parseSpec(specInput({ window: { start: '09:00', end: '24:00' } })), 'bad_spec');
    fails(() => parseSpec(specInput({ window: { start: '09:00', end: '10:00', days: [7] } })), 'bad_spec');
    fails(() => parseSpec(specInput({ window: { start: '09:00', end: '10:00', days: [] } })), 'bad_spec');
  });

  it('通知去重；来源会话 spec 自带值优先，其次参数；非法 ID 拒绝', () => {
    const spec = parseSpec(specInput({ notify: { on: ['success', 'success'], channels: ['app', 'app', 'session'] } }), 'sess-1');
    expect(spec.notify).toEqual({ on: ['success'], channels: ['app', 'session'], sessionId: undefined });
    expect(spec.originSessionId).toBe('sess-1');
    expect(parseSpec(specInput({ originSessionId: 'mine' }), 'sess-1').originSessionId).toBe('mine');
    fails(() => parseSpec(specInput(), '../evil'), 'bad_spec');
  });
});

describe('parsePayload', () => {
  it('script：环境变量名与 vaultRefs 校验', () => {
    expect(parsePayload({
      kind: 'script', shell: 'pwsh', command: 'x', env: { A_1: 'v' },
      vaultRefs: [{ itemId: 'item1', key: 'password', env: 'PW' }],
    })).toMatchObject({ kind: 'script', shell: 'pwsh', env: { A_1: 'v' }, vaultRefs: [{ itemId: 'item1', key: 'password', env: 'PW' }] });
    fails(() => parsePayload({ kind: 'script', shell: 'cmd', command: 'x' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'script', shell: 'bash', command: '' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'script', shell: 'bash', command: 'x', env: { '1A': 'v' } }), 'bad_spec');
    fails(() => parsePayload({ kind: 'script', shell: 'bash', command: 'x', env: { A: 'a\0b' } }), 'bad_spec');
    fails(() => parsePayload({ kind: 'script', shell: 'bash', command: 'x', vaultRefs: [{ itemId: 'i', key: 'k', env: 'bad-name' }] }), 'bad_spec');
    fails(() => parsePayload({ kind: 'script', shell: 'bash', command: 'x', vaultRefs: [{ key: 'k', env: 'E' }] }), 'bad_spec');
  });

  it('remind：会话 ID 与内容必填', () => {
    expect(parsePayload({ kind: 'remind', sessionId: 's1', text: '喝水' })).toEqual({ kind: 'remind', sessionId: 's1', text: '喝水' });
    fails(() => parsePayload({ kind: 'remind', text: 'x' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'remind', sessionId: 's1', text: '' }), 'bad_spec');
  });

  it('agent：后端、会话策略、思考强度', () => {
    const kiro = { kind: 'agent', prompt: 'p', cwd: '/w', backend: 'kirocli', session: 'new' };
    expect(parsePayload(kiro)).toMatchObject(kiro);
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) fails(() => parsePayload({ ...kiro, effort }), 'bad_spec');
    expect(parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'claude', session: 'new' }))
      .toMatchObject({ kind: 'agent', backend: 'claude', session: 'new', cwd: '/w' });
    expect(parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'claude', session: 'new', effort: 'max' }))
      .toMatchObject({ effort: 'max' });
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'nope', session: 'new' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'claude', session: 'maybe' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'claude', session: 'new', effort: 'ultra' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'claude', session: 'new', maxRunsPerDay: 0 }), 'bad_spec');
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'claude', session: 'new', readOnly: true }), 'bad_spec');
    expect(parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'codex', session: 'new', readOnly: true })).toMatchObject({ readOnly: true });
    for (const effort of ['none', 'minimal', 'ultra', 'persistent'] as const) {
      expect(parseSpec(specInput({
        payload: { kind: 'agent', prompt: 'p', cwd: '/w', backend: 'codex', session: 'new', effort },
      })).payload).toMatchObject({ backend: 'codex', effort });
    }
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'codex', session: 'new', effort: 'default' }), 'bad_spec');
    fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend: 'codex', session: 'new', effort: 'turbo' }), 'bad_spec');
    for (const backend of ['claude', 'agy', 'codebuddy', 'dsh', 'pi', 'kirocli'] as const) {
      for (const effort of ['none', 'minimal', 'ultra', 'persistent'] as const) {
        fails(() => parsePayload({ kind: 'agent', prompt: 'p', cwd: '/w', backend, session: 'new', effort }), 'bad_spec');
      }
    }
    fails(() => parsePayload({ kind: 'other' }), 'bad_spec');
  });
});

describe('parseJudge', () => {
  it('默认 exit；match 校验正则与标志', () => {
    expect(parseJudge(undefined)).toEqual({ type: 'exit' });
    expect(parseJudge({ type: 'change' })).toEqual({ type: 'change' });
    expect(parseJudge({ type: 'match', pattern: 'ok', flags: 'i' })).toEqual({ type: 'match', pattern: 'ok', flags: 'i' });
    fails(() => parseJudge({ type: 'match', pattern: '(' }), 'bad_spec');
    fails(() => parseJudge({ type: 'match', pattern: 'a', flags: 'zz' }), 'bad_spec');
    fails(() => parseJudge({ type: 'match' }), 'bad_spec');
    fails(() => parseJudge({ type: 'fuzzy' }), 'bad_spec');
  });
});
