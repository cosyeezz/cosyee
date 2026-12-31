import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { REQUIRED_CAPS, type EngineToolInfo, type ToolCategory } from '@cosyee/shared';
import {
  fault, resolvedTools, type DriverEvent, type DriverInventory, type DriverSession, type DriverStart,
  type EngineAdapter, type ResolvedResources,
} from '../contract.js';
import type { ConformanceFixture, ModelRequest, ScriptStep } from '../conformance/fixture.js';
import { allowed } from './common.js';
import { installFixtureProfile } from '../testing/specFixture.js';
import { createHostTestRegistry, createTestResources, type HostTestOptions } from './testing.js';

export function demoMcp(options: HostTestOptions): HostTestOptions {
  const server = { name: 'demo', transport: 'http' as const, url: 'http://demo.invalid/mcp' };
  const tool = { name: 'echo', description: '回显', inputSchema: { type: 'object' } };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url) !== server.url || typeof init?.body !== 'string') throw Error('未知测试请求');
    const { id, method, params } = JSON.parse(init.body);
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize': return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: server.name, version: '1' } });
      case 'notifications/initialized': return new Response(null, { status: 202 });
      case 'tools/list': return reply({ tools: [tool] });
      case 'tools/call': return reply({ content: [{ type: 'text', text: JSON.stringify(params.arguments) }] });
      default: throw Error(`未知 MCP 方法 ${method}`);
    }
  };
  // 空闲查询不启动发现；仅项目目录预置已知定义，会话清单必须来自实际投影。
  const resources = createTestResources({ ...options, mcp: [server] });
  const catalog = (seen: DriverInventory | null = null): DriverInventory => ({
    mcp: seen?.mcp.filter(m => m.name !== server.name || m.state !== 'unknown') ?? [],
    tools: [...(seen?.tools ?? []), { id: `mcp__${server.name}__${tool.name}`, name: tool.name,
      category: 'other', source: 'mcp', server: server.name, visible: null }],
  });
  return { ...options, fetch, resources: { ...resources,
    tools: (r, seen) => resources.tools(r, r.sessionId ? seen : catalog(seen)),
    mcp: (r, seen) => resources.mcp!(r, r.sessionId ? seen : catalog(seen)),
  } };
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

export function fakeAdapter(machine = 'local', optional = true, type = 'scripted') {
  installFixtureProfile(type);
  const refs = ['a', 'b', 'disabled'].map((accountId) => ({ type, machine, accountId }));
  const scripts: ScriptStep[][] = [];
  const holds = new Map<string, ReturnType<typeof barrier>>();
  const blocking = new Map<string, { enter: () => void; wait: Promise<void> }>();
  const requests: ModelRequest[] = [];
  const gate = (id: string) => {
    if (!holds.has(id)) holds.set(id, barrier());
    return holds.get(id)!;
  };
  function inventory(resources: ResolvedResources): DriverInventory {
    const tools: Omit<EngineToolInfo, 'enabled'>[] = [];
    function add(id: string, category: ToolCategory, server?: string, name = id) {
      tools.push({ id, name, category, source: server ? 'cosyee' : 'builtin',
        visible: allowed(resources.tools, id, category, type), server });
    }
    add('Read', 'read');
    add('Edit', 'edit');
    add('Shell', 'shell');
    if (optional) {
      add('Ask', 'ask');
    }
    const projected = resolvedTools(resources);
    for (const t of projected) add('mcp__cosyee__' + t.name, t.category, 'cosyee', t.name);
    return { tools, mcp: projected.length ? [{ name: 'cosyee', state: 'connected',
      source: 'cosyee', toolIds: tools.filter((t) => t.server === 'cosyee').map((t) => t.id) }] : [] };
  }

  function start(spec: DriverStart, emit: (e: DriverEvent) => void): DriverSession {
    let active: string | undefined;
    let stopped = false;
    let pending: ReturnType<typeof barrier> | undefined;
    let task: string | undefined;
    let request: ModelRequest;
    const native = spec.native ?? { kind: 'fake', id: randomUUID() };
    function finish(outcome: 'ok' | 'error' | 'interrupted', text?: string, code?: string, retryAt?: number) {
      if (!active) return;
      active = undefined;
      emit({ kind: 'turn.end', data: { outcome, text, error: code ? fault(code, '模拟失败', { retryAt }).error : undefined } });
    }

    async function play(turnId: string, messages: ModelRequest['messages']) {
      active = turnId;
      const { resources } = spec;
      request = {
        model: spec.model!, effort: spec.effort, systemPrompt: spec.systemPrompt, messages: [...messages],
        tools: inventory(resources).tools.filter((t) => t.visible).map((t) => t.name),
        skills: resources.skills.filter((s) => s.mode === 'on' || messages.some((m) => m.content.some(
          (p) => p.type === 'text' && p.text === '/' + s.name))).map((s) => s.name),
      };
      requests.push(request);
      emit({ kind: 'turn.start', data: { turnId, messageIds: messages.map((m) => m.messageId),
        startedBy: messages.length ? 'message' : 'engine', startedAt: Date.now(), anchor: turnId } });
      let text: string | undefined;
      for (const step of scripts.shift() ?? []) {
        if (active !== turnId) return;
        if (step.kind === 'gate') await gate(step.id).wait;
        if (step.kind === 'text') {
          text = step.text;
          emit({ kind: 'message', data: { type: 'assistant', message: {
            role: 'assistant', content: [{ type: 'text', text }] } } });
        }
        if (step.kind === 'tool') {
          const id = randomUUID();
          emit({ kind: 'message', data: { type: 'assistant', message: { content: [
            { type: 'tool_use', name: step.name, input: step.input, id },
          ] } } });
          emit({ kind: 'message', data: { type: 'user', message: { content: [
            { type: 'tool_result', tool_use_id: id, content: step.result },
          ] } } });
        }
        if (step.kind === 'question') {
          pending = barrier();
          emit({ kind: 'request', data: { ...step, requestId: randomUUID(), at: Date.now() } });
          await pending.wait;
        }
        if (step.kind === 'fail') return finish('error', text, step.code, step.retryAt);
        if (step.kind === 'crash') return emit({ kind: 'exit', data: { reason: 'crashed' } });
        if (step.kind === 'background') {
          task = step.taskId;
          emit({ kind: 'background', data: { tasks: [{ taskId: task, state: 'running' }] } });
        }
        if (step.kind === 'end') break;
      }
      if (turnId !== active || stopped) return;
      emit({ kind: 'usage', data: { requestId: randomUUID(), at: Date.now(), scope: 'main',
        input: 2, output: 1, cacheRead: null, cacheWrite: null } });
      finish('ok', text);
      if (task) {
        task = undefined;
        emit({ kind: 'background', data: { tasks: [] } });
        await play(randomUUID(), []);
      }
    }

    return {
      native,
      async prompt({ turnId, messages }) { void play(turnId, messages); },
      async steer(m) { request.messages.push(m); emit({ kind: 'steer.consumed', data: { messageId: m.messageId } }); },
      async interrupt() { finish('interrupted'); pending?.release(); },
      async inventory() { return inventory(spec.resources); },
      async configure(patch) {
        Object.assign(spec, patch);
        const now = { effective: 'now' as const };
        return { tools: { ...now, enforced: true }, mcp: now, skills: now, systemPrompt: now,
          model: { ...now, actual: spec.model }, effort: { ...now, actual: spec.effort ?? undefined } };
      },
      async reply(requestId) {
        emit({ kind: 'request.closed', data: { requestId, reason: 'answered' } });
        pending?.release();
        return { ok: true };
      },
      async stopBackground(id) { if (id !== task) return false; task = undefined; return true; },
      async rewind() { return native; },
      async fork() { return { kind: 'fake', id: randomUUID() }; },
      async compact() { emit({ kind: 'compaction', data: { trigger: 'manual', phase: 'done' } }); },
      async close() {
        const hold = blocking.get(spec.sessionId);
        hold?.enter();
        if (hold) await hold.wait;
        stopped = true;
        finish('interrupted');
        pending?.release();
        emit({ kind: 'exit', data: { reason: 'closed' } });
      },
    };
  }

  const caps = optional ? ['background', 'ask', 'steer', 'images', 'quota', 'effort', 'rewind', 'fork', 'compact'] : [];
  const adapter: EngineAdapter = {
    type, label: '模拟驱动', icon: 'test', history: 'runtime',
    capabilities: [...REQUIRED_CAPS, ...caps].map((id) => ({ id, version: 1 })),
    async accounts() {
      return refs.map((ref, i) => ({ ref, label: ref.accountId, state: i === 2 ? 'disabled' : 'ready', isDefault: i === 0 }));
    },
    async defaultAccount() { return 'a'; },
    async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装测试驱动'); },
    async migrate({ native }) { return { ...native, id: randomUUID() }; },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() {
          return ['one', 'two'].map((id) => ({ id, label: id, images: optional, efforts: optional ? ['low', 'high'] : [] }));
        },
        async quota() { return [{ id: 'test', label: '模拟', usedPercent: null }]; },
        async inventory(_, o) { return inventory(o.resources); },
        async start(spec, emit) { return start(spec, emit); },
        async release() {},
        async dispose() {},
      };
    },
  };
  return {
    adapter, type, cwd: tmpdir(), unavailableAccount: refs[2], requests,
    script(steps: ScriptStep[]) { scripts.push(steps); },
    release(id: string) { gate(id).release(); },
    lastRequest: () => requests.at(-1) ?? null,
    holdClose(id: string) {
      const entered = barrier();
      const held = barrier();
      blocking.set(id, { enter: entered.release, wait: held.wait });
      return { entered: entered.wait, release: held.release };
    },
  };
}

export function fixture(optional = true, options?: HostTestOptions, type = 'scripted') {
  const f = fakeAdapter(options?.machine, optional, type);
  const registry = createHostTestRegistry([f.adapter], options?.resources || options?.mcp || options?.fetch
    ? options : demoMcp(options ?? {}));
  let unregister = registry.registrations.get(f.type)!;
  return {
    ...f, registry, setEgress: registry.setEgress, disposeEngine: () => unregister(),
    registerEngine() { unregister = registry.register(f.adapter); },
    dispose: () => registry.dispose(),
  } satisfies ConformanceFixture;
}
