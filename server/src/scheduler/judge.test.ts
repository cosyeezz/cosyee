import { describe, expect, it } from 'vitest';
import { judgeResult, outputFingerprint } from './judge.js';

describe('judgeResult', () => {
  it('exit：原样返回', () => {
    const r = { status: 'fail' as const, summary: '退出码 1', exitCode: 1 };
    expect(judgeResult({ type: 'exit' }, r)).toEqual(r);
  });

  it('match：匹配判 ok，不匹配判 fail（即使退出码为 1）；支持标志', () => {
    const pass = judgeResult({ type: 'match', pattern: 'ALL GOOD', flags: 'i' }, { status: 'fail', output: 'all good', exitCode: 1 });
    expect(pass.status).toBe('ok');
    const miss = judgeResult({ type: 'match', pattern: '^done$' }, { status: 'ok', output: 'not done', exitCode: 0 });
    expect(miss.status).toBe('fail');
    expect(miss.summary).toContain('未匹配');
  });

  it('match：执行本身失败（无退出码且非 ok）时不改判', () => {
    const r = { status: 'fail' as const, summary: '无法启动脚本' };
    expect(judgeResult({ type: 'match', pattern: '.' }, r)).toEqual(r);
  });

  it('report：保留执行器/汇报给出的状态', () => {
    const r = { status: 'attention' as const, summary: '需要关注' };
    expect(judgeResult({ type: 'report' }, r)).toEqual(r);
  });

  it('change：首次与内容变化判 attention，不变判 ok', () => {
    const first = judgeResult({ type: 'change' }, { status: 'ok', output: 'price 100' });
    expect(first).toMatchObject({ status: 'attention', changed: true });
    const same = judgeResult({ type: 'change' }, { status: 'ok', output: 'price 100' }, first.fingerprint);
    expect(same).toMatchObject({ status: 'ok', changed: false, fingerprint: first.fingerprint });
    const diff = judgeResult({ type: 'change' }, { status: 'ok', output: 'price 101' }, first.fingerprint);
    expect(diff).toMatchObject({ status: 'attention', changed: true });
  });

  it('change：失败的运行不更新指纹也不判变化', () => {
    const r = { status: 'fail' as const, output: 'x' };
    expect(judgeResult({ type: 'change' }, r, 'abc')).toEqual(r);
  });

  it('change：无 output 时回退到 summary', () => {
    const a = judgeResult({ type: 'change' }, { status: 'ok', summary: 'A' });
    expect(judgeResult({ type: 'change' }, { status: 'ok', summary: 'A' }, a.fingerprint).changed).toBe(false);
  });
});

describe('outputFingerprint 归一化', () => {
  it('忽略时间戳、UUID、长数字与空白差异', () => {
    const a = 'run at 2026-12-11T10:00:00Z id 123e4567-e89b-12d3-a456-426614174000 pid 12345678\nstatus   up';
    const b = 'run at 2026-12-12 11:22:33.456 id 00000000-0000-0000-0000-000000000000 pid 99999999 status up';
    expect(outputFingerprint(a)).toBe(outputFingerprint(b));
    expect(outputFingerprint('12:34:56 hello')).toBe(outputFingerprint('01:02:03 hello'));
  });

  it('真实内容变化会改变指纹', () => {
    expect(outputFingerprint('status up')).not.toBe(outputFingerprint('status down'));
    expect(outputFingerprint('count 5')).not.toBe(outputFingerprint('count 6'));
  });
});
