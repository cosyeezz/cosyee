import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendHandoff, HANDOFF_BLOCK, planHandoffMessage, stripHandoff, type PendingPrompt } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { stripAdded } from './transcript.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

const SID = '11111111-1111-4111-8111-111111111111';

describe('计划交接文本', () => {
  it('append / strip 往返；CLI 合并多条消息后每处都去掉；没有标记原样返回', () => {
    expect(stripHandoff(appendHandoff('做个计划'))).toBe('做个计划');
    expect(stripHandoff(`${appendHandoff('a')}\n${appendHandoff('b')}`)).toBe('a\nb');
    expect(stripHandoff('a\r\n\r\n' + HANDOFF_BLOCK + ' 尾')).toBe('a 尾');
    expect(stripHandoff('普通消息')).toBe('普通消息');
    expect(HANDOFF_BLOCK).not.toMatch(/cosyee/i);
  });

  it('会话记录读取时连同 skill 正文一起去掉', () => {
    expect(stripAdded(appendHandoff('规划一下'))).toBe('规划一下');
  });

  it('首条消息：计划 + 计划文件 + 会话记录，缺的省略', () => {
    const full = planHandoffMessage({ plan: '\n# 计划\n', planFilePath: '/p/plan.md', transcript: '/t/s.jsonl' });
    expect(full.startsWith('Implement the following plan:\n\n# 计划\n\nThe plan file is at: /p/plan.md\n')).toBe(true);
    expect(full).toContain('read the planning session transcript at: /t/s.jsonl');
    const bare = planHandoffMessage({ plan: '# 计划' });
    expect(bare).not.toContain('plan file is at');
    expect(bare).not.toContain('transcript');
    expect(bare).toContain('"Execution handoff"');
  });
});

describe('Manager.planHandoff', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-handoff-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(prompts: PendingPrompt[], locate: () => Promise<{ file: string } | null> = async () => ({ file: path.join(dir, 's.jsonl') })) {
    const store = new StateStore(path.join(dir, 'state.json'));
    const bound: [string, string][] = [];
    const m = new Manager({
      dots: new DotState(store),
      sessions: { findCwd: async () => dir, locate } as any,
      accounts: { bind: (id: string, acc: string) => bound.push([id, acc]) } as any,
    } as any);
    const anyM = m as any;
    const fake = {
      sessionId: SID, cwd: dir, accountId: 'acc1', interrupted: 0,
      config: { model: 'opus', effort: 'high', permissionMode: 'plan' },
      promptItems: () => prompts,
      interrupt() { fake.interrupted++; },
    };
    anyM.runners.set(SID, fake);
    const sent: any[] = [];
    anyM.sendInternal = (...a: any[]) => sent.push(a);
    return { m, fake, sent, bound };
  }

  it('中断原会话，新会话用 auto、沿用账号和模型，首条消息是计划', async () => {
    const { m, fake, sent, bound } = setup([{ kind: 'plan', id: 'p1', at: 1, plan: '# 计划', planFilePath: '/p/plan.md' }]);
    const res = await m.planHandoff(SID, 'p1');
    expect(res.cwd).toBe(dir);
    expect(res.sessionId).not.toBe(SID);
    expect(fake.interrupted).toBe(1);
    expect(bound).toEqual([[res.sessionId, 'acc1']]);
    expect(sent).toHaveLength(1);
    const [id, cwd, text, config, opts] = sent[0];
    expect([id, cwd]).toEqual([res.sessionId, dir]);
    expect(config).toEqual({ model: 'opus', effort: 'high' });
    expect(opts).toMatchObject({ isNew: true });
    expect(text).toBe(planHandoffMessage({ plan: '# 计划', planFilePath: '/p/plan.md', transcript: path.join(dir, 's.jsonl') }));
  });

  it('计划正文为空时读计划文件；找不到会话记录就省略那一行', async () => {
    const file = path.join(dir, 'plan.md');
    fs.writeFileSync(file, '# 文件里的计划\n');
    const { m, sent } = setup([{ kind: 'plan', id: 'p1', at: 1, plan: '', planFilePath: file }], async () => null);
    await m.planHandoff(SID, 'p1');
    expect(sent[0][2]).toBe(planHandoffMessage({ plan: '# 文件里的计划', planFilePath: file }));
  });

  it('请求已失效 / 不是计划 / 计划为空：报错且不动原会话', async () => {
    const q: PendingPrompt = { kind: 'question', id: 'q1', at: 1, questions: [] };
    const a = setup([q]);
    await expect(a.m.planHandoff(SID, 'q1')).rejects.toMatchObject({ status: 409 });
    await expect(a.m.planHandoff(SID, 'nope')).rejects.toMatchObject({ status: 409 });
    expect(a.fake.interrupted).toBe(0);
    const b = setup([{ kind: 'plan', id: 'p1', at: 1, plan: '  ' }]);
    await expect(b.m.planHandoff(SID, 'p1')).rejects.toMatchObject({ status: 400 });
    expect(b.sent).toHaveLength(0);
  });
});
