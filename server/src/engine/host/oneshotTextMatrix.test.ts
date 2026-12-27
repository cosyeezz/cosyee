import { fileAccountSites } from './claudeAccounts.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuxiliaryTranslateConfig, SubagentRoute } from '@cosyee/shared';
import type { DriverContext, DriverProcess, EngineAdapter } from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { FakeCli, type FakeProcess } from '../adapters/acp/fake.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { agyAgentFile } from '../adapters/agy/agents.js';
import { createAgyAdapter, createCodexAdapter } from './codexFamily.js';
import { TranslateEngine } from '../../translate/engine.js';
import { runAuxiliaryText } from '../../translate/auxiliaryText.js';
import { createEngineRunnerFactory } from './oneshotRunner.js';

type Json = Record<string, any>;
type Backend = 'agy' | 'codebuddy' | 'dsh' | 'kirocli' | 'codex' | 'pi' | 'claude';
type TaskKind = 'translate' | 'title' | 'mail';

const BACKENDS: readonly Backend[] = ['agy', 'codebuddy', 'dsh', 'kirocli', 'codex', 'pi', 'claude'];
const TASKS: readonly TaskKind[] = ['translate', 'title', 'mail'];

const TASK_PROMPTS: Record<TaskKind, { label: string; systemMarker: string; systemPrompt?: string; userText: string }> = {
  translate: {
    label: '翻译',
    systemMarker: '翻译引擎',
    userText: 'Hello world',
  },
  title: {
    label: '标题',
    systemMarker: '你是会话标题生成器',
    systemPrompt: '你是会话标题生成器，只输出一句简短标题。',
    userText: '帮我排查登录态失效的问题',
  },
  mail: {
    label: '邮件',
    systemMarker: '你是邮件整理助手',
    systemPrompt: '你是邮件整理助手，只输出 JSON 摘要。',
    userText: 'From: ops@example.com\nSubject: 告警\nBody: 磁盘使用率 90%',
  },
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

interface Harness {
  registry: ReturnType<typeof createHostTestRegistry>;
  cwd: string;
  model: string;
  assertTextOnly(expectedPromptMarker: string): void;
}

function makeRegistry(root: string, spawn: DriverContext['spawn'], adapter: EngineAdapter) {
  const registry = createHostTestRegistry([adapter], {
    machine: 'local',
    workRoot: root,
    spawn,
    fetch: async () => { throw new Error('network disabled'); },
    mcp: [{ name: 'ext', transport: 'stdio' as const, command: 'fixture-mcp', args: ['--ext'] }],
    cosyeeTools: [
      { name: 'Inspect', category: 'read' as const, description: 'Inspect', inputSchema: { type: 'object' } },
      { name: 'Change', category: 'edit' as const, description: 'Change', inputSchema: { type: 'object' } },
    ],
  });
  cleanups.push(() => registry.dispose());
  return registry;
}

function createAcpOrPiHarness(type: 'codebuddy' | 'dsh' | 'kirocli' | 'pi', extraPermNoReject = false): Harness {
  const fake = new FakeCli(type);
  cleanups.push(() => fake.cleanup());
  const permReplies: Json[] = [];
  let piGateReply: unknown;
  let dshDisabledPlugins: string[] = [];

  if (type !== 'pi') {
    const origIntercept = fake.intercept;
    fake.intercept = (m, child: FakeProcess) => {
      if (type === 'dsh' && m.method === 'session/new') {
        const patchFile = child.arg('--patch');
        if (patchFile && fs.existsSync(patchFile)) {
          const patches = JSON.parse(fs.readFileSync(patchFile, 'utf8')) as Json[];
          dshDisabledPlugins = patches.filter(p => p.disabled).map(p => p.id);
        }
        return false;
      }
      if (!m.method && (m.id === 'perm-std' || m.id === 'perm-no-reject')) {
        permReplies.push(m.result);
        return true;
      }
      if (m.method === 'session/prompt') {
        const promptText = m.params?.prompt?.[0]?.text ?? '';
        const prefix = /^<system-instructions>\n([\s\S]*?)\n<\/system-instructions>\n\n/.exec(promptText);
        if (prefix) (child as unknown as { system: string }).system = prefix[1];
        // 在回合中向宿主发反向权限请求，验证适配器一律拒绝
        child.send({
          jsonrpc: '2.0',
          id: 'perm-std',
          method: 'session/request_permission',
          params: {
            sessionId: child.sid,
            options: [
              { kind: 'allow_once', optionId: 'allow-1' },
              { kind: 'reject_once', optionId: 'reject-1' },
            ],
          },
        });
        if (extraPermNoReject) {
          child.send({
            jsonrpc: '2.0',
            id: 'perm-no-reject',
            method: 'session/request_permission',
            params: {
              sessionId: child.sid,
              options: [{ kind: 'allow_once', optionId: 'allow-only' }],
            },
          });
        }
        // 等权限答复回来后再正常输出文本结束回合
        const expectedCount = extraPermNoReject ? 2 : 1;
        const waitPerm = () => {
          if (permReplies.length < expectedCount) { setTimeout(waitPerm, 5); return; }
          const sys = (child as unknown as { system: string }).system;
          fake.requests.push({
            model: 'one', effort: undefined, skills: [], systemPrompt: sys,
            tools: [...child.tools], messages: [],
          });
          child.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${type}-ok` }, messageId: 'm1' });
          child.reply(m, { stopReason: 'end_turn' });
        };
        waitPerm();
        return true;
      }
      return origIntercept?.(m, child) ?? false;
    };
  } else {
    fake.intercept = (m, child: FakeProcess) => {
      if (m.type === 'prompt') {
        const sys = (child as unknown as { system: string }).system;
        fake.requests.push({
          model: 'test/one', effort: undefined, skills: [], systemPrompt: sys,
          tools: [...child.tools], messages: [],
        });
        child.reply(m);
        void child.callCosyee('gate', { toolName: 'bash', input: { command: 'echo 1' }, readOnly: false }).then((res) => {
          piGateReply = res;
          child.send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi-ok' } });
          child.send({ type: 'message_end', message: { role: 'assistant', usage: { input: 5, output: 2 } } });
          child.send({ type: 'agent_settled' });
        });
        return true;
      }
      return false;
    };
  }

  const registry = makeRegistry(fake.root, fake.ctx.spawn, fake.adapter);
  return {
    registry,
    cwd: fake.root,
    model: type === 'pi' ? 'test/one' : 'one',
    assertTextOnly(expectedPromptMarker: string) {
      const req = fake.requests.at(-1)!;
      expect(req).toBeTruthy();
      // 工具全禁
      expect(req.tools).toEqual([]);
      const child = fake.child;
      if (type === 'codebuddy') {
        expect(child.arg('--tools')).toBe('');
        expect(child.args).toContain('--strict-mcp-config');
      } else if (type === 'dsh') {
        expect(dshDisabledPlugins).toEqual(expect.arrayContaining(['tool-fs', 'tool-bash', 'user-questions', 'plan-mode', 'skill']));
      } else if (type === 'kirocli') {
        const sessionNew = child.input.find(m => m.method === 'session/new');
        const agent = sessionNew?.params?._meta?.kiro?.customAgents?.[0];
        expect(agent?.tools).toEqual([]);
      } else if (type === 'pi') {
        expect(child.args).toContain('--no-mcp');
        expect(child.args).toContain('--no-skills');
        expect(child.args).toContain('--no-extensions');
        expect(child.args).toContain('--no-approve');
        expect(child.env.COSYEE_PI_BOOT_ACTIVE_NATIVE).toBe('[]');
        expect(child.arg('--exclude-tools')).toContain('bash');
      }
      // 权限一律拒绝
      if (type === 'pi') {
        expect(typeof piGateReply).toBe('string');
        expect((piGateReply as string).length).toBeGreaterThan(0);
      } else {
        expect(permReplies[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-1' } });
        if (extraPermNoReject) {
          expect(permReplies[1]).toEqual({ outcome: { outcome: 'cancelled' } });
        }
      }
      // 系统提示传到
      expect(req.systemPrompt).toContain(expectedPromptMarker);
    },
  };
}

function createClaudeHarness(): Harness {
  const root = mkTmp('cosyee-matrix-claude-');
  const home = path.join(root, 'acc');
  fs.mkdirSync(home, { recursive: true });
  const fake = new FakeClaude(root);
  let canUseToolReply: Json | undefined;
  const origSpawn = fake.spawn;
  const wrappedSpawn: DriverContext['spawn'] = (cmd, args, opts) => {
    const proc = origSpawn(cmd, args, opts);
    const fakeProc = fake.processes.at(-1)!;
    // 在模型回复前发一个 can_use_tool 请求，检查适配器答复 behavior: 'deny'
    fake.scripts.push([
      { kind: 'question', questions: [{ question: 'run bash?', options: [{ label: 'yes' }] }] },
      { kind: 'text', text: 'claude-ok' },
      { kind: 'end' },
    ]);
    const origStdin = proc.child.stdin!;
    const origWrite = origStdin.write.bind(origStdin);
    origStdin.write = ((chunk: unknown, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
      for (const line of text.split('\n').filter(Boolean)) {
        try {
          const frame = JSON.parse(line);
          if (frame.type === 'control_response' && frame.response?.response?.behavior) {
            canUseToolReply = frame.response.response;
          }
        } catch { /* ignore */ }
      }
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof origStdin.write;
    void fakeProc;
    return proc;
  };

  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine: 'local',
    baseHome: home,
    version: async () => '2.1.351',
    accounts: {
      listAsync: async () => ({
        list: [{
          id: 'default', label: 'Default', active: true, loggedIn: true, isDefault: true,
        } as unknown as import('../adapters/claude/accounts.js').ClaudeAccountEntry],
      }),
      activeId: () => 'default',
      subagentClaudeId: () => 'default',
      dirFor: (id) => (id === 'default' ? home : undefined),
      sessionAccountState: (id) => ({ id, missing: id !== 'default' }),
    },
  });
  const registry = makeRegistry(root, wrappedSpawn, adapter);
  return {
    registry,
    cwd: root,
    model: 'sonnet',
    assertTextOnly(expectedPromptMarker: string) {
      const proc = fake.processes.find(p => !p.args.includes('--version'))!;
      const req = fake.requests.at(-1)!;
      // 工具全禁
      expect(req.tools).toEqual([]);
      expect(proc.args).toContain('--tools');
      expect(proc.args[proc.args.indexOf('--tools') + 1]).toBe('');
      expect(proc.args).toContain('--strict-mcp-config');
      expect(proc.args).toContain('--disable-slash-commands');
      expect(proc.args).toContain('--no-session-persistence');
      // 权限一律拒绝
      expect(canUseToolReply?.behavior).toBe('deny');
      // 系统提示传到
      expect(req.systemPrompt).toContain(expectedPromptMarker);
    },
  };
}

function createCodexHarness(): Harness {
  const root = mkTmp('cosyee-matrix-codex-');
  const home = path.join(root, 'acc');
  fs.mkdirSync(home, { recursive: true });
  let threadStartParams: Json | undefined;
  let turnStartParams: Json | undefined;
  let cmdApprovalReply: Json | undefined;
  let elicitReply: Json | undefined;

  const spawn: DriverContext['spawn'] = (_cmd, args) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
    let doneResolve!: () => void;
    const done = new Promise<void>(r => { doneResolve = r; });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      stdin.end(); stdout.end(); stderr.end();
      doneResolve();
    };
    const send = (msg: Json) => { if (!ended) stdout.write(JSON.stringify(msg) + '\n'); };
    if (args.includes('--version')) {
      queueMicrotask(() => { stdout.write('codex-cli 0.179.0\n'); end(); });
    } else {
      let activeTurnId = '';
      let pendingApprovals = 0;
      const finishTurn = () => {
        send({ method: 'item/agentMessage/delta', params: { threadId: 't-1', turnId: activeTurnId, itemId: 'a1', delta: 'codex-ok' } });
        send({ method: 'turn/completed', params: { threadId: 't-1', turn: { id: activeTurnId, items: [], status: 'completed', error: null } } });
      };
      createInterface({ input: stdin }).on('line', (line) => {
        const msg = JSON.parse(line) as Json;
        if (!msg.method) {
          if (msg.id === 'approve-cmd') cmdApprovalReply = msg.result;
          if (msg.id === 'elicit-mcp') elicitReply = msg.result;
          pendingApprovals--;
          if (pendingApprovals === 0) finishTurn();
          return;
        }
        const reply = (result: Json) => send({ id: msg.id, result });
        if (msg.method === 'initialize') reply({ userAgent: 'codex/0.179.0 fake' });
        else if (msg.method === 'initialized') { /* notify */ }
        else if (msg.method === 'config/read') reply({ config: { mcp_servers: {} } });
        else if (msg.method === 'hooks/list') send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
        else if (msg.method === 'model/list') reply({ data: [{ model: 'gpt-5.5' }], nextCursor: null });
        else if (msg.method === 'thread/start') {
          threadStartParams = msg.params;
          reply({ thread: { id: 't-1', turns: [] }, model: msg.params.model ?? 'gpt-5.5' });
        } else if (msg.method === 'turn/start') {
          turnStartParams = msg.params;
          activeTurnId = 'turn-1';
          const turn = { id: activeTurnId, items: [], status: 'inProgress' };
          send({ method: 'turn/started', params: { threadId: 't-1', turn } });
          reply({ turn });
          pendingApprovals = 2;
          send({ id: 'approve-cmd', method: 'item/commandExecution/requestApproval', params: { threadId: 't-1', turnId: activeTurnId, itemId: 'c1', command: 'echo 1' } });
          send({ id: 'elicit-mcp', method: 'mcpServer/elicitation/request', params: { threadId: 't-1', turnId: activeTurnId, mode: 'form', serverName: 'ext', message: 'allow?', requestedSchema: {} } });
        } else if (msg.id !== undefined) {
          reply({});
        }
      });
    }
    const exited = done.then(() => ({ code: 0, signal: null }));
    return {
      pid: 201,
      child,
      exited,
      stop: async () => { end(); await exited; },
    };
  };

  const adapter = createCodexAdapter({
    machine: 'local',
    cli: { command: process.execPath, args: ['fake-codex'], version: '0.179.0' },
    accounts: {
      list: () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
      accountFor: (id) => (id === 'a' ? { dir: home } : null),
    },
  });
  const registry = makeRegistry(root, spawn, adapter);
  return {
    registry,
    cwd: root,
    model: 'gpt-5.5',
    assertTextOnly(expectedPromptMarker: string) {
      // 工具全禁
      expect(threadStartParams?.ephemeral).toBe(true);
      expect(threadStartParams?.environments).toEqual([]);
      expect(threadStartParams?.sandbox).toBe('read-only');
      expect(turnStartParams?.approvalPolicy).toBe('never');
      expect(turnStartParams?.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
      expect(turnStartParams?.environments).toEqual([]);
      // 权限一律拒绝
      expect(cmdApprovalReply).toEqual({ decision: 'decline' });
      expect(elicitReply).toMatchObject({ action: 'decline' });
      // 系统提示传到
      expect(threadStartParams?.developerInstructions).toContain(expectedPromptMarker);
    },
  };
}

function createAgyHarness(): Harness {
  const root = mkTmp('cosyee-matrix-agy-');
  const home = path.join(root, 'acc');
  fs.mkdirSync(home, { recursive: true });
  let spawnArgs: string[] = [];
  let sessionNewParams: Json | undefined;
  let permReply: Json | undefined;
  let agentMdContent = '';

  const spawn: DriverContext['spawn'] = (_cmd, args) => {
    spawnArgs = [...args];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
    let doneResolve!: () => void;
    const done = new Promise<void>(r => { doneResolve = r; });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      stdin.end(); stdout.end(); stderr.end();
      doneResolve();
    };
    const send = (msg: Json) => { if (!ended) stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); };
    let promptId: unknown;
    createInterface({ input: stdin }).on('line', (line) => {
      const msg = JSON.parse(line) as Json;
      if (!msg.method) {
        if (msg.id === 'perm-agy') {
          permReply = msg.result;
          send({ method: 'session/update', params: { sessionId: 'agy-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy-ok' } } } });
          send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
        }
        return;
      }
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'session/new') {
        sessionNewParams = msg.params;
        const agentIdx = spawnArgs.indexOf('--agent');
        if (agentIdx >= 0) {
          const agentFile = agyAgentFile(home, spawnArgs[agentIdx + 1]!);
          if (fs.existsSync(agentFile)) agentMdContent = fs.readFileSync(agentFile, 'utf8');
        }
        send({
          id: msg.id,
          result: {
            sessionId: 'agy-s1',
            models: {
              currentModelId: 'gemini-4-hydrogen-low',
              availableModels: [{ modelId: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' }],
            },
          },
        });
      } else if (msg.method === 'session/set_model') send({ id: msg.id, result: {} });
      else if (msg.method === 'session/prompt') {
        promptId = msg.id;
        send({
          id: 'perm-agy',
          method: 'session/request_permission',
          params: {
            sessionId: 'agy-s1',
            toolCall: { name: 'run_command', rawInput: { CommandLine: 'echo 1' } },
            options: [
              { kind: 'allow_once', optionId: 'yes' },
              { kind: 'reject_once', optionId: 'no' },
            ],
          },
        });
      } else {
        send({ id: msg.id, result: {} });
      }
    });
    return {
      pid: 202,
      child,
      exited: done.then(() => ({ code: 0, signal: null })),
      stop: async () => end(),
    };
  };

  const adapter = createAgyAdapter({
    machine: 'local',
    cli: { command: process.execPath, args: ['fake-agy'] },
    accounts: {
      list: () => ({ list: [{ id: 'a', label: 'A', loggedIn: true, active: true }] }),
      accountFor: (id) => (id === 'a' ? { dir: home } : null),
    },
  });
  const registry = makeRegistry(root, spawn, adapter);
  return {
    registry,
    cwd: root,
    model: 'gemini-4-hydrogen',
    assertTextOnly(expectedPromptMarker: string) {
      // 工具全禁：agent 配置声明 tools: []，不传外部 MCP
      expect(spawnArgs.indexOf('--agent')).toBeGreaterThanOrEqual(0);
      expect(agentMdContent).toMatch(/tools:\s*\[\]/);
      expect(sessionNewParams?.mcpServers ?? []).toEqual([]);
      // 权限一律拒绝
      expect(permReply).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
      // 系统提示传到
      expect(sessionNewParams?._meta?.antigravity?.systemPrompt?.append).toContain(expectedPromptMarker);
    },
  };
}

function createHarness(backend: Backend): Harness {
  if (backend === 'claude') return createClaudeHarness();
  if (backend === 'codex') return createCodexHarness();
  if (backend === 'agy') return createAgyHarness();
  return createAcpOrPiHarness(backend);
}

async function runTask(backend: Backend, task: TaskKind): Promise<{ text: string; harness: Harness }> {
  const harness = createHarness(backend);
  const factory = createEngineRunnerFactory({ registry: harness.registry, cwd: harness.cwd });
  const spec = TASK_PROMPTS[task];
  if (task === 'translate') {
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    const route = { backend, model: harness.model, effort: null } as unknown as SubagentRoute;
    engine.applyConfig({ route, warm: false, target: 'zh', alt: 'en' } as unknown as AuxiliaryTranslateConfig);
    const res = await engine.translate({
      lang: 'zh',
      text: spec.userText,
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    return { text: res.text, harness };
  }
  const res = await runAuxiliaryText(
    { factory },
    {
      route: { backend, model: harness.model, effort: null } as unknown as SubagentRoute,
      systemPrompt: spec.systemPrompt!,
      userMessage: spec.userText,
      signal: new AbortController().signal,
      timeoutMs: 15_000,
      onUsage: () => {},
    },
  );
  return { text: res.text, harness };
}

describe('host/oneshotTextMatrix — 三类文本任务 × 七家后端（工具全禁 / 权限一律拒绝 / 系统提示传到）', () => {
  for (const task of TASKS) {
    describe(`任务=${TASK_PROMPTS[task].label}(${task})`, () => {
      for (const backend of BACKENDS) {
        it(`${task} × ${backend}: 工具全禁、权限一律拒绝、系统提示传到`, async () => {
          const { text, harness } = await runTask(backend, task);
          expect(text).toBe(`${backend}-ok`);
          harness.assertTextOnly(TASK_PROMPTS[task].systemMarker);
        });
      }
    });
  }

  it('ACP 文本会话在无 reject 选项时权限回落为 cancelled', async () => {
    const harness = createAcpOrPiHarness('codebuddy', true);
    const factory = createEngineRunnerFactory({ registry: harness.registry, cwd: harness.cwd });
    const res = await runAuxiliaryText(
      { factory },
      {
        route: { backend: 'codebuddy', model: harness.model, effort: null } as unknown as SubagentRoute,
        systemPrompt: TASK_PROMPTS.title.systemPrompt!,
        userMessage: TASK_PROMPTS.title.userText,
        signal: new AbortController().signal,
        timeoutMs: 15_000,
        onUsage: () => {},
      },
    );
    expect(res.text).toBe('codebuddy-ok');
    harness.assertTextOnly(TASK_PROMPTS.title.systemMarker);
  });
});
