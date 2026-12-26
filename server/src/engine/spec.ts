import { createHash } from 'node:crypto';
import type { AccountRef, DelegateTuningPolicy, EngineType, SessionKind, ToolPolicy } from '@cosyee/shared';
import type { DriverStart, ResourceRequest } from './contract.js';
import type { ToolDefinition } from './tools/session.js';

export interface SessionDiscoveryPolicy {
  externalMcp: boolean;
  accountConfig: boolean;
  skills: boolean;
}

export interface SessionIdentity {
  sessionId?: string;
  browserCaller?: string;
}

/**
 * 会话属性。运行层和适配器只看这些属性，不看会话是主会话还是子代理。
 * 存储记录里的 kind 只用来读已有数据。
 */
export interface SessionSpec {
  sessionId?: string;
  cwd: string;
  account: AccountRef;
  model?: string;
  effort?: string;
  /** ephemeral：用完即弃，不留可续接的原生会话 */
  persistence: 'durable' | 'ephemeral';
  policy: ToolPolicy & {
    /** 宿主只拦自己提供的写入工具，引擎自带的写文件和执行命令靠提示词约束 */
    readOnly?: boolean;
    /** 能否使用引擎自带的子代理 */
    nativeAgents: boolean;
    /** 由调用方注入的工具，和内置工具走同一套权限与执行 */
    extraTools?: ToolDefinition[];
    /** 会话是否允许和用户交互（审批、询问、计划切换） */
    interactive: boolean;
    /** 会话启动时允许自动发现哪些外部资源 */
    discovery: SessionDiscoveryPolicy;
  };
  launch: {
    settingSources?: string[];
    skipPermissions?: boolean;
    idleTimeoutMs?: number;
    retryReopen?: boolean;
    textOnly?: boolean;
    modelCheck: 'strict' | 'alias' | 'skip';
    bootNativeTools?: 'main' | 'full' | 'none';
    restartOnNewTools?: boolean;
    tuning?: DelegateTuningPolicy;
    /** 进程池隔离：不同用途不共用常驻进程 */
    pool: 'main' | 'task' | 'text';
  };
  origin: {
    source: 'user' | 'host' | 'peer';
    /** 发起会话 */
    parent?: string;
    task?: string;
    role?: string;
    /** 宿主为子进程算好的身份环境变量（COSYEE_SESSION_ID / COSYEE_BROWSER_CALLER） */
    identity?: SessionIdentity;
    /** 谁记账。delegate 只由任务管理记一次，用量账本看到它直接跳过 */
    accounting: 'main' | 'delegate' | 'skip';
  };
  visibility: 'sidebar' | 'hidden';
}

type IdentityMode = 'none' | 'session' | 'delegate' | 'automation';

export interface EngineModeProfile {
  persistence: SessionSpec['persistence'];
  interactive: boolean;
  nativeAgents: boolean;
  discovery: SessionDiscoveryPolicy;
  settingSources?: readonly string[];
  skipPermissions?: boolean;
  idleTimeoutMs?: number;
  retryReopen?: boolean;
  textOnly?: boolean;
  modelCheck: SessionSpec['launch']['modelCheck'];
  bootNativeTools?: SessionSpec['launch']['bootNativeTools'];
  restartOnNewTools?: boolean;
  pool: SessionSpec['launch']['pool'];
  source: SessionSpec['origin']['source'];
  identityMode: IdentityMode;
  accounting: SessionSpec['origin']['accounting'];
  visibility: SessionSpec['visibility'];
}

const BASE_MODE_PROFILES: Record<SessionKind, EngineModeProfile> = {
  chat: {
    persistence: 'durable',
    interactive: true,
    nativeAgents: true,
    discovery: { externalMcp: true, accountConfig: true, skills: true },
    textOnly: false,
    modelCheck: 'strict',
    restartOnNewTools: false,
    pool: 'main',
    source: 'user',
    identityMode: 'none',
    accounting: 'main',
    visibility: 'sidebar',
  },
  delegate: {
    persistence: 'durable',
    interactive: false,
    nativeAgents: false,
    discovery: { externalMcp: true, accountConfig: false, skills: false },
    textOnly: false,
    modelCheck: 'strict',
    restartOnNewTools: false,
    pool: 'task',
    source: 'peer',
    identityMode: 'delegate',
    accounting: 'skip',
    visibility: 'hidden',
  },
  automation: {
    persistence: 'durable',
    interactive: false,
    nativeAgents: false,
    discovery: { externalMcp: false, accountConfig: false, skills: false },
    textOnly: false,
    modelCheck: 'strict',
    restartOnNewTools: false,
    pool: 'main',
    source: 'host',
    identityMode: 'automation',
    accounting: 'delegate',
    visibility: 'hidden',
  },
  oneshot: {
    persistence: 'ephemeral',
    interactive: false,
    nativeAgents: false,
    discovery: { externalMcp: false, accountConfig: false, skills: false },
    textOnly: true,
    modelCheck: 'strict',
    restartOnNewTools: false,
    pool: 'text',
    source: 'host',
    identityMode: 'none',
    accounting: 'skip',
    visibility: 'hidden',
  },
};

function makeProfile(overrides: Partial<Record<SessionKind, Partial<EngineModeProfile>>>): Record<SessionKind, EngineModeProfile> {
  const merge = (mode: SessionKind): EngineModeProfile => {
    const base = BASE_MODE_PROFILES[mode];
    const patch = overrides[mode];
    if (!patch) return { ...base, discovery: { ...base.discovery } };
    return {
      ...base,
      ...patch,
      discovery: patch.discovery ? { ...patch.discovery } : { ...base.discovery },
    };
  };
  return {
    chat: merge('chat'),
    delegate: merge('delegate'),
    automation: merge('automation'),
    oneshot: merge('oneshot'),
  };
}

/**
 * 七引擎 × 四模式的属性映射表。
 * 所有「哪种会话有什么启动与策略属性」都收口于此，运行层和适配器只读 SessionSpec。
 */
export const ENGINE_SPEC_PROFILES: Record<EngineType, Record<SessionKind, EngineModeProfile>> = {
  claude: makeProfile({
    chat: { identityMode: 'none' },
    delegate: {
      discovery: { externalMcp: false, accountConfig: false, skills: false },
      settingSources: ['project', 'local'],
      modelCheck: 'skip',
      identityMode: 'none',
    },
    automation: {
      accounting: 'main',
      identityMode: 'none',
    },
    oneshot: {
      settingSources: ['local'],
      modelCheck: 'alias',
      identityMode: 'none',
    },
  }),
  codex: makeProfile({
    chat: { identityMode: 'session' },
    delegate: { identityMode: 'delegate', restartOnNewTools: true },
    automation: { identityMode: 'automation', restartOnNewTools: true },
    oneshot: { identityMode: 'session' },
  }),
  agy: makeProfile({
    chat: { identityMode: 'session' },
    delegate: {
      identityMode: 'delegate',
      skipPermissions: true,
      idleTimeoutMs: 300_000,
      retryReopen: true,
      restartOnNewTools: true,
    },
    automation: { identityMode: 'automation', restartOnNewTools: true },
    oneshot: { identityMode: 'session' },
  }),
  pi: makeProfile({
    chat: { identityMode: 'session', bootNativeTools: 'main' },
    delegate: { identityMode: 'delegate', bootNativeTools: 'full' },
    automation: { identityMode: 'automation', bootNativeTools: 'main' },
    oneshot: { identityMode: 'session', bootNativeTools: 'none' },
  }),
  codebuddy: makeProfile({
    chat: { identityMode: 'none' },
    delegate: { identityMode: 'delegate' },
    automation: { identityMode: 'automation' },
    oneshot: { identityMode: 'none' },
  }),
  dsh: makeProfile({
    chat: { identityMode: 'none' },
    delegate: { identityMode: 'delegate' },
    automation: { identityMode: 'automation' },
    oneshot: { identityMode: 'none' },
  }),
  kirocli: makeProfile({
    chat: { identityMode: 'none' },
    delegate: { identityMode: 'delegate' },
    automation: { identityMode: 'automation' },
    oneshot: { identityMode: 'none' },
  }),
};

/** 与 server/src/browser/caller.ts 的 sessionCallerOf 保持完全一致，不引入外部模块依赖。 */
export function sessionBrowserCaller(sessionId: string): string {
  return 's' + createHash('sha1').update(sessionId).digest('hex').slice(0, 14);
}

/** 与 server/src/browser/caller.ts 的 browserCallerOf 保持完全一致，不引入外部模块依赖。 */
export function taskBrowserCaller(id: string): string {
  if (/^[A-Za-z0-9_-]{1,24}$/.test(id)) return id;
  return 't' + createHash('sha1').update(id).digest('hex').slice(0, 14);
}

export function computeSessionIdentity(
  mode: IdentityMode,
  sessionId?: string,
  parent?: { sessionId?: string; taskId?: string },
): SessionIdentity | undefined {
  if (mode === 'none') return undefined;
  if (mode === 'session') {
    if (!sessionId) return undefined;
    return { sessionId, browserCaller: sessionBrowserCaller(sessionId) };
  }
  if (mode === 'automation') {
    if (!sessionId) return undefined;
    return { sessionId, browserCaller: taskBrowserCaller(sessionId) };
  }
  const callerId = parent?.taskId ?? sessionId;
  if (!parent?.sessionId && !callerId) return undefined;
  return {
    ...(parent?.sessionId ? { sessionId: parent.sessionId } : {}),
    ...(callerId ? { browserCaller: taskBrowserCaller(callerId) } : {}),
  };
}

export interface SessionSpecInput {
  engine: EngineType;
  mode: SessionKind;
  sessionId?: string;
  cwd: string;
  account: AccountRef;
  model?: string;
  effort?: string | null;
  unattended?: boolean;
  ephemeral?: boolean;
  parent?: { sessionId?: string; taskId?: string };
  role?: string;
  toolPolicy?: ToolPolicy;
  readOnly?: boolean;
  extraTools?: ToolDefinition[];
  tuning?: DelegateTuningPolicy;
}

const UNKNOWN_MODE_PROFILE: EngineModeProfile = {
  ...BASE_MODE_PROFILES.oneshot,
  persistence: 'durable',
  textOnly: false,
  pool: 'main',
  accounting: 'skip',
};

/**
 * 唯一的「会话模式 → SessionSpec」纯映射函数。
 * 宿主入口、重启恢复与兼容兜底均通过此函数构造属性，不在运行层和适配器散落 kind 判断。
 */
export function buildSessionSpec(input: SessionSpecInput): SessionSpec {
  const table = ENGINE_SPEC_PROFILES[input.engine] ?? BASE_MODE_PROFILES;
  const profile = table[input.mode] ?? UNKNOWN_MODE_PROFILE;
  const interactive = input.unattended === undefined ? profile.interactive : !input.unattended;
  const persistence: SessionSpec['persistence'] = input.ephemeral === true
    ? 'ephemeral'
    : input.ephemeral === false
      ? 'durable'
      : profile.persistence;
  // Claude 探测路径会以 oneshot + unattended=false 启动，此时不是纯文本模式，不收紧 settingSources / modelCheck。
  const textOnly = Boolean(profile.textOnly && !interactive);
  const settingSources = profile.textOnly && !textOnly
    ? undefined
    : profile.settingSources ? [...profile.settingSources] : undefined;
  const modelCheck = profile.textOnly && !textOnly ? 'strict' : profile.modelCheck;
  const identity = computeSessionIdentity(profile.identityMode, input.sessionId, input.parent);

  return {
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    cwd: input.cwd,
    account: input.account,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    persistence,
    policy: {
      ...(input.toolPolicy ?? {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
      nativeAgents: profile.nativeAgents,
      ...(input.extraTools !== undefined ? { extraTools: input.extraTools } : {}),
      interactive,
      discovery: { ...profile.discovery },
    },
    launch: {
      ...(settingSources !== undefined ? { settingSources } : {}),
      ...(profile.skipPermissions ? { skipPermissions: true } : {}),
      ...(profile.idleTimeoutMs !== undefined ? { idleTimeoutMs: profile.idleTimeoutMs } : {}),
      ...(profile.retryReopen ? { retryReopen: true } : {}),
      ...(textOnly ? { textOnly: true } : {}),
      modelCheck,
      ...(profile.bootNativeTools !== undefined ? { bootNativeTools: profile.bootNativeTools } : {}),
      ...(profile.restartOnNewTools ? { restartOnNewTools: true } : {}),
      ...(input.tuning !== undefined ? { tuning: input.tuning } : {}),
      pool: profile.pool,
    },
    origin: {
      source: profile.source,
      ...(input.parent?.sessionId ? { parent: input.parent.sessionId } : {}),
      ...(input.parent?.taskId ? { task: input.parent.taskId } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(identity ? { identity } : {}),
      accounting: profile.accounting,
    },
    visibility: profile.visibility,
  };
}

/** 驱动层读取会话属性的统一入口；调用方（如直接单测驱动的旧测试）未传 spec 时按兼容字段构造。 */
export function resolveDriverSpec(engine: EngineType, start: DriverStart): SessionSpec {
  if (start.spec) return start.spec;
  return buildSessionSpec({
    engine,
    mode: start.kind,
    sessionId: start.sessionId,
    cwd: start.cwd,
    account: { type: engine, machine: 'local', accountId: start.account.accountId },
    model: start.model,
    effort: start.effort,
    unattended: start.unattended,
    ephemeral: start.ephemeral,
    parent: start.parent,
    toolPolicy: start.resources.tools,
    tuning: start.resources.tuning,
  });
}

/** 资源层读取会话属性的统一入口；调用方未传 spec 时按兼容字段构造。 */
export function resolveResourceSpec(r: ResourceRequest): SessionSpec {
  if (r.spec) return r.spec;
  return buildSessionSpec({
    engine: r.type,
    mode: r.kind,
    sessionId: r.sessionId,
    cwd: r.cwd,
    account: { type: r.type, machine: 'local', accountId: r.accountId },
    unattended: r.unattended,
    ephemeral: r.ephemeral,
    toolPolicy: r.policy?.tools,
  });
}
