import type { CompactTarget, QuotaCompactSnapshot, StopInfo, SessionConfig, QueueMode, CosyeeUserEvent } from '@cosyee/shared';
import type { Accepted, CommandResult, Coordinator, SessionCommand, Trigger, StopDisposition } from '../types.js';
import { planHandoff, type PlanPorts } from './planHandoff.js';
import type { ActiveHandoff, Handoff, HandoffOptions } from './handoff.js';
import type { RebuildSwitch, SwitchAccount, SwitchAccountResult } from './switchAccount.js';
import { Configuration, type ConfigPorts } from './configure.js';
import { Drains, type DrainPorts } from './drain.js';
import { sessionPhase, type PhaseFacts } from './phase.js';
import { Retry, type RetryPorts } from './retry.js';
import { Startup } from './startup.js';
import type { RecoveryPorts } from './recovery.js';

type Command<K extends SessionCommand['type']> = Extract<SessionCommand, { type: K }>;
type Plan = { type: 'handoff'; sessionId: string; promptId: string; account?: string };
type SwitchContext = { quota?: QuotaCompactSnapshot; loadSession?: boolean; organizing?: boolean; accepted?: boolean };
type CompactResult = { ok: boolean; error?: string; busy?: boolean };
type Manual = Command<'compact'> & { target?: never };
interface ManualContext {
  cwd: string; config: SessionConfig; text: string; isNew?: boolean; msgId?: string; mode?: QueueMode; source?: CosyeeUserEvent['source'];
}

interface SendContext {
  cwd: string;
  isNew?: boolean;
  handoff?: ActiveHandoff;
  resume?: boolean;
  preserveBinding?: boolean;
  external?: 'peer' | 'session' | 'scheduled' | 'notice';
}

interface Ports extends DrainPorts {
  send(cmd: Command<'send'>, context?: SendContext): Promise<Accepted | void>;
  stop(id: string, messageId?: string, queuedOnly?: boolean, fastCancel?: boolean): Promise<StopDisposition>;
  config: ConfigPorts;
  rebuild?(id: string, entry: RebuildSwitch | undefined, target: Command<'handoff'>['choice']['target'], reason: 'manual' | 'account-switch' | 'threshold', run?: boolean): Promise<SwitchAccountResult>;
  switches: Pick<SwitchAccount, 'start'>;
  handoffs: Pick<Handoff, 'handoffSession' | 'retryAccepted'>;
  plan(): PlanPorts;
  manual(id: string, focus?: string, context?: ManualContext): Promise<void>;
  quota(id: string, target: CompactTarget, expected?: StopInfo): Promise<CompactResult>;
  recovery: RecoveryPorts;
  retry: RetryPorts;
  facts(id: string): PhaseFacts;
}

class SessionCoordinator extends Drains implements Pick<Coordinator, 'run' | 'state' | 'dispose'> {
  readonly recovery: Startup;
  private readonly configuration: Configuration;
  readonly retry: Retry;
  constructor(private readonly source: Ports) {
    super(source, id => this.recovery.deferCompaction(id));
    this.configuration = new Configuration(source.config, id => {
      const decision = this.admit(id, 'configure');
      return this.closed ? '会话已关闭' : decision.action === 'reject' ? decision.error : undefined;
    });
    this.recovery = new Startup(source.recovery, this, source);
    this.retry = new Retry(source.recovery, source.retry, this, source, this.recovery);
  }

  // 带调用上下文的入口保留原协议结果和同目标换号的 Promise 身份。
  run(cmd: Command<'send'>, by: Trigger, context: SendContext): Promise<Accepted | void>;
  run(cmd: Plan, by: Trigger): ReturnType<typeof planHandoff>;
  run(cmd: Command<'switch-account'>, by: Trigger, context: SwitchContext): Promise<SwitchAccountResult>;
  run(cmd: Command<'handoff'>, by: Trigger, context: HandoffOptions): ReturnType<Handoff['handoffSession']>;
  run(cmd: Command<'compact'> & { target: CompactTarget }, by: Trigger, context: { expected?: StopInfo }): Promise<CompactResult>;
  run(cmd: Manual, by: Trigger, context: ManualContext): Promise<void>;
  run(cmd: SessionCommand, by: Trigger): Promise<CommandResult>;
  run(cmd: SessionCommand | Plan, by: Trigger, context?: SwitchContext & HandoffOptions & { expected?: StopInfo } & Partial<ManualContext & SendContext>) {
    const id = cmd.sessionId;
    if (cmd.type === 'stop' && cmd.queuedOnly && !cmd.messageId?.trim()) throw new Error('必须指定轮次消息');
    if (this.closed && context && cmd.type === 'send') return Promise.reject(new Error('会话已关闭'));
    if (this.closed && !context && !('promptId' in cmd)) {
      return Promise.resolve<CommandResult>({ status: 'failed', code: 409, error: '会话已关闭' });
    }
    if (cmd.type === 'handoff' && 'promptId' in cmd) return planHandoff(this.source.plan(), id, cmd.promptId, { account: cmd.account });
    let task: Promise<SwitchAccountResult | CompactResult | void>;
    switch (cmd.type) {
      case 'send': {
        const { message } = cmd;
        if (!context?.handoff && !message.external && /^\/compact(?:\s|$)/.test(message.text.trim())) {
          const compact = { type: 'compact' as const, sessionId: id, focus: message.text.trim().slice(8).trim() };
          if (context?.cwd && message.config) return this.run(compact, by, {
            ...context, cwd: context.cwd, config: message.config, text: message.text,
            msgId: message.messageId, mode: message.mode, source: message.source,
          });
          return this.run(compact, by);
        }
        if (context?.cwd) return this.source.send(cmd, { ...context, cwd: context.cwd });
        return this.source.send(cmd).then<CommandResult, CommandResult>(
          accepted => accepted ? { status: 'done', accepted } : { status: 'done' },
          error => ({ status: 'failed', code: error?.status === 404 ? 404 : 409, error: error instanceof Error ? error.message : '消息未受理' }),
        );
      }
      case 'stop':
        if (cmd.messageId !== undefined && !cmd.messageId) return Promise.resolve<CommandResult>({ status: 'failed', code: 400, error: '消息编号不能为空' });
        return this.source.stop(id, cmd.messageId, cmd.queuedOnly, cmd.fastCancel).then<CommandResult, CommandResult>(
          stopped => ({ status: 'done', stopped }),
          error => ({ status: 'failed', code: 409, error: error instanceof Error ? error.message : '停止失败' }),
        );
      case 'resume':
        this.recovery.releaseRecovery(id);
        return Promise.resolve<CommandResult>({ status: 'done' });
      case 'retry':
        if (cmd.action === 'cancel') {
          this.retry.cancel(id);
          return Promise.resolve<CommandResult>({ status: 'done' });
        }
        if (cmd.action === 'compact') task = this.source.quota(id, cmd.target!);
        else if (cmd.action === 'now' || cmd.action === 'retry') task = this.retry.now(id);
        else return Promise.resolve<CommandResult>({ status: 'failed', code: 400, error: '请使用交接或换号命令' });
        break;
      case 'configure': return this.configuration.run(id, cmd.config, cmd.cwd);
      case 'switch-account': {
        this.cancelThreshold(id);
        const { account, model, effort, force, run } = cmd;
        const base = this.source.config.read(id);
        if (this.source.rebuild && !context?.quota && !context?.organizing) {
          if (!base) return Promise.resolve({ ok: false, code: 409, error: '来源配置不可用' });
          const rebuild = this.source.rebuild;
          task = this.source.switches.start(id, account, { force, run, rebuild: entry => {
            return rebuild(id, entry, { account, model: model ?? base.model, effort }, 'account-switch', run);
          } });
          break;
        }
        task = this.source.switches.start(id, account, { model, effort, force, run }, context?.quota,
          context?.loadSession, context?.organizing, context?.accepted);
        break;
      }
      // 历史已受理交接仅供恢复及来信寻址，新请求不得创建异号目标或让委派收尾。
      case 'handoff': {
        const retry = by.by === 'user' ? this.source.handoffs.retryAccepted(id) : undefined;
        task = retry ?? ((by.by === 'user' || (by.by === 'system' && by.reason === 'quota')) && this.source.rebuild
          ? this.source.rebuild(id, undefined, cmd.choice.target, 'manual')
          : Promise.resolve({ ok: false, code: 409, error: '跨会话交接已停用' }));
        break;
      }
      case 'compact':
        // WS 借号请求缺少目标也必须走目标校验，不能变成普通压缩。
        task = 'target' in cmd ? this.source.quota(id, cmd.target!, context?.expected)
          : this.source.manual(id, cmd.focus, context as ManualContext | undefined);
        break;
      default: return Promise.resolve<CommandResult>({ status: 'failed', code: 400, error: '不支持的会话命令' });
    }
    if (context) return task;
    return task.then<CommandResult, CommandResult>(result => {
      if (!result || result.ok) return { status: 'done' };
      if (result.error === '已取消切换') return { status: 'cancelled' };
      return { status: 'failed', code: 'code' in result ? result.code : 409, error: result.error ?? '压缩失败' };
    }, error => {
      const code = error?.status;
      return { status: 'failed', code: code === 400 || code === 404 || code === 410 || code === 500 ? code : 409,
        error: error instanceof Error ? error.message : String(error) };
    });
  }

  threshold(id: string, target: Command<'handoff'>['choice']['target']) {
    if (this.closed || !this.source.rebuild || this.occupants(id).some(item => item !== 'turn')) return;
    return this.source.rebuild(id, undefined, target, 'threshold');
  }

  override dispose() {
    this.retry.dispose();
    this.recovery.dispose();
    return super.dispose();
  }

  // 只有目录与置顶允许信箱读取失败时降级；流程决策仍走严格的 state。
  directoryState() {
    let warned = false;
    const warn = (error: unknown) => {
      if (!warned) console.warn('[sessions] 无法读取待投递状态', error);
      warned = true;
    };
    let pending: ((id: string) => PhaseFacts['holds']) | undefined;
    try { pending = this.source.mailbox()?.directoryPending(); }
    catch (error) { warn(error); }
    return (id: string) => {
      let holds: PhaseFacts['holds'];
      try { holds = pending?.(id); }
      catch (error) { warn(error); }
      return this.phase(id, holds);
    };
  }

  state(id: string) {
    if (this.closed) return 'closed';
    const box = this.source.mailbox();
    return this.phase(id, box?.hasPending(id) ? box.holdReasons(id) : undefined);
  }

  private phase(id: string, holds: PhaseFacts['holds']) {
    if (this.closed) return 'closed';
    // 未决投递没有单独的 phase，目录投影不逐行补查回执。
    const held = this.occupants(id, false);
    return sessionPhase({ ...this.source.facts(id), engine: held.includes('turn') ? 'running' : undefined,
      pending: holds !== undefined, holds, waitingEnv: holds?.includes('env'), compacting: held.includes('compact') || held.includes('quota-compact'),
      switching: held.includes('switch-account'), handingOff: held.includes('handoff'), draining: held.includes('drain') });
  }

  override forget(id: string) {
    this.recovery.forget(id);
    super.forget(id);
  }
}

export function createCoordinator(ports: Ports) { return new SessionCoordinator(ports); }
