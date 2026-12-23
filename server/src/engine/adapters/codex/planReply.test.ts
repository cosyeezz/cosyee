import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLAN_APPROVED_NOTE } from '../../../claude/notices.js';
import { fixture, mcp, prompt } from './common/fixture.js';
import { Bridge } from './common/resources.js';

const SKIP_DEFAULT = 'The user chose not to answer these questions. Continue with your best judgment.';
const REVISE_EMPTY = 'The user did not approve the plan. Revise the plan, or ask the user what to change.';
const REVISE_FILES_NOTE = '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.';

async function mcpUrl(type: 'codex' | 'agy', f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const wire = await f.wire();
  if (type === 'codex') {
    const start = wire.find(l => l.method === 'thread/start');
    return start!.params.config['mcp_servers.cosyee'].url as string;
  }
  const init = wire.find(l => l.method === 'session/new');
  return init!.params.mcpServers[0].url as string;
}

describe('Codex 与 Agy 的计划意见、跳过、批准与提问清洗', () => {
  it.each(['codex', 'agy'] as const)('%s ExitPlanMode：修改意见（普通、带 @"路径"、空意见）、跳过、批准均回传 main 原文且批准说明只出现一次', async type => {
    const f = await fixture(type);
    const s = await f.start();
    const url = await mcpUrl(type, f);
    // 启动一个在途回合使 bridge.turnId 激活
    await s.prompt(prompt(type === 'codex' ? 'hold' : 'wait-model'));
    await s.plan!(true);

    // 1. 普通修改意见
    const revisePlainCall = mcp(url, 'tools/call', { name: 'ExitPlanMode', arguments: { plan: '方案一' } });
    const req1 = await f.wait('request', 1);
    expect(req1).toMatchObject({ kind: 'plan', plan: '方案一' });
    expect(await s.reply(req1.requestId, { kind: 'revise', feedback: '先补单测再改实现' })).toEqual({ ok: true });
    const res1 = await revisePlainCall;
    expect(res1.isError).toBe(false);
    expect(res1.content[0].text).toBe('The user did not approve the plan. Their feedback:\n先补单测再改实现');

    // 2. 带 @"路径" 的修改意见
    const reviseFileCall = mcp(url, 'tools/call', { name: 'ExitPlanMode', arguments: { plan: '方案二' } });
    const req2 = await f.wait('request', 2);
    expect(await s.reply(req2.requestId, { kind: 'revise', feedback: '参考 @"docs/plan.md" 调整' })).toEqual({ ok: true });
    const res2 = await reviseFileCall;
    expect(res2.isError).toBe(false);
    expect(res2.content[0].text).toBe(
      'The user did not approve the plan. Their feedback:\n参考 @"docs/plan.md" 调整' + REVISE_FILES_NOTE,
    );

    // 3. 空/纯空白修改意见
    const reviseEmptyCall = mcp(url, 'tools/call', { name: 'ExitPlanMode', arguments: { plan: '方案三' } });
    const req3 = await f.wait('request', 3);
    expect(await s.reply(req3.requestId, { kind: 'revise', feedback: '   \n\t  ' })).toEqual({ ok: true });
    const res3 = await reviseEmptyCall;
    expect(res3.isError).toBe(false);
    expect(res3.content[0].text).toBe(REVISE_EMPTY);

    // 4. 跳过
    const skipCall = mcp(url, 'tools/call', { name: 'ExitPlanMode', arguments: { plan: '方案四' } });
    const req4 = await f.wait('request', 4);
    expect(await s.reply(req4.requestId, { kind: 'skip' })).toEqual({ ok: true });
    const res4 = await skipCall;
    expect(res4.isError).toBe(false);
    expect(res4.content[0].text).toBe(SKIP_DEFAULT);

    // 5. 批准：回传 PLAN_APPROVED_NOTE 且仅出现一次，并切回 auto
    const approveCall = mcp(url, 'tools/call', { name: 'ExitPlanMode', arguments: { plan: '最终方案' } });
    const req5 = await f.wait('request', 5);
    expect(await s.reply(req5.requestId, { kind: 'approve' })).toEqual({ ok: true });
    const res5 = await approveCall;
    expect(res5.isError).toBe(false);
    expect(res5.content[0].text).toBe(PLAN_APPROVED_NOTE);
    expect(res5.content[0].text.split(PLAN_APPROVED_NOTE).length - 1).toBe(1);
    expect(f.events.filter(e => e.kind === 'settings').at(-1)?.data).toMatchObject({ permissionMode: 'auto' });

    await s.close();
  });

  it('Codex AskUserQuestion：经 sanitizeQuestions 清洗并回传 main 回答/跳过文案；清洗后为空不弹卡且立即回复模型', async () => {
    const f = await fixture('codex');
    const s = await f.start();
    const url = await mcpUrl('codex', f);
    await s.prompt(prompt('hold'));

    // 1. 清洗后为空：不弹卡片，模型立即收到错误回复，不一直等
    const emptyRes = await Promise.race([
      mcp(url, 'tools/call', {
        name: 'AskUserQuestion',
        arguments: {
          questions: [
            null,
            { question: 123, options: [{ label: 'A' }] },
            { question: '缺 options' },
          ],
        },
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('空问题卡住未及时回复模型')), 1000)),
    ]);
    expect(emptyRes.isError).toBe(true);
    expect(emptyRes.content[0].text).toBeTruthy();
    expect(f.events.filter(e => e.kind === 'request')).toHaveLength(0);

    // 2. 混合有效与畸形项：只下发清洗后的有效问题与选项，答复回传 main 格式
    const askCall = mcp(url, 'tools/call', {
      name: 'AskUserQuestion',
      arguments: {
        questions: [
          { question: 42, options: [] },
          {
            question: '选哪项？',
            header: '选择',
            multiSelect: 'yes',
            extraField: 'should-drop',
            options: [
              { label: 123, description: '坏选项' },
              { label: '甲', description: '首选', preview: 'ignored' },
              { label: '乙', description: 999 },
            ],
          },
        ],
      },
    });
    const req1 = await f.wait('request', 1);
    expect(req1).toMatchObject({
      kind: 'question',
      questions: [
        {
          question: '选哪项？',
          header: '选择',
          options: [
            { label: '甲', description: '首选' },
            { label: '乙' },
          ],
        },
      ],
    });
    if (req1.kind !== 'question') throw new Error('expected question request');
    expect('multiSelect' in req1.questions[0]).toBe(false);
    expect('extraField' in (req1.questions[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(await s.reply(req1.requestId, { kind: 'answer', answers: { '选哪项？': '甲' } })).toEqual({ ok: true });
    const askRes = await askCall;
    expect(askRes.isError).toBe(false);
    expect(askRes.content[0].text).toBe(
      'User has answered your questions: "选哪项？"="甲". You can now continue with the user\'s answers in mind.',
    );

    // 3. 跳过提问：回传 main 默认跳过文案
    const skipAskCall = mcp(url, 'tools/call', {
      name: 'AskUserQuestion',
      arguments: { questions: [{ question: '要继续吗？', options: [{ label: '是' }] }] },
    });
    const req2 = await f.wait('request', 2);
    expect(await s.reply(req2.requestId, { kind: 'skip' })).toEqual({ ok: true });
    const skipRes = await skipAskCall;
    expect(skipRes.isError).toBe(false);
    expect(skipRes.content[0].text).toBe(SKIP_DEFAULT);

    await s.close();
  });

  it('Agy elicitation 提问：清洗畸形字段；清洗后无有效问题时不弹空卡直接 decline，正常提问跳过返回 cancel', async () => {
    const f = await fixture('agy');
    const emitted: unknown[] = [];
    const bridge = new Bridge('agy', f.ctx, f.spec, e => emitted.push(e));
    bridge.turnId = 't1';

    // 非字符串 description/title 导致清洗后无有效问题：不弹卡直接 decline
    const emptyElicit = await Promise.race([
      bridge.elicit({
        requestedSchema: {
          properties: {
            q1: { title: 123, description: { bad: true }, oneOf: [{ const: '1', title: 456 }] },
          },
        },
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('畸形 elicitation 卡住未及时返回')), 1000)),
    ]);
    expect(emptyElicit).toEqual({ action: 'decline' });
    expect(emitted).toHaveLength(0);

    // 有效 elicitation（经真实 Agy 适配器 + 假 CLI）：跳过返回 cancel，模型立即收到结束
    const s = await f.start();
    await s.prompt(prompt('ask'));
    const q = await f.wait('request', 1);
    expect(q.kind).toBe('question');
    expect(await s.reply(q.requestId, { kind: 'skip' })).toEqual({ ok: true });
    expect((await f.wait('turn.end', 1)).text).toContain('"action":"cancel"');

    await s.close();
  });
});

describe('旧断言在新引擎 Codex 的等价用例（codex.test.ts:323-332 与 526-539）', () => {
  it('等价 codex.test.ts:323-332：进程退出结束错误轮，下一轮重新启动并恢复同一线程', async () => {
    const f = await fixture('codex');
    const s = await f.start();
    const native = s.native!;

    await s.prompt(prompt('crash'));
    expect(await f.wait('turn.end', 1)).toMatchObject({ outcome: 'error' });
    await f.wait('exit', 1);

    // 重新启动并绑定同一原生线程，发 thread/resume 且下一轮成功收尾
    const resumed = await f.start({ native });
    expect(resumed.native).toEqual(native);
    await resumed.prompt(prompt('next'));
    expect(await f.wait('turn.end', 2)).toMatchObject({ outcome: 'ok' });
    const threadMethods = (await f.wire()).filter(r => String(r.method).startsWith('thread/')).map(r => r.method);
    expect(threadMethods).toEqual(['thread/start', 'thread/resume']);
    await resumed.close();
  });

  it('等价 codex.test.ts:526-539：原生回退失败不破坏绑定与用量，后续可继续对话并分叉', async () => {
    const f = await fixture('codex');
    const s = await f.start();
    const native = s.native!;

    await s.prompt(prompt('first'));
    await f.wait('turn.end', 1);
    await s.prompt(prompt('second'));
    await f.wait('turn.end', 2);
    const contextBefore = await s.context!();
    expect(contextBefore).toMatchObject({ usedTokens: 120, windowTokens: 400000 });

    // 让假 CLI 拒绝 thread/revert
    await writeFile(path.join(f.spec.cwd, 'reject-revert'), '');
    await expect(s.rewind!({ anchor: 'turn-2', dropTurns: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // 原生绑定与上下文用量未被破坏，后续能继续对话并分叉
    expect(s.native).toEqual(native);
    expect(await s.context!()).toEqual(contextBefore);
    await s.prompt(prompt('new'));
    expect(await f.wait('turn.end', 3)).toMatchObject({ outcome: 'ok' });
    expect(await s.fork!({ anchor: 'turn-3', dropTurns: 0 })).toMatchObject({ id: 'fork-test' });
    expect((await f.wire()).at(-1)?.params.lastTurnId).toBe('turn-2');
    await s.close();
  });
});
