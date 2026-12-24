import type {
  AccountEntry, AccountKiroInfo, AccountLastTest, AccountList, AccountLogin, AccountTestResult,
  AgyAccountEntry, AgyAccountList, AgyQuota, AgyTestResult, ApiModelMap, ApiModelTarget,
  CodexAccountEntry, CodexAccountList, CodexQuotaWindow, KiroLoginStatus, KiroStatus, ResetProbeStatus, ResetProbeWindow,
} from '@cosyee/shared';
import { KIROCLI_NOT_INSTALLED, MODEL_ALIASES } from '@cosyee/shared';
import { KIRO_ENGINE_MISSING, KIRO_LOGIN_METHODS, KIRO_SERVICE_STOPPED } from './kiro/sanitize.js';
import { KIRO_SOCIAL_ERRORS } from './kiro/social.js';
import { KIRO_VM_LOGIN_ERRORS } from './kiro/vmLogin.js';

// 只允许本地生成的固定诊断。探测器还会记录异常、RPC 文本及上游回复，不能截取后回显。
const knownDiagnostics = new Set([
  'Claude 连通性测试失败', '测试请求失败', '测试已失效', '测试已取消', '登录已失效，请重新登录',
  '无法启动 agy', '建立会话失败：未返回 sessionId', '读取测试结果失败', '测试进程启动失败',
  '测试进程异常退出', '初始化失败', '建立会话失败', '切换模型失败', '请求失败',
  '5h 窗口未固定：连续 3 次检测重置时间未固定', '周窗口未固定：连续 3 次检测重置时间未固定',
]);

function diagnostic(value: unknown, fallback = '连通性测试失败'): string | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string' && (knownDiagnostics.has(value)
    || /^测试超时（\d{1,4}s）$/.test(value)
    || /^上游(?:拒绝请求|重试超时)（HTTP [45]\d\d(?: authentication_failed)?）$/.test(value))) return value;
  return fallback;
}

function natural(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// 与账号模型映射的 id 格式一致，允许 provider/model 和 model:tag，排除地址、路径和凭据。
function testModel(value: string, error?: string): string {
  if (typeof value !== 'string' || value === error || value.length > 120
    || !/^[a-zA-Z0-9_@+.-]+(?:[/:][a-zA-Z0-9_@+.-]+)*(?:\[[a-zA-Z0-9_-]+\])?$/.test(value)
    || value.includes('..') || /(?:bearer|token|password|secret|credential|authorization|api[_-]?key|sk-|gh[pousr]_|github_pat_|eyJ[\w-]+\.|[a-z0-9_-]{40}|\b(?:error|exception|failed)\b)/i.test(value)) return '';
  return value;
}

function testFields(value: AccountTestResult): AccountTestResult {
  return {
    ok: value.ok === true, ms: natural(value.ms) ?? 0, model: testModel(value.model, value.error),
    error: diagnostic(value.error),
  };
}

export function testOutput(value: AccountTestResult): AccountTestResult {
  const result = testFields(value);
  // agy 的失败 reply 可能就是导致本次失败的上游错误。
  if (typeof value.reply === 'string') {
    result.reply = result.ok && !result.error ? value.reply : result.error ?? '连通性测试失败';
  }
  return result;
}

function agyQuota(value: AgyQuota | null | undefined) {
  return value && {
    at: value.at,
    groups: value.groups.map(({ name, buckets }) => ({
      name, buckets: buckets.map(({ window, percent, severity, resetsAt }) => ({ window, percent, severity, resetsAt })),
    })),
  };
}

export function agyTestOutput(value: AgyTestResult): AgyTestResult {
  return { ...testOutput(value), quota: agyQuota(value.quota) };
}

function lastTest(value: AccountLastTest | undefined): AccountLastTest | undefined {
  return value && { ...testFields(value), at: natural(value.at) ?? 0 };
}

function probeWindow(value: ResetProbeWindow): ResetProbeWindow {
  return value === 'weekly' ? 'weekly' : '5h';
}

export function probeOutput(value: ResetProbeStatus): ResetProbeStatus {
  const { state, lastRun } = value;
  return {
    enabled: value.enabled === true,
    state: state === 'waiting' || state === 'sending' || state === 'checking' || state === 'warn' ? state : 'idle',
    window: probeWindow(value.window), nextAt: natural(value.nextAt), checks: natural(value.checks),
    warning: diagnostic(value.warning, '重置探测失败'), lastTest: lastTest(value.lastTest),
    lastRun: lastRun && {
      at: natural(lastRun.at) ?? 0, ok: lastRun.ok === true, window: probeWindow(lastRun.window),
      resetsAt: natural(lastRun.resetsAt), error: diagnostic(lastRun.error, '重置探测失败'),
    },
  };
}

// 保留原登录流程的公开字段。列表和行均按各族旧 DTO 取值，不展开管理器对象。
function loginOutput(value: AccountLogin | null): AccountLogin | null {
  if (!value) return value;
  const { loginId, status, url, accountId, error, userCode, method } = value;
  return { loginId, status, url, accountId, error, userCode, method };
}

function commonEntry(value: AccountEntry | AgyAccountEntry | CodexAccountEntry) {
  const { id, label, plan, active, isDefault, delegateDefault, disabled, showInQuota, maxRuns, resetProbe } = value;
  return {
    id, label, plan, active, isDefault, delegateDefault, disabled, showInQuota, maxRuns,
    resetProbe: resetProbe && probeOutput(resetProbe),
  };
}

// 登录任务保留内部诊断供回滚和分类。只有完全匹配本地生成的文案才允许发回界面。
const kiroLoginErrors = new Set([
  KIRO_ENGINE_MISSING, KIRO_SERVICE_STOPPED, 'kiro.rs 服务运行失败', 'kiro.rs 服务已停止', 'kiro.rs 服务未运行',
  '等待 kiro.rs 服务就绪超时', '请求 kiro.rs 服务失败', '已取消', '登录超时', '服务已关闭',
  '登录已结束或不存在', '已有一个 Kiro 登录正在进行', '不支持的 Kiro 登录方式', 'accountId 不合法',
  '默认账号不是 Kiro 账号', '该账号不是 Kiro 账号', '不是 Kiro 账号', '账号不存在', '账号状态已变化',
  '这个 Kiro 账号已经添加过了', '这个 Kiro 账号已经添加过了，原登录状态未改变',
  '凭据已存在，无法确认属于当前账号，原登录状态未改变', 'Kiro 账号未登记', 'Kiro 账号登记失败',
  '无法确认 Kiro 资源归属', '无法核实 Kiro 凭据邮箱', '恢复 Kiro 原配置失败，需人工核对',
  'kiro.rs 服务返回的凭据 ID 无效', '创建分组失败', '创建客户端 Key 失败',
  'region 格式不合法（如 us-east-1）', 'Start URL 不合法，必须是 https://*.awsapps.com 或 https://*.app.aws',
  'Kiro API Key 不合法，需以 ksk_ 开头', 'OIDC 客户端注册响应缺少必要字段', '设备授权响应缺少必要字段',
  '授权响应缺少刷新令牌', '授权码已过期，请重试', '用户拒绝了授权',
  ...KIRO_SOCIAL_ERRORS, ...KIRO_VM_LOGIN_ERRORS,
  '未找到本机 Kiro IDE 登录文件', '无法解析 Kiro IDE 登录文件', 'Kiro IDE 登录文件缺少刷新令牌',
  'Kiro IDE 的 IdC 登录缺少有效的 clientIdHash', '找不到对应的 Kiro IDE 客户端注册文件',
  '无法解析 Kiro IDE 客户端注册文件', 'Kiro IDE 客户端注册文件缺少必要字段',
  '未找到本机 Kiro CLI 数据库', '当前 Node.js 环境不支持 node:sqlite，无法读取 Kiro CLI 登录记录',
  'Kiro CLI 的 IdC 登录缺少客户端注册信息', '未在 Kiro CLI 数据库中找到可用的登录凭据',
]);

export function kiroLoginError(message: unknown): string {
  if (typeof message === 'string') {
    if (kiroLoginErrors.has(message)) return message;
    // 仅按本地模板重新生成数字参数，拒绝额外前后缀或非规范数字。
    const count = Number(/^该账号有 ([1-9]\d*) 个会话正在执行，请等它们结束后再重新登录$/.exec(message)?.[1]);
    if (Number.isSafeInteger(count)) return `该账号有 ${count} 个会话正在执行，请等它们结束后再重新登录`;
    const failure = /^(注册 OIDC 客户端|获取设备授权码|设备码授权|换取 Kiro 登录令牌|Kiro API Key 验证)失败（HTTP ([45]\d\d)）$/.exec(message);
    if (failure) return `${failure[1]}失败（HTTP ${failure[2]}）`;
  }
  return 'Kiro 登录失败';
}

export function kiroLoginOutput(value: AccountLogin): AccountLogin {
  const { loginId, status, accountId, userCode } = value;
  if (typeof loginId !== 'string' || (accountId !== null && typeof accountId !== 'string')
    || (status !== 'starting' && status !== 'waiting' && status !== 'failed' && status !== 'done')) {
    throw new Error('Kiro 登录状态无效');
  }
  // 终态不再需要设备码或授权链接，不能带出失败前残留的进度。
  const url = status === 'waiting' ? value.url : null;
  return {
    loginId, status, accountId,
    url: typeof url === 'string' ? url : null,
    userCode: status === 'waiting' && typeof userCode === 'string' ? userCode : userCode === undefined ? undefined : null,
    ...(status === 'waiting' && value.acceptsCallback === true ? { acceptsCallback: true } : {}),
    error: status === 'failed' ? kiroLoginError(value.error) : null,
  };
}

export function kiroLoginStatusOutput(status: KiroLoginStatus, job: 'running' | 'failed' | null): KiroLoginStatus {
  if (status.login !== null) {
    const login = kiroLoginOutput(status.login);
    if (login.status !== 'starting' && login.status !== 'waiting') throw new Error('Kiro 登录状态无效');
    return { login };
  }
  const { enabled, installed, imports: { kiroIde, kiroCli } } = status;
  if (typeof enabled !== 'boolean' || typeof installed !== 'boolean'
    || typeof kiroIde !== 'boolean' || typeof kiroCli !== 'boolean'
    || (job !== null && job !== 'running' && job !== 'failed')) {
    throw new Error('Kiro 登录状态无效');
  }
  return { login: null, enabled, installed, imports: { kiroIde, kiroCli }, job, ...(status.vm === true && { vm: true as const }) };
}

export function kiroStatusOutput({ service, imports, login }: KiroStatus): KiroStatus {
  const { enabled, accounts, running, failed, busySessions, outdated, usable } = service;
  return {
    service: { enabled, accounts, running, failed, busySessions, outdated, usable },
    imports: { kiroIde: imports.kiroIde, kiroCli: imports.kiroCli },
    login: login && kiroLoginOutput(login),
  };
}

const kirocliReasons = new Set([
  KIROCLI_NOT_INSTALLED, 'Kiro 账号不存在', '不是 Kiro 账号', '旧版独立端口账号：重新登录后才能用于 Kiro CLI',
  '本月额度已用完', 'kiro.rs 里没有这个账号的凭据', '凭据已被 kiro.rs 停用',
  '还没有登录', '这个账号只能在虚拟机里使用', '请重新添加账号，在虚拟机里登录',
]);

function kiroCredential(state: unknown) {
  return state === 'ok' || state === 'quota' || state === 'disabled' || state === 'missing' ? state : 'unknown';
}

// 自动映射可能超过手工编辑的条数上限。只投影公开字段，不套用保存时的裁剪规则。
function kiroModels(models: ApiModelMap): ApiModelMap {
  const target = ({ id, label, m1 }: ApiModelTarget): ApiModelTarget => {
    if (typeof id !== 'string') throw new Error('Kiro 模型无效');
    return { id, label: typeof label === 'string' ? label : undefined, m1: typeof m1 === 'boolean' ? m1 : undefined };
  };
  const output: ApiModelMap = {};
  if (models.alias) {
    output.alias = {};
    for (const name of MODEL_ALIASES) {
      const entry = models.alias[name];
      if (entry) output.alias[name] = target(entry);
    }
  }
  if (typeof models.fallback === 'string') output.fallback = models.fallback;
  if (Array.isArray(models.extra)) output.extra = models.extra.map(target);
  return output;
}

function kiroOutput(value: AccountKiroInfo): AccountKiroInfo {
  const { method, email, proxy, credentialReason, kirocliReason, lastCredential } = value;
  if (!KIRO_LOGIN_METHODS.includes(method)) throw new Error('Kiro 登录方式无效');
  const credential = kiroCredential(value.credential);
  const previous = kiroCredential(lastCredential?.state);
  const at = natural(lastCredential?.at);
  return {
    method, email: typeof email === 'string' || email === null ? email : undefined,
    proxy: proxy === 'ready' || proxy === 'starting' || proxy === 'stopped' ? proxy : 'failed',
    error: value.error ? 'Kiro 代理服务异常' : null,
    credential,
    lastCredential: proxy === 'ready' && credential === 'unknown' && previous !== 'unknown' && at !== undefined
      ? { state: previous, at } : undefined,
    credentialReason: credentialReason == null || credentialReason === 'QuotaExceeded' || credentialReason === 'TooManyFailures'
      ? credentialReason : null,
    models: value.models && kiroModels(value.models),
    modelsCustom: typeof value.modelsCustom === 'boolean' ? value.modelsCustom : undefined,
    kirocli: typeof value.kirocli === 'boolean' ? value.kirocli : undefined,
    kirocliReason: kirocliReason == null || kirocliReasons.has(kirocliReason) ? kirocliReason : null,
    ...(value.vm === true && { vm: true as const }),
    kirocliDelegateDefault: typeof value.kirocliDelegateDefault === 'boolean' ? value.kirocliDelegateDefault : undefined,
  };
}

export function claudeListOutput(value: AccountList): AccountList {
  const { list, login, duplicates, duplicateKinds, apiGroups, subagent } = value;
  return {
    login: loginOutput(login), duplicates, duplicateKinds, apiGroups,
    subagent: subagent && { claude: subagent.claude, claudeError: subagent.claudeError },
    list: list.map(entry => {
      const { name, loggedIn, subscribedAt, loginExpiresAt, api, kiro, codebuddy, apiTag, modelMap } = entry;
      return {
        ...commonEntry(entry), name, loggedIn, subscribedAt, loginExpiresAt, api, codebuddy, apiTag, modelMap,
        kiro: kiro && kiroOutput(kiro),
        lastTest: lastTest(entry.lastTest),
      };
    }),
  };
}

export function agyListOutput(value: AgyAccountList): AgyAccountList {
  const { installed, login, duplicates, list } = value;
  return {
    installed, login: loginOutput(login), duplicates,
    list: list.map(entry => ({
      ...commonEntry(entry), loggedIn: entry.loggedIn, running: entry.running, email: entry.email,
      quota: agyQuota(entry.quota),
    })),
  };
}

function codexWindow(value: CodexQuotaWindow | null) {
  return value && { usedPercent: value.usedPercent, windowMins: value.windowMins, resetsAt: value.resetsAt };
}

export function codexListOutput(value: CodexAccountList): CodexAccountList {
  const { installed, login, duplicates, list } = value;
  return {
    installed, login: loginOutput(login), duplicates,
    list: list.map(entry => {
      const { loggedIn, running, email, authMode, planType, quota } = entry;
      return {
        ...commonEntry(entry), loggedIn, running, email, authMode, planType, lastTest: lastTest(entry.lastTest),
        quota: quota && {
          fetchedAt: quota.fetchedAt, planType: quota.planType,
          groups: quota.groups.map(({ limitId, limitName, primary, secondary }) => ({
            limitId, limitName, primary: codexWindow(primary), secondary: codexWindow(secondary),
          })),
        },
      };
    }),
  };
}
