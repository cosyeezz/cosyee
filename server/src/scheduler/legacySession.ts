import { scheduledViaSession, type ScheduleTaskPayload } from '@cosyee/shared';
import type { AgentRun } from './executors/agent.js';
import type { ExecutionResult } from './judge.js';

type Agent = Extract<ScheduleTaskPayload, { kind: 'agent' }>;

/** unsettled：会话里还有未核对的投递，立即返回，不要排在它后面等到超时 */
export type LegacyUnavailable = 'not-found' | 'account' | 'handoff' | 'switching' | 'unsettled';

export interface LegacyTurnRequest {
  /** Claude 是会话编号，其他引擎是旧委派的原生会话编号 */
  sessionId: string;
  engine: string;
  /** 任务记录的目录，只用于定位原会话，不用来改目录 */
  cwd: string;
  /** 预期账号。与原会话不一致时返回 unavailable/account，不换号 */
  accountId?: string;
  /** 运行编号，用作消息幂等键 */
  runId: string;
  prompt: string;
  /** 缺省沿用原会话的设置 */
  model?: string;
  effort?: string;
  readOnly?: boolean;
  signal: AbortSignal;
  /** 消息已入队或已投递时调用一次 */
  onAccepted(accountId?: string): void;
}

export type LegacyTurnResult =
  | { state: 'done'; text?: string; accountId?: string }
  | { state: 'failed'; reason: string; text?: string; accountId?: string }
  | { state: 'cancelled' }
  | { state: 'unavailable'; cause: LegacyUnavailable; reason?: string }
  | { state: 'unknown'; reason?: string };

/**
 * 在已有的旧会话里跑一轮，由会话层实现。
 * - 不新建会话，不改会话的用途、账号、目录、绑定和已保存的设置。本轮按无人值守的自动权限执行。
 * - 会话正忙时排队。signal 中止时撤回排队消息，已在执行就只中断这条消息所在的回合。
 * - 同一 runId 重复调用（含重启后）返回原结果，查不到原结果就返回 unknown，都不再跑一轮。
 * - unavailable 只用于确定没有投递。拿不准时返回 unknown。
 */
export interface LegacySessionPort {
  run(request: LegacyTurnRequest): Promise<LegacyTurnResult>;
}

const unavailable: Record<LegacyUnavailable, string> = {
  'not-found': '找不到任务绑定的会话',
  account: '任务绑定会话的账号不可用，或与任务指定的账号不一致',
  handoff: '任务绑定的会话正在交接',
  switching: '任务绑定的会话正在切换账号',
  unsettled: '任务绑定的会话里有一条消息尚未确认是否送达，请先到会话里核对',
};

/**
 * 绑定旧会话的定时任务的执行器，签名与 createScheduledAgent 的 legacy 一致。
 * 只读任务，不写迁移状态。接不上时任务原样保留。
 */
export function createLegacyAgent(port: LegacySessionPort, options: { toolkitCommand: string }) {
  return async (payload: Agent, run: AgentRun): Promise<ExecutionResult> => {
    const { id, signal } = run;
    signal.throwIfAborted();
    const sessionId = payload.session === 'reuse' ? payload.sessionId : undefined;
    if (!sessionId) return { status: 'fail', summary: '该引擎暂不支持定时任务' };
    const viaSession = scheduledViaSession(payload.backend);
    let result: LegacyTurnResult;
    try {
      result = await port.run({
        sessionId, engine: payload.backend, cwd: payload.cwd, runId: id, signal,
        accountId: (viaSession ? undefined : run.backendAccount) || payload.account || undefined,
        prompt: payload.prompt + '\n\n这是定时任务「' + run.taskName + '」第 ' + run.number +
          ' 次运行（runId=' + id + '）。完成后执行 ' + options.toolkitCommand +
          ' schedule report --run ' + id + ' --status ok|fail|attention --summary "<一句话结果>" 汇报。',
        // 复用 Claude 会话时一直沿用会话自己的模型和强度，任务里的设置只在新建时生效。
        ...(!viaSession && { model: payload.model || undefined, effort: payload.effort, readOnly: payload.readOnly }),
        onAccepted: accountId => run.onSession(sessionId, accountId ?? run.backendAccount),
      });
    } catch (error) {
      signal.throwIfAborted();
      // 报错不能证明没有投递，按不明处理。
      result = { state: 'unknown', reason: error instanceof Error ? error.message : undefined };
    }
    signal.throwIfAborted();
    switch (result.state) {
      case 'done':
        return { status: 'ok', sessionId, accountId: result.accountId ?? run.backendAccount,
          summary: result.text?.slice(0, 500), output: result.text };
      case 'failed':
        return { status: 'fail', sessionId, accountId: result.accountId ?? run.backendAccount,
          summary: result.reason.slice(0, 500), output: result.text };
      case 'cancelled':
        return { status: 'fail', summary: '任务被中断' };
      case 'unavailable':
        // 不带会话编号：调度服务会连同账号一起写回任务，带上会清掉已记录的账号。
        return { status: 'fail', summary: (result.reason || unavailable[result.cause]).slice(0, 480) + '。任务已保留' };
      case 'unknown':
        // attention 不触发失败退避，不会自动补发。
        return { status: 'attention', summary: '无法确认任务消息是否已送达，未自动补发，请到原会话核对' +
          (result.reason ? '：' + result.reason.slice(0, 400) : '') };
    }
  };
}
