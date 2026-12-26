import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import {
  isLockedTool,
  type DelegateTuning,
  type DelegateTuningPolicy,
  type McpServerSpec,
  type PermissionMode,
  type ResourcePolicy,
  type ToolCategory,
  type ToolPolicy,
} from '@cosyee/shared';
import type {
  CosyeeToolCall,
  CosyeeToolResult,
  CosyeeToolSpec,
  DriverContext,
  DriverProcess,
  DriverStart,
  ResolvedResources,
} from '../contract.js';
import { toolAllowed } from '../resources/tools.js';
import { testDriverStart, type LegacyDriverStartInput, testResourceRequest } from '../testing/specFixture.js';
import { createResourceResolver } from '../resources/application.js';
import { appResources } from '../host/appResources.js';
import { createAppTools, type AppToolContext } from '../host/appTools.js';
import { delegateResourcePolicy } from '../host/delegatePolicy.js';
import { resolveResources } from '../runtime/common.js';
import { ToolBridge } from './acp/resources.js';
import { createAgyDriver } from './agy/driver.js';
import { createCodexDriver } from './codex/driver.js';

export const ENGINES = ['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli'] as const;
export type MatrixEngine = (typeof ENGINES)[number];

export const CONDITIONS = [
  'default',
  'plan',
  'readOnly',
  'unattended',
  'textOnly',
  'locked',
  'delegateAllow',
  'only',
  'disable',
] as const;
export type Condition = (typeof CONDITIONS)[number];

export const SESSIONS = ['chat', 'delegate'] as const;
export type SessionKind = (typeof SESSIONS)[number];

export type CellKey = `${MatrixEngine}:${Condition}:${SessionKind}`;

export interface ToolProbe {
  id: string;
  category: ToolCategory;
  bridge: boolean;
  /** 桥工具裸名（用于 ToolBridge / Codex Bridge） */
  bridgeName?: string;
}

export interface DiffDelta {
  condition: Condition;
  sessions: readonly SessionKind[];
  /** 相对基准移除的工具（如 unattended 下公共规则已禁的 ask/plan，或 delegateAllow 放开的项） */
  remove?: readonly string[];
  /** 相对基准新增的工具（如 delegateAllow 中 tuning.deny 额外禁用的项） */
  add?: readonly string[];
  reason: string;
}

export interface BaselineDiffRule {
  id: string;
  engine: MatrixEngine;
  publicAllowed: boolean;
  actualAllowed: boolean;
  /** 静态基准工具清单（字面量冻结，绝不引用生产常量） */
  baseline: readonly string[];
  baselineReason: string;
  /** 各条件相对基准的增减（省略 remove/add 表示与基准一致） */
  conditions: readonly DiffDelta[];
}

export interface CapabilityLimit {
  id: string;
  engine: MatrixEngine;
  condition: Condition | 'all';
  description: string;
}

export const SAMPLE_BRIDGE_TOOLS: readonly CosyeeToolSpec[] = [
  { name: 'Skill', category: 'other', description: 'Skill', inputSchema: { type: 'object' } },
  { name: 'AskUserQuestion', category: 'ask', description: 'Ask', inputSchema: { type: 'object' } },
  { name: 'EnterPlanMode', category: 'plan', description: 'EnterPlan', inputSchema: { type: 'object' } },
  { name: 'ExitPlanMode', category: 'plan', description: 'ExitPlan', inputSchema: { type: 'object' } },
  { name: 'delegate', category: 'agent', description: 'Delegate', inputSchema: { type: 'object' } },
  { name: 'delegate_send', category: 'agent', description: 'DelegateSend', inputSchema: { type: 'object' } },
  { name: 'request_compaction', category: 'other', description: 'Compact', inputSchema: { type: 'object' } },
  { name: 'confirm_intent', category: 'ask', description: 'Confirm', inputSchema: { type: 'object' } },
  { name: 'vault_search', category: 'read', description: 'VaultSearch', inputSchema: { type: 'object' } },
  { name: 'vault_save', category: 'edit', description: 'VaultSave', inputSchema: { type: 'object' } },
  { name: 'run_host_shell', category: 'shell', description: 'HostShell', inputSchema: { type: 'object' } },
];

export const BRIDGE_PROBES: readonly ToolProbe[] = SAMPLE_BRIDGE_TOOLS.map(t => ({
  id: 'mcp__cosyee__' + t.name,
  category: t.category,
  bridge: true,
  bridgeName: t.name,
}));

export const SAMPLE_HTTP_MCP: McpServerSpec = {
  name: 'ext',
  transport: 'http',
  url: 'http://127.0.0.1:19999/mcp',
};

export const SAMPLE_STDIO_MCP: McpServerSpec = {
  name: 'stdioext',
  transport: 'stdio',
  command: 'fixture-mcp',
  args: [],
};

export function makeContext(dir: string): DriverContext {
  return {
    workDir: dir,
    machine: 'local',
    platform: process.platform,
    log() {},
    host: {
      async call() { return []; },
      async api() { throw new Error('no api'); },
      async callTool({ name }) { return { content: [{ type: 'text', text: name }] }; },
    },
    async fetch() { throw new Error('unexpected fetch'); },
    spawn() { throw new Error('unexpected spawn'); },
  };
}

export function makeResources(overrides: Partial<ResolvedResources> = {}): ResolvedResources {
  return {
    revision: 'rev-1',
    tools: {},
    skills: [],
    mcp: [],
    cosyeeTools: [...SAMPLE_BRIDGE_TOOLS],
    ...overrides,
  };
}

function inferMatrixEngine(sessionId?: string): MatrixEngine {
  if (!sessionId) return 'claude';
  if (sessionId.startsWith('pi-')) return 'pi';
  if (sessionId.startsWith('agy-')) return 'agy';
  if (sessionId.startsWith('codex-')) return 'codex';
  if (sessionId.startsWith('codebuddy-')) return 'codebuddy';
  if (sessionId.startsWith('dsh-')) return 'dsh';
  if (sessionId.startsWith('kiro-')) return 'kirocli';
  return 'claude';
}

export function makeSpec(
  workRoot: string,
  kind: SessionKind,
  overrides: Partial<LegacyDriverStartInput> & { engine?: MatrixEngine } = {},
): DriverStart {
  const { engine = inferMatrixEngine(overrides.sessionId), ...rest } = overrides;
  return testDriverStart(engine, {
    sessionId: 'policy-matrix-session',
    account: { accountId: 'acc-1', home: path.join(workRoot, 'home'), env: {} },
    cwd: workRoot,
    kind,
    ephemeral: false,
    unattended: false,
    systemPrompt: '',
    resources: makeResources(),
    ...rest,
  });
}

export type WorkerSessionKind = SessionKind | 'automation' | 'oneshot';

export interface HostResolveOptions {
  ephemeral?: boolean;
  unattended?: boolean;
  readOnly?: boolean;
  permissionMode?: PermissionMode;
  tools?: ToolPolicy;
  tuning?: DelegateTuningPolicy;
  delegateTuning?: DelegateTuning;
  reuse?: boolean;
  deny?: readonly string[];
  capabilities?: AppToolContext['init']['capabilities'];
}

export const EDIT_BRIDGE_PROBE_SPEC: CosyeeToolSpec = {
  name: 'matrix_edit_probe',
  category: 'edit',
  description: 'ReadOnly edit bridge probe',
  inputSchema: { type: 'object' },
};

function buildDelegatePolicy(type: MatrixEngine, opts: HostResolveOptions): ResourcePolicy | undefined {
  const tuning: DelegateTuning | undefined = opts.delegateTuning ?? (opts.tuning
    ? {
      allowed: opts.tuning.allow?.length ? { [type]: [...opts.tuning.allow] } : {},
      extraDenied: opts.tuning.deny?.length ? { [type]: [...opts.tuning.deny] } : {},
    }
    : undefined);
  const policy = delegateResourcePolicy({
    type,
    tools: opts.tools?.only,
    disallowedTools: opts.tools?.disable,
    readOnly: opts.readOnly,
    tuning,
    reuse: opts.reuse,
  });
  if (!opts.tools?.disableCategories?.length) return policy;
  return {
    ...policy,
    tools: {
      ...policy?.tools,
      disableCategories: [...opts.tools.disableCategories],
    },
  };
}

export interface HostSessionHandle {
  sessionId: string;
  resources: ResolvedResources;
  systemPrompt: string;
  mounts: Awaited<ReturnType<typeof resolveResources>>['mounts'];
  callTool(call: Omit<CosyeeToolCall, 'sessionId'> & { sessionId?: string }, signal?: AbortSignal): Promise<CosyeeToolResult>;
}

/**
 * 走真实生产资源装配链路：
 * - chat:
 *   createAppTools({ recall }) [engine/host/appTools.ts]
 *   -> tools.register(AppToolContext)
 *   -> resolveResources(tools.resources, req) [engine/runtime/common.ts]
 *   -> tools.resources.resolve(req)
 *   -> engine/resources/application.ts -> bind(r) -> appResources [engine/host/appResources.ts]
 *   -> (claude) hostRegistrations [engine/tools/hosted.ts]
 * - delegate / automation / oneshot:
 *   不注册主会话，直接走 worker(r) 分支 -> resolveResources -> engine/resources/application.ts
 */
export async function withHostSession<T>(
  workRoot: string,
  type: MatrixEngine,
  kind: WorkerSessionKind,
  opts: HostResolveOptions,
  fn: (handle: HostSessionHandle) => Promise<T>,
): Promise<T> {
  const sessionId = `matrix-${type}-${kind}`;
  const accountId = 'acc-1';
  const accountDir = path.join(workRoot, 'account');
  const tools = createAppTools({
    recall: async () => ({ content: [{ type: 'text', text: '' }] }),
  });

  let unregister: (() => void) | undefined;
  if (kind === 'chat') {
    const context: AppToolContext = {
      engine: type,
      accountId,
      onNativeId() {},
      deny: opts.deny ? () => opts.deny! : undefined,
      intent: async () => ({ approved: true } as unknown as Awaited<ReturnType<NonNullable<AppToolContext['intent']>>>),
      requestCompaction: () => undefined,
      init: {
        sessionId,
        cwd: workRoot,
        isNew: true,
        account: { id: accountId, dir: accountDir },
        config: { model: 'test', effort: 'medium', permissionMode: opts.permissionMode ?? 'auto' },
        hooks: {
          onEvent() {},
          onSettings() {},
          onStatus() {},
          onTurnEnd() {},
          onExit() {},
          onDecisions() {},
        },
        delegateJobs: {} as unknown as NonNullable<AppToolContext['init']['delegateJobs']>,
        sessionSend: async () => ({ ok: false as const, error: 'offline' }),
        decisions: { resetCycle() {} } as unknown as NonNullable<AppToolContext['init']['decisions']>,
        vaultDeps: {
          vault: {
            listItems: () => [],
            getItem: () => null,
            putItem: () => { throw new Error('unused'); },
            listTypes: () => [],
          },
          cards: {} as unknown as NonNullable<AppToolContext['init']['vaultDeps']>['cards'],
          currentTurnUserId: () => undefined,
        },
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
        pluginDir: () => path.join(workRoot, 'no-plugin'),
        peerPrompt: () => '',
      },
    };
    unregister = tools.register(context);
  }

  try {
    const unattended = kind === 'chat' ? (opts.unattended ?? false) : (opts.unattended ?? true);
    const ephemeral = opts.ephemeral ?? (kind === 'oneshot');
    const policy: ResourcePolicy | undefined = kind === 'delegate'
      ? buildDelegatePolicy(type, opts)
      : {
        ...(opts.tools ? { tools: opts.tools } : {}),
        ...(opts.readOnly ? { readOnly: true } : {}),
        ...(opts.tuning ? { tuning: opts.tuning } : {}),
      };
    const resolved = await resolveResources(tools.resources, testResourceRequest({
      type,
      accountId,
      ...(kind === 'chat' ? { sessionId } : {}),
      cwd: workRoot,
      kind,
      ephemeral,
      unattended,
      ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
      ...(policy ? { policy } : {}),
    }));
    return await fn({
      sessionId,
      ...resolved,
      callTool(call, signal) {
        return tools.callTool({ ...call, sessionId: call.sessionId ?? sessionId }, { signal });
      },
    });
  } finally {
    unregister?.();
  }
}

export async function resolveWithHost(
  workRoot: string,
  type: MatrixEngine,
  kind: WorkerSessionKind,
  opts: HostResolveOptions = {},
) {
  return withHostSession(workRoot, type, kind, opts, async ({ resources, systemPrompt, mounts }) => ({
    resources,
    systemPrompt,
    mounts,
  }));
}

/**
 * 在真实宿主解析链路（appResources / worker -> createResourceResolver -> resolveResources）中
 * 放入一个 category='edit' 的桥工具，用于逐引擎验证 readOnly 的实际过滤效果。
 */
export async function resolveWithEditBridge(
  workRoot: string,
  type: MatrixEngine,
  kind: SessionKind,
  opts: { readOnly?: boolean } = {},
) {
  const sessionId = `matrix-edit-${type}-${kind}`;
  const accountId = 'acc-1';
  const accountDir = path.join(workRoot, 'account');
  const context: AppToolContext = {
    engine: type,
    accountId,
    onNativeId() {},
    init: {
      sessionId,
      cwd: workRoot,
      isNew: true,
      account: { id: accountId, dir: accountDir },
      config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
      hooks: {
        onEvent() {},
        onSettings() {},
        onStatus() {},
        onTurnEnd() {},
        onExit() {},
        onDecisions() {},
      },
      pluginDir: () => path.join(workRoot, 'no-plugin'),
      peerPrompt: () => '',
    },
  };
  const resolver = createResourceResolver(r => {
    if (r.spec.origin.source === 'peer') {
      return {
        configDir: null,
        definitions: [EDIT_BRIDGE_PROBE_SPEC],
        policy: { ...r.policy, tools: { ...r.policy?.tools, unattended: true } },
        prompt: () => '',
      };
    }
    const local = appResources(context, r, false);
    return {
      ...local,
      definitions: [...local.definitions, EDIT_BRIDGE_PROBE_SPEC],
      policy: { ...local.policy, ...(r.policy?.readOnly !== undefined ? { readOnly: r.policy.readOnly } : {}) },
    };
  });
  const policy = kind === 'delegate'
    ? buildDelegatePolicy(type, { readOnly: opts.readOnly })
    : (opts.readOnly ? { readOnly: true } : {});
  return resolveResources(resolver, testResourceRequest({
    type,
    accountId,
    ...(kind === 'chat' ? { sessionId } : {}),
    cwd: workRoot,
    kind,
    ephemeral: false,
    unattended: kind === 'delegate',
    ...(policy ? { policy } : {}),
  }));
}

export function probesFromCosyeeTools(tools: readonly CosyeeToolSpec[]): ToolProbe[] {
  return tools.map(t => ({
    id: 'mcp__cosyee__' + t.name,
    category: t.category,
    bridge: true,
    bridgeName: t.name,
  }));
}

export function throwsUnsupported(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return (e as { code?: string })?.code === 'UNSUPPORTED';
  }
}

export async function rejectsUnsupported(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return (e as { code?: string })?.code === 'UNSUPPORTED';
  }
}

/**
 * 公共规则输出：严格基于 toolAllowed 与写死的只读期望（只读一律拒绝 edit 类桥工具），
 * 不调用生产的 blockEditForReadOnly，也不含各引擎特例。
 */
export function publicAllowedFor(
  engine: MatrixEngine,
  _session: SessionKind,
  policy: ToolPolicy & { unattended?: boolean },
  tool: ToolProbe,
  opts: { readOnly?: boolean } = {},
): boolean {
  if (tool.bridge && opts.readOnly && tool.category === 'edit') {
    return false;
  }
  const locked = isLockedTool(tool.id, engine);
  return toolAllowed(policy, tool.id, tool.category, locked);
}

export function formatDiffEntry(
  engine: MatrixEngine,
  condition: Condition,
  session: SessionKind,
  toolId: string,
  pub: boolean,
  act: boolean,
): string {
  return `${engine}:${condition}(${session}):${toolId}: 公共=${pub ? '允许' : '拒绝'}, 实际=${act ? '允许' : '拒绝'}`;
}

export function expandBaselineRules(rules: readonly BaselineDiffRule[]): string[] {
  const out = new Set<string>();
  for (const rule of rules) {
    const baseSet = new Set(rule.baseline);
    for (const c of rule.conditions) {
      const tools = new Set(rule.baseline);
      for (const r of c.remove ?? []) {
        if (!baseSet.has(r)) {
          throw new Error(`规则 ${rule.id} (${c.condition}) 的 remove 项不在基准中: ${r}`);
        }
        tools.delete(r);
      }
      for (const a of c.add ?? []) {
        tools.add(a);
      }
      for (const session of c.sessions) {
        for (const tool of tools) {
          out.add(formatDiffEntry(rule.engine, c.condition, session, tool, rule.publicAllowed, rule.actualAllowed));
        }
      }
    }
  }
  return [...out].sort();
}

/**
 * 逐个工具对比公共规则与引擎实际生效结果，自动写入 observedDiffs。
 */
export function compareAndCollectDiffs(
  observedDiffs: Set<string>,
  engine: MatrixEngine,
  condition: Condition,
  session: SessionKind,
  policy: ToolPolicy & { unattended?: boolean },
  tools: readonly ToolProbe[],
  actualFn: (tool: ToolProbe) => boolean,
  opts: { readOnly?: boolean } = {},
): void {
  for (const tool of tools) {
    const pub = publicAllowedFor(engine, session, policy, tool, opts);
    const act = actualFn(tool);
    if (pub !== act) {
      observedDiffs.add(formatDiffEntry(engine, condition, session, tool.id, pub, act));
    }
  }
}

/**
 * 经由真实私有管道向 ToolBridge 发送 MCP initialize / tools/list / tools/call，
 * 验证 ToolBridge.invoke 的真实放行与拒绝行为。
 */
export interface BridgePipeClient {
  listNames(): Promise<string[]>;
  call(name: string, args?: Record<string, unknown>): Promise<{ allowed: boolean; text: string; isError: boolean }>;
}

export async function withBridgePipe<T>(
  bridge: ToolBridge,
  fn: (client: BridgePipeClient) => Promise<T>,
): Promise<T> {
  bridge.turnId ??= 'matrix-turn-1';
  await bridge.listen();
  const socket = connect(bridge.pipe);
  let seq = 0;
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  const rl = createInterface({ input: socket });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: Record<string, unknown> };
    if (typeof msg.id === 'number') {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++seq;
      const onError = (err: Error) => {
        pending.delete(id);
        reject(err);
      };
      socket.once('error', onError);
      pending.set(id, msg => {
        socket.off('error', onError);
        resolve(msg);
      });
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc('initialize', { protocolVersion: '2025-03-26' });
    const client: BridgePipeClient = {
      async listNames() {
        const res = await rpc('tools/list', {});
        const tools = (res.result as { tools?: { name: string }[] } | undefined)?.tools ?? [];
        return tools.map(t => t.name);
      },
      async call(name, args = {}) {
        const res = await rpc('tools/call', { name, arguments: args });
        if (res.error) {
          return { allowed: false, text: String((res.error as { message?: string }).message ?? 'error'), isError: true };
        }
        const result = (res.result ?? {}) as { isError?: boolean; content?: { text?: string }[] };
        const isError = result.isError === true;
        const text = result.content?.map(c => c.text ?? '').join('\n') ?? '';
        return { allowed: !isError, text, isError };
      },
    };
    return await fn(client);
  } finally {
    rl.close();
    socket.destroy();
    await bridge.close();
  }
}

/**
 * 从真实 Codex 启动参数（-c key=value）与 thread/start 的 params.config 合并解析配置，
 * 推导各原生工具的实际可用性（不调用被测辅助函数 codexNativeHidden）。
 */
export function parseCodexConfig(
  spawnArgs: readonly string[],
  threadConfig: Record<string, unknown> = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (let i = 0; i < spawnArgs.length; i++) {
    if (spawnArgs[i] === '-c' && i + 1 < spawnArgs.length) {
      const pair = spawnArgs[++i]!;
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const key = pair.slice(0, eq);
        const raw = pair.slice(eq + 1);
        if (raw === 'true') merged[key] = true;
        else if (raw === 'false') merged[key] = false;
        else if (raw.startsWith('"') && raw.endsWith('"')) merged[key] = raw.slice(1, -1);
        else merged[key] = raw;
      }
    }
  }
  for (const [k, v] of Object.entries(threadConfig)) {
    merged[k] = v;
  }
  return merged;
}

const CODEX_NATIVE_SUBAGENT_TOOLS = new Set([
  'spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent',
]);

export function codexNativeAllowedFromConfig(config: Record<string, unknown>, toolId: string): boolean {
  if (CODEX_NATIVE_SUBAGENT_TOOLS.has(toolId)) {
    if (
      config['features.multi_agent'] === false ||
      config['features.multi_agent_v2'] === false ||
      config['agents.enabled'] === false ||
      config['features.multi_agent_v2.disable_native_tools'] === true
    ) {
      return false;
    }
    return true;
  }
  if (toolId === 'exec_command' || toolId === 'write_stdin') {
    return config['features.shell_tool'] !== false;
  }
  if (toolId === 'view_image') {
    return config['features.view_image'] !== false;
  }
  if (toolId === 'web_search') {
    return config['web_search'] !== 'disabled';
  }
  // apply_patch 没有对应的启动配置或线程配置开关
  return true;
}

/**
 * 内存型 Fake Codex RPC 驱动：支持 ephemeral/textOnly、plan、readOnly 与普通会话对照，
 * 并记录每次真实 spawn 的命令行参数（spawnArgs）与 RPC 调用（rpcCalls）。
 */
export function createFakeCodexDriver(workRoot: string) {
  const rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
  const spawnArgs: string[][] = [];
  let threadSeq = 0;
  let turnSeq = 0;
  const heldTurns: (() => void)[] = [];
  let latestClose: (() => void) | undefined;
  const ctx: DriverContext = {
    ...makeContext(workRoot),
    spawn(_cmd, args) {
      if (!args.includes('--version')) {
        spawnArgs.push([...args]);
      }
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let finishExit!: (v: { code: number; signal: null }) => void;
      const exited = new Promise<{ code: number; signal: null }>(r => { finishExit = r; });
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        stdin.end();
        stdout.end();
        stderr.end();
        finishExit({ code: 0, signal: null });
      };
      if (!args.includes('--version')) latestClose = close;
      if (args.includes('--version')) {
        queueMicrotask(() => { stdout.write('codex-cli 0.179.0\n'); close(); });
      } else {
        createInterface({ input: stdin }).on('line', line => {
          if (!line.trim()) return;
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (!msg.method) return;
          rpcCalls.push({ method: msg.method, params: msg.params ?? {} });
          const send = (payload: Record<string, unknown>) => {
            if (!closed) stdout.write(JSON.stringify(payload) + '\n');
          };
          if (msg.method === 'initialize') {
            send({ id: msg.id, result: { userAgent: 'codex/0.179.0 fake' } });
          } else if (msg.method === 'model/list') {
            send({ id: msg.id, result: { data: [{ model: 'gpt-5.5', displayName: 'GPT-5.5', supportedReasoningEfforts: ['low'] }], nextCursor: null } });
          } else if (msg.method === 'thread/start') {
            const tid = `thread-${++threadSeq}`;
            send({ id: msg.id, result: { thread: { id: tid, turns: [] }, model: 'gpt-5.5' } });
          } else if (msg.method === 'thread/resume') {
            const tid = String(msg.params?.threadId ?? `thread-${++threadSeq}`);
            send({ id: msg.id, result: { thread: { id: tid, turns: [] }, model: 'gpt-5.5' } });
          } else if (msg.method === 'mcpServerStatus/list' || msg.method === 'hooks/list') {
            send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
          } else if (msg.method === 'config/read') {
            send({ id: msg.id, result: { config: { mcp_servers: {} } } });
          } else if (msg.method === 'thread/unsubscribe') {
            send({ id: msg.id, result: {} });
          } else if (msg.method === 'turn/start') {
            const tid = String(msg.params?.threadId ?? '');
            const turnId = `turn-${++turnSeq}`;
            send({ id: msg.id, result: { turn: { id: turnId } } });
            setTimeout(() => {
              send({ method: 'turn/started', params: { threadId: tid, turn: { id: turnId, status: 'inProgress', items: [] } } });
            }, 2);
            heldTurns.push(() => {
              send({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, items: [], status: 'completed', error: null } } });
            });
          } else if (msg.id !== undefined) {
            send({ id: msg.id, result: {} });
          }
        });
      }
      return { child, pid: 1000 + threadSeq, exited, async stop() { close(); } };
    },
  };
  const driver = createCodexDriver(ctx, { cli: { command: 'fake-codex', args: [], version: '0.179.0' } });
  return {
    driver,
    rpcCalls,
    spawnArgs,
    releaseTurns() {
      while (heldTurns.length) heldTurns.shift()!();
    },
    crashLatest() {
      latestClose?.();
    },
  };
}

/**
 * 内存型 Fake Agy RPC 驱动：支持真实 AgySession.plan(true/false) 与开轮状态下的
 * session/request_permission 测试（含 textOnly 与普通会话对照）。
 */
export function createFakeAgyDriver(workRoot: string) {
  const rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
  let seq = 0;
  const heldPrompts: (() => void)[] = [];
  const ctx: DriverContext = {
    ...makeContext(workRoot),
    spawn(_cmd, args) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let finishExit!: (v: { code: number; signal: null }) => void;
      const exited = new Promise<{ code: number; signal: null }>(r => { finishExit = r; });
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        stdin.end();
        stdout.end();
        stderr.end();
        finishExit({ code: 0, signal: null });
      };
      if (args.includes('--version')) {
        queueMicrotask(() => { stdout.write('agy 1.6.0\n'); close(); });
      } else {
        createInterface({ input: stdin }).on('line', line => {
          if (!line.trim()) return;
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (!msg.method) return;
          rpcCalls.push({ method: msg.method, params: msg.params ?? {} });
          const send = (payload: Record<string, unknown>) => {
            if (!closed) stdout.write(JSON.stringify(payload) + '\n');
          };
          if (msg.method === 'initialize') {
            send({ id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new' || msg.method === 'session/load') {
            const sid = msg.method === 'session/load'
              ? String(msg.params?.sessionId ?? `agy-s-${++seq}`)
              : `agy-s-${++seq}`;
            send({
              id: msg.id,
              result: {
                sessionId: sid,
                models: { currentModelId: 'gemini-3-pro', availableModels: [{ modelId: 'gemini-3-pro' }] },
                modes: { availableModes: [{ id: 'auto' }, { id: 'plan' }] },
              },
            });
          } else if (msg.method === 'session/prompt') {
            const reqId = msg.id;
            heldPrompts.push(() => send({ id: reqId, result: { stopReason: 'end_turn' } }));
          } else if (msg.id !== undefined) {
            send({ id: msg.id, result: {} });
          }
        });
      }
      return { child, pid: 2000 + seq, exited, async stop() { close(); } };
    },
  };
  const driver = createAgyDriver(ctx, { cli: { command: 'fake-agy', args: [], version: '1.6.0' } });
  return {
    driver,
    rpcCalls,
    releasePrompts() {
      while (heldPrompts.length) heldPrompts.shift()!();
    },
  };
}
