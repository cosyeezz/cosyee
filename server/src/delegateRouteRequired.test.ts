// 固定委派：新建派发必须有可用路线；没有路线时返回原因与提示，不能静默落到任意后端。
// 同时验证有效角色路线、默认路线、续聊 / 查看 / 结果 / 运行中任务等非新建操作与旧无 resolver 上下文不受影响。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DelegateAccountGroup, DelegateBackendId, DelegateNotification } from '@cosyee/shared';
import type { BackendResult, BackendRunOptions, DelegateBackend } from './delegate/backend.js';
import { DelegateJobs } from './delegate/jobsFixture.js';
import type { DelegateCtx, DelegateRouteChoice } from './delegate/jobTypes.js';
import type { DelegateIdRecord } from './delegate/record.js';
import type { Json } from './engine/shared/jsonLines.js';

type BackendId = 'claude' | 'codex' | 'agy' | 'pi';
const GROUP: Record<BackendId, DelegateAccountGroup> = { claude: 'claude', codex: 'codex', agy: 'agy', pi: 'pi' };

const temps: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-route-required-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

const noGit = async () => {
  throw new Error('no git');
};
const sig = () => new AbortController().signal;
const textOf = (r: Json): string => String(r.content?.[0]?.text ?? '');
const until = async (fn: () => boolean, timeoutMs = 3000): Promise<void> => {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const convIdOf = (r: Json): string => /conversation_id: (dlg_[0-9a-f]{24})/.exec(textOf(r))![1]!;

function fakeBackend(
  id: BackendId,
  run?: (o: BackendRunOptions, acc: string) => Promise<BackendResult>,
) {
  const calls: BackendRunOptions[] = [];
  const backend: DelegateBackend = {
    id,
    label: id,
    available: () => true,
    accountAvailability: () => ({ ok: true }),
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async (o) => {
      calls.push(o);
      const acc = o.accountId ?? o.routeAccountId ?? 'default';
      if (run) return run(o, acc);
      o.onSession?.(`${id}-${acc}-sid`, acc);
      o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${id}:${acc} 完成` } });
      return {
        stopReason: 'end_turn',
        response: `${id}:${acc} 完成`,
        sessionId: `${id}-${acc}-sid`,
        accountId: acc,
        toolCalls: 0,
      };
    },
  };
  return { backend, calls };
}

function routeChoice(
  backend: DelegateBackend,
  accountId = 'acc1',
  own = true,
  chainSkipped?: { group: DelegateAccountGroup; reason: string }[],
): Omit<DelegateRouteChoice, 'accountDefault'> {
  const group = GROUP[backend.id as BackendId] ?? 'claude';
  return {
    backend,
    accountId,
    group,
    own,
    ...(chainSkipped ? { chainSkipped } : {}),
    route: { backend: backend.id as DelegateBackendId, group, model: null, effort: null },
    defaults: { model: null, effort: null },
  };
}

function baseCtx(
  backend: DelegateBackend,
  cwd: string,
  over: Partial<DelegateCtx> = {},
): DelegateCtx {
  return {
    cwd,
    backend,
    defaults: { model: null, effort: null },
    agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] },
    ...over,
  };
}

describe('新建派发：有 route 解析器但角色无可用路线', () => {
  it('Claude / Codex / agy / pi 都直接报错并给出原因与可执行提示，fake 后端 runCalls=0、不创建任务', async () => {
    const cwd = mkTmp();
    for (const id of ['claude', 'codex', 'agy', 'pi'] as const) {
      const fake = fakeBackend(id);
      const jobs = new DelegateJobs({ git: noGit, retryDelaysMs: [0, 0, 0] });
      const ctx = baseCtx(fake.backend, cwd, {
        route: () => null,
        routeUnavailableReason: () => '对应账号未登录或没有可用账号',
      });
      const res = await jobs.callTool(
        'delegate',
        { agent: 'general-purpose', description: 'd', prompt: 'p', run_in_background: false },
        ctx,
        `tu-${id}`,
        sig(),
      );
      expect(res.isError, id).toBe(true);
      const text = textOf(res);
      expect(text, id).toContain('general-purpose');
      expect(text, id).toContain('没有可用的委派路线');
      expect(text, id).toContain('对应账号未登录或没有可用账号');
      expect(text, id).toContain('子代理设置');
      expect(text, id).toContain('delegate_agents');
      expect(fake.calls, id).toHaveLength(0);
      expect(jobs.list(), id).toHaveLength(0);
    }
  });

  it('route 返回 null 且没有 routeUnavailableReason 时仍返回具体通用原因与提示，不静默派发', async () => {
    const cwd = mkTmp();
    const fake = fakeBackend('claude');
    const jobs = new DelegateJobs({ git: noGit, retryDelaysMs: [0, 0, 0] });
    const ctx = baseCtx(fake.backend, cwd, { defaults: null, route: () => null });
    const res = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'd', prompt: 'p' },
      ctx,
      'tu-noroute',
      sig(),
    );
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain('未配置该角色的单独路线，且默认路线未选择或当前不可用');
    expect(text).toContain('请在子代理设置中');
    expect(text).toContain('delegate_agents');
    expect(fake.calls).toHaveLength(0);
    expect(jobs.list()).toHaveLength(0);
  });

  it('有有效角色路线 / 默认授权路线 / 备选链选中路线时正常派发到解析结果', async () => {
    const cwd = mkTmp();
    const fallback = fakeBackend('claude');
    const role = fakeBackend('agy');
    const jobs = new DelegateJobs({ git: noGit, retryDelaysMs: [1, 1, 1] });
    const ctx = baseCtx(fallback.backend, cwd, {
      backendFor: (id) => (id === role.backend.id ? role.backend : id === fallback.backend.id ? fallback.backend : null),
      route: (name) =>
        name === 'Explore'
          ? routeChoice(role.backend, 'agy-1', true, [{ group: 'codex', reason: '未登录' }])
          : routeChoice(fallback.backend, 'default', false),
    });

    // 有效角色路线（带备选链信息）
    const rRole = await jobs.callTool(
      'delegate',
      { agent: 'Explore', description: 'role', prompt: 'p1', run_in_background: false },
      ctx,
      'tu-role',
      sig(),
    );
    expect(rRole.isError).toBeUndefined();
    expect(role.calls).toHaveLength(1);
    expect(role.calls[0]!.routeAccountId).toBe('agy-1');
    expect(fallback.calls).toHaveLength(0);
    expect(textOf(rRole)).toContain('agy:agy-1');

    // 默认授权路线（own = false）正常派发
    const rDefault = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'default', prompt: 'p2', run_in_background: false },
      ctx,
      'tu-default',
      sig(),
    );
    expect(rDefault.isError).toBeUndefined();
    expect(fallback.calls).toHaveLength(1);
    expect(fallback.calls[0]!.routeAccountId).toBe('default');
    expect(textOf(rDefault)).toContain('claude:default');
  });

  it('非新建操作不受 route=null 影响：查看角色、读结果、续聊、对运行中任务追加都可用', async () => {
    const cwd = mkTmp();
    const fake = fakeBackend('claude');
    const savedIds = new Map<string, DelegateIdRecord>();
    const notes: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      retryDelaysMs: [0, 0, 0],
      onFinish: (n) => notes.push(n),
      ids: {
        saveId: async (id, rec) => void savedIds.set(id, { ...rec }),
        readId: async (id) => savedIds.get(id) ?? null,
      },
    });
    let routeAvailable = true;
    const ctx = () =>
      baseCtx(fake.backend, cwd, {
        route: routeAvailable ? () => routeChoice(fake.backend) : () => null,
      });

    // 先用有效路线派发一个后台任务
    const first = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'first', prompt: 'p', run_in_background: true },
      ctx(),
      'tu-first',
      sig(),
    );
    expect(first.isError).toBeUndefined();
    const cid = convIdOf(first);
    await until(() => notes.length === 1);
    expect(fake.calls).toHaveLength(1);
    const resultId = notes[0]!.resultId;
    expect(resultId).toBeTruthy();

    // 此后所有新派发都会因 route=null 被拒绝，但非新建操作必须继续可用
    routeAvailable = false;

    const agentsRes = await jobs.callTool('delegate_agents', { query: 'general-purpose' }, ctx(), 'tu-agents', sig());
    expect(agentsRes.isError).toBeUndefined();
    expect(textOf(agentsRes)).toContain('general-purpose');

    const resultRes = await jobs.callTool('delegate_result', { result_id: resultId }, ctx(), 'tu-result', sig());
    expect(resultRes.isError).toBeUndefined();
    expect(textOf(resultRes)).toContain('claude:acc1');

    const contRes = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', conversation_id: cid, prompt: 'continue', run_in_background: false },
      ctx(),
      'tu-cont',
      sig(),
    );
    expect(contRes.isError).toBeUndefined();
    expect(fake.calls).toHaveLength(2);

    const sendRes = await jobs.callTool(
      'delegate_send',
      { conversation_id: cid, message: 'again' },
      ctx(),
      'tu-send',
      sig(),
    );
    expect(sendRes.isError).toBeUndefined();
    await until(() => fake.calls.length === 3);
    expect(fake.calls).toHaveLength(3);

    // 确认新派发仍被拦截（不是把 route 检查删掉）
    const blocked = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'new', prompt: 'p', run_in_background: false },
      ctx(),
      'tu-blocked',
      sig(),
    );
    expect(blocked.isError).toBe(true);
    expect(fake.calls).toHaveLength(3);
  });

  it('运行中的任务：route 变为 null 后 delegate_send 仍能追加，不被新建路由校验影响', async () => {
    const cwd = mkTmp();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeBackend('claude', async (o, acc) => {
      o.onSession?.('claude-running-sid', acc);
      await gate;
      return {
        stopReason: 'end_turn',
        response: 'done',
        sessionId: 'claude-running-sid',
        accountId: acc,
        toolCalls: 0,
      };
    });
    const notes: DelegateNotification[] = [];
    const jobs = new DelegateJobs({ git: noGit, retryDelaysMs: [0, 0, 0], onFinish: (n) => notes.push(n) });
    let routeAvailable = true;
    const ctx = () =>
      baseCtx(fake.backend, cwd, {
        route: routeAvailable ? () => routeChoice(fake.backend) : () => null,
      });
    const first = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'running', prompt: 'p', run_in_background: true },
      ctx(),
      'tu-running',
      sig(),
    );
    expect(first.isError).toBeUndefined();
    const cid = convIdOf(first);
    await until(() => fake.calls.length === 1);

    routeAvailable = false;
    const send = await jobs.callTool(
      'delegate_send',
      { conversation_id: cid, message: '追加' },
      ctx(),
      'tu-running-send',
      sig(),
    );
    expect(send.isError).toBeUndefined();
    expect(textOf(send)).not.toContain('没有可用的委派路线');

    release();
    await until(() => notes.length === 1 || jobs.list()[0]?.state === 'done');
  });

  it('旧上下文没有 route 解析器时仍保留原行为（按 ctx.backend / defaults 派发）', async () => {
    const cwd = mkTmp();
    const fake = fakeBackend('claude');
    const jobs = new DelegateJobs({ git: noGit, retryDelaysMs: [0, 0, 0] });
    const ctx = baseCtx(fake.backend, cwd, { defaults: { model: 'sonnet', effort: 'medium' } });
    const res = await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', description: 'legacy', prompt: 'p', run_in_background: false },
      ctx,
      'tu-legacy',
      sig(),
    );
    expect(res.isError).toBeUndefined();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.defaults).toEqual({ model: 'sonnet', effort: 'medium' });
  });
});
