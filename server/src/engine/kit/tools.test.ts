import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CardResult } from './core.js';
import { cardText, kitTools, type KitCardHost } from './tools.js';

const question = {
  question: '选择颜色', header: '颜色', multiSelect: false,
  options: [{ label: '蓝', description: '冷色' }, { label: '红', description: '暖色' }],
};
const questions = [question, { ...question, question: '选择配色', multiSelect: true }];
const meta = { toolUseId: 'tool1' };

it('立即模式将三类卡片交给宿主，下轮送达', async () => {
  const host: KitCardHost = {
    openCard: vi.fn(async () => ({ pending: true as const, id: 'card' })),
    enterPlanMode: vi.fn(),
  };
  const tools = kitTools(host, () => ({}), true);
  const get = (name: string) => tools.find((t) => t.def.name === name)!;
  await get('EnterPlanMode').call({}, meta);
  expect(host.enterPlanMode).toHaveBeenCalledOnce();
  for (const [name, kind, args] of [
    ['AskUserQuestion', 'question', { questions }],
    ['ExitPlanMode', 'plan', { plan: '方案' }],
    ['confirm_intent', 'intent', { understanding: '需求' }],
  ] as const) {
    const result = await get(name).call(args, meta);
    expect(result.content[0].text).toContain('等待用户回应');
    expect(host.openCard).toHaveBeenLastCalledWith({
      kind, deferred: true, ...meta, ...(kind === 'intent' ? args : { input: args }),
    });
  }
  await expect(get('AskUserQuestion').call({ questions: [] }, meta)).rejects.toThrow();
  expect(host.openCard).toHaveBeenCalledTimes(3);
});

it('阻塞模式等待实际回应', async () => {
  let resolve!: (v: CardResult) => void;
  const host: KitCardHost = {
    openCard: vi.fn(() => new Promise<CardResult>((done) => { resolve = done; })),
    enterPlanMode: vi.fn(),
  };
  const intent = kitTools(host, () => ({}), false).find((t) => t.def.name === 'confirm_intent')!;
  const done = vi.fn();
  const pending = intent.call({ understanding: '需求' }, meta).then(done);
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  expect(host.openCard).toHaveBeenCalledWith(expect.objectContaining({ deferred: false }));
  resolve({ outcome: 'corrected', text: '纠正' });
  await pending;
  expect(done.mock.calls[0]![0].content[0].text).toContain('纠正');
});

it('Skill 只按有效清单读取正文，实时应用手动与关闭状态', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-skill-'));
  try {
    const dir = path.join(root, 'skills', 'sample');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: 示例\n---\n正文');
    const modes = { sample: 'on' as 'on' | 'off' | 'user-invocable-only' };
    const tools = kitTools({ openCard: vi.fn(), enterPlanMode: vi.fn() },
      () => ({ configDir: root, pluginDir: root, skillOverrides: modes }), false);
    const skill = tools.find((t) => t.def.name === 'Skill')!;
    const read = () => skill.call({ skill: 'sample' }, meta);
    expect((await read()).content[0].text).toContain('正文');
    modes.sample = 'off';
    await expect(read()).rejects.toThrow();
    modes.sample = 'user-invocable-only';
    await expect(read()).rejects.toThrow();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('卡片结果文案与 cc 一致', () => {
  expect(cardText('question', { behavior: 'allow', updatedInput: { answers: { Q1: 'A1', Q2: 'A2' } } }))
    .toBe('User has answered your questions: "Q1"="A1", "Q2"="A2". You can now continue with the user\'s answers in mind.');
  expect(cardText('intent', { outcome: 'timeout' })).toBe('timeout：倒计时结束用户未反馈，按以上理解执行。');
  expect(cardText('intent', { outcome: 'cancelled' })).toBe('cancelled：本轮已中断。');
});
