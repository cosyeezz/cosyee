import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DELEGATE_BG_MARKER } from '@cosyee/shared';
import type { Json } from '../../transcript.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { sessionSendOkText, type SessionSendResult } from '../../collab/sessionMsg.js';
import type { DelegateCtx, DelegateJobs } from '../../delegate/jobs.js';
import { VaultCardStore } from '../../vault/cards.js';
import { abortSessionSecretWaiters, resolveSecretRequest, vaultTools } from '../../vault/mcp.js';
import { BUILTIN_TYPES } from '../../vault/types.js';
import { hostBridgeTools } from '../kit/catalog.js';
import { defaultCosyeeTools } from '../resources/catalog.js';
import type { CosyeeToolCall, CosyeeToolResult, ResourceRequest } from '../contract.js';
import { createDecisionHost } from './decisions.js';
import { createHostToolHandlers, type ConfirmIntentOutcome, type HostToolHandlerDeps } from './toolHandlers.js';
import { createToolRouter } from './tools.js';

const SID = '11111111-2222-4333-8444-555555555555';
const delegateCtx = {
  cwd: '/work', agents: { configDir: '/cfg', cwd: '/work', disabled: [] },
} as unknown as DelegateCtx;

const call = (
  name: string, args: Record<string, unknown> = {}, overrides: Partial<CosyeeToolCall> = {},
): CosyeeToolCall => ({ sessionId: SID, toolUseId: 'tu-1', name, args, ...overrides });
const textOf = (res: CosyeeToolResult) => res.content[0]?.type === 'text' ? res.content[0].text : '';

function baseDeps(overrides: Partial<HostToolHandlerDeps> = {}): HostToolHandlerDeps {
  return {
    jobsFor: () => undefined,
    ctxFor: () => delegateCtx,
    ...overrides,
  };
}

function vaultFixture(sessionId = SID) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-host-vault-'));
  const cards = new VaultCardStore(dir);
  const item = {
    id: 'v1', title: '登录', tags: ['work'], types: ['login'], note: '备注',
    params: { 'login.username': 'user', 'login.password': { has: true } },
    ui: { source: 'manual', pendingSecrets: ['login.password'] },
  };
  const listItems = vi.fn((_filter: { q: string; type?: string }) => [item]);
  const getItem = vi.fn((id: string) => (id === item.id ? item : null));
  const putItem = vi.fn((id: string, patch: { f?: { title?: string; note?: string } }) => ({
    ...item, id, ...(patch.f?.title ? { title: patch.f.title } : {}),
  }));
  const currentTurnUserId = vi.fn((id: string) => (id === sessionId ? 'turn-1' : undefined));
  const vault = {
    listTypes: () => BUILTIN_TYPES,
    listItems,
    getItem,
    putItem,
  } as unknown as Parameters<typeof vaultTools>[0]['vault'];
  onTestFinished(() => {
    abortSessionSecretWaiters(sessionId);
    cards.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { vault, cards, listItems, getItem, putItem, currentTurnUserId, item, dir };
}

describe('delegate 系列', () => {
  it('透传 ctx、toolUseId、signal 与后台标记，错误结果同旧 CosyeeMcp', async () => {
    const callTool = vi.fn<DelegateJobs['callTool']>(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const jobs = { callTool } as unknown as DelegateJobs;
    const jobsFor = vi.fn(() => jobs);
    const ctxFor = vi.fn(() => delegateCtx);
    const router = createToolRouter(createHostToolHandlers(baseDeps({ jobsFor, ctxFor })));

    const controller = new AbortController();
    const background = [DELEGATE_BG_MARKER, 'conversation_id: c1'].join('\n');
    callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: background }] });
    const args = { description: '调研', prompt: '看代码', agent: 'research', run_in_background: true };
    const bg = await router(call('delegate', args, { toolUseId: 'tu-bg' }), { signal: controller.signal });
    expect(bg).toEqual({ content: [{ type: 'text', text: background }] });
    expect(textOf(bg)).toContain(DELEGATE_BG_MARKER);
    expect(jobsFor).toHaveBeenCalledWith(SID);
    expect(ctxFor).toHaveBeenCalledWith(SID);
    expect(callTool).toHaveBeenCalledWith('delegate', args, delegateCtx, 'tu-bg', controller.signal);

    callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: '最终回复' }] });
    const fgArgs = { description: '调研', prompt: '看代码', run_in_background: false };
    const fg = await router(call('delegate', fgArgs, { toolUseId: undefined }));
    expect(textOf(fg)).toBe('最终回复');
    expect(callTool).toHaveBeenLastCalledWith(
      'delegate', fgArgs, delegateCtx, '', expect.any(AbortSignal),
    );
    expect(callTool.mock.calls.at(-1)![4].aborted).toBe(false);

    const toolError = { content: [{ type: 'text', text: '参数错误：prompt 必须是非空字符串' }], isError: true };
    callTool.mockResolvedValueOnce(toolError);
    expect(await router(call('delegate', {}))).toEqual(toolError);

    callTool.mockRejectedValueOnce(new Error('No delegate backend is available.'));
    expect(await router(call('delegate', args))).toEqual({
      content: [{ type: 'text', text: 'No delegate backend is available.' }], isError: true,
    });

    const badCtx = createToolRouter(createHostToolHandlers(baseDeps({
      jobsFor: () => jobs,
      ctxFor: () => { throw new Error('No delegate backend is available.'); },
    })));
    expect(await badCtx(call('delegate_send', { conversation_id: 'c1', message: 'x' }))).toEqual({
      content: [{ type: 'text', text: 'No delegate backend is available.' }], isError: true,
    });

    const missing = createToolRouter(createHostToolHandlers(baseDeps({ jobsFor: () => undefined })));
    expect(await missing(call('delegate', args))).toEqual({
      content: [{ type: 'text', text: '委派服务暂不可用' }], isError: true,
    });
  });

  it('delegate_send、delegate_stop、delegate_result、delegate_agents 成功与错误路径', async () => {
    const callTool = vi.fn(async (): Promise<Json> => ({ content: [{ type: 'text', text: 'ok' }] }));
    const jobs = { callTool } as unknown as DelegateJobs;
    const router = createToolRouter(createHostToolHandlers(baseDeps({ jobsFor: () => jobs })));

    for (const [name, args, okText] of [
      ['delegate_send', { conversation_id: 'c1', message: '继续', mode: 'queue' }, '已追加'],
      ['delegate_stop', { conversation_id: 'c1' }, '已停止'],
      ['delegate_result', { result_id: 'r1', offset: 10 }, '结果正文'],
      ['delegate_agents', { query: 'research' }, '可用智能体'],
    ] as const) {
      const controller = new AbortController();
      callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: okText }] });
      const ok = await router(call(name, args, { toolUseId: 'tu-' + name }), { signal: controller.signal });
      expect(ok).toEqual({ content: [{ type: 'text', text: okText }] });
      expect(callTool).toHaveBeenLastCalledWith(name, args, delegateCtx, 'tu-' + name, controller.signal);

      const failure = { content: [{ type: 'text', text: `错误-${name}` }], isError: true };
      callTool.mockResolvedValueOnce(failure);
      expect(await router(call(name, args))).toEqual(failure);
    }
  });
});

describe('session_send', () => {
  it('透传会话与参数，成功文本与错误结果同旧 runner', async () => {
    const send = vi.fn(async (
      _from: string, _args: Record<string, unknown>,
    ): Promise<SessionSendResult> => ({ ok: true, msgId: 'm1', sessionId: 'target' }));
    const router = createToolRouter(createHostToolHandlers(baseDeps({ sessionMessenger: { send } })));

    const existing = { session_id: 'target', message: '你好', mode: 'queue' as const };
    const ok = await router(call('session_send', existing, { sessionId: 'from-1' }));
    expect(ok).toEqual({ content: [{ type: 'text', text: sessionSendOkText({ msgId: 'm1', sessionId: 'target' }) }] });
    expect(textOf(ok)).toBe('消息 id：m1');
    expect(send).toHaveBeenCalledWith('from-1', existing);

    send.mockResolvedValueOnce({ ok: true, msgId: 'm2', sessionId: 'new-1', created: true });
    const created = await router(call('session_send', { message: '开场' }));
    expect(textOf(created)).toBe('消息 id：m2；已新建会话，sessionId：new-1');

    send.mockResolvedValueOnce({ ok: false, error: 'mode 只能是 steer 或 queue' });
    expect(await router(call('session_send', { message: 'x', mode: 'bad' }))).toEqual({
      content: [{ type: 'text', text: 'mode 只能是 steer 或 queue' }], isError: true,
    });

    send.mockRejectedValueOnce(new Error('写入信箱失败'));
    expect(await router(call('session_send', { message: 'x' }))).toEqual({
      content: [{ type: 'text', text: '写入信箱失败' }], isError: true,
    });

    const noMessenger = createToolRouter(createHostToolHandlers(baseDeps()));
    expect(await noMessenger(call('session_send', { message: 'x' }))).toEqual({
      content: [{ type: 'text', text: '会话间消息暂不可用' }], isError: true,
    });
  });
});

describe('vault 工具', () => {
  it('仅注入 vault 服务时注册，四个工具成功与错误路径', async () => {
    const f = vaultFixture();
    const router = createToolRouter(createHostToolHandlers(baseDeps({
      vault: { vault: f.vault, cards: f.cards, currentTurnUserId: f.currentTurnUserId },
    })));

    const saved = await router(call('vault_save', {
      title: '登录', types: ['login'], params: { 'login.username': 'user' },
    }));
    expect(saved.isError).toBeUndefined();
    const savedJson = JSON.parse(textOf(saved)) as { id: string; pendingSecrets: string[] };
    expect(savedJson.id).toEqual(expect.any(String));
    expect(savedJson.pendingSecrets).toEqual(['login.password']);
    expect(f.putItem).toHaveBeenCalledWith(savedJson.id, {
      f: { title: '登录' },
      t: { login: true },
      g: {},
      p: { 'login.username': 'user' },
      u: { source: 'session', pendingSecrets: ['login.password'] },
    });
    expect(f.currentTurnUserId).toHaveBeenCalledWith(SID);
    expect(f.cards.list(SID)[0]).toMatchObject({ kind: 'item', itemId: savedJson.id, action: 'saved', turnUserId: 'turn-1' });

    expect(await router(call('vault_save', { title: '   ' }))).toEqual({
      content: [{ type: 'text', text: '标题不能为空。' }], isError: true,
    });
    expect(await router(call('vault_save', {
      title: '登录', types: ['login'], params: { 'login.password': 'secret' },
    }))).toEqual({
      content: [{ type: 'text', text: '拒收敏感或未定义的参数，请用 vault_request_secret 补填敏感值。' }], isError: true,
    });

    f.listItems.mockReturnValueOnce([f.item]);
    const searched = await router(call('vault_search', { q: '登录' }));
    expect(searched.isError).toBeUndefined();
    expect(JSON.parse(textOf(searched))).toEqual([{
      id: 'v1', title: '登录', tags: ['work'], types: ['login'], excerpt: '备注',
    }]);
    expect(f.listItems).toHaveBeenCalledWith({ q: '登录', type: undefined });
    expect(await router(call('vault_search', { q: 123 }))).toEqual({
      content: [{ type: 'text', text: '备忘录参数格式错误。' }], isError: true,
    });

    const got = await router(call('vault_get', { id: 'v1' }));
    expect(JSON.parse(textOf(got))).toEqual({
      title: '登录', tags: ['work'], types: ['login'], note: '备注', params: f.item.params,
    });
    expect(await router(call('vault_get', { id: 'missing' }))).toEqual({
      content: [{ type: 'text', text: '条目不存在。' }], isError: true,
    });

    expect(await router(call('vault_request_secret', { id: 'v1', keys: ['login.username'] }))).toEqual({
      content: [{ type: 'text', text: '只能请求该条目的敏感参数键。' }], isError: true,
    });

    const pending = router(call('vault_request_secret', { id: 'v1', keys: ['login.password'] }));
    await vi.waitFor(() => {
      expect(f.cards.list(SID).some((card) => card.kind === 'secret' && card.state === 'pending')).toBe(true);
    });
    const card = f.cards.list(SID).find((c) => c.kind === 'secret')!;
    expect(card).toMatchObject({ itemId: 'v1', keys: ['login.password'], turnUserId: 'turn-1', state: 'pending' });
    expect(await resolveSecretRequest(card.id, { 'login.password': 'pw-value' })).toEqual({ ok: true });
    const done = await pending;
    expect(done.isError).toBeUndefined();
    expect(JSON.parse(textOf(done))).toEqual({ ok: true });
    expect(textOf(done)).not.toContain('pw-value');
    expect(f.putItem).toHaveBeenLastCalledWith('v1', {}, { secrets: { 'login.password': 'pw-value' } });

    const noVault = createToolRouter(createHostToolHandlers(baseDeps()));
    await expect(noVault(call('vault_save', { title: 'x' }))).rejects.toMatchObject({
      code: 'UNSUPPORTED', message: '不支持的工具：vault_save',
    });
  });
});

describe('confirm_intent', () => {
  it('校验主会话与 understanding，映射结果并透传 toolUseId', async () => {
    const intent = vi.fn(async (
      _understanding: string, _toolUseId?: string,
    ): Promise<ConfirmIntentOutcome> => ({ outcome: 'confirmed' }));
    const confirmIntentFor = vi.fn(() => ({ intent }));
    const router = createToolRouter(createHostToolHandlers(baseDeps({ confirmIntentFor })));

    intent.mockResolvedValueOnce({ outcome: 'confirmed' });
    expect(await router(call('confirm_intent', { understanding: '  需求  ' }, { toolUseId: 'tu-intent' }))).toEqual({
      content: [{ type: 'text', text: 'confirmed：用户确认，按以上理解执行。' }],
    });
    expect(confirmIntentFor).toHaveBeenCalledWith(SID);
    expect(intent).toHaveBeenCalledWith('需求', 'tu-intent');

    intent.mockResolvedValueOnce({ outcome: 'corrected', text: '改一下' });
    expect(textOf(await router(call('confirm_intent', { understanding: '需求' })))).toBe(
      'corrected：用户纠正如下，按纠正执行：\n改一下',
    );
    expect(intent).toHaveBeenLastCalledWith('需求', 'tu-1');

    intent.mockResolvedValueOnce({ outcome: 'timeout' });
    expect(textOf(await router(call('confirm_intent', { understanding: '需求' }, { toolUseId: undefined })))).toBe(
      'timeout：倒计时结束用户未反馈，按以上理解执行。',
    );
    expect(intent).toHaveBeenLastCalledWith('需求', undefined);

    intent.mockResolvedValueOnce({ outcome: 'cancelled' });
    expect(textOf(await router(call('confirm_intent', { understanding: '需求' })))).toBe('cancelled：本轮已中断。');

    const subagent = await router(call('confirm_intent', { understanding: '需求' }, { subagent: true }));
    expect(subagent).toEqual({
      content: [{ type: 'text', text: 'confirm_intent 只能在主会话调用，不能在子代理中调用。' }], isError: true,
    });
    expect(intent).toHaveBeenCalledTimes(4);

    expect(await router(call('confirm_intent', { understanding: '   ' }))).toEqual({
      content: [{ type: 'text', text: 'understanding 不能为空。' }], isError: true,
    });
    expect(intent).toHaveBeenCalledTimes(4);

    const missing = createToolRouter(createHostToolHandlers(baseDeps({
      confirmIntentFor: () => undefined,
    })));
    expect(await missing(call('confirm_intent', { understanding: '需求' }))).toEqual({
      content: [{ type: 'text', text: 'confirm_intent 暂不可用' }], isError: true,
    });

    intent.mockRejectedValueOnce(new Error('卡片服务异常'));
    expect(await router(call('confirm_intent', { understanding: '需求' }))).toEqual({
      content: [{ type: 'text', text: '卡片服务异常' }], isError: true,
    });
  });

  it('子代理且 understanding 为空时仍先返回子代理拒绝文案', async () => {
    const intent = vi.fn(async (): Promise<ConfirmIntentOutcome> => ({ outcome: 'confirmed' }));
    const confirmIntentFor = vi.fn(() => ({ intent }));
    const router = createToolRouter(createHostToolHandlers(baseDeps({ confirmIntentFor })));

    expect(await router(call('confirm_intent', { understanding: '   ' }, { subagent: true }))).toEqual({
      content: [{ type: 'text', text: 'confirm_intent 只能在主会话调用，不能在子代理中调用。' }], isError: true,
    });
    expect(confirmIntentFor).not.toHaveBeenCalled();
    expect(intent).not.toHaveBeenCalled();
  });
});

it('与 createDecisionHost().handlers 合并后经 createToolRouter 跑通', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-host-merge-'));
  try {
    const store = new DecisionStore(dir);
    const decisions = createDecisionHost({ store, now: () => 1000 });
    const callTool = vi.fn(async (): Promise<Json> => ({ content: [{ type: 'text', text: '委派结果' }] }));
    const jobs = { callTool } as unknown as DelegateJobs;
    const handlers = {
      ...createHostToolHandlers(baseDeps({ jobsFor: () => jobs })),
      ...decisions.handlers,
    };
    const router = createToolRouter(handlers);

    const recorded = await router(call('record_decision', { text: '采用方案 A' }));
    expect(textOf(recorded)).toBe('已记录，继续');
    expect(store.list(SID).map((d) => d.text)).toEqual(['采用方案 A']);
    expect((await router(call('record_decision', { text: 'x' }, { subagent: true }))).isError).toBe(true);

    const delegated = await router(call('delegate', { description: 'x', prompt: 'y' }));
    expect(textOf(delegated)).toBe('委派结果');

    const compact = await router(call('request_compaction', { focus: '继续' }));
    expect(textOf(compact)).toContain('完成后以一行状态结束本轮。');
    const compactAgain = await router(call('request_compaction', { focus: '继续' }));
    expect(textOf(compactAgain)).toBe('Compaction scheduled. End your turn now with a one-line status.');

    await expect(router(call('missing'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('目录覆盖：新层工具目录里的每个 cosyee 工具名都有处理器，豁免项有明确理由', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-host-catalog-'));
  const cards = new VaultCardStore(dir);
  try {
    const store = new DecisionStore(dir);
    const decisions = createDecisionHost({ store });
    const callTool = vi.fn(async (): Promise<Json> => ({ content: [{ type: 'text', text: 'ok' }] }));
    const jobs = { callTool } as unknown as DelegateJobs;
    const f = vaultFixture();
    const handlers: Record<string, unknown> = {
      ...createHostToolHandlers(baseDeps({
        jobsFor: () => jobs,
        sessionMessenger: { send: vi.fn(async (): Promise<SessionSendResult> => ({ ok: false, error: 'x' })) },
        vault: { vault: f.vault, cards: f.cards, currentTurnUserId: f.currentTurnUserId },
        confirmIntentFor: () => ({ intent: vi.fn(async (): Promise<ConfirmIntentOutcome> => ({ outcome: 'confirmed' })) }),
        skill: {
          resolver: { skillContent: async () => null },
          requestFor: () => ({ type: 'pi', accountId: 'a1', cwd: '/tmp', kind: 'chat', unattended: false, ephemeral: false }),
        },
        recall: async () => ({ content: [] }),
      })),
      ...decisions.handlers,
    };

    // 豁免：kit 卡片/计划工具由驱动或后续 kit 接线处理，不经本包的宿主工具处理器。
    const exempt = new Map<string, string>([
      ['EnterPlanMode', '计划模式由引擎适配器（ACP/Codex Bridge）内置处理，不转 HostServices.callTool'],
      ['ExitPlanMode', '计划审批卡片由引擎适配器（ACP/Codex Bridge / Claude 原生）处理，不转 HostServices.callTool'],
      ['AskUserQuestion', '提问卡片由引擎适配器（ACP/Codex Bridge / Claude、Agy 原生）处理，不转 HostServices.callTool'],
    ]);

    const names = new Set<string>();
    for (const type of ['claude', 'agy', 'pi', 'codex', 'unknown']) {
      for (const kind of ['chat', 'automation', 'oneshot', 'delegate'] as const) {
        const request: ResourceRequest = {
          type, accountId: 'a1', cwd: '/tmp', kind,
          unattended: kind !== 'chat', ephemeral: kind === 'oneshot',
        };
        for (const tool of defaultCosyeeTools(request)) names.add(tool.name);
      }
    }
    for (const type of ['claude', 'agy', 'pi', 'codex'] as const) {
      for (const id of hostBridgeTools(type, {
        vaultEnabled: true, intentEnabled: true, sessionSendEnabled: true,
      })) {
        names.add(id.replace(/^mcp__cosyee__/, ''));
      }
    }

    for (const vaultName of ['vault_save', 'vault_search', 'vault_get', 'vault_request_secret']) {
      expect(names.has(vaultName)).toBe(true);
    }
    for (const name of names) {
      const reason = exempt.get(name);
      if (reason) {
        expect(handlers[name]).toBeUndefined();
        expect(reason.length).toBeGreaterThan(0);
        continue;
      }
      expect(typeof handlers[name], `缺少 ${name} 的处理器`).toBe('function');
    }
    for (const name of exempt.keys()) expect(names.has(name), `陈旧豁免：${name}`).toBe(true);

    const plain = createHostToolHandlers(baseDeps());
    for (const vaultName of ['vault_save', 'vault_search', 'vault_get', 'vault_request_secret']) {
      expect(plain[vaultName]).toBeUndefined();
    }
    expect(plain.Skill).toBeUndefined();
  } finally {
    cards.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
