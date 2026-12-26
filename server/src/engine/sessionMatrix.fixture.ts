import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { EngineType } from '@cosyee/shared';
import { vi } from 'vitest';
import type { DriverContext, DriverProcess, DriverSpawnOptions } from './contract.js';
import { FakeCli } from './adapters/acp/fake.js';
import { createAgyAdapter } from './adapters/agy/index.js';
import { FakeClaude } from './adapters/claude/fake.js';
import { createClaudeAdapter } from './adapters/claude/index.js';
import { createCodeBuddyAdapter } from './adapters/codebuddy/index.js';
import { createCodexAdapter } from './adapters/codex/index.js';
import { createDshAdapter } from './adapters/dsh/index.js';
import { createKiroCliAdapter } from './adapters/kirocli/index.js';
import { createPiAdapter } from './adapters/pi/index.js';
import { openSession } from './consumers/session.js';
import { runTurn } from './consumers/turn.js';
import { createUsageLedger } from './host/usageLedger.js';
import { UsageLedgerIndex } from './host/usageLedgerIndex.js';
import { createResourceResolver } from './resources/application.js';
import { RuntimeRegistry } from './runtime/index.js';

export const ENGINES = ['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli'] as const;
export const MODES = ['chat', 'delegate', 'automation', 'oneshot'] as const;
export type MatrixEngine = (typeof ENGINES)[number];
export type MatrixMode = (typeof MODES)[number];

type Json = Record<string, any>;

export interface SpawnRecord {
  engine: MatrixEngine;
  pid: number;
  command: string;
  args: string[];
  envKeys: string[];
  env: Record<string, string | undefined>;
}

export interface LedgerRecord {
  backend: string;
  layer: string;
  account: string;
  model: string | null;
}

export interface CellObservation {
  engine: MatrixEngine;
  mode: MatrixMode;
  defaultAccountId: string;
  args: string[];
  envKeys: string[];
  markers: Record<string, unknown>;
  pooled: boolean;
  idleDelaysMs: number[];
  retryReopen: boolean;
  ledgerCount: number;
  ledgerLayer: string | null;
}

const COSYEE_TOOLS = [
  { name: 'Read', category: 'read', description: 'Read', inputSchema: { type: 'object' } },
];

const ENGINE_ENV_PREFIX = /^(?:CLAUDE_|CODEX_|AGY_|PI_|CODEBUDDY_|DSH_|KIRO_|COSYEE_|MCP_TOOL_TIMEOUT)/;

function extractEnvKeys(env: NodeJS.ProcessEnv | undefined): string[] {
  if (!env) return [];
  return Object.keys(env)
    .filter(k => env[k] !== undefined && (
      ENGINE_ENV_PREFIX.test(k) || !(k in process.env) || env[k] !== process.env[k]
    ))
    .sort();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeArgs(rawArgs: readonly string[], root: string, engine: MatrixEngine): string[] {
  const rootFwd = root.replaceAll('\\', '/');
  const rootBwd = root.replaceAll('/', '\\');
  const norm = (value: string) => {
    let out = value;
    out = out.replace(new RegExp(escapeRegExp(rootFwd), 'gi'), '<ROOT>');
    out = out.replace(new RegExp(escapeRegExp(rootBwd), 'gi'), '<ROOT>');
    out = out.replaceAll('\\', '/');
    out = out.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>');
    out = out.replace(/cosyee-[0-9a-f]{8,32}/gi, 'cosyee-<HASH>');
    out = out.replace(/policy-[0-9a-f]{8,32}/gi, 'policy-<HASH>');
    out = out.replace(/cosyee-acp-<UUID>\.log/gi, 'cosyee-acp-<UUID>.log');
    out = out.replace(/http:\/\/127\.0\.0\.1:\d+\/[^\s"']*/g, 'http://127.0.0.1:<PORT>/<TOKEN>');
    out = out.replace(/cosyee-[a-z]+-[^/\\]+/gi, m =>
      m.startsWith('cosyee-acp-') || m === 'cosyee-<HASH>' ? m : 'cosyee-<TMP>');
    // 归一化系统临时目录路径（如 Pi oneshot 的 os.tmpdir()/cosyee-pi-oneshot-... 或 settings/patch 文件）
    const tmpFwd = tmpdir().replaceAll('\\', '/');
    out = out.replace(new RegExp(escapeRegExp(tmpFwd), 'gi'), '<TMP>');
    out = out.replace(/<TMP>\/[^/]+/g, '<TMP>/<DIR>');
    return out;
  };
  const result: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const item = rawArgs[i];
    const prev = i > 0 ? rawArgs[i - 1] : '';
    if (engine === 'claude' && prev === '--settings') {
      // 保留 --settings 的结构化内容在 markers 里单独断言，args 中仅归一为 <SETTINGS_JSON>
      result.push('<SETTINGS_JSON>');
      continue;
    }
    if (engine === 'claude' && prev === '--mcp-config') {
      result.push('<MCP_CONFIG>');
      continue;
    }
    if (engine === 'codex' && item.startsWith('hooks.PostToolUse=')) {
      result.push('hooks.PostToolUse=<HOOKS>');
      continue;
    }
    if (engine === 'pi' && (prev === '-e' || prev === '--mcp-config' || prev === '--session' || prev === '--session-dir' || prev === '--append-system-prompt')) {
      if (prev === '-e') {
        result.push('<EXT:' + path.basename(item) + '>');
      } else if (prev === '--session-dir') {
        const normalized = norm(item);
        result.push(normalized.includes('<ROOT>') ? '<ACCOUNT_SESSIONS_DIR>' : '<TEMP_SESSIONS_DIR>');
      } else if (prev === '--session') {
        result.push('<SESSION_FILE>');
      } else if (prev === '--append-system-prompt') {
        result.push('<PROMPT_FILE>');
      } else {
        result.push('<MCP_CONFIG>');
      }
      continue;
    }
    if ((engine === 'codebuddy' && prev === '--settings') || (engine === 'dsh' && prev === '--patch')) {
      result.push('<CONFIG_FILE>');
      continue;
    }
    result.push(norm(item));
  }
  return result;
}

/** 内存级 Codex app-server 假进程：完整支持 chat / delegate / automation / oneshot 的 JSON-RPC 往返。 */
class FakeCodexHub {
  nextPid = 5000;
  private threadSeq = 0;
  readonly procs: {
    pid: number;
    args: readonly string[];
    env: Record<string, string | undefined>;
    messages: Json[];
    stopped: boolean;
    stop(): Promise<void>;
  }[] = [];

  spawn: DriverContext['spawn'] = (_command, args, options) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
    let resolveExit!: () => void;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      resolveExit = () => resolve({ code: 0, signal: null });
    });
    const pid = this.nextPid++;
    const messages: Json[] = [];
    const send = (msg: Json) => { if (!entry.stopped) stdout.write(JSON.stringify(msg) + '\n'); };
    const entry = {
      pid,
      args: [...args],
      env: { ...(options?.env ?? {}) },
      messages,
      stopped: false,
      async stop() {
        if (entry.stopped) return;
        entry.stopped = true;
        stdin.end();
        stdout.end();
        stderr.end();
        resolveExit();
        await exited;
      },
    };
    this.procs.push(entry);

    createInterface({ input: stdin }).on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as Json;
      messages.push(msg);
      if (msg.id == null) return;
      const p = (msg.params ?? {}) as Json;
      switch (msg.method) {
        case 'initialize':
          send({ id: msg.id, result: { userAgent: 'codex/0.180.0' } });
          return;
        case 'config/read':
          send({ id: msg.id, result: { config: {} } });
          return;
        case 'model/list':
          send({
            id: msg.id,
            result: {
              data: [
                {
                  id: 'gpt-5.4',
                  displayName: 'GPT-5.4',
                  isDefault: true,
                  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
                  defaultReasoningEffort: 'low',
                  contextWindow: 400000,
                },
              ],
              nextCursor: null,
            },
          });
          return;
        case 'thread/start': {
          const tid = `codex-thread-${++this.threadSeq}`;
          send({ id: msg.id, result: { thread: { id: tid } } });
          return;
        }
        case 'thread/resume':
          send({ id: msg.id, result: { thread: { id: p.threadId } } });
          return;
        case 'turn/start': {
          const threadId = p.threadId;
          const turnId = `codex-turn-${++this.threadSeq}`;
          send({ id: msg.id, result: { turn: { id: turnId } } });
          queueMicrotask(() => {
            send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
            send({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId,
                turnId,
                tokenUsage: {
                  modelContextWindow: 400000,
                  total: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0 },
                  last: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0 },
                },
              },
            });
            send({
              method: 'item/completed',
              params: { threadId, turnId, item: { id: 'i1', type: 'agentMessage', text: 'ok' } },
            });
            send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          });
          return;
        }
        default:
          send({ id: msg.id, result: {} });
      }
    });

    return { child, pid, exited, stop: entry.stop };
  };
}

/** 内存级 Agy ACP 假进程：支持正常轮次与 model-retry（验证 delegate 是否触发 close+load 重载）。 */
class FakeAgyHub {
  nextPid = 6000;
  readonly procs: {
    pid: number;
    args: readonly string[];
    env: Record<string, string | undefined>;
    messages: Json[];
    stopped: boolean;
    stop(): Promise<void>;
  }[] = [];

  spawn: DriverContext['spawn'] = (_command, args, options) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
    let resolveExit!: () => void;
    const exited: DriverProcess['exited'] = new Promise(resolve => {
      resolveExit = () => resolve({ code: 0, signal: null });
    });
    const pid = this.nextPid++;
    const messages: Json[] = [];
    const send = (msg: Json) => { if (!entry.stopped) stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); };
    const entry = {
      pid,
      args: [...args],
      env: { ...(options?.env ?? {}) },
      messages,
      stopped: false,
      async stop() {
        if (entry.stopped) return;
        entry.stopped = true;
        stdin.end();
        stdout.end();
        stderr.end();
        resolveExit();
        await exited;
      },
    };
    this.procs.push(entry);

    let sessionId = '';
    let retryAttempts = 0;
    const models = {
      currentModelId: 'gemini-4-hydrogen-low',
      availableModels: [{ modelId: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' }],
    };

    createInterface({ input: stdin }).on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as Json;
      messages.push(msg);
      if (msg.id == null) return;
      const p = (msg.params ?? {}) as Json;
      switch (msg.method) {
        case 'initialize':
          send({ id: msg.id, result: {} });
          return;
        case 'session/new':
          sessionId = randomUUID();
          send({ id: msg.id, result: { sessionId, models } });
          return;
        case 'session/load':
          sessionId = p.sessionId;
          send({ id: msg.id, result: { sessionId, models } });
          return;
        case 'session/close':
          send({ id: msg.id, result: {} });
          return;
        case 'session/prompt': {
          const text = String(p.prompt?.[0]?.text ?? '');
          if (text === 'trigger-model-retry' && retryAttempts++ === 0) {
            send({
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M437: model not found',
                  },
                },
              },
            });
            send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
            return;
          }
          send({
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            },
          });
          send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } });
          return;
        }
        default:
          send({ id: msg.id, result: {} });
      }
    });

    return { child, pid, exited, stop: entry.stop };
  };
}

export async function createMatrixHarness() {
  const root = await mkdtemp(path.join(tmpdir(), 'cosyee-b11-matrix-'));
  const workDir = path.join(root, 'work');
  const claudeBase = path.join(root, 'claude-base');
  await mkdir(workDir, { recursive: true });
  await mkdir(claudeBase, { recursive: true });

  const accountDir = async (engine: MatrixEngine, id: string) => {
    const dir = path.join(root, 'accounts', engine, id);
    await mkdir(dir, { recursive: true });
    return dir;
  };

  const dirs: Record<MatrixEngine, { main: string; delegate: string }> = {
    claude: { main: await accountDir('claude', 'acc-main'), delegate: await accountDir('claude', 'acc-delegate') },
    codex: { main: await accountDir('codex', 'acc-main'), delegate: await accountDir('codex', 'acc-delegate') },
    agy: { main: await accountDir('agy', 'acc-main'), delegate: await accountDir('agy', 'acc-delegate') },
    pi: { main: await accountDir('pi', 'acc-main'), delegate: await accountDir('pi', 'acc-delegate') },
    codebuddy: { main: await accountDir('codebuddy', 'acc-main'), delegate: await accountDir('codebuddy', 'acc-delegate') },
    dsh: { main: await accountDir('dsh', 'acc-main'), delegate: await accountDir('dsh', 'acc-delegate') },
    kirocli: { main: await accountDir('kirocli', 'acc-main'), delegate: await accountDir('kirocli', 'acc-delegate') },
  };

  const fakeClaude = new FakeClaude(claudeBase);
  const fakeCodex = new FakeCodexHub();
  const fakeAgy = new FakeAgyHub();
  const fakePi = new FakeCli('pi');
  const fakeCodeBuddy = new FakeCli('codebuddy');
  const fakeDsh = new FakeCli('dsh');
  const fakeKiro = new FakeCli('kirocli');

  const spawns: SpawnRecord[] = [];
  const ledgerRecords: LedgerRecord[] = [];
  let nextFakePid = 1000;

  const wrapSpawn = (engine: MatrixEngine, inner: DriverContext['spawn']): DriverContext['spawn'] => {
    return (command: string, args: readonly string[], options?: DriverSpawnOptions) => {
      const proc = inner(command, args, options);
      const pid = proc.pid ?? nextFakePid++;
      spawns.push({
        engine,
        pid,
        command,
        args: [...args],
        envKeys: extractEnvKeys(options?.env),
        env: { ...(options?.env ?? {}) },
      });
      return proc;
    };
  };

  const emptyPluginDir = path.join(root, 'empty-plugin');
  await mkdir(emptyPluginDir, { recursive: true });
  const resources = createResourceResolver(() => ({
    configDir: claudeBase,
    pluginDir: emptyPluginDir,
    policy: {},
    definitions: COSYEE_TOOLS,
    prompt: () => '',
  }));

  const ledgerIndex = new UsageLedgerIndex(':memory:');
  let registry!: RuntimeRegistry;
  const ledger = createUsageLedger({
    registry: () => registry,
    index: ledgerIndex,
    accountKind: () => 'subscription',
    // 与生产 server.ts:2484 完全一致的 skip 规则
    skip: s => s.type === 'claude' && s.kind === 'chat',
    isUnused: 'empty',
    record: req => {
      ledgerRecords.push({
        backend: req.backend,
        layer: req.layer,
        account: req.account,
        model: req.model,
      });
    },
    onIssue: () => {},
  });

  const spawnByEngine: Record<MatrixEngine, DriverContext['spawn']> = {
    claude: wrapSpawn('claude', fakeClaude.spawn),
    codex: wrapSpawn('codex', fakeCodex.spawn),
    agy: wrapSpawn('agy', fakeAgy.spawn),
    pi: wrapSpawn('pi', fakePi.ctx.spawn),
    codebuddy: wrapSpawn('codebuddy', fakeCodeBuddy.ctx.spawn),
    dsh: wrapSpawn('dsh', fakeDsh.ctx.spawn),
    kirocli: wrapSpawn('kirocli', fakeKiro.ctx.spawn),
  };

  registry = new RuntimeRegistry({
    machine: 'local',
    database: ':memory:',
    workRoot: workDir,
    resources,
    bindings: {
      namespaceOf: () => null,
      info: () => ({ mode: 'direct', state: 'ok' }),
      onChange: () => () => {},
    },
    onEvent: ledger.onEvent,
    spawnFor: ref => spawnByEngine[ref.type as MatrixEngine],
    callTool: async ({ name }) => ({ content: [{ type: 'text', text: `tool:${name}` }] }),
  });

  // 1. Claude
  registry.register(createClaudeAdapter({
    machine: 'local',
    baseHome: claudeBase,
    version: async () => '2.1.0',
    accounts: {
      listAsync: async () => ({
        list: [
          { id: 'acc-main', label: 'Main', name: null, plan: null, active: true, loggedIn: true, isDefault: false, disabled: false },
          { id: 'acc-delegate', label: 'Delegate', name: null, plan: null, active: false, loggedIn: true, isDefault: false, disabled: false },
        ],
      }),
      activeId: () => 'acc-main',
      subagentClaudeId: () => 'acc-delegate',
      dirFor: id => (id === 'acc-main' ? dirs.claude.main : id === 'acc-delegate' ? dirs.claude.delegate : undefined),
      sessionAccountState: () => ({ id: 'acc-main', missing: false }),
    },
  }));

  // 2. Codex
  registry.register(createCodexAdapter({
    machine: 'local',
    cli: { command: 'fake-codex', version: '0.180.0' },
    accounts: {
      list: () => ({
        list: [
          { id: 'acc-main', label: 'Main', loggedIn: true, active: true },
          { id: 'acc-delegate', label: 'Delegate', loggedIn: true, active: false, delegateDefault: true },
        ],
      }),
      accountFor: id => {
        if (id === 'acc-main') return { dir: dirs.codex.main, generation: 1 };
        if (id === 'acc-delegate') return { dir: dirs.codex.delegate, generation: 1 };
        return null;
      },
    },
  }));

  // 3. Agy
  registry.register(createAgyAdapter({
    machine: 'local',
    cli: { command: 'fake-agy' },
    retryMs: [1, 1],
    accounts: {
      list: () => ({
        list: [
          { id: 'acc-main', label: 'Main', loggedIn: true, active: true },
          { id: 'acc-delegate', label: 'Delegate', loggedIn: true, active: false, delegateDefault: true },
        ],
      }),
      accountFor: id => {
        if (id === 'acc-main') return { dir: dirs.agy.main };
        if (id === 'acc-delegate') return { dir: dirs.agy.delegate };
        return null;
      },
    },
  }));

  // 4. Pi
  registry.register(createPiAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-pi' }),
    install: async () => ({ kind: 'npm', package: '@mariozechner/pi-coding-agent', version: '1.0.0', bin: 'pi' }),
    accounts: async () => [
      { id: 'acc-main', label: 'Main', home: dirs.pi.main, state: 'ready', isDefault: true },
      { id: 'acc-delegate', label: 'Delegate', home: dirs.pi.delegate, state: 'ready', isDefault: false },
    ],
  }));

  // 5. CodeBuddy
  registry.register(createCodeBuddyAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-codebuddy' }),
    install: async () => ({ kind: 'npm', package: '@tencent-ai/codebuddy-code', version: '1.0.0', bin: 'codebuddy' }),
    accounts: async () => [
      { id: 'acc-main', label: 'Main', home: dirs.codebuddy.main, state: 'ready', isDefault: true },
      { id: 'acc-delegate', label: 'Delegate', home: dirs.codebuddy.delegate, state: 'ready', isDefault: false },
    ],
  }));

  // 6. DSH
  registry.register(createDshAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-dsh' }),
    install: async () => ({ kind: 'npm', package: 'dsh', version: '1.0.0', bin: 'dsh' }),
    accounts: async () => [
      { id: 'acc-main', label: 'Main', home: dirs.dsh.main, state: 'ready', isDefault: true },
      { id: 'acc-delegate', label: 'Delegate', home: dirs.dsh.delegate, state: 'ready', isDefault: false },
    ],
  }));

  // 7. Kiro CLI
  registry.register(createKiroCliAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-kirocli' }),
    install: async () => ({ kind: 'npm', package: 'kiro', version: '1.0.0', bin: 'kiro' }),
    accounts: async () => [
      { id: 'acc-main', label: 'Main', home: dirs.kirocli.main, state: 'ready', isDefault: true },
      { id: 'acc-delegate', label: 'Delegate', home: dirs.kirocli.delegate, state: 'ready', isDefault: false },
    ],
    instances: {
      forAccount: async () => ({
        url: 'http://127.0.0.1:1',
        credentialId: 1,
        apiKey: async () => 'fake-kiro-key',
        accessToken: async () => ({
          accessToken: 'fake-kiro-token',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          authMethod: 'social',
          provider: 'BuilderId',
        }),
        quota: async () => null,
      }),
    },
  }));

  function queueReply(engine: MatrixEngine) {
    if (engine === 'claude') fakeClaude.scripts.push([{ kind: 'text', text: 'ok' }]);
    else if (engine === 'pi') fakePi.scripts.push([{ kind: 'text', text: 'ok' }]);
    else if (engine === 'codebuddy') fakeCodeBuddy.scripts.push([{ kind: 'text', text: 'ok' }]);
    else if (engine === 'dsh') fakeDsh.scripts.push([{ kind: 'text', text: 'ok' }]);
    else if (engine === 'kirocli') fakeKiro.scripts.push([{ kind: 'text', text: 'ok' }]);
  }

  function acpHub(engine: MatrixEngine): FakeCli | undefined {
    if (engine === 'pi') return fakePi;
    if (engine === 'codebuddy') return fakeCodeBuddy;
    if (engine === 'dsh') return fakeDsh;
    if (engine === 'kirocli') return fakeKiro;
    return undefined;
  }

  /** 对单个 (engine, mode) 单元格跑通完整生命周期并收集全部可观察行为。 */
  async function runCell(engine: MatrixEngine, mode: MatrixMode): Promise<CellObservation> {
    const activeUnrefTimers = new Map<unknown, number>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, delay?: number, ...rest: any[]) => {
      const handle = origSetTimeout(fn, delay, ...rest);
      // 追踪存活中的 .unref() 空闲回收定时器；启动超时（如 START_TIMEOUT_MS）会在启动结束时被 clearTimeout 清掉
      if (typeof delay === 'number' && delay >= 30_000 && handle && typeof handle.unref === 'function') {
        const origUnref = handle.unref.bind(handle);
        handle.unref = () => {
          activeUnrefTimers.set(handle, delay);
          return origUnref();
        };
      }
      return handle;
    }) as typeof globalThis.setTimeout);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: any) => {
      activeUnrefTimers.delete(handle);
      return origClearTimeout(handle);
    }) as typeof globalThis.clearTimeout);

    const spawnStart = spawns.length;
    const ledgerStart = ledgerRecords.length;
    const codexProcStart = fakeCodex.procs.length;
    const agyProcStart = fakeAgy.procs.length;
    const acpChildStart = acpHub(engine)?.children.length ?? 0;

    try {
      const parent = mode === 'delegate' ? { sessionId: 'parent-session-1', taskId: 'task-1' } : undefined;
      const binding1 = await openSession(registry, {
        type: engine as EngineType,
        cwd: workDir,
        ...(parent ? { parent } : {}),
      }, mode);
      const defaultAccountId = binding1.info.account.accountId;
      // 清除 openSession 阶段可能产生的 models() 探测池定时器，只观察会话本身的空闲回收
      activeUnrefTimers.clear();

      queueReply(engine);
      await runTurn(binding1, {
        messageId: randomUUID(),
        source: 'user',
        content: [{ type: 'text', text: 'hello' }],
      });

      // 第一轮结束立刻快照运行层账本记录与存活期空闲回收定时器（Claude 1800000 / Agy delegate 300000）
      const liveIdleDelays = [...activeUnrefTimers.values()];
      const firstTurnLedger = ledgerRecords.slice(ledgerStart);
      const ledgerCount = firstTurnLedger.length;
      const ledgerLayer = firstTurnLedger[0]?.layer ?? null;

      // 取实际承载会话的进程（排除前置的 --version 或 models() 探测进程）
      const sessionSpawns = spawns.slice(spawnStart).filter(s => s.engine === engine && s.args[0] !== '--version');
      const firstSpawn = sessionSpawns.at(-1)!;
      const markers: Record<string, unknown> = {};

      if (engine === 'claude') {
        const settingsIdx = firstSpawn.args.indexOf('--settings');
        const settings = settingsIdx >= 0 ? JSON.parse(firstSpawn.args[settingsIdx + 1]) : {};
        const srcIdx = firstSpawn.args.indexOf('--setting-sources');
        markers.permissionMode = firstSpawn.args[firstSpawn.args.indexOf('--permission-mode') + 1] ?? null;
        markers.allowDangerouslySkip = firstSpawn.args.includes('--allow-dangerously-skip-permissions');
        markers.noSessionPersistence = firstSpawn.args.includes('--no-session-persistence');
        markers.settingSources = srcIdx >= 0 ? firstSpawn.args[srcIdx + 1] : null;
        markers.alwaysThinkingEnabled = settings.alwaysThinkingEnabled ?? null;
        markers.settingsEnvKeys = settings.env ? Object.keys(settings.env).sort() : [];
      } else if (engine === 'codex') {
        const proc = fakeCodex.procs.slice(codexProcStart).find(p => p.messages.some(m => m.method === 'thread/start'))
          ?? fakeCodex.procs.at(-1)!;
        const threadStart = proc.messages.find(m => m.method === 'thread/start')?.params ?? {};
        const turnStart = proc.messages.find(m => m.method === 'turn/start')?.params ?? {};
        markers.approvalPolicy = turnStart.approvalPolicy ?? null;
        markers.ephemeral = threadStart.ephemeral ?? false;
        markers.sandbox = threadStart.sandbox ?? null;
        markers.environments = threadStart.environments ?? null;
        markers.shellToolDisabled = firstSpawn.args.includes('features.shell_tool=false');
        markers.webSearchDisabled = firstSpawn.args.includes('web_search="disabled"');
      } else if (engine === 'agy') {
        markers.dangerouslySkipPermissions = firstSpawn.args.includes('--dangerously-skip-permissions');
      } else if (engine === 'pi') {
        const exIdx = firstSpawn.args.indexOf('--exclude-tools');
        markers.noApprove = firstSpawn.args.includes('--no-approve');
        markers.excludeTools = exIdx >= 0 ? firstSpawn.args[exIdx + 1] : null;
        markers.bootActiveNative = firstSpawn.env.COSYEE_PI_BOOT_ACTIVE_NATIVE
          ? JSON.parse(firstSpawn.env.COSYEE_PI_BOOT_ACTIVE_NATIVE)
          : null;
      } else if (engine === 'codebuddy' || engine === 'dsh' || engine === 'kirocli') {
        const child = acpHub(engine)!.children.slice(acpChildStart)
          .filter(c => c.input.some(m => m.method === 'session/new'))
          .at(-1) ?? acpHub(engine)!.children.at(-1)!;
        if (engine === 'codebuddy') {
          const toolsIdx = firstSpawn.args.indexOf('--tools');
          markers.toolsFlag = toolsIdx >= 0 ? firstSpawn.args[toolsIdx + 1] : null;
          markers.setMode = child.input.find(m => m.method === 'session/set_mode')?.params?.modeId ?? null;
        } else if (engine === 'dsh') {
          markers.permissionModeEnv = firstSpawn.env.DSH_PERMISSION_MODE ?? null;
        } else if (engine === 'kirocli') {
          const sessionNew = child.input.find(m => m.method === 'session/new')?.params ?? {};
          markers.kiroAgentTools = sessionNew._meta?.kiro?.customAgents?.[0]?.tools ?? null;
        }
        const permId = 'perm-check-1';
        const prevLen = child.input.length;
        const permReply = new Promise<Json>(resolve => {
          const timer = origSetTimeout(() => resolve({}), 500);
          const poll = setInterval(() => {
            const found = child.input.slice(prevLen).find(m => m.id === permId);
            if (found) {
              clearInterval(poll);
              clearTimeout(timer);
              resolve(found.result ?? found.error ?? {});
            }
          }, 5);
        });
        child.send({
          jsonrpc: '2.0',
          id: permId,
          method: 'session/request_permission',
          params: {
            sessionId: child.sid,
            options: [{ optionId: 'allow-once', kind: 'allow_once' }],
          },
        });
        const reply = await permReply;
        markers.permissionOutcome = reply?.outcome?.outcome ?? null;
      }

      // 异常重试是否重载会话（Agy 触发 model-retry；其他引擎无重载机制）
      let retryReopen = false;
      if (engine === 'agy') {
        const agyProc = fakeAgy.procs.slice(agyProcStart)
          .filter(p => p.messages.some(m => m.method === 'session/prompt'))
          .at(-1) ?? fakeAgy.procs.at(-1)!;
        const closeBefore = agyProc.messages.filter(m => m.method === 'session/close').length;
        const loadBefore = agyProc.messages.filter(m => m.method === 'session/load').length;
        try {
          await runTurn(binding1, {
            messageId: randomUUID(),
            source: 'user',
            content: [{ type: 'text', text: 'trigger-model-retry' }],
          });
        } catch {
          // 非 delegate 模式在 MODEL_PLACEHOLDER 时可能直接报错
        }
        const closeAfter = agyProc.messages.filter(m => m.method === 'session/close').length;
        const loadAfter = agyProc.messages.filter(m => m.method === 'session/load').length;
        retryReopen = closeAfter > closeBefore && loadAfter > loadBefore;
      }

      // 同组进程池复用检测：再开一个同 (engine, mode) 会话
      const spawnBeforeSecond = spawns.filter(s => s.engine === engine && s.args[0] !== '--version').length;
      const binding2 = await openSession(registry, {
        type: engine as EngineType,
        cwd: workDir,
        ...(parent ? { parent } : {}),
      }, mode);
      queueReply(engine);
      await runTurn(binding2, {
        messageId: randomUUID(),
        source: 'user',
        content: [{ type: 'text', text: 'hello-2' }],
      });
      const spawnAfterSecond = spawns.filter(s => s.engine === engine && s.args[0] !== '--version').length;
      const pooled = spawnAfterSecond === spawnBeforeSecond;

      activeUnrefTimers.clear();
      await binding1.session.close();
      await binding2.session.close();
      // close() 后快照进程池归还时的空闲回收定时器（Codex delegate/oneshot 600000）
      const poolIdleDelays = [...activeUnrefTimers.values()];

      return {
        engine,
        mode,
        defaultAccountId,
        args: normalizeArgs(firstSpawn.args, root, engine),
        envKeys: firstSpawn.envKeys,
        markers,
        pooled,
        idleDelaysMs: [...new Set([...liveIdleDelays, ...poolIdleDelays])].sort((a, b) => a - b),
        retryReopen,
        ledgerCount,
        ledgerLayer,
      };
    } finally {
      timeoutSpy.mockRestore();
      clearSpy.mockRestore();
    }
  }

  /** 检查 Codex 不同用途（delegate vs oneshot）是否分池（互不复用进程）。 */
  async function checkCodexPoolIsolation(): Promise<{ samePoolDelegate: boolean; crossPoolDelegateVsOneshot: boolean }> {
    const countCodex = () => spawns.filter(s => s.engine === 'codex').length;
    const before = countCodex();
    const d1 = await openSession(registry, { type: 'codex', cwd: workDir, parent: { sessionId: 'p1', taskId: 't1' } }, 'delegate');
    await runTurn(d1, { messageId: randomUUID(), source: 'user', content: [{ type: 'text', text: 'd1' }] });
    const afterD1 = countCodex();
    const d2 = await openSession(registry, { type: 'codex', cwd: workDir, parent: { sessionId: 'p1', taskId: 't2' } }, 'delegate');
    await runTurn(d2, { messageId: randomUUID(), source: 'user', content: [{ type: 'text', text: 'd2' }] });
    const afterD2 = countCodex();
    const o1 = await openSession(registry, { type: 'codex', cwd: workDir }, 'oneshot');
    await runTurn(o1, { messageId: randomUUID(), source: 'user', content: [{ type: 'text', text: 'o1' }] });
    const afterO1 = countCodex();
    await d1.session.close();
    await d2.session.close();
    await o1.session.close();
    return {
      samePoolDelegate: afterD1 > before && afterD2 === afterD1,
      crossPoolDelegateVsOneshot: afterO1 === afterD2,
    };
  }

  async function dispose() {
    await registry.dispose();
    ledger.dispose();
    fakePi.cleanup();
    fakeCodeBuddy.cleanup();
    fakeDsh.cleanup();
    fakeKiro.cleanup();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }

  return { runCell, checkCodexPoolIsolation, dispose };
}
