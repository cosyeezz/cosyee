import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import type { EngineMessage, EngineReply } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';

const SKIP_DEFAULT = 'The user chose not to answer these questions. Continue with your best judgment.';
const REVISE_EMPTY = 'The user did not approve the plan. Revise the plan, or ask the user what to change.';
const REVISE_FILES_NOTE = '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.';

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

async function replayStalePlan(reply: EngineReply): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-stale-reply-'));
  const database = join(root, 'test.sqlite');
  let sessionId = '';
  try {
    const f = fixture(true, { database });
    try {
      const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
      sessionId = s.sessionId;
      const { driver } = await f.registry.placement.driver((await s.info()).account);
      const start = driver.start;
      let exit!: (event: DriverEvent) => void;
      driver.start = async (spec, emit) => { exit = emit; return start(spec, emit); };
      f.script([{ kind: 'plan', plan: '待审批计划' }]);
      await s.send(msg('start'));
      exit({ kind: 'exit', data: { reason: 'crashed' } });
      expect(s.state().requests[0]?.stale).toBe(true);
    } finally {
      await f.dispose();
    }

    const g = fixture(true, { database });
    try {
      const resumed = await g.registry.session(sessionId);
      const [r] = resumed.state().requests;
      expect(r).toMatchObject({ stale: true, plan: '待审批计划' });
      expect(await resumed.reply(r.requestId, reply)).toEqual({ ok: true });
      const sent = g.requests[0]?.messages[0]?.content[0];
      return sent && sent.type === 'text' ? sent.text : '';
    } finally {
      await g.dispose();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

describe('runtime/session.ts 失效卡片续跑文本格式', () => {
  it('普通修改意见带 main 未批准前缀', async () => {
    const text = await replayStalePlan({ kind: 'revise', feedback: '改为分步迁移' });
    expect(text).toBe('The user did not approve the plan. Their feedback:\n改为分步迁移');
  });

  it('带 @"路径" 的修改意见同时带未批准前缀与 Read 工具指引', async () => {
    const text = await replayStalePlan({ kind: 'revise', feedback: '请先看 @"server/a.ts"' });
    expect(text).toBe('The user did not approve the plan. Their feedback:\n请先看 @"server/a.ts"' + REVISE_FILES_NOTE);
  });

  it('空修改意见、跳过与批准复用共用格式化文案', async () => {
    expect(await replayStalePlan({ kind: 'revise', feedback: '   ' })).toBe(REVISE_EMPTY);
    expect(await replayStalePlan({ kind: 'skip' })).toBe(SKIP_DEFAULT);
    expect(await replayStalePlan({ kind: 'approve' })).toBe(PLAN_APPROVED_NOTE);
  });
});
