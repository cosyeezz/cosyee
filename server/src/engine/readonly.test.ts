import { fileAccountSites } from './host/claudeAccounts.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountEntry, ConfigureResult, ServerMsg } from '@cosyee/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteSchedulerPersist } from '../scheduler/db.js';
import { Scheduler } from '../scheduler/engine.js';
import { parseSpec } from '../scheduler/spec.js';
import { ScheduleService } from '../scheduler/tasks.js';
import { createClaudeAdapter } from './adapters/claude/index.js';
import { FakeClaude } from './adapters/claude/fake.js';
import { cosyeeTools as acpCosyeeTools, FakeCli } from './adapters/acp/fake.js';
import type { Family as AcpFamily } from './adapters/acp/rpc.js';
import { scriptedCli } from './adapters/codex/common/conformance.js';
import { mcp as codexMcp, tools as codexTools } from './adapters/codex/common/fixture.js';
import type { Json } from './adapters/codex/common/rpc.js';
import { createConformanceDir } from './conformance/fixture.js';
import { engineRoute } from './consumers/routes.js';
import { patchConfig } from './host/configHttpFixture.js';
import { crashFixture } from './host/crashFixture.js';
import { createScheduledAgent } from './host/automation.js';
import { createDelegateBackend } from './host/delegateBackend.js';
import { createHostTestRegistry } from './runtime/testing.js';
import type { EngineRegistry, EngineSession } from './contract.js';

const READ_ONLY_NOTE = '本次任务为只读：可以查看文件、搜索和运行只读命令；不要新建、修改、删除或移动文件，也不要运行会改动文件、仓库、系统设置或外部数据的命令。需要改动时，只在结果里写明建议，不要执行。';
const WRITABLE_NOTE = '本次任务允许修改文件，之前的只读要求不再适用。';

const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(() => { vi.stubEnv('COSYEE_CLAUDE', 'fake-claude'); });
afterAll(() => { vi.unstubAllEnvs(); });
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function requestText(req: { messages: ReadonlyArray<{ content: ReadonlyArray<{ type: string; text?: string }> }> } | null | undefined): string {
  if (!req) return '';
  return req.messages.flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text ?? '')).join('\n');
}

function setupAcp(type: AcpFamily) {
  const f = new FakeCli(type);
  const registry = createHostTestRegistry([f.adapter], {
    machine: 'local',
    workRoot: f.root,
    spawn: f.ctx.spawn,
    skills: [{ id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: f.root }],
    mcp: [],
    cosyeeTools: acpCosyeeTools,
  });
  cleanups.push(async () => {
    try { await registry.dispose(); } finally { f.cleanup(); }
  });
  return { f, registry, cwd: f.root };
}

async function setupCodexFamily(type: 'codex' | 'agy') {
  const { cwd, cleanup } = await createConformanceDir();
  const cli = await scriptedCli(type, cwd);
  const calledTools: string[] = [];
  const registry = createHostTestRegistry([cli.adapter], {
    spawn: cli.spawn,
    workRoot: cwd,
    cosyeeTools: codexTools,
    skills: [{ id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: cwd }],
    mcp: [],
    callTool: async ({ name }) => {
      calledTools.push(name);
      return { content: [{ type: 'text', text: 'ok:' + name }] };
    },
  });
  cleanups.push(async () => {
    try { await registry.dispose(); } finally {
      await cleanup();
      cli.assertStopped();
    }
  });
  return {
    type,
    registry,
    cwd,
    wire: cli.wire,
    requests: cli.requests,
    calledTools,
    script: (steps: Parameters<typeof cli.scripts.push>[0]) => { cli.scripts.push(steps); },
    release: (id: string) => { cli.gate(id).release(); },
    setEgress: registry.setEgress,
  };
}

async function setupClaude() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ro-claude-'));
  const cli = new FakeClaude(root);
  const list: AccountEntry[] = ['default', 'extra'].map((id) => ({
    id, label: id, name: null, plan: null, loggedIn: true, disabled: false,
    isDefault: id === 'default', active: id === 'default',
  }));
  let sessions: EngineRegistry;
  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine: 'local',
    baseHome: root,
    version: async () => '2.1.351',
    async messageMeta() { return new Map(); },
    accounts: {
      listAsync: async () => ({ list }),
      dirFor: (id) => (list.some((a) => a.id === id) ? null : undefined),
      activeId: () => 'default',
      subagentClaudeId: () => 'extra',
      sessionAccountState: () => ({ id: 'default', missing: false }),
    },
  });
  const registry = createHostTestRegistry([adapter], {
    machine: 'local',
    workRoot: root,
    spawn: cli.spawn,
    skills: [],
    mcp: [],
    cosyeeTools: acpCosyeeTools,
  });
  sessions = registry;
  void sessions;
  cleanups.push(async () => {
    try { await registry.dispose(); } finally {
      expect(path.dirname(root)).toBe(os.tmpdir());
      expect(path.basename(root)).toMatch(/^cosyee-ro-claude-/);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  return { cli, registry, cwd: root };
}

function findCosyeeUrl(wire: Json[], type: 'codex' | 'agy'): string {
  for (let i = wire.length - 1; i >= 0; i--) {
    const entry = wire[i];
    if (type === 'codex' && (entry.method === 'thread/start' || entry.method === 'thread/resume')) {
      const url = entry.p?.config?.['mcp_servers.cosyee']?.url;
      if (typeof url === 'string') return url;
    }
    if (type === 'agy' && (entry.method === 'session/new' || entry.method === 'session/load')) {
      const server = (entry.p?.mcpServers as Json[] | undefined)?.find((s) => s.name === 'cosyee');
      if (typeof server?.url === 'string') return server.url;
    }
  }
  throw new Error(`未在 ${type} wire 中找到 cosyee MCP URL`);
}

function createScheduleHarness(registry: ReturnType<typeof createHostTestRegistry>, backendType: string) {
  const runAgent = createScheduledAgent({
    engine: { registry, toolkitCommand: 'cosyee-toolkit' },
    supports: (b) => b === backendType,
    owns: (sessionId) => registry.store.get(sessionId)?.kind === 'automation',
  });
  const db = new SqliteSchedulerPersist(':memory:');
  const engine = new Scheduler();
  const service = new ScheduleService({
    db,
    engine,
    manager: { sendNotice: vi.fn(async () => true) } as never,
    vault: { revealParam: () => null },
    workspaces: { list: () => ({ list: [] }) } as never,
    peers: { selfName: () => 'me' },
    broadcast: vi.fn() as unknown as (msg: ServerMsg) => void,
    runAgent,
  });
  cleanups.push(() => { service.close(); });
  service.start();
  return { engine, service };
}

async function callEngineRoute(
  registry: ReturnType<typeof createHostTestRegistry>,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await engineRoute(
    { registry },
    method,
    new URL('http://local' + url),
    body !== undefined ? async () => body : undefined,
  );
  if (!res) throw new Error(`未命中路由: ${method} ${url}`);
  return { status: res.status, body: res.body as Record<string, unknown> };
}

describe('只读标记与宿主策略端到端验收', () => {
  describe('1. CodeBuddy / Kiro / DSH 启动：定时任务、只读委派、只读智能体', () => {
    for (const type of ['codebuddy', 'kirocli', 'dsh'] as const) {
      it(`${type}：只读定时任务经 validateSpec + ScheduleService 成功运行且提示词只出现一次`, async () => {
        const { f, registry, cwd } = setupAcp(type);
        const { engine, service } = createScheduleHarness(registry, type);
        const spec = parseSpec({
          name: `${type}-只读巡检`,
          trigger: { type: 'interval', everyMs: 60_000 },
          payload: { kind: 'agent', backend: type, cwd, prompt: '检查状态', readOnly: true, session: 'reuse' },
        });
        f.scripts.push([{ kind: 'text', text: '巡检完成' }, { kind: 'end' }]);
        const task = service.create(spec);
        await engine.runNow('user:' + task.id);
        const runs = service.runs(task.id, 10);
        expect(runs[0]?.status).toBe('ok');
        const req = f.requests.at(-1);
        expect(req?.systemPrompt ?? '').not.toContain(READ_ONLY_NOTE);
        expect(countOccurrences(requestText(req), READ_ONLY_NOTE)).toBe(1);
        expect(registry.store.get(runs[0]!.sessionId!)?.resources?.readOnly).toBe(true);
        expect(registry.store.get(runs[0]!.sessionId!)?.resources?.tools?.disableCategories).toBeUndefined();

        // 定时任务复用改为可写：下发 readOnly: false 且该轮带解除说明
        const latest = service.get(task.id).spec;
        service.update(task.id, { ...latest, payload: { ...latest.payload, readOnly: false } });
        f.scripts.push([{ kind: 'text', text: '改为可写后完成' }, { kind: 'end' }]);
        await engine.runNow('user:' + task.id);
        const runs2 = service.runs(task.id, 10);
        expect(runs2[0]?.summary).toContain('改为可写后完成');
        expect(runs2[0]?.status).toBe('ok');
        expect(runs2[0]?.sessionId).toBe(runs[0]!.sessionId);
        expect(registry.store.get(runs[0]!.sessionId!)?.resources?.readOnly).toBe(false);
        expect(countOccurrences(requestText(f.requests.at(-1)), WRITABLE_NOTE)).toBe(1);
        expect(requestText(f.requests.at(-1))).not.toContain(READ_ONLY_NOTE);
      });

      it(`${type}：只读委派与只读智能体成功启动，正文已含只读说明的智能体不重复注入`, async () => {
        const { f, registry, cwd } = setupAcp(type);
        const backend = await createDelegateBackend(registry, type);
        const ac = new AbortController();

        // 普通只读委派
        f.scripts.push([{ kind: 'text', text: '委派完成' }, { kind: 'end' }]);
        const r1 = await backend.run({ cwd, prompt: '分析代码', readOnly: true, signal: ac.signal });
        expect(r1.stopReason).toBe('end_turn');
        const req1 = f.requests.at(-1);
        expect(req1?.systemPrompt ?? '').not.toContain(READ_ONLY_NOTE);
        expect(countOccurrences(requestText(req1), READ_ONLY_NOTE)).toBe(1);

        // 内置只读智能体（正文已有只读说明）不重复加
        f.scripts.push([{ kind: 'text', text: '探索完成' }, { kind: 'end' }]);
        const r2 = await backend.run({
          cwd,
          prompt: '查找符号',
          systemPrompt: '只读探索代理。只读权限，不得修改或新建文件。',
          readOnly: true,
          agentReadOnly: true,
          signal: ac.signal,
        });
        expect(r2.stopReason).toBe('end_turn');
        const req2 = f.requests.at(-1);
        expect(countOccurrences(requestText(req2), READ_ONLY_NOTE)).toBe(0);

        // verify 类智能体（readOnly=true 但 agentReadOnly=false，正文无只读说明）须注入一次
        f.scripts.push([{ kind: 'text', text: '验证完成' }, { kind: 'end' }]);
        const r3 = await backend.run({
          cwd,
          prompt: '运行测试验证',
          systemPrompt: '你是验证代理。',
          readOnly: true,
          agentReadOnly: false,
          signal: ac.signal,
        });
        expect(r3.stopReason).toBe('end_turn');
        const req3 = f.requests.at(-1);
        expect(countOccurrences(requestText(req3), READ_ONLY_NOTE)).toBe(1);
      });
    }
  });

  describe('2. 宿主桥 edit 门禁（7 家引擎）', () => {
    for (const type of ['pi', 'codebuddy', 'kirocli', 'dsh'] as const) {
      it(`${type}：只读时宿主桥拒绝 edit 类工具 Change`, async () => {
        const { f, registry, cwd } = setupAcp(type);
        const backend = await createDelegateBackend(registry, type);
        f.scripts.push([{ kind: 'gate', id: 'ro-check' }, { kind: 'text', text: 'ok' }, { kind: 'end' }]);
        const running = backend.run({ cwd, prompt: '只读查看', readOnly: true, signal: new AbortController().signal });
        await vi.waitFor(() => expect(f.requests.length).toBeGreaterThanOrEqual(1), { timeout: 5000 });
        expect(f.requests.at(-1)?.tools).not.toContain('Change');
        const res = await f.child.callCosyee('tools/call', { name: 'Change', arguments: {} });
        expect(res).toMatchObject({ isError: true });
        f.gate('ro-check').release();
        await running;
      });
    }

    for (const type of ['codex', 'agy'] as const) {
      it(`${type}：只读时宿主桥拒绝 edit 类工具 Write`, async () => {
        const f = await setupCodexFamily(type);
        const backend = await createDelegateBackend(f.registry, type);
        f.script([{ kind: 'gate', id: 'ro-check' }, { kind: 'text', text: 'ok' }, { kind: 'end' }]);
        const running = backend.run({ cwd: f.cwd, prompt: '只读查看', readOnly: true, signal: new AbortController().signal });
        await vi.waitFor(() => expect(f.requests.length).toBeGreaterThanOrEqual(1), { timeout: 5000 });
        expect(f.requests.at(-1)?.tools).not.toContain('Write');
        const url = findCosyeeUrl(f.wire, type);
        const res = await codexMcp(url, 'tools/call', { name: 'Write', arguments: {} });
        expect(res).toMatchObject({ isError: true });
        f.release('ro-check');
        await running;
      });
    }

    it('claude：委派只读不拦宿主桥工具，定时任务只读仍被 spec 拒绝', async () => {
      const { cli, registry, cwd } = await setupClaude();
      const backend = await createDelegateBackend(registry, 'claude');
      cli.scripts.push([{ kind: 'text', text: 'ok' }, { kind: 'end' }]);
      const res = await backend.run({ cwd, prompt: '只读分析', readOnly: true, signal: new AbortController().signal });
      expect(res.stopReason).toBe('end_turn');
      expect(countOccurrences(requestText(cli.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
      expect(() => parseSpec({
        name: 'claude-ro',
        trigger: { type: 'interval', everyMs: 60_000 },
        payload: { kind: 'agent', backend: 'claude', cwd, prompt: 'x', readOnly: true },
      })).toThrow(/Claude 后端不支持只读运行/);
    });
  });

  describe('3. 复用切换：只读 → 可写 → 只读（含 Codex Write 放行与 7 家提示词）', () => {
    it('codex：只读 → 可写 → 只读 → 可写，第 2 轮实际调用 Write 成功且第 3 轮再次拒绝', async () => {
      const f = await setupCodexFamily('codex');
      const backend = await createDelegateBackend(f.registry, 'codex');
      const ac = new AbortController();

      // 第 1 轮：只读
      f.script([{ kind: 'gate', id: 'g1' }, { kind: 'text', text: 'r1' }, { kind: 'end' }]);
      const p1 = backend.run({ cwd: f.cwd, prompt: '第一轮只读', readOnly: true, signal: ac.signal });
      await vi.waitFor(() => expect(f.requests.length).toBe(1), { timeout: 5000 });
      expect(countOccurrences(requestText(f.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
      expect(requestText(f.requests.at(-1))).not.toContain(WRITABLE_NOTE);
      const url1 = findCosyeeUrl(f.wire, 'codex');
      expect(await codexMcp(url1, 'tools/call', { name: 'Write', arguments: {} })).toMatchObject({ isError: true });
      f.release('g1');
      const r1 = await p1;

      // 第 2 轮：复用切可写，Write 必须真正放行，且带解除说明
      f.script([{ kind: 'gate', id: 'g2' }, { kind: 'text', text: 'r2' }, { kind: 'end' }]);
      const p2 = backend.run({
        cwd: f.cwd, prompt: '第二轮可写', sessionId: r1.sessionId, readOnly: false, signal: ac.signal,
      });
      await vi.waitFor(() => expect(f.requests.length).toBe(2), { timeout: 5000 });
      expect(countOccurrences(requestText(f.requests.at(-1)), WRITABLE_NOTE)).toBe(1);
      expect(requestText(f.requests.at(-1))).not.toContain(READ_ONLY_NOTE);
      const url2 = findCosyeeUrl(f.wire, 'codex');
      const writeOk = await codexMcp(url2, 'tools/call', { name: 'Write', arguments: {} });
      expect(writeOk?.isError).not.toBe(true);
      expect(f.calledTools).toContain('Write');
      f.release('g2');
      const r2 = await p2;
      expect(r2.sessionId).toBe(r1.sessionId);

      // 第 3 轮：再切回只读，立即拦 Write，带只读提示词且不带解除说明
      f.script([{ kind: 'gate', id: 'g3' }, { kind: 'text', text: 'r3' }, { kind: 'end' }]);
      const p3 = backend.run({
        cwd: f.cwd, prompt: '第三轮回只读', sessionId: r1.sessionId, readOnly: true, signal: ac.signal,
      });
      await vi.waitFor(() => expect(f.requests.length).toBe(3), { timeout: 5000 });
      expect(countOccurrences(requestText(f.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
      expect(requestText(f.requests.at(-1))).not.toContain(WRITABLE_NOTE);
      const url3 = findCosyeeUrl(f.wire, 'codex');
      expect(await codexMcp(url3, 'tools/call', { name: 'Write', arguments: {} })).toMatchObject({ isError: true });
      f.release('g3');
      await p3;

      // 第 4 轮：再切可写，然后第 5 轮继续可写（第 5 轮不再重复解除说明）
      f.script([{ kind: 'text', text: 'r4' }, { kind: 'end' }]);
      await backend.run({
        cwd: f.cwd, prompt: '第四轮切可写', sessionId: r1.sessionId, readOnly: false, signal: ac.signal,
      });
      expect(countOccurrences(requestText(f.requests.at(-1)), WRITABLE_NOTE)).toBe(1);

      f.script([{ kind: 'text', text: 'r5' }, { kind: 'end' }]);
      await backend.run({
        cwd: f.cwd, prompt: '第五轮续可写', sessionId: r1.sessionId, readOnly: false, signal: ac.signal,
      });
      expect(requestText(f.requests.at(-1))).not.toContain(WRITABLE_NOTE);
      expect(requestText(f.requests.at(-1))).not.toContain(READ_ONLY_NOTE);
    });

    it('codex 定时任务：会话一直开着，只读 → 可写时重启带上 Write，再切只读仍拒绝', async () => {
      const f = await setupCodexFamily('codex');
      const runAgent = createScheduledAgent({
        engine: { registry: f.registry, toolkitCommand: 'cosyee-toolkit' },
        supports: (b) => b === 'codex',
        owns: (sessionId) => f.registry.store.get(sessionId)?.kind === 'automation',
      });
      let sid = '';
      const run = async (n: number, readOnly: boolean) => {
        f.script([{ kind: 'gate', id: `a${n}` }, { kind: 'text', text: `a${n}` }, { kind: 'end' }]);
        const done = runAgent(
          { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: `第 ${n} 轮`, session: 'reuse', readOnly, ...(sid && { sessionId: sid }) },
          { id: `live-${n}`, taskName: 'live-task', number: n, signal: new AbortController().signal, onSession: (id) => { sid = id; } },
        );
        await vi.waitFor(() => expect(f.requests.length).toBe(n), { timeout: 5000 });
        const res = await codexMcp(findCosyeeUrl(f.wire, 'codex'), 'tools/call', { name: 'Write', arguments: {} });
        f.release(`a${n}`);
        expect((await done).status).toBe('ok');
        return res?.isError === true;
      };

      expect(await run(1, true)).toBe(true);
      // 前提：会话没有随第 1 轮关闭，第 2 轮不是冷启动。
      expect((await f.registry.session(sid)).state().status).toBe('idle');
      expect(await run(2, false)).toBe(false);
      expect(f.calledTools).toContain('Write');
      expect(await run(3, true)).toBe(true);
    });

    for (const type of ['agy', 'pi', 'codebuddy', 'kirocli', 'dsh', 'claude'] as const) {
      it(`${type}：复用 只读 → 可写 → 只读 三轮提示词正确`, async () => {
        const ac = new AbortController();
        if (type === 'agy') {
          const f = await setupCodexFamily('agy');
          const backend = await createDelegateBackend(f.registry, 'agy');
          f.script([{ kind: 'text', text: '1' }, { kind: 'end' }]);
          const r1 = await backend.run({ cwd: f.cwd, prompt: 't1', readOnly: true, signal: ac.signal });
          expect(countOccurrences(requestText(f.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
          f.script([{ kind: 'text', text: '2' }, { kind: 'end' }]);
          await backend.run({ cwd: f.cwd, prompt: 't2', sessionId: r1.sessionId, readOnly: false, signal: ac.signal });
          expect(countOccurrences(requestText(f.requests.at(-1)), WRITABLE_NOTE)).toBe(1);
          expect(requestText(f.requests.at(-1))).not.toContain(READ_ONLY_NOTE);
          f.script([{ kind: 'text', text: '3' }, { kind: 'end' }]);
          await backend.run({ cwd: f.cwd, prompt: 't3', sessionId: r1.sessionId, readOnly: true, signal: ac.signal });
          expect(countOccurrences(requestText(f.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
          expect(requestText(f.requests.at(-1))).not.toContain(WRITABLE_NOTE);
        } else if (type === 'claude') {
          const { cli, registry, cwd } = await setupClaude();
          const backend = await createDelegateBackend(registry, 'claude');
          cli.scripts.push([{ kind: 'text', text: '1' }, { kind: 'end' }]);
          const r1 = await backend.run({ cwd, prompt: 't1', readOnly: true, signal: ac.signal });
          expect(countOccurrences(requestText(cli.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
          cli.scripts.push([{ kind: 'text', text: '2' }, { kind: 'end' }]);
          await backend.run({ cwd, prompt: 't2', sessionId: r1.sessionId, readOnly: false, signal: ac.signal });
          expect(countOccurrences(requestText(cli.requests.at(-1)), WRITABLE_NOTE)).toBe(1);
          expect(requestText(cli.requests.at(-1))).not.toContain(READ_ONLY_NOTE);
          cli.scripts.push([{ kind: 'text', text: '3' }, { kind: 'end' }]);
          await backend.run({ cwd, prompt: 't3', sessionId: r1.sessionId, readOnly: true, signal: ac.signal });
          expect(countOccurrences(requestText(cli.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
          expect(requestText(cli.requests.at(-1))).not.toContain(WRITABLE_NOTE);
        } else {
          const { f, registry, cwd } = setupAcp(type);
          const backend = await createDelegateBackend(registry, type);
          f.scripts.push([{ kind: 'text', text: '1' }, { kind: 'end' }]);
          const r1 = await backend.run({ cwd, prompt: 't1', readOnly: true, signal: ac.signal });
          expect(countOccurrences(requestText(f.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
          f.scripts.push([{ kind: 'text', text: '2' }, { kind: 'end' }]);
          await backend.run({ cwd, prompt: 't2', sessionId: r1.sessionId, readOnly: false, signal: ac.signal });
          expect(countOccurrences(requestText(f.requests.at(-1)), WRITABLE_NOTE)).toBe(1);
          expect(requestText(f.requests.at(-1))).not.toContain(READ_ONLY_NOTE);
          f.scripts.push([{ kind: 'text', text: '3' }, { kind: 'end' }]);
          await backend.run({ cwd, prompt: 't3', sessionId: r1.sessionId, readOnly: true, signal: ac.signal });
          expect(countOccurrences(requestText(f.requests.at(-1)), READ_ONLY_NOTE)).toBe(1);
          expect(requestText(f.requests.at(-1))).not.toContain(WRITABLE_NOTE);
        }
      });
    }
  });

  describe('4. 启动/重启失败不留限制', () => {
    it('新建只读会话启动失败后，会话记录不残留 readOnly，改可写启动正常完成', async () => {
      const { f, registry, cwd } = setupAcp('codebuddy');
      const backend = await createDelegateBackend(registry, 'codebuddy');
      const ac = new AbortController();
      let sid = '';
      // 会话登记并回调 onSession 后，在真正 s.start() 的 session/new 阶段制造启动失败
      let failStart = true;
      f.intercept = (m, child) => {
        if (failStart && sid && m.method === 'session/new') {
          failStart = false;
          child.reject(m, { code: -32000, message: 'simulated session/new failure' });
          return true;
        }
        return false;
      };
      await expect(
        backend.run({ cwd, prompt: '失败启动', readOnly: true, signal: ac.signal, onSession: (id) => { sid = id; } }),
      ).rejects.toThrow();

      // 检查刚创建的会话记录不残留 readOnly
      expect(sid).toBeTruthy();
      expect(registry.store.get(sid)?.resources?.readOnly).toBeUndefined();

      // 复用该会话改可写启动能正常完成
      f.scripts.push([{ kind: 'text', text: '可写成功' }, { kind: 'end' }]);
      const ok = await backend.run({ cwd, prompt: '可写重试', sessionId: sid, readOnly: false, signal: ac.signal });
      expect(ok.stopReason).toBe('end_turn');
      expect(requestText(f.requests.at(-1))).not.toContain(WRITABLE_NOTE);
    });

    it('原本只读的会话，复用切可写启动失败后仍保持 readOnly: true', async () => {
      const f = await setupCodexFamily('codex');
      const backend = await createDelegateBackend(f.registry, 'codex');
      const ac = new AbortController();

      // 先成功跑一轮只读
      f.script([{ kind: 'text', text: 'r1' }, { kind: 'end' }]);
      const r1 = await backend.run({ cwd: f.cwd, prompt: '先只读', readOnly: true, signal: ac.signal });
      expect((await (await f.registry.session(r1.sessionId)).info()).resources?.readOnly).toBe(true);

      // 用 setEgress('blocked') 让后续重启失败
      await f.setEgress('blocked');
      await expect(
        backend.run({ cwd: f.cwd, prompt: '切可写失败', sessionId: r1.sessionId, readOnly: false, signal: ac.signal }),
      ).rejects.toThrow();
      // 失败后原只读会话仍保持 readOnly: true
      expect((await (await f.registry.session(r1.sessionId)).info()).resources?.readOnly).toBe(true);
      await f.setEgress('ok');
    });
  });

  describe('5. 外部 HTTP 入口不能修改 readOnly', () => {
    it('策略 PUT 剥离 readOnly，已移除的会话 PATCH 对只读和可写会话均返回 405', async () => {
      const { f, registry, cwd } = setupAcp('codebuddy');

      // 1) PUT /api/engines/codebuddy/policy 带 readOnly: true
      const r1 = await callEngineRoute(registry, 'PUT', '/api/engines/codebuddy/policy', { readOnly: true });
      expect(r1.status).toBe(200);
      expect((await registry.resources.policy('codebuddy')).readOnly).toBeUndefined();

      // 2) 不能经已移除的入口放宽只读限制。
      const backend = await createDelegateBackend(registry, 'codebuddy');
      f.scripts.push([{ kind: 'text', text: 'ok' }, { kind: 'end' }]);
      const run = await backend.run({ cwd, prompt: '只读会话', readOnly: true, signal: new AbortController().signal });
      expect(registry.store.get(run.sessionId)?.resources?.readOnly).toBe(true);

      const host = crashFixture('claude');
      try {
        const { manager } = host.boot();
        for (const patch of [{ readOnly: false }, { resources: { readOnly: false } }, { tools: { readOnly: false } }]) {
          expect((await patchConfig(manager, run.sessionId, patch)).status).toBe(400);
          expect(registry.store.get(run.sessionId)?.resources?.readOnly).toBe(true);
        }
      } finally { await host.dispose(); }
      const r2 = await callEngineRoute(registry, 'PATCH', `/api/engine/sessions/${run.sessionId}`, {
        resources: { readOnly: false },
      });
      expect(r2.status).toBe(405);
      expect(registry.store.get(run.sessionId)?.resources?.readOnly).toBe(true);

      // 3) 同样不能给可写会话加上只读标记。
      f.scripts.push([{ kind: 'text', text: 'ok2' }, { kind: 'end' }]);
      const run2 = await backend.run({ cwd, prompt: '可写会话', readOnly: false, signal: new AbortController().signal });
      expect(registry.store.get(run2.sessionId)?.resources?.readOnly).toBeFalsy();
      const r3 = await callEngineRoute(registry, 'PATCH', `/api/engine/sessions/${run2.sessionId}`, {
        resources: { readOnly: true },
      });
      expect(r3.status).toBe(405);
      expect(registry.store.get(run2.sessionId)?.resources?.readOnly).toBeFalsy();
    });
  });

  describe('6. readOnly 与用户配置 disableCategories: ["edit"] 同时存在时仍拒绝', () => {
    for (const type of ['codebuddy', 'kirocli', 'dsh'] as const) {
      it(`${type}：readOnly: true 且引擎策略含 disableCategories: ['edit'] 仍报 UNSUPPORTED`, async () => {
        const { registry, cwd } = setupAcp(type);
        await registry.resources.setPolicy(type, { tools: { disableCategories: ['edit'] } });
        const backend = await createDelegateBackend(registry, type);
        await expect(
          backend.run({ cwd, prompt: '应被拒', readOnly: true, signal: new AbortController().signal }),
        ).rejects.toThrow(/无法验证|无法单独隐藏/);
      });
    }
  });

  describe('7. 开轮前取消：撤回未确认保留 readOnly，确认撤回才还原', () => {
    async function setupCodexDropInterrupt() {
      const { cwd, cleanup } = await createConformanceDir();
      const cli = await scriptedCli('codex', cwd);
      const calledTools: string[] = [];
      let dropInterrupt = false;
      let onTurnStart: (() => void) | undefined;
      const spawn: typeof cli.spawn = (cmd, args, o) => {
        const proc = cli.spawn(cmd, args, o);
        const origWrite = proc.child.stdin!.write.bind(proc.child.stdin!);
        proc.child.stdin!.write = ((chunk: unknown, ...rest: unknown[]) => {
          const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
          if (text.includes('"method":"turn/start"')) {
            onTurnStart?.();
          }
          if (dropInterrupt && text.includes('"method":"turn/interrupt"')) {
            const cb = rest.find((a) => typeof a === 'function') as ((err?: Error | null) => void) | undefined;
            cb?.(null);
            return true;
          }
          return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof origWrite;
        return proc;
      };
      const registry = createHostTestRegistry([cli.adapter], {
        spawn,
        workRoot: cwd,
        cosyeeTools: codexTools,
        skills: [{ id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: cwd }],
        mcp: [],
        callTool: async ({ name }) => {
          calledTools.push(name);
          return { content: [{ type: 'text', text: 'ok:' + name }] };
        },
      });
      cleanups.push(async () => {
        try { await registry.dispose(); } finally {
          await cleanup();
          cli.assertStopped();
        }
      });
      return {
        registry, cwd, wire: cli.wire, calledTools,
        script: (steps: Parameters<typeof cli.scripts.push>[0]) => { cli.scripts.push(steps); },
        release: (id: string) => { cli.gate(id).release(); },
        setDropInterrupt: (v: boolean) => { dropInterrupt = v; },
        setOnTurnStart: (fn: (() => void) | undefined) => { onTurnStart = fn; },
      };
    }

    it('委派入口：开轮前取消且撤回未确认，消息随后执行时宿主桥仍拒绝 Write 且记录保留 readOnly', async () => {
      const f = await setupCodexDropInterrupt();
      const backend = await createDelegateBackend(f.registry, 'codex');

      // 第 1 轮可写：建立会话（启动工具含 Write）
      f.script([{ kind: 'text', text: 'w1' }, { kind: 'end' }]);
      const r1 = await backend.run({ cwd: f.cwd, prompt: '先可写', readOnly: false, signal: new AbortController().signal });
      expect(f.registry.store.get(r1.sessionId)?.resources?.readOnly).not.toBe(true);

      // 第 2 轮只读：turn/start 发出瞬间取消（开轮前取消），并丢弃 turn/interrupt 模拟未确认撤回
      const ac2 = new AbortController();
      let evidence: string | undefined;
      let writeResult: Json | undefined;
      f.setDropInterrupt(true);
      f.setOnTurnStart(() => {
        f.setOnTurnStart(undefined);
        ac2.abort();
      });
      f.script([{ kind: 'gate', id: 'unconfirmed-delegate' }, { kind: 'text', text: 'late' }, { kind: 'end' }]);

      const runPromise = backend.run({
        cwd: f.cwd, prompt: '只读被取消', sessionId: r1.sessionId, readOnly: true, signal: ac2.signal,
        onStopEvidence: (e) => {
          evidence = e;
          if (e === 'unknown') {
            // 留一点时间让 catch 完成（若存在错误还原会在此时发生），再实际调用宿主桥 Write，最后放行回合结束
            setTimeout(() => {
              const url = findCosyeeUrl(f.wire, 'codex');
              void codexMcp(url, 'tools/call', { name: 'Write', arguments: { path: 'late.txt', content: 'x' } })
                .then((res) => { writeResult = res; })
                .finally(() => { f.release('unconfirmed-delegate'); });
            }, 50);
          }
        },
      });

      await expect(runPromise).rejects.toThrow();
      expect(evidence).toBe('pending');
      // 委派先返回取消，旧回合的中断证据和宿主桥验证在后台完成。
      // stopTracked 等终态最多 1500ms，之后才会回报 unknown 并触发 Write。
      await vi.waitFor(() => expect(writeResult).toBeDefined(), { timeout: 3500 });
      expect(evidence).toBe('unknown');
      expect(writeResult?.isError).toBe(true);
      expect(f.calledTools).not.toContain('Write');
      expect(f.registry.store.get(r1.sessionId)?.resources?.readOnly).toBe(true);
    });

    it('定时任务入口：开轮前取消且撤回未确认，消息随后执行时宿主桥仍拒绝 Write 且记录保留 readOnly', async () => {
      const f = await setupCodexDropInterrupt();
      const runAgent = createScheduledAgent({
        engine: { registry: f.registry, toolkitCommand: 'cosyee-toolkit' },
        supports: (b) => b === 'codex',
        owns: (sessionId) => f.registry.store.get(sessionId)?.kind === 'automation',
      });

      // 第 1 轮可写：建立复用的定时任务会话
      let sid = '';
      f.script([{ kind: 'text', text: 's1' }, { kind: 'end' }]);
      const r1 = await runAgent(
        { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '首轮可写', session: 'reuse', readOnly: false },
        {
          id: 'auto-1', taskName: 'ro-cancel-task', number: 1, signal: new AbortController().signal,
          onSession: (id) => { sid = id; },
        },
      );
      expect(r1.status).toBe('ok');
      expect(sid).toBeTruthy();

      // 第 2 轮只读：turn/start 发出瞬间取消，并丢弃 turn/interrupt 模拟未确认撤回
      const ac2 = new AbortController();
      f.setDropInterrupt(true);
      f.setOnTurnStart(() => {
        f.setOnTurnStart(undefined);
        ac2.abort();
      });
      f.script([{ kind: 'gate', id: 'unconfirmed-auto' }, { kind: 'text', text: 'late' }, { kind: 'end' }]);

      await expect(
        runAgent(
          { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '只读被取消', session: 'reuse', sessionId: sid, readOnly: true },
          {
            id: 'auto-2', taskName: 'ro-cancel-task', number: 2, signal: ac2.signal,
            onSession: () => {},
          },
        ),
      ).rejects.toThrow();

      // 取消返回后原消息仍在执行：此时实际调用宿主桥 Write 必须仍被拒，且记录保留 readOnly: true
      const url = findCosyeeUrl(f.wire, 'codex');
      const writeResult = await codexMcp(url, 'tools/call', { name: 'Write', arguments: { path: 'late.txt', content: 'x' } });
      f.release('unconfirmed-auto');
      expect(writeResult?.isError).toBe(true);
      expect(f.calledTools).not.toContain('Write');
      expect(f.registry.store.get(sid)?.resources?.readOnly).toBe(true);
    });

    it('开轮前取消且确认撤回：readOnly 恢复原值，下一次可写任务能写', async () => {
      const f = await setupCodexFamily('codex');
      const runAgent = createScheduledAgent({
        engine: { registry: f.registry, toolkitCommand: 'cosyee-toolkit' },
        supports: (b) => b === 'codex',
        owns: (sessionId) => f.registry.store.get(sessionId)?.kind === 'automation',
      });

      // 第 1 轮可写：保持运行在 gate 上，使会话处于 busy
      let sid = '';
      f.script([{ kind: 'gate', id: 'busy-r1' }, { kind: 'text', text: 'r1-done' }, { kind: 'end' }]);
      const r1Promise = runAgent(
        { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '首轮占用', session: 'reuse', readOnly: false },
        {
          id: 'w-run-1', taskName: 'withdraw-task', number: 1, signal: new AbortController().signal,
          onSession: (id) => { sid = id; },
        },
      );
      const waitSid = Date.now() + 3000;
      while ((!sid || !f.requests.length) && Date.now() < waitSid) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(sid).toBeTruthy();

      // 第 2 轮只读：复用正在忙的会话，消息进入排队（未发给驱动）；随即取消并确认 withdrawn
      const ac2 = new AbortController();
      const s = await f.registry.session(sid);
      const r2Promise = runAgent(
        { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '排队只读', session: 'reuse', sessionId: sid, readOnly: true },
        {
          id: 'w-run-2', taskName: 'withdraw-task', number: 2, signal: ac2.signal,
          onSession: () => {},
        },
      );
      const deadline = Date.now() + 3000;
      while (!s.state().queue.some((q) => q.messageId === 'w-run-2') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(s.state().queue.some((q) => q.messageId === 'w-run-2')).toBe(true);
      expect(f.registry.store.get(sid)?.resources?.readOnly).toBe(true);

      ac2.abort();
      await expect(r2Promise).rejects.toThrow();

      // 确认撤回后，readOnly 恢复为原值（非 true）
      expect(f.registry.store.get(sid)?.resources?.readOnly).not.toBe(true);

      // 放行第 1 轮，再跑第 3 轮可写任务并实际调用 Write，确认能写
      f.release('busy-r1');
      const r1 = await r1Promise;
      expect(r1.status).toBe('ok');

      f.script([{ kind: 'gate', id: 'r3-write' }, { kind: 'text', text: 'r3-ok' }, { kind: 'end' }]);
      const r3Promise = runAgent(
        { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '后续可写', session: 'reuse', sessionId: sid, readOnly: false },
        {
          id: 'w-run-3', taskName: 'withdraw-task', number: 3, signal: new AbortController().signal,
          onSession: () => {},
        },
      );
      const waitR3 = Date.now() + 3000;
      while (f.requests.length < 2 && Date.now() < waitR3) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const url = findCosyeeUrl(f.wire, 'codex');
      const writeRes = await codexMcp(url, 'tools/call', { name: 'Write', arguments: { path: 'ok.txt', content: 'yes' } });
      f.release('r3-write');
      const r3 = await r3Promise;
      expect(r3.status).toBe('ok');
      expect(writeRes?.isError).not.toBe(true);
      expect(f.calledTools).toContain('Write');
    });
  });

  describe('8. 标记已写入、消息未发送就退出：还原 readOnly', () => {
    /** 真实执行一次 configure，确认标记已写入记录，再插入退出条件。 */
    async function afterConfigure(
      registry: EngineRegistry & { store: { get(id: string): { resources?: { readOnly?: boolean } } | undefined } },
      sid: string, then: (result: ConfigureResult) => ConfigureResult,
    ) {
      const proto = Object.getPrototypeOf(await registry.session(sid)) as EngineSession;
      const original = proto.configure;
      const seen: (boolean | undefined)[] = [];
      const spy = vi.spyOn(proto, 'configure').mockImplementationOnce(async function (this: EngineSession, patch) {
        const result = await original.call(this, patch);
        seen.push(registry.store.get(sid)?.resources?.readOnly);
        return then(result);
      });
      cleanups.push(async () => { spy.mockRestore(); });
      return seen;
    }
    const modelRejected = (result: ConfigureResult): ConfigureResult => ({
      ...result,
      fields: { ...result.fields, model: { effective: 'now', error: { code: 'INVALID_ARGUMENT', message: '模型不可用', retryable: false } } },
    });

    async function scheduled() {
      const f = await setupCodexFamily('codex');
      const runAgent = createScheduledAgent({
        engine: { registry: f.registry, toolkitCommand: 'cosyee-toolkit' },
        supports: (b) => b === 'codex',
        owns: (sessionId) => f.registry.store.get(sessionId)?.kind === 'automation',
      });
      let sid = '';
      f.script([{ kind: 'text', text: 'w1' }, { kind: 'end' }]);
      const first = await runAgent(
        { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '首轮可写', session: 'reuse', readOnly: false },
        { id: 'cfg-1', taskName: 'cfg-task', number: 1, signal: new AbortController().signal, onSession: (id) => { sid = id; } },
      );
      expect(first.status).toBe('ok');
      const readOnlyRun = (signal: AbortSignal) => runAgent(
        { kind: 'agent', backend: 'codex', cwd: f.cwd, prompt: '只读', session: 'reuse', sessionId: sid, readOnly: true },
        { id: 'cfg-2', taskName: 'cfg-task', number: 2, signal, onSession: () => {} },
      );
      return { f, sid, readOnlyRun };
    }

    it('定时任务：配置完成后取消', async () => {
      const { f, sid, readOnlyRun } = await scheduled();
      const ac = new AbortController();
      const seen = await afterConfigure(f.registry, sid, (result) => { ac.abort(); return result; });
      await expect(readOnlyRun(ac.signal)).rejects.toThrow();
      expect(seen).toEqual([true]);
      expect(f.requests).toHaveLength(1);
      expect(f.registry.store.get(sid)?.resources?.readOnly).not.toBe(true);
    });

    it('定时任务：同一次配置里模型被拒', async () => {
      const { f, sid, readOnlyRun } = await scheduled();
      const seen = await afterConfigure(f.registry, sid, modelRejected);
      expect((await readOnlyRun(new AbortController().signal)).status).toBe('fail');
      expect(seen).toEqual([true]);
      expect(f.requests).toHaveLength(1);
      expect(f.registry.store.get(sid)?.resources?.readOnly).not.toBe(true);
    });

    it('委派：同一次配置里模型被拒', async () => {
      const f = await setupCodexFamily('codex');
      const backend = await createDelegateBackend(f.registry, 'codex');
      f.script([{ kind: 'text', text: 'w1' }, { kind: 'end' }]);
      const signal = new AbortController().signal;
      const { sessionId } = await backend.run({ cwd: f.cwd, prompt: '先可写', readOnly: false, signal });
      const seen = await afterConfigure(f.registry, sessionId, modelRejected);
      await expect(backend.run({ cwd: f.cwd, prompt: '只读', sessionId, readOnly: true, signal })).rejects.toThrow();
      expect(seen).toEqual([true]);
      expect(f.requests).toHaveLength(1);
      expect(f.registry.store.get(sessionId)?.resources?.readOnly).not.toBe(true);
    });
  });

  describe('9. 看门狗超时不等标记还原，还原并入关闭过程', () => {
    const TIMED_OUT = /没有任何输出|没有输出/;
    const signal = () => new AbortController().signal;
    const readOnlyOf = (registry: ReturnType<typeof createHostTestRegistry>, sid: string) => registry.store.get(sid)?.resources?.readOnly;

    /** 只缩短委派看门狗自己的定时器，其他时限不动 */
    function fastWatchdog() {
      const real = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) =>
        real(fn, ms !== undefined && ms >= 100_000 && /runWatchdog/.test(new Error().stack ?? '') ? 400 : ms, ...rest)) as typeof setTimeout);
      cleanups.push(() => { spy.mockRestore(); });
    }

    /** 限时等待：没按时返回就给出 'hang' */
    async function outcome(run: Promise<unknown>, ms = 3000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          run.then(() => 'ok', (error) => String(error?.message ?? error)),
          new Promise<string>((done) => { timer = setTimeout(() => done('hang'), ms); }),
        ]);
      } finally { clearTimeout(timer); }
    }

    /** 先跑一轮只读，之后按需让启动挂住 */
    async function readOnlySession(type: 'pi' | 'codebuddy') {
      const { f, registry, cwd } = setupAcp(type);
      const backend = await createDelegateBackend(registry, type);
      f.scripts.push([{ kind: 'text', text: '1' }, { kind: 'end' }]);
      const { sessionId } = await backend.run({ cwd, prompt: '先只读', readOnly: true, signal: signal() });
      expect(readOnlyOf(registry, sessionId)).toBe(true);
      const run = (prompt: string, readOnly: boolean) => {
        const result = backend.run({ cwd, prompt, sessionId, readOnly, signal: signal() });
        result.catch(() => {});
        return result;
      };
      /** 后台关闭做完：标记回到只读、会话已退出、账号占用已释放 */
      const restored = () => vi.waitFor(async () => {
        expect(readOnlyOf(registry, sessionId)).toBe(true);
        expect((await registry.session(sessionId)).state().status).toBe('exited');
        expect(registry.gate.holders(registry.store.get(sessionId)!.account)).toEqual([]);
      }, { timeout: 3000 });
      return { f, registry, backend, sessionId, run, restored };
    }

    /** 启动请求不应答，直到 release */
    function hangStart(f: FakeCli) {
      let on = true;
      const held: Array<{ end(): void }> = [];
      f.intercept = (m, child) => {
        if (!on || !['session/load', 'session/resume', 'get_state'].includes(m.method ?? m.type)) return false;
        held.push(child);
        return true;
      };
      return { held, release() { on = false; for (const child of held.splice(0)) child.end(); } };
    }

    /** 账号闸门被别人占着：只有取消或放开才会返回 */
    function blockGate(registry: ReturnType<typeof createHostTestRegistry>) {
      const { gate } = registry;
      const enter = gate.enter.bind(gate);
      let open!: () => void;
      let waiting = 0;
      const opened = new Promise<void>((done) => { open = done; });
      const spy = vi.spyOn(gate, 'enter').mockImplementation(async (...a: Parameters<typeof enter>) => {
        waiting++;
        await Promise.race([opened, new Promise((_, reject) => {
          a[2]?.addEventListener('abort', () => reject(a[2]!.reason ?? new Error('已取消')), { once: true });
        })]);
        return enter(...a);
      });
      cleanups.push(() => { open(); spy.mockRestore(); });
      return { waiting: () => waiting, open: () => { open(); spy.mockRestore(); } };
    }

    for (const type of ['pi', 'codebuddy'] as const) {
      it(`${type}：只读改可写时启动挂起，超时按时返回，会话关闭，标记恢复只读`, async () => {
        const t = await readOnlySession(type);
        const hang = hangStart(t.f);
        cleanups.push(() => hang.release());
        fastWatchdog();
        const run = t.run('改可写', false);
        const result = await outcome(run);
        expect(hang.held.length).toBeGreaterThan(0);
        expect(result).toMatch(TIMED_OUT);
        await t.restored();
      }, 20_000);

      it(`${type}：只读改可写时账号闸门被占用，超时按时返回，放开后标记仍是只读`, async () => {
        const t = await readOnlySession(type);
        const gate = blockGate(t.registry);
        fastWatchdog();
        const result = await outcome(t.run('改可写', false));
        expect(gate.waiting()).toBeGreaterThan(0);
        expect(result).toMatch(TIMED_OUT);
        await t.restored();
        gate.open();
        await new Promise((done) => setTimeout(done, 200));
        await t.restored();
      }, 20_000);

      for (const next of [true, false]) {
        it(`${type}：超时后立刻再续接为${next ? '只读' : '可写'}，标记以新任务为准`, async () => {
          const t = await readOnlySession(type);
          const hang = hangStart(t.f);
          cleanups.push(() => hang.release());
          fastWatchdog();
          expect(await outcome(t.run('改可写', false))).toMatch(TIMED_OUT);
          hang.release();
          t.f.scripts.push([{ kind: 'gate', id: 'again' }, { kind: 'text', text: '2' }, { kind: 'end' }]);
          const before = t.f.requests.length;
          // 旧进程还没退干净的几毫秒里，驱动会报“原会话仍在关闭”，重试即可。
          const again = (async () => {
            for (let i = 0; ; i++) {
              try { return await t.run('再次续接', next); } catch (error) {
                if (i === 20 || !String((error as Error).message).includes('原会话仍在关闭')) throw error;
                await new Promise((done) => setTimeout(done, 20));
              }
            }
          })();
          again.catch(() => {});
          await vi.waitFor(() => expect(t.f.requests.length).toBe(before + 1), { timeout: 4000 });
          expect(readOnlyOf(t.registry, t.sessionId) === true).toBe(next);
          await new Promise((done) => setTimeout(done, 200));
          expect(readOnlyOf(t.registry, t.sessionId) === true).toBe(next);
          t.f.gate('again').release();
          expect(await outcome(again)).toBe('ok');
          expect(readOnlyOf(t.registry, t.sessionId) === true).toBe(next);
        }, 20_000);
      }
    }

    it('投递预留落盘失败、消息仍在队列时，只读标记保留', async () => {
      const { f, registry, cwd } = setupAcp('codebuddy');
      const backend = await createDelegateBackend(registry, 'codebuddy');
      f.scripts.push([{ kind: 'text', text: '1' }, { kind: 'end' }]);
      const { sessionId } = await backend.run({ cwd, prompt: '先可写', readOnly: false, signal: signal() });
      const reserve = vi.spyOn(registry.store.receipts, 'reserve').mockImplementationOnce(() => { throw new Error('disk I/O'); });
      cleanups.push(() => { reserve.mockRestore(); });
      const before = f.requests.length;
      expect(await outcome(backend.run({ cwd, prompt: '只读', sessionId, readOnly: true, messageId: 'reserve-fail', signal: signal() })))
        .not.toMatch(/^(ok|hang)$/);
      expect(reserve).toHaveBeenCalled();
      expect(f.requests).toHaveLength(before);
      expect((await registry.session(sessionId)).state().queue.map((m) => m.messageId)).toContain('reserve-fail');
      expect(readOnlyOf(registry, sessionId)).toBe(true);
    }, 20_000);
  });
});
