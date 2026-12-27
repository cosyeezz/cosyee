import type { AccountLastTest, AccountTestResult, ResetProbeStatus, ResetProbeWindow } from '@cosyee/shared';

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
