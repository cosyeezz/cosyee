import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { EngineType } from '@cosyee/shared';
import { vi } from 'vitest';
import type { PiAccounts } from '../accounts/pi.js';
import type { DriverContext, DriverProcess, DriverSpawnOptions } from './contract.js';
import { FakeCli } from './adapters/acp/fake.js';
import { createAgyAdapter } from './adapters/agy/index.js';
import { FakeClaude } from './adapters/claude/fake.js';
import { createClaudeAdapter } from './adapters/claude/index.js';
import { createCodeBuddyAdapter } from './adapters/codebuddy/index.js';
import { createCodexAdapter } from './adapters/codex/index.js';
import { createDshAdapter } from './adapters/dsh/index.js';
import { createKiroCliAdapter } from './adapters/kirocli/index.js';
import { openSession } from './consumers/session.js';
import { runTurn } from './consumers/turn.js';
import { piPlacement } from './host/piPlacement.js';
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
  cwd?: string;
  envKeys: string[];
  env: Record<string, string | undefined>;
}

export interface LedgerRecord {
  backend: string;
  layer: string;
  account: string;
  model: string | null;
}

export interface RetryObservation {
  spawns: number;
  closed: boolean;
  reloaded: boolean;
  resent: boolean;
}

export interface CellObservation {
  engine: MatrixEngine;
  mode: MatrixMode;
  defaultAccountId: string;
  args: string[];
  envKeys: string[];
  markers: Record<string, unknown>;
  pooled: boolean;
  preTurnIdleDelayMs: number | null;
  preTurnIdleStopped: boolean;
  idleDelaysMs: number[];
  idleEvictionStopped: boolean;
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

async function waitUntil(pred: () => boolean, timeoutMs = 500): Promise<boolean> {
  if (pred()) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise<void>(r => setImmediate(r));
    if (pred()) return true;
  }
  return pred();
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

/** 内存级 Codex app-server 假进程：完整支持正常轮次与可重试错误注入（turn/completed status=failed）。 */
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
          const text = String(p.input?.[0]?.text ?? '');
          send({ id: msg.id, result: { turn: { id: turnId } } });
          queueMicrotask(() => {
            send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
            if (text === 'trigger-retry-error') {
              send({
                method: 'turn/completed',
                params: {
                  threadId,
                  turn: {
                    id: turnId,
                    status: 'failed',
                    error: { message: 'rate limit exceeded', codexErrorInfo: 'UsageLimitExceeded' },
                  },
                },
              });
              return;
            }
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

/** 内存级 Agy ACP 假进程：支持正常轮次与 MODEL_PLACEHOLDER 模型未就绪重试。 */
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
          if (text === 'trigger-retry-error' && retryAttempts++ === 0) {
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

  // 所有引擎均构造三个账号：acc-first 放第一位且可用但非默认，acc-main 放第二位为默认，acc-delegate 为委派默认
  const dirs: Record<MatrixEngine, { first: string; main: string; delegate: string }> = {
    claude: { first: await accountDir('claude', 'acc-first'), main: await accountDir('claude', 'acc-main'), delegate: await accountDir('claude', 'acc-delegate') },
    codex: { first: await accountDir('codex', 'acc-first'), main: await accountDir('codex', 'acc-main'), delegate: await accountDir('codex', 'acc-delegate') },
    agy: { first: await accountDir('agy', 'acc-first'), main: await accountDir('agy', 'acc-main'), delegate: await accountDir('agy', 'acc-delegate') },
    pi: { first: await accountDir('pi', 'acc-first'), main: await accountDir('pi', 'acc-main'), delegate: await accountDir('pi', 'acc-delegate') },
    codebuddy: { first: await accountDir('codebuddy', 'acc-first'), main: await accountDir('codebuddy', 'acc-main'), delegate: await accountDir('codebuddy', 'acc-delegate') },
    dsh: { first: await accountDir('dsh', 'acc-first'), main: await accountDir('dsh', 'acc-main'), delegate: await accountDir('dsh', 'acc-delegate') },
    kirocli: { first: await accountDir('kirocli', 'acc-first'), main: await accountDir('kirocli', 'acc-main'), delegate: await accountDir('kirocli', 'acc-delegate') },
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
        cwd: options?.cwd,
        envKeys: extractEnvKeys(options?.env),
        env: { ...(options?.env ?? {}) },
      });
      return proc;
    };
  };

  const emptyPluginDir = path.join(root, 'empty-plugin');
  await mkdir(emptyPluginDir, { recursive: true });
  // 仅为 Codex 挂载一个外部 HTTP MCP，以观察 thread/start 中 default_tools_approval_mode 在四种模式下的差异
  const resources = createResourceResolver(r => ({
    configDir: claudeBase,
    pluginDir: emptyPluginDir,
    policy: r.type === 'codex'
      ? { mcp: { add: [{ name: 'ext', transport: 'http', url: 'http://127.0.0.1:9/mcp' }] } }
      : {},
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

  let turnEndHook: ((sessionId: string, ev: { kind: string }) => void) | undefined;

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
    onEvent: (sessionId, ev) => {
      ledger.onEvent(sessionId, ev);
      turnEndHook?.(sessionId, ev);
    },
    spawnFor: ref => spawnByEngine[ref.type as MatrixEngine],
    callTool: async ({ name }) => ({ content: [{ type: 'text', text: `tool:${name}` }] }),
  });

  // 1. Claude（acc-first 首位可用非默认，acc-main 第二位为默认，acc-delegate 为委派默认）
  registry.register(createClaudeAdapter({
    machine: 'local',
    baseHome: claudeBase,
    version: async () => '2.1.0',
    accounts: {
      listAsync: async () => ({
        list: [
          { id: 'acc-first', label: 'First', name: null, plan: null, active: false, loggedIn: true, isDefault: false, disabled: false },
          { id: 'acc-main', label: 'Main', name: null, plan: null, active: true, loggedIn: true, isDefault: false, disabled: false },
          { id: 'acc-delegate', label: 'Delegate', name: null, plan: null, active: false, loggedIn: true, isDefault: false, disabled: false },
        ],
      }),
      activeId: () => 'acc-main',
      subagentClaudeId: () => 'acc-delegate',
      dirFor: id => (id === 'acc-first' ? dirs.claude.first : id === 'acc-main' ? dirs.claude.main : id === 'acc-delegate' ? dirs.claude.delegate : undefined),
      sessionAccountState: () => ({ id: 'acc-main', missing: false }),
    },
  }));

  // 2. Codex（acc-first 首位可用非默认，acc-main 第二位为默认，acc-delegate 为委派默认）
  registry.register(createCodexAdapter({
    machine: 'local',
    cli: { command: 'fake-codex', version: '0.180.0' },
    accounts: {
      list: () => ({
        list: [
          { id: 'acc-first', label: 'First', loggedIn: true, active: false },
          { id: 'acc-main', label: 'Main', loggedIn: true, active: true },
          { id: 'acc-delegate', label: 'Delegate', loggedIn: true, active: false, delegateDefault: true },
        ],
      }),
      accountFor: id => {
        if (id === 'acc-first') return { dir: dirs.codex.first, generation: 1 };
        if (id === 'acc-main') return { dir: dirs.codex.main, generation: 1 };
        if (id === 'acc-delegate') return { dir: dirs.codex.delegate, generation: 1 };
        return null;
      },
    },
  }));

  // 3. Agy（acc-first 首位可用非默认，acc-main 第二位为默认，acc-delegate 为委派默认）
  registry.register(createAgyAdapter({
    machine: 'local',
    cli: { command: 'fake-agy' },
    retryMs: [1, 1],
    accounts: {
      list: () => ({
        list: [
          { id: 'acc-first', label: 'First', loggedIn: true, active: false },
          { id: 'acc-main', label: 'Main', loggedIn: true, active: true },
          { id: 'acc-delegate', label: 'Delegate', loggedIn: true, active: false, delegateDefault: true },
        ],
      }),
      accountFor: id => {
        if (id === 'acc-first') return { dir: dirs.agy.first };
        if (id === 'acc-main') return { dir: dirs.agy.main };
        if (id === 'acc-delegate') return { dir: dirs.agy.delegate };
        return null;
      },
    },
  }));

  // 4. Pi（经过真实 engine/host/piPlacement.ts 把 delegateDefault 转为 isDefault；acc-first 首位可用非默认，acc-main 第二位为默认）
  const piAccountsStub = {
    list: () => ({
      installed: true,
      login: null,
      list: [
        { id: 'acc-first', label: 'First', loggedIn: true, disabled: false, delegateDefault: false },
        { id: 'acc-main', label: 'Main', loggedIn: true, disabled: false, delegateDefault: true },
        { id: 'acc-delegate', label: 'Delegate', loggedIn: true, disabled: false, delegateDefault: false },
      ],
    }),
    loggedIn: (id: string) => ['acc-first', 'acc-main', 'acc-delegate'].includes(id),
    accountFor: (id: string) => {
      if (id === 'acc-first') return { id, dir: dirs.pi.first };
      if (id === 'acc-main') return { id, dir: dirs.pi.main };
      if (id === 'acc-delegate') return { id, dir: dirs.pi.delegate };
      return null;
    },
    noteAuthOk: () => {},
    noteAuthError: () => {},
  } as unknown as PiAccounts;
  const { piAdapter } = piPlacement(
    'local',
    () => piAccountsStub,
    async () => ({ kind: 'npm', package: '@mariozechner/pi-coding-agent', version: '1.0.0', bin: 'pi' }),
    // blocked=true 跳过 ensurePiCustomCapabilities 对宿主 ~/.cosyee 根目录的访问，只测真实的 accounts()/delegateDefault 转换
    () => true,
  );
  registry.register({
    ...piAdapter,
    createDriver: ctx => piAdapter.createDriver({ ...ctx, cli: { command: 'fake-pi' } }),
  });

  // 5. CodeBuddy（acc-first 首位可用非默认，acc-main 第二位为默认）
  registry.register(createCodeBuddyAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-codebuddy' }),
    install: async () => ({ kind: 'npm', package: '@tencent-ai/codebuddy-code', version: '1.0.0', bin: 'codebuddy' }),
    accounts: async () => [
      { id: 'acc-first', label: 'First', home: dirs.codebuddy.first, state: 'ready', isDefault: false },
      { id: 'acc-main', label: 'Main', home: dirs.codebuddy.main, state: 'ready', isDefault: true },
      { id: 'acc-delegate', label: 'Delegate', home: dirs.codebuddy.delegate, state: 'ready', isDefault: false },
    ],
  }));

  // 6. DSH（acc-first 首位可用非默认，acc-main 第二位为默认）
  registry.register(createDshAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-dsh' }),
    install: async () => ({ kind: 'npm', package: 'dsh', version: '1.0.0', bin: 'dsh' }),
    accounts: async () => [
      { id: 'acc-first', label: 'First', home: dirs.dsh.first, state: 'ready', isDefault: false },
      { id: 'acc-main', label: 'Main', home: dirs.dsh.main, state: 'ready', isDefault: true },
      { id: 'acc-delegate', label: 'Delegate', home: dirs.dsh.delegate, state: 'ready', isDefault: false },
    ],
  }));

  // 7. Kiro CLI（acc-first 首位可用非默认，acc-main 第二位为默认）
  registry.register(createKiroCliAdapter({
    machine: 'local',
    locate: async () => ({ command: 'fake-kirocli' }),
    install: async () => ({ kind: 'npm', package: 'kiro', version: '1.0.0', bin: 'kiro' }),
    accounts: async () => [
      { id: 'acc-first', label: 'First', home: dirs.kirocli.first, state: 'ready', isDefault: false },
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

  /** 对单个 (engine, mode) 单元格跑通正常生命周期并收集全部可观察行为（不含重试）。 */
  async function runCell(engine: MatrixEngine, mode: MatrixMode): Promise<CellObservation> {
    const activeUnrefTimers = new Map<unknown, { delay: number; fn: () => void }>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, delay?: number, ...rest: any[]) => {
      const handle = origSetTimeout(fn, delay, ...rest);
      // 追踪存活中的 .unref() 空闲回收定时器（阈值 5s，确保 12.345s 变异等缩短时长也能被捕获）
      if (typeof delay === 'number' && delay >= 5_000 && handle && typeof handle.unref === 'function') {
        const origUnref = handle.unref.bind(handle);
        handle.unref = () => {
          activeUnrefTimers.set(handle, { delay, fn: () => fn(...rest) });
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
    const claudeProcStart = fakeClaude.processes.length;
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

      // 首轮之前快照预热空闲回收定时器（仅 Claude 登记 60_000ms probeIdleMs；通过 warm() 提前启动进程不调用模型）
      const claudeSessionProcIdx = fakeClaude.processes.length;
      if (engine === 'claude') await binding1.session.warm();
      const preTurnTimers = engine === 'claude' ? [...activeUnrefTimers.values()] : [];
      const preTurnIdleDelayMs = preTurnTimers[0]?.delay ?? null;
      activeUnrefTimers.clear();

      queueReply(engine);
      await runTurn(binding1, {
        messageId: randomUUID(),
        source: 'user',
        content: [{ type: 'text', text: 'hello' }],
      });

      // 第一轮结束立刻快照运行层账本记录与存活期空闲回收定时器（Claude 1800000 / Agy delegate 300000）
      const liveIdleTimers = [...activeUnrefTimers.values()];
      const firstTurnLedger = ledgerRecords.slice(ledgerStart);
      const ledgerCount = firstTurnLedger.length;
      const ledgerLayer = firstTurnLedger[0]?.layer ?? null;

      // 取实际承载会话的当前进程（排除前置的 --version 或 models() 探测进程）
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
        const threadConfig = (threadStart.config ?? {}) as Json;
        const turnStart = proc.messages.find(m => m.method === 'turn/start')?.params ?? {};
        markers.approvalPolicy = turnStart.approvalPolicy ?? null;
        markers.ephemeral = threadStart.ephemeral ?? false;
        markers.sandbox = threadStart.sandbox ?? null;
        markers.environments = threadStart.environments ?? null;
        markers.shellToolDisabled = firstSpawn.args.includes('features.shell_tool=false');
        markers.webSearchDisabled = firstSpawn.args.includes('web_search="disabled"');
        markers.threadEnvKeys = Object.keys(threadConfig)
          .filter(k => k.startsWith('shell_environment_policy.set.'))
          .map(k => k.slice('shell_environment_policy.set.'.length))
          .sort();
        markers.externalMcpApprovalMode = threadConfig['mcp_servers.ext']?.default_tools_approval_mode ?? null;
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
        // 权限探针始终取当前存活的最新会话进程
        const child = acpHub(engine)!.children.slice(acpChildStart)
          .filter(c => !c.ended && c.input.some(m => m.method === 'session/new'))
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
          const poll = setInterval(() => {
            const found = child.input.slice(prevLen).find(m => m.id === permId);
            if (found) {
              clearInterval(poll);
              origClearTimeout(timer);
              resolve(found.result ?? found.error ?? {});
            }
          }, 5);
          const timer = origSetTimeout(() => {
            clearInterval(poll);
            resolve({});
          }, 500);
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

      // 同组进程池复用检测：再开一个同 (engine, mode) 会话并实际启动进程（openSession 为延迟启动）
      activeUnrefTimers.clear();
      const spawnBeforeSecond = spawns.filter(s => s.engine === engine && s.args[0] !== '--version').length;
      const binding2 = await openSession(registry, {
        type: engine as EngineType,
        cwd: workDir,
        ...(parent ? { parent } : {}),
      }, mode);

      // 执行首轮前空闲回收回调（仅 Claude）：通过 warm() 启动 binding2 后触发其 60s probeIdleMs 回调，断言进程真的停掉
      let preTurnIdleStopped = false;
      if (engine === 'claude') {
        await binding2.session.warm();
      } else {
        queueReply(engine);
        await runTurn(binding2, {
          messageId: randomUUID(),
          source: 'user',
          content: [{ type: 'text', text: 'hello-2' }],
        });
      }
      const spawnAfterSecond = spawns.filter(s => s.engine === engine && s.args[0] !== '--version').length;
      const pooled = spawnAfterSecond === spawnBeforeSecond;

      if (engine === 'claude') {
        const probeTimer = [...activeUnrefTimers.values()][0];
        const proc2 = fakeClaude.processes.at(-1)!;
        if (probeTimer) {
          probeTimer.fn();
          preTurnIdleStopped = await waitUntil(() => proc2.stopped);
        }
      }

      // 执行存活期空闲回收回调（Claude 1800000ms / Agy delegate 300000ms），断言底层进程真的停止
      let idleEvictionStopped = false;
      if (liveIdleTimers.length > 0) {
        const proc1 = engine === 'claude'
          ? fakeClaude.processes[claudeSessionProcIdx]
          : engine === 'agy'
            ? fakeAgy.procs.slice(agyProcStart).find(p => p.messages.some(m => m.method === 'session/prompt'))
            : undefined;
        liveIdleTimers[0].fn();
        if (proc1) idleEvictionStopped = await waitUntil(() => proc1.stopped);
      }

      activeUnrefTimers.clear();
      await binding1.session.close();
      await binding2.session.close();
      // close() 后快照进程池归还时的空闲回收定时器（Codex delegate/oneshot 600000ms）并执行回调断言进程停止
      const poolIdleTimers = [...activeUnrefTimers.values()];
      if (engine === 'codex' && poolIdleTimers.length > 0) {
        const codexProc = fakeCodex.procs.slice(codexProcStart).find(p => p.messages.some(m => m.method === 'thread/start'));
        poolIdleTimers[0].fn();
        if (codexProc) idleEvictionStopped = await waitUntil(() => codexProc.stopped);
      }

      return {
        engine,
        mode,
        defaultAccountId,
        args: normalizeArgs(firstSpawn.args, root, engine),
        envKeys: firstSpawn.envKeys,
        markers,
        pooled,
        preTurnIdleDelayMs,
        preTurnIdleStopped,
        idleDelaysMs: [...new Set([...liveIdleTimers.map(t => t.delay), ...poolIdleTimers.map(t => t.delay)])].sort((a, b) => a - b),
        idleEvictionStopped,
        ledgerCount,
        ledgerLayer,
      };
    } finally {
      timeoutSpy.mockRestore();
      clearSpy.mockRestore();
    }
  }

  /**
   * 独立重试用例：与正常轮次分开，为每个引擎注入一次该引擎真实存在的可重试错误，观察：
   * - extraSpawns：重试期间额外启动的进程数
   * - closed：旧会话/旧进程是否被关闭
   * - reloaded：是否触发重新载入会话（session/load、thread/resume、switch_session 等）
   * - resent：同一条用户消息是否被自动重发
   *
   * 各引擎注入的真实可重试错误与选择原因：
   * - claude：FakeClaude 内置 fail(QUOTA_EXCEEDED)（rate_limit_event + result is_error），验证无自动重开重发。
   * - codex：turn/completed status='failed' + UsageLimitExceeded，验证驱动不重开线程、不重发 turn/start。
   * - agy：首次 session/prompt 返回 MODEL_PLACEHOLDER_M437 模型未就绪警告，触发 agy/driver.ts 的重试路径（delegate 走 close+load，其他模式同会话重发）。
   * - pi：prompt 返回 message_end stopReason='error'（overloaded_error），验证驱动不切会话、不重发 prompt。
   * - codebuddy：首次 session/prompt 空输出返回 stopReason='cancelled'，命中 acp/driver.ts:618-629（retire 关闭旧进程 → open 重启并 session/load → 重发 session/prompt）。
   * - dsh / kirocli：与 codebuddy 共用 acp/driver.ts，注入完全相同的空输出 stopReason='cancelled'，验证非 codebuddy 不会触发重开与重发。
   */
  async function runRetry(engine: MatrixEngine, mode: MatrixMode): Promise<RetryObservation> {
    const parent = mode === 'delegate' ? { sessionId: 'parent-retry-1', taskId: 'task-retry-1' } : undefined;
    const binding = await openSession(registry, {
      type: engine as EngineType,
      cwd: workDir,
      ...(parent ? { parent } : {}),
    }, mode);

    // 在 openSession 完成后再记录起始位置，排除前置 models() / --version 探测进程
    const claudeStart = fakeClaude.processes.length;
    const codexStart = fakeCodex.procs.length;
    const agyStart = fakeAgy.procs.length;
    const acpStart = acpHub(engine)?.children.length ?? 0;

    const hub = acpHub(engine);
    const prevIntercept = hub?.intercept;
    let acpInjected = false;
    if (engine === 'claude') {
      fakeClaude.scripts.push([{ kind: 'fail', code: 'QUOTA_EXCEEDED' }]);
    } else if (engine === 'pi' && hub) {
      hub.intercept = (m, proc) => {
        if (m.type === 'prompt' && m.message === 'trigger-retry-error' && !acpInjected) {
          acpInjected = true;
          proc.reject(m, { message: 'overloaded_error' });
          return true;
        }
        return false;
      };
    } else if ((engine === 'codebuddy' || engine === 'dsh' || engine === 'kirocli') && hub) {
      hub.intercept = (m, proc) => {
        const text = String(m.params?.prompt?.[0]?.text ?? '');
        if (m.method === 'session/prompt' && text === 'trigger-retry-error' && !acpInjected) {
          acpInjected = true;
          proc.reply(m, { stopReason: 'cancelled' });
          return true;
        }
        return false;
      };
      // CodeBuddy 重开后会重发同一条 prompt，预先排入一次正常回复
      if (engine === 'codebuddy') queueReply('codebuddy');
    }

    // 在 turn.end 瞬间快照旧进程/旧会话是否已关闭，避免把 oneshot 轮次结束后的自动关闭误判为重试关闭
    let closedAtTurnEnd = false;
    turnEndHook = (sessionId, ev) => {
      if (ev.kind !== 'turn.end' || sessionId !== binding.session.sessionId) return;
      if (engine === 'claude') {
        closedAtTurnEnd = fakeClaude.processes[claudeStart]?.stopped ?? false;
      } else if (engine === 'codex') {
        const first = fakeCodex.procs.slice(codexStart).find(p => p.messages.some(m => m.method === 'turn/start'));
        closedAtTurnEnd = first?.stopped ?? false;
      } else if (engine === 'agy') {
        const procs = fakeAgy.procs.slice(agyStart).filter(p => p.messages.some(m => m.method === 'session/prompt'));
        closedAtTurnEnd = (procs[0]?.stopped ?? false) || procs.some(p => p.messages.some(m => m.method === 'session/close'));
      } else if (engine === 'pi') {
        closedAtTurnEnd = fakePi.children[acpStart]?.ended ?? false;
      } else if (hub) {
        const first = hub.children.slice(acpStart).find(c => c.args[0] !== '--version');
        closedAtTurnEnd = first?.ended ?? false;
      }
    };

    try {
      await runTurn(binding, {
        messageId: randomUUID(),
        source: 'user',
        content: [{ type: 'text', text: 'trigger-retry-error' }],
      });
    } catch {
      // 不重开的引擎收到可重试错误后本轮以错误结束，属预期行为
    } finally {
      turnEndHook = undefined;
      if (hub) hub.intercept = prevIntercept;
    }

    let processSpawns = 0;
    let reloaded = false;
    let resent = false;

    if (engine === 'claude') {
      const procs = fakeClaude.processes.slice(claudeStart);
      processSpawns = procs.length;
      reloaded = procs.slice(1).some(p => p.args.includes('--resume'));
      const userMsgs = procs.reduce((n, p) => n + p.stdin.filter(m => m.type === 'user').length, 0);
      resent = userMsgs > 1;
    } else if (engine === 'codex') {
      const procs = fakeCodex.procs.slice(codexStart).filter(p => p.messages.some(m => m.method === 'thread/start' || m.method === 'thread/resume'));
      processSpawns = procs.length;
      reloaded = procs.some(p => p.messages.some(m => m.method === 'thread/resume'));
      const turnStarts = procs.reduce((n, p) => n + p.messages.filter(m => m.method === 'turn/start').length, 0);
      resent = turnStarts > 1;
    } else if (engine === 'agy') {
      const procs = fakeAgy.procs.slice(agyStart).filter(p => p.messages.some(m => m.method === 'session/prompt'));
      processSpawns = procs.length;
      reloaded = procs.some(p => p.messages.some(m => m.method === 'session/load'));
      const prompts = procs.reduce((n, p) => n + p.messages.filter(m => m.method === 'session/prompt').length, 0);
      resent = prompts > 1;
    } else if (engine === 'pi') {
      const children = fakePi.children.slice(acpStart);
      processSpawns = children.length;
      reloaded = children.some(c => c.input.some(m => m.type === 'switch_session'));
      const prompts = children.reduce((n, c) => n + c.input.filter(m => m.type === 'prompt').length, 0);
      resent = prompts > 1;
    } else if (engine === 'codebuddy' || engine === 'dsh' || engine === 'kirocli') {
      const children = acpHub(engine)!.children.slice(acpStart).filter(c => c.args[0] !== '--version');
      processSpawns = children.length;
      reloaded = children.some(c => c.input.some(m => m.method === 'session/load'));
      const prompts = children.reduce((n, c) => n + c.input.filter(m => m.method === 'session/prompt').length, 0);
      resent = prompts > 1;
    }

    await binding.session.close();
    return { spawns: processSpawns, closed: closedAtTurnEnd, reloaded, resent };
  }

  /**
   * 检查 Codex 进程池按用途分组：
   * 1. 同用途 delegate 复用同一进程；
   * 2. delegate vs oneshot(text) 分池不复用；
   * 3. 账号、目录、direct、featureKey 完全相同，仅用途不同（probe vs text/oneshot）也不复用，
   *    直接守卫 codex/pool.ts 池键里的 purpose 字段。
   */
  async function checkCodexPoolIsolation(): Promise<{
    samePoolDelegate: boolean;
    crossPoolDelegateVsOneshot: boolean;
    crossPoolProbeVsOneshot: boolean;
  }> {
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

    // 同一账号 acc-first（避免复用上面 acc-main 的 text 进程）、同一目录（复用 probe 的实际工作目录）、同一 featureKey('')、同一 direct(false)，仅 purpose 不同：probe vs text
    const codexEngine = await registry.get('codex');
    const beforeProbe = countCodex();
    await codexEngine.models({ account: { machine: 'local', type: 'codex', accountId: 'acc-first' }, fresh: true });
    const afterProbe = countCodex();
    const probeCwd = spawns.filter(s => s.engine === 'codex').at(-1)?.cwd ?? workDir;
    const o2 = await openSession(registry, { type: 'codex', accountId: 'acc-first', cwd: probeCwd }, 'oneshot');
    await runTurn(o2, { messageId: randomUUID(), source: 'user', content: [{ type: 'text', text: 'o2' }] });
    const afterO2 = countCodex();
    await o2.session.close();

    return {
      samePoolDelegate: afterD1 > before && afterD2 === afterD1,
      crossPoolDelegateVsOneshot: afterO1 === afterD2,
      crossPoolProbeVsOneshot: afterProbe > beforeProbe && afterO2 === afterProbe,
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

  return { runCell, runRetry, checkCodexPoolIsolation, dispose };
}
