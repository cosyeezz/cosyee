import type { ConfigPorts } from '../../session/coordinator/configure.js';
import { classifyEngineStop } from '../../session/coordinator/retryPolicy.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  applyEngineEvent, AUTO_CONTINUE_TEXT, canonicalCosyeeToolName, createEngineSessionState, MAIN_ENGINES, type CompressionProgress, type ConfigureResult,
  type ConfigureSession, type Effort, type EngineError, type EngineEvent, type EngineMessage, type EngineQueueItem,
  type EngineSessionInfo, type PermissionMode, type PromptReply, type QueueItem,
  type MainEngineId, type RunStatus, type SessionConfig, type StopInfo,
} from '@cosyee/shared';
import { DRAIN_STOP_REASONS, type RunnerInit, type TurnEndInfo } from '../../claude/runnerTypes.js';
import { toPendingPrompt } from '../../claude/promptStore.js';
import { SearchStreak } from '../../claude/searchStreak.js';
import { DELEGATE_TOOL_NAME } from '../../delegate/mcp.js';
import { searchStreakReminder } from '../../delegate/texts.js';
import { enabledDelegateCoreAgents } from '../../systemPrompt/assemble.js';
import { changeNotice, stateNote, type Announced } from '../../claude/notices.js';
import { EngineFault, fault, isNotSent, type EngineSession } from '../contract.js';
import { SessionCards } from '../consumers/cards.js';
import { PLAN_APPROVED_NOTE } from '../shared/planReply.js';
import { Compaction, type CompactionRecord } from '../../session/coordinator/compaction.js';
import { Session } from '../runtime/session.js';
import { DeliveryLane } from '../runtime/deliveryLane.js';
import { configOrder } from '../../session/mailbox.js';
import type { DeliveryChoice } from '../runtime/deliveryReceipts.js';
import { isAcpEngine, mainCaps, type MainEngine } from '../types.js';
import { createSessionEvolveMonitor, type MainEvolveMonitor } from './evolveMonitor.js';
import { CodexProjection } from './projection.js';

import { ADAPTER_DECLARATIONS } from '../adapters/declarations.js';

type Json = Record<string, unknown>;
function signal() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export interface StartInputs {
  /** 停用的工具，已去重排序 */
  deny: string[];
  /** 停用的子代理类型，已去重排序 */
  agents: string[];
  /** 拼进系统提示词的其余内容 */
  prompt: string;
}
export interface V2MainOptions {
  engine: MainEngineId;
  init: RunnerInit;
  accountId: string;
  open(): Promise<EngineSession>;
  release?(): void | Promise<void>;
  nativeId(sessionId: string): string | undefined;
  onDelivery?(messageId: string): void;
  /** 会话已回退（含重启后补完的回退） */
  onRewound?(): void;
  sendStop?(): { held: StopInfo | null; bind(runner: object): void; release(): void };
  onSendFailed?(messageId: string, error: unknown, delivery?: { held: StopInfo | null }): void;
  onContext?(usage: NonNullable<ReturnType<EngineSession['state']>['context']>): void;
  /** 引擎确认配置变更（模型/强度）后通知宿主同步持久化配置 */
  onConfigured?(info: EngineSessionInfo, result: ConfigureResult): void;
  /** 压缩进度，五种来源共用 */
  onCompression?(progress: CompressionProgress): void;
  /** 到线或模型请求时能否开始压缩（交接、换号期间不能） */
  compactPaused?(): boolean;
  compactAllowed?(origin?: CompactionRecord['origin']): boolean;
  compactRetryAllowed?(runner: V2MainEngine, record: CompactionRecord): boolean;
  recordAllowed?(): boolean;
  manualCompactError?(): string | undefined;
  /** 临时权限模式变化（仅同步界面展示，不改写会话保存配置） */
  onTemporaryMode?(permissionMode: PermissionMode): void;
  /** 只在启动时读一次的内容。运行中改了再改回来，压缩后就不必重建 */
  inputs?(): StartInputs;
  /** 可选覆盖 evolve 运行监控（缺省使用 init.evolve?.monitor） */
  monitor?: MainEvolveMonitor;
}
export interface V2MainEngine extends MainEngine {
  readonly turnId?: string;
  readonly configPending?: boolean;
  configureLive(patch: Parameters<ConfigPorts['live']>[1], current: () => boolean): ReturnType<ConfigPorts['live']>;
  promptPermissionMode?: string;
  intent: SessionCards['intent'];
  compactChoice: SessionCards['compact'];
  cancelIntent(id: string): boolean;
  resumeInterrupted(turnId: string, text: string, allowed: () => boolean, separateTail?: boolean): Promise<boolean>;
  readonly compactRetryPending: boolean;
  startCompactRecovery(record: CompactionRecord, bindingEpoch: string): void;
  /** 换号或重启前强行停下，回合留着以后续跑 */
  suspendTurn(): void;
  /** 不换号、不重启了，停下的回合不再续跑 */
  dropTurn(): void;
  /** 结清最早一组未决投递，只改队列，不开轮 */
  settleUnknown(messageId: string, choice: DeliveryChoice): Promise<boolean>;
  retryHead(text: string, next: SessionConfig, allowed: () => boolean): Promise<boolean>;
  /** 额度换号前的压缩。压完停住，内容随切换后的第一条消息带回 */
  startQuotaCompact(): Promise<void>;
  /** 交接：排队消息暂扣，未答复的旧卡片撤掉。messageId 是整理指令，发送时不排在暂扣消息后面 */
  holdForHandoff(messageId?: string): Promise<void>;
  /** 模型调用 request_compaction，在安全点压缩或返回阻塞原因 */
  /** 不能压缩时返回原因 */
  requestCompaction(focus: string): string | undefined;
  /** 引擎钩子来取压缩后要带回的内容。流程自己会带回时返回 null */
  compactContext(recordAllowed?: boolean): string | null;
  /** 正在排空时返回拒绝新工具的理由 */
  toolGate(): string | null;
  /** 每批工具执行完后要附带的提醒 */
  toolBatch(calls: { name: string; input: unknown }[]): string | null;
  whenClosed(): Promise<void>;
}

function backgroundText(tasks: { id: string; text: string }[]): string {
  if (!tasks.length) return '';
  return ['【后台任务】以下任务还在运行，结束后会另行通知，不要重复启动。',
    ...tasks.map(task => `- ${task.id}：${task.text}`)].join('\n');
}

function queueItem(item: EngineQueueItem): QueueItem {
  const text = typeof item.meta?.displayText === 'string' ? item.meta.displayText : item.content.map(part =>
    part.type === 'text' ? part.text : part.path ? `@"${part.path}"` : '[图片]').join('');
  return { id: item.messageId, text, mode: item.mode === 'steer' ? 'next' : 'later', at: item.at, held: item.heldReason };
}

export interface LocalMainEngine extends V2MainEngine {
  readonly closing: boolean;
  prepareMainDelivery(item: EngineQueueItem, next: SessionConfig | undefined, urgent: boolean,
    current: () => boolean, begin?: () => void): ReturnType<Session['prepareDelivery']>;
}

export function createV2MainEngine(options: V2MainOptions): LocalMainEngine {
  const { init, engine, accountId } = options;
  const { hooks, sessionId, cwd, promptStore } = init;
  const acp = isAcpEngine(engine);
  const supportsUltra = MAIN_ENGINES[engine].ui.ultracode;
  const { history, triggerWindowSources, host, control } = ADAPTER_DECLARATIONS[engine];
  const { compactRestart, compactByHook, rotationCompleted, configureBeforeLoad } = host;
  const evolveMonitor = createSessionEvolveMonitor({
    monitor: options.monitor ?? init.evolve?.monitor,
    sessionId,
    backend: engine,
    now: init.now,
  });
  const abort = new AbortController();
  const closed = signal();
  let consumed = -1;
  let barrier: { seq: number; done: () => void } | undefined;
  let session: EngineSession | undefined;
  let opening: Promise<EngineSession> | undefined;
  let reader: Promise<void> | undefined;
  let projection: CodexProjection | undefined;
  let cards: SessionCards | undefined;
  let state = createEngineSessionState();
  let status: RunStatus = 'idle';
  let config = { ...init.config };
  let applied: SessionConfig | undefined;
  let settingsRevision = -1;
  let desiredSeq = 0;
  let settingsOrder = 0;
  let pendingConfig: number | undefined;
  let ultraWarning: string | undefined;
  function warnUltra(message: string) {
    const key = `${config.model}:${!!config.ultracode}`;
    if (key === ultraWarning) return;
    ultraWarning = key;
    change(status, message);
  }
  let closing = false, exited = false, dirty = false;
  const gate = init.drainGate;
  /** 当前会话启动时的内容，和最近一次核对时的内容 */
  let startInputs: StartInputs | undefined, seenInputs = '';
  let started = false, cancelled = 0, pending = 0, compactedAt = 0, liveChangedAt = 0;
  let liveDisabled: string[] = [];
  /** 主代理连续自己查找、没有委派的轮次 */
  const streak = new SearchStreak();
  const turnLimit = 100_000;
  let turn: unknown[] = [], oldest = 0;
  // 溢出后环形覆盖，避免每个增量搬移十万条；只在读取时恢复时间顺序。
  function orderedTurn() {
    return oldest ? turn.slice(oldest).concat(turn.slice(0, oldest)) : turn;
  }
  let initFrame: Json | null = null;
  let chain = Promise.resolve();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let lastError: string | undefined;
  let startupError: unknown;
  /** 开过回合后才按占用判断到线，刚加载时的旧数值不算 */
  let ran = false;
  /** 流程内的回合不外报，先记着第一个，流程结束且没有后续回合时补报 */
  let swallowed: TurnEndInfo | undefined;
  /** 正带着压缩后内容投递的消息 */
  let carrier: string | undefined;
  let continuationId: string | undefined;
  let afterCompact: { attempt?: CompactionRecord; emptyTurn: boolean; run(s: Session): Promise<boolean>; cancel(): void } | undefined;
  let carriedRecord: CompactionRecord | undefined;
  let recoveryClaim: { record: CompactionRecord; epoch: number; bindingEpoch: string } | undefined;
  let releaseOwner: { record: CompactionRecord; epoch: number; session: Session; bindingEpoch: string;
    compactReleased?: boolean; resumed?: boolean } | undefined;
  function cancelResume(attempt?: CompactionRecord) {
    if (attempt && afterCompact?.attempt !== attempt) return;
    afterCompact?.cancel();
    afterCompact = undefined;
  }
  const saved = promptStore?.read(sessionId);
  // 历史批准不代表当前授权。只过滤待附送副本，不能在开轮确认时消费原记录。
  let notes = saved?.notes.filter(note => note !== PLAN_APPROVED_NOTE) ?? [];
  const replying = new Set<string>();
  const restored = (saved?.prompts ?? []).flatMap(p => {
    const prompt = toPendingPrompt(p, { stale: true });
    return prompt ? [prompt] : [];
  });
  let legacy = restored;
  // 只读不等于已处理：即使临时卡片被取消，也不能唤醒队列或自动续跑。
  const planPending = () => legacy.some(p => p.kind === 'plan') || state.requests.some(r => r.kind === 'plan');
  const compactPaused = () => planPending() || !!options.compactPaused?.();
  const list = () => {
    const activeCards = cards?.list() ?? [];
    if (!legacy.length) return activeCards;
    if (!promptStore) return [...activeCards, ...legacy];
    const keptIds = new Set(promptStore.read(sessionId).prompts.map(p => p.id));
    legacy = legacy.filter(p => keptIds.has(p.id));
    return [...activeCards, ...legacy];
  };
  const queue = () => session instanceof Session ? session.registry.mailbox.queue(sessionId) : state.queue.map(queueItem);
  const active = () => state.background.filter(t => t.state === 'running');
  /** 有后台命令时说明为什么不能压缩。Claude 等结果的命令会拖住回合，轮到压缩时已经跑完，只看常驻的 */
  const compactBlocked = () => compactRestart && active().some(t => !compactRestart.ignoreAwaited || !t.awaited)
    ? `压缩会重启 ${compactRestart.product}，请先结束正在运行的后台命令` : undefined;
  const waiting = () => ({ delegates: init.delegateJobs?.list().filter(j => j.background &&
    (j.state === 'running' || j.state === 'resuming')).length ?? 0,
    awaited: active().filter(t => t.awaited).length, queued: state.queue.filter(q => !q.heldReason).length });
  const suspended = () => !!gate?.holding || !!gate?.reason || closing;
  /** 等着在安全点停下当前回合，交接用 */
  let interrupting = false;
  let retryOwner: Session | undefined;
  /** 排空时在工具做完后停下的回合 */
  let drainStopped = false;
  /** 排空时已要求停下当前回合。中断可能还没送出就开始关闭 */
  let forced = false;
  let headId: string | undefined;
  /** 正在交接：压缩完不放行排队的消息，压缩内容改由整理指令带上 */
  let parked = false;
  const settled = () => !compaction.active && !compaction.retryPending && !state.turn && !state.queue.length && !list().length && !active().length
    && !waiting().delegates && state.compaction?.phase !== 'running' && !compactPaused();
  const canReset = () => !!session && !pending && !closing && status === 'idle' && settled();
  /** 启动内容可能变了：和启动时一致就不用重建，和上次核对一致就不推迟重建 */
  function checkInputs() {
    if (!startInputs || !options.inputs) return;
    const now = JSON.stringify(options.inputs());
    if (now === seenInputs) return;
    seenInputs = now;
    dirty = now !== JSON.stringify(startInputs);
    liveChangedAt = dirty ? Date.now() : 0;
  }
  function arm() {
    clearTimeout(idle);
    if (!canReset()) return;
    if (!gate?.reason && !gate?.holding && dirty && compactedAt > liveChangedAt) {
      hooks.onTasksEmpty?.();
      if (closing) return;
    }
    const ms = init.probe ? init.timings?.probeIdleMs ?? 60000 : init.timings?.idleMs ?? 1800000;
    idle = setTimeout(() => { if (canReset()) shutdown(); }, ms);
    idle.unref();
  }
  /** 以回合消息里工具有没有结果为准。阶段要到下一段内容开始才更新，连续调工具时一直停在执行中 */
  function toolRunning() {
    const seen = new Set<string>();
    const open = new Set<string>();
    for (const data of orderedTurn()) {
      const msg = data as { type?: string; parent_tool_use_id?: unknown; message?: { content?: unknown } } | null;
      if (msg?.parent_tool_use_id || !Array.isArray(msg?.message?.content)) continue;
      for (const part of msg.message.content) {
        if (part?.type === 'tool_use') { seen.add(part.id); open.add(part.id); }
        else if (part?.type === 'tool_result') open.delete(part.tool_use_id);
      }
    }
    for (const request of state.requests) if (request.toolUseId) open.delete(request.toolUseId);
    // 参数还在生成，工具消息没到
    return open.size > 0 || (state.phaseToolUseId ? !seen.has(state.phaseToolUseId) : state.phase === 'tool-running');
  }
  function checkBoundary(data?: unknown) {
    if (!gate?.reason || !state.turn || closing || interrupting || drainStopped || forced) return;
    const content = (data as { message?: { content?: unknown } } | null)?.message?.content;
    const toolResult = Array.isArray(content) && content.some(part => part?.type === 'tool_result');
    const decide = () => gate.boundary({ turn: !!state.turn, closing, toolResult,
      toolRunning: (gate.reason === 'handoff' || toolResult) && toolRunning(),
      prompt: gate.reason === 'handoff' ? !!cards?.list().length : !!state.requests.length,
      compacting: gate.reason === 'handoff' ? state.compaction?.phase === 'running' : compaction.active });
    let action = decide();
    if (action === 'cancel-cards') { cards?.cancel(); action = decide(); }
    if (action === 'suspend') {
      const turnId = state.turn.turnId;
      interrupting = true;
      void run('中断', async s => {
        if (state.turn?.turnId !== turnId || forced || decide() !== 'suspend') return;
        drainStopped = true;
        forced = true;
        await suspend(s);
      }, true).catch(error => report('中断', error)).finally(() => { interrupting = false; });
    } else if (action === 'interrupt') {
      const turnId = state.turn.turnId;
      interrupting = true;
      // 同批消息可能启动下一个工具，执行时复核回合与安全点。
      void run('中断', async s => {
        if (state.turn?.turnId === turnId && decide() === 'interrupt') await s.interrupt();
      }, true).catch(error => report('中断', error)).finally(() => { interrupting = false; });
    }
  }
  const suspend = (s: EngineSession) => s instanceof Session ? s.suspend() : s.interrupt();
  function suspendTurn() {
    const turnId = state.turn?.turnId;
    forced = true;
    void run('中断', async s => {
      if (!turnId || state.turn?.turnId === turnId) await suspend(s);
    }, true).catch(error => report('中断', error));
  }
  function change(next: RunStatus, error?: string) {
    if (exited || status === next && lastError === error) return;
    status = next;
    lastError = error;
    hooks.onStatus(next, error);
    arm();
  }
  function report(action: string, error: unknown) {
    const reason = error instanceof EngineFault ? `[${error.code}] ${error.message}` : '[INTERNAL] 本机执行失败';
    change(status, `${action}：${reason}`);
  }
  function stop(error: EngineError) {
    hooks.onStopped?.(classifyEngineStop(error));
  }
  /** 模型现在受到的限制。启动时就停用的工具要重建会话才能用，重建前仍算停用 */
  function limits(): Announced | undefined {
    const now = startInputs && options.inputs?.();
    return now && { deny: [...new Set([...now.deny, ...startInputs!.deny])], disabledAgents: now.agents };
  }
  /** 启动后才停用的工具和子代理。系统提示词里没有，压缩后要再说一次 */
  function limitNote() {
    const now = limits();
    if (!now) return '';
    const added = now.deny.filter(name => !startInputs!.deny.includes(name));
    return stateNote({ deny: added, disabledAgents: now.disabledAgents.filter(name => !startInputs!.agents.includes(name)) },
      new Set(added)) ?? '';
  }
  /** 压缩后要带回的内容：纪要原文、接力重点、仍在跑的后台任务、启动后的工具限制 */
  function canCarryNotes(): boolean {
    return !!init.decisionStore && !!init.decisions && options.recordAllowed?.() === true &&
      !startInputs?.deny.includes('record_decision') && !liveDisabled.some(name => canonicalCosyeeToolName(name) === 'record_decision');
  }
  function contextText(record?: CompactionRecord, body = '', allowNotes = true): string {
    const focus = [record?.focus, record?.userFocus].filter(Boolean).join('\n');
    const unread = init.delegateJobs?.unreadResultIds(sessionId).filter(id => {
      // 只认完整编号，前后多出字符的不算已经写过。
      const whole = new RegExp(`(?<!\\w)${id}(?!\\w)`);
      return !whole.test(body) && !state.queue.some(item => item.content.some(part => part.type === 'text' && whole.test(part.text)));
    });
    return [
      allowNotes && canCarryNotes() && init.decisions?.compactContext({ sessionId, phase: 'after', recordAllowed: true }),
      focus && `【接力重点】\n${focus}`,
      backgroundText([
        ...active().map(task => ({ id: task.taskId, text: task.description || task.command || task.kind || '后台任务' })),
        ...(init.delegateJobs?.list() ?? []).filter(job => job.state === 'running' || job.state === 'resuming')
          .map(job => ({ id: job.conversationId, text: job.description })),
      ]),
      unread?.length ? `【未读委派结果】用 delegate_result 读取：\n${unread.map(id => `result_id ${id}`).join('\n')}` : '',
      limitNote(),
    ].filter(Boolean).join('\n\n');
  }
  /** 把内容拼在正文前面，界面仍显示原文。没有要补的内容也要标记，这条送达后压缩才算收尾 */
  function carry(message: EngineMessage, record: CompactionRecord, text: string, shown: string): EngineMessage {
    carrier = message.messageId;
    carriedRecord = record;
    return { ...message, content: text ? [{ type: 'text', text: `${text}\n\n` }, ...message.content] : message.content,
      meta: { ...message.meta, compactInject: record.id, displayText: shown } };
  }
  const carried = (record: CompactionRecord) => !!carrier || state.queue.some(item => item.meta?.compactInject === record.id);
  async function release(s: EngineSession, released?: () => void, alreadyReleased = false): Promise<boolean> {
    if (compactPaused() || local(s).registry.mailbox.blocksOrdinary(sessionId)) return false;
    const target = local(s);
    const lane = target.registry.mailbox;
    const owner = released ? releaseOwner : undefined;
    const resume = !owner || afterCompact?.attempt === owner.record ? afterCompact : undefined;
    const any = lane.hasPending(sessionId);
    if (resume) {
      // 恢复说明不是队列项；不能在核对旧回合前让普通泵抢走原批次。
      if (!alreadyReleased && !owner?.compactReleased) lane.clearHoldSync(sessionId, 'compact');
      if (owner) owner.compactReleased = true;
      afterCompact = undefined;
      let accepted: boolean;
      try { accepted = await resume.run(target); }
      catch (error) { console.warn('压缩解扣后恢复旧回合失败', error); return false; }
      if (!accepted || compactPaused() || lane.blocksOrdinary(sessionId) || (owner && owner !== releaseOwner)) return false;
      if (owner) owner.resumed = true;
      // 旧回合续接受理后才唤醒队尾，已开轮则等轮末。
      try { lane.wakeHead(sessionId); }
      catch (error) { console.warn('解扣后唤醒队首失败', error); }
    } else if (!owner?.compactReleased) {
      lane.finishCompact(sessionId);
      if (owner) owner.compactReleased = true;
    }
    // compact 已提交时只重试剩余的 restart；不能把有排队消息当作已放行。
    if (any && !parked && lane.holdReasons(sessionId).includes('restart')) {
      const permit = lane.recoveryPermit(sessionId, () => suspended() || compactPaused() || (owner && owner !== releaseOwner) ? undefined : session);
      if (!permit?.() || lane.holdReasons(sessionId).includes('restart')) throw fault('CONFLICT', '压缩队尾仍在等待重启放行');
    }
    released?.();
    return !!resume || !!owner?.resumed || (!parked && any);
  }
  async function deliver(s: EngineSession, record: CompactionRecord): Promise<boolean | undefined> {
    if (compactPaused() || local(s).registry.mailbox.blocksOrdinary(sessionId)) return;
    const target = local(s);
    const lane = target.registry.mailbox;
    // 启动扫描可能捡到正在恢复的 /compact 本身，也可能捡到断电前的空压缩轮。
    // 本轮已压完且旧轮已消失，不再投递恢复说明；仍由原解扣路径放行队尾与 restart。
    const last = state.lastTurn;
    if (afterCompact?.attempt === record && afterCompact.emptyTurn && record.origin === 'manual' && !record.resume &&
        last?.startedBy === 'engine' && last.compacted && last.outcome === 'ok' && !last.messageIds.length &&
        !target.store.hasAnyInflight(sessionId)) cancelResume(record);
    const interrupted = afterCompact?.attempt === record || !!releaseOwner?.resumed;
    if (!interrupted && target.store.hasAnyInflight(sessionId)) return;
    if (record.work?.delivery?.state === 'unknown' && !target.store.seen(sessionId, record.work.delivery.messageId)) return;
    const empty = !contextText(record);
    const valid = guard(() => !compactPaused() && compaction.injecting === record && target.registry.isCurrent(target));
    const persist = (work: NonNullable<CompactionRecord['work']>) => {
      if (compareWrite(record, { ...record, work }) !== true) throw fault('CANCELLED', '压缩待办已替换');
      record.work = work;
    };
    if (!record.work && !interrupted && record.resume && !parked && !lane.hasPending(sessionId)) {
      persist({ released: false, delivery: { kind: 'auto', state: 'unaccepted', messageId: randomUUID() } });
    }
    const delivery = record.work?.delivery;
    let committed = !!record.work?.released;
    try {
      if ((!committed || interrupted) && await release(s, () => {
        committed = true;
        if (record.work && !interrupted) persist({ ...record.work, released: true });
      }, committed)) {
        if (delivery && !interrupted && delivery.state !== 'accepted' && !target.store.seen(sessionId, delivery.messageId)) return;
        if (empty) compaction.delivered(record.id, record);
        return true;
      }
    } catch (error) {
      if (!committed) throw error;
      console.warn('压缩解扣后续接失败', error);
      return record.work || interrupted ? undefined : false;
    }
    if (interrupted) return undefined;
    if (!delivery || delivery.kind !== 'auto') {
      if (empty && !delivery) compaction.delivered(record.id, record);
      return delivery ? undefined : false;
    }
    try {
      return await continueCompact(target, record, delivery, empty, valid);
    } catch (error) {
      // 到这里解扣已提交，后续读库、对账和通知失败均不能再进入解扣退避。
      console.warn('压缩续接待对账', error);
      return;
    }
  }
  async function continueCompact(target: Session, record: CompactionRecord,
    delivery: NonNullable<NonNullable<CompactionRecord['work']>['delivery']>, empty: boolean, valid: () => boolean) {
    const lane = target.registry.mailbox;
    const accepted = () => target.store.seen(sessionId, delivery.messageId);
    if (delivery.state === 'accepted' || accepted()) {
      if (empty) compaction.delivered(record.id, record);
      return true;
    }
    if (!valid() || parked || delivery.state !== 'unaccepted' || target.store.receipts.stateOf(sessionId, delivery.messageId)) return;
    const next: EngineMessage = { messageId: delivery.messageId, mode: 'queue', meta: { origin: 'continue' },
      content: [{ type: 'text', text: AUTO_CONTINUE_TEXT }] };
    continuationId = next.messageId;
    let sent = false;
    try {
      const result = await target.send(next, () => valid() && !parked && !lane.hasPending(sessionId));
      sent = (!!result && result.state !== 'duplicate') || accepted();
      if (sent && empty) compaction.delivered(record.id, record);
      return sent || (!empty ? false : undefined);
    } catch (error) {
      report('压缩后续接', error);
      if (accepted()) {
        if (empty) compaction.delivered(record.id, record);
        return true;
      }
      return empty ? undefined : false;
    } finally {
      continuationId = undefined;
      // 没发出去就让下一条消息带回；投递不明的仍在队列里，不会重复带。
      if (!sent && carrier === next.messageId) carrier = undefined;
    }
  }
  function endTurn(info: TurnEndInfo) {
    if (info.ok) hooks.onTurnOk?.();
    hooks.onTurnEnd(drainStopped ? { ...info, drainStopped } : info);
    drainStopped = false;
  }
  function ownsDelivery(record: CompactionRecord): boolean {
    const owner = releaseOwner;
    return !!owner && owner.record === record && owner.session === session && owner.session.registry.isCurrent(owner.session) &&
      owner.bindingEpoch === owner.session.store.bindingEpoch(sessionId) &&
      (!recoveryClaim || (recoveryClaim.bindingEpoch === owner.bindingEpoch && isDeepStrictEqual(recoveryClaim.record, record)));
  }
  const pins = new WeakMap<CompactionRecord, { target: Session; epoch: string; consumed?: boolean }>();
  function admitDelivery(record: CompactionRecord): boolean {
    const pin = pins.get(record);
    return !compactPaused() && !!pin && !pin.target.registry.mailbox.blocksOrdinary(sessionId) && pin.target.store.transaction(() => ownsDelivery(record) && pin.target === session &&
      compaction.matchesPersisted(pin.target.compactionRecord, record));
  }
  function compareWrite(record: CompactionRecord, next: CompactionRecord | null): boolean | 'consumed' {
    const pin = pins.get(record);
    if (!pin) {
      if (session instanceof Session || !compaction.matchesPersisted(temporary, record)) return false;
      temporary = next ?? undefined;
      compaction.persistedAs(record, next);
      return true;
    }
    const { target, epoch } = pin;
    const result = target.store.transaction(() => {
      if (target !== session || !target.registry.isCurrent(target) || target.store.bindingEpoch(sessionId) !== epoch ||
          (releaseOwner?.record === record && !ownsDelivery(record)) ||
          (recoveryClaim && !isDeepStrictEqual(recoveryClaim.record, record))) return false;
      const saved = target.compactionRecord;
      if (saved === undefined && pin.consumed) return 'consumed';
      if (!compaction.matchesPersisted(saved, record)) return false;
      target.saveCompaction(next);
      return true;
    });
    // 开轮清库可能还在外层事务中；回滚后仍须按原件核对，不能提前遗忘基线。
    if (result === true && next) compaction.persistedAs(record, next);
    return result;
  }
  // 开轮事务已持有写锁。仅本次载体可以消费对应的完整记录。
  function consumeCompact(id: string, messageId: string) {
    const record = compaction.injecting;
    if (!record || record.id !== id || record !== carriedRecord || carrier !== messageId) return;
    const pin = pins.get(record);
    if (pin && compareWrite(record, null) === true) pin.consumed = true;
  }
  let temporary: CompactionRecord | undefined;
  const compaction = new Compaction({
    now: Date.now,
    read: () => (session instanceof Session ? session.compactionRecord as CompactionRecord | undefined : temporary),
    binding: () => ({ engine, accountId, nativeId: session instanceof Session ? session.record.native?.id : options.nativeId(sessionId) }),
    snapshot() {
      const current = session instanceof Session ? session.record : undefined;
      return {
        engine, accountId, model: state.settings.model ?? current?.model ?? config.model,
        effort: state.settings.effort ?? current?.effort ?? config.effort,
        nativeId: current?.native?.id ?? options.nativeId(sessionId),
        queueMessageIds: queue().map(item => item.id), backgroundTaskIds: active().map(task => task.taskId),
        delegateConversationIds: (init.delegateJobs?.list() ?? [])
          .filter(job => job.state === 'running' || job.state === 'resuming').map(job => job.conversationId),
        unreadResultIds: init.delegateJobs?.unreadResultIds(sessionId) ?? [],
        notesPath: canCarryNotes() ? init.decisionStore?.notes.filePath(sessionId) : undefined,
      };
    },
    write(record) {
      if (session instanceof Session) session.saveCompaction(record);
      else temporary = record ?? undefined;
    },
    running: () => !!state.turn || (session instanceof Session && session.busy),
    steerable: () => !!state.turn && session instanceof Session && session.steerable,
    suspended: () => suspended() || compactPaused(),
    allowed: origin => !compactPaused() && !suspended() && !compactBlocked() && options.compactAllowed?.(origin) !== false,
    rotation: rotationCompleted ? {
      current: () => session instanceof Session ? session.record.native?.id : undefined,
      completed: previous => rotationCompleted(previous, session instanceof Session ? session.record.native : undefined),
    } : undefined,
    holdQueued: () => { if (session instanceof Session) session.registry.mailbox.applyHoldSync(sessionId, 'compact'); },
    unhold: () => {
      if (!compactPaused() && session instanceof Session && !session.registry.mailbox.blocksOrdinary(sessionId)) session.registry.mailbox.finishCompact(sessionId);
    },
    async compact(focus) {
      const s = await run('压缩', async s => s, true);
      // Pi 的命令压完才返回，不能占住命令链，否则期间的消息和中断都要干等。
      // DeepSeek Harness 压缩时不接受重点，重点随压缩后的第一条消息带回。
      if (compactPaused()) return;
      await s.invoke('compact', 'start', host.compactWithoutFocus ? {} : { focus });
    },
    interrupt: () => run('中断', async s => { await s.interrupt(); }, true),
    completed: since => run('核对压缩结果', async s => s instanceof Session && s.compactedAfter(since), true),
    deliveryEpoch: () => cancelled,
    ownsDelivery,
    admitDelivery,
    sameOwner(prior, next) {
      const a = pins.get(prior), b = pins.get(next);
      return !!a && !!b && a.target === b.target && a.epoch === b.epoch;
    },
    compareWrite,
    pinRecord(record, prior) {
      const pin = prior && pins.get(prior);
      if (pin) {
        pins.set(record, pin);
        if (carriedRecord === prior) carriedRecord = record;
      } else if (session instanceof Session) {
        pins.set(record, { target: session, epoch: recoveryClaim?.bindingEpoch ?? session.store.bindingEpoch(sessionId) });
      }
    },
    retryPaused: cancelResume,
    retryAllowed: (record, epoch): boolean => !compactPaused() && epoch === cancelled && releaseOwner?.epoch === epoch && !suspended() && !compactBlocked() &&
      (options.compactRetryAllowed?.(main, record) ?? options.compactAllowed?.() ?? true),
    deliver: (record, retry) => {
      const valid = guard((): boolean => !compactPaused() && compaction.injecting === record);
      // 入链即固定原绑定；停止可能先于命令执行，不能按停止时的现绑定签发许可。
      if (!retry && session instanceof Session) {
        if (afterCompact && !afterCompact.attempt) afterCompact.attempt = record;
        const pin = pins.get(record);
        if (!pin || pin.target !== session) return Promise.resolve(undefined);
        releaseOwner = { record, epoch: cancelled, session, bindingEpoch: pin.epoch };
      }
      return run('压缩后续接', s => {
        if (!valid()) throw fault('CANCELLED', '压缩带回已失效');
        const target = local(s);
        if (!retry) {
          const claim = recoveryClaim;
          if (!admitDelivery(record)) return Promise.resolve(undefined);
          if (claim) {
            // open 后命令链还要等待配置等操作。首次执行不能重新签发绑定代次或借用替换后的记录。
            const binding = record.completedBinding;
            if (claim.epoch !== cancelled ||
                target.busy || state.turn || compactBlocked() || !binding?.nativeId || binding.engine !== engine ||
                binding.accountId !== accountId || binding.nativeId !== target.record.native?.id ||
                target.store.hasAnyInflight(sessionId) || target.registry.mailbox.hasPending(sessionId) ||
                target.store.receipts.hasPending(sessionId) ||
                !(options.compactRetryAllowed?.(main, record) ?? options.compactAllowed?.() ?? true)) return Promise.resolve(undefined);
            recoveryClaim = undefined;
          }
        } else {
          const binding = record.completedBinding;
          if (!admitDelivery(record) || releaseOwner?.epoch !== cancelled ||
              !binding || binding.accountId !== accountId || binding.engine !== engine || binding.nativeId !== target.record.native?.id) {
            return Promise.resolve(undefined);
          }
          if (target.busy || state.turn || compactBlocked() ||
              !(options.compactRetryAllowed?.(main, record) ?? options.compactAllowed?.() ?? true)) throw fault('CANCELLED', '压缩重试已失效');
        }
        return deliver(s, record);
      });
    },
    steerContext: record => run('压缩后带回纪要', async s => {
      if (compactPaused() || local(s).registry.mailbox.blocksOrdinary(sessionId)) return;
      const text = contextText(record);
      if (!text) { compaction.delivered(record.id, record); return; }
      if (!local(s).steerable || carried(record)) return;
      const messageId = randomUUID();
      try {
        const result = await local(s).sendSteer({ ...carry({ messageId, content: [] }, record, text, ''), source: 'system' }, 'compact');
        if (result.state === 'duplicate' && carrier === messageId) carrier = undefined;
      } catch (error) {
        // 没插进去就等下一条消息带回；投递不明的仍留在队列里，不会重复带。
        if (carrier === messageId) carrier = undefined;
        if (!isNotSent(error)) throw error;
      }
    }, true),
    release: () => run('释放暂扣', release),
    publish(progress) {
      if (progress.phase === 'done' || progress.phase === 'failed') {
        releaseOwner = undefined;
        recoveryClaim = undefined;
        init.decisions?.resetCycle(sessionId);
      }
      options.onCompression?.(progress);
    },
    settled(ok) {
      const info = swallowed;
      swallowed = undefined;
      if (compactPaused()) return;
      if (info) endTurn({ ...info, compactedInTurn: ok });
      // 空闲压缩由 onCompression 唤醒业务等待者，不冒充主回合结束。
      arm();
    },
  });
  function frame(data: unknown) {
    const msg = data as Json | null;
    if (msg?.type === 'system' && msg.subtype === 'init') initFrame = msg;
    if (msg?.type === 'system' && msg.subtype === 'compact_boundary') {
      compactedAt = Date.now();
    }
    if (msg?.type === 'assistant' && !msg.parent_tool_use_id) {
      const usage = (msg.message as Json)?.usage;
      if (usage && typeof usage === 'object') init.advisor?.observeAssistant(usage as Json);
    }
    if (msg?.type === 'cosyee_user' && typeof msg.id === 'string') {
      options.onDelivery?.(msg.id);
      const meta = msg.meta as Json | undefined;
      if (typeof meta?.compactInject === 'string') {
        if (carrier === msg.id && carriedRecord && carriedRecord.id === meta.compactInject) {
          carrier = undefined;
          compaction.delivered(meta.compactInject, carriedRecord);
          carriedRecord = undefined;
        }
      }
      if (typeof meta?.legacyReply === 'string' && legacy.some(p => p.id === meta.legacyReply)) {
        legacy = legacy.filter(p => p.kind === 'plan' || p.id !== meta.legacyReply);
        syncCards();
      }
      if (msg.source === 'system') return;
      if (typeof meta?.displayText === 'string') data = { ...msg, text: meta.displayText };
    }
    if (turn.length < turnLimit) turn.push(data);
    else {
      turn[oldest] = data;
      oldest = (oldest + 1) % turnLimit;
    }
    hooks.onEvent(data);
  }
  function syncCards() {
    const requests = state.requests;
    legacy = legacy.filter(p => !requests.some(r => r.requestId === p.id));
    cards?.sync(requests);
    if (!promptStore || closing) return;
    const saved = promptStore.read(sessionId);
    promptStore.write(sessionId, { ...saved, prompts: [
      ...saved.prompts.filter(p => legacy.some(l => l.id === p.id)),
      ...requests.map(r => ({ id: r.requestId, kind: r.kind, toolUseId: r.toolUseId, createdAt: r.at,
        input: r.kind === 'question' ? { questions: r.questions } : { plan: r.plan, planFilePath: r.planFilePath } })),
    ] });
  }
  function receive(event: EngineEvent) {
    if (exited || event.sessionId !== sessionId) return;
    const prior = state;
    if (event.kind === 'turn.end' && prior.turn?.turnId !== event.turnId) return;
    if (event.kind === 'message' && event.turnId && event.turnId !== prior.turn?.turnId) return;
    state = applyEngineEvent(state, event);
    switch (event.kind) {
      case 'snapshot':
        oldest = 0;
        turn = event.data.turnMessages.slice(-turnLimit).filter(data => {
          const msg = data as Json | null;
          return msg?.type !== 'cosyee_user' || msg.source !== 'system';
        });
        syncCards();
        if (event.data.truncated) report('回放', fault('CONFLICT', '回合过长，请刷新历史'));
        break;
      case 'message': evolveMonitor.onEvent(event); frame(event.data); if ((event.data as Json | null)?.type !== 'stream_event') checkBoundary(event.data); return;
      case 'usage':
        return;
      case 'turn.start':
        turn = [];
        oldest = 0;
        ran = true;
        swallowed = compaction.active ? swallowed : undefined;
        if (legacy.length) { legacy = legacy.filter(p => p.kind === 'plan'); syncCards(); }
        break;
      case 'turn.end': {
        evolveMonitor.onEvent(event);
        const events = orderedTurn();
        turn = [];
        oldest = 0;
        const { outcome, compacted } = event.data;
        const ok = outcome === 'ok', interrupted = outcome === 'interrupted';
        const info: TurnEndInfo = { turnId: event.turnId, ok, interrupted, turnEvents: events, text: event.data.text,
          ...(outcome === 'error' && event.data.error && { failureReason: event.data.error.message }),
          compactedInTurn: !!compacted, compactRequestedInTurn: false };
        if (compaction.turnEnd({ ok, interrupted, compacted: !!compacted, code: event.data.error?.code })) {
          swallowed ??= info;
          break;
        }
        if (outcome === 'error') stop(event.data.error ?? fault('INTERNAL', '引擎回合异常结束').error);
        endTurn(info);
        break;
      }
      case 'request': case 'request.closed': syncCards(); break;
      case 'queue':
        // 用户说了新话就重新计数，不等它投递：排队期间再提醒会和新要求冲突。
        if (state.queue.some(q => !prior.queue.some(p => p.messageId === q.messageId))) streak.reset();
        // 预留后也会离开可见队列；未收到消费事件前仍由这一条带回纪要。
        if (carrier && prior.queue.some(q => q.messageId === carrier) && !state.queue.some(q => q.messageId === carrier) &&
            session instanceof Session) {
          const receipt = session.registry.store.receipts.stateOf(sessionId, carrier);
          if (receipt?.state !== 'reserved' && receipt?.state !== 'confirmed') carrier = undefined;
        }
        break;
      case 'settings': case 'phase': case 'status': break;
      case 'background': case 'context': case 'compaction': break;
      case 'notice':
        // 没开超强模式时回读失败与用户无关，与 main 一样不提示。
        if (event.data.code === 'ULTRACODE') { if (config.ultracode) warnUltra(event.data.message); }
        else change(status, event.data.message);
        return;
      case 'closed':
        evolveMonitor.onEvent(event);
        if (event.data.error && !prior.error && (prior.status !== 'idle' || status !== 'idle' || !!prior.turn || compaction.active)) stop(event.data.error);
        // configure 可能内部关闭并重开驱动。用命令尾部的最新状态区分换代和终止。
        if (!closing) void chain.then(() => {
          // 停止回合只能靠退出进程时，运行时会自己重启，把排队消息发出去。
          if (!closing && state.status === 'exited' && !(session instanceof Session && session.resuming)) shutdown();
        });
        return;
      default: return;
    }
    if (state.settings !== prior.settings) {
      const { model, effort, permissionMode, ultracode, ultracodeAvailable } = state.settings;
      if (event.kind === 'settings') {
        const rev = event.data.revision;
        // 只有带 revision 的正式配置变更事件才能更新 config/applied；refreshSettings 无 revision，不得覆盖别名或用户所选强度。
        if (rev !== undefined && rev >= settingsRevision) {
          settingsRevision = rev;
          const nextModel = event.data.model ?? config.model;
          const nextEffort = event.data.effort !== undefined ? ((event.data.effort ?? 'default') as Effort) : config.effort;
          if (applied) applied = { ...applied, model: nextModel, effort: nextEffort };
          // 配置提交期间，旧回执不得覆盖新配置。
          if (pendingConfig === undefined) config = { ...config, model: nextModel, effort: nextEffort };
        }
      }
      hooks.onSettings({ model, effort: effort ?? undefined,
        ...(ultracode !== undefined && { ultracode }), ...(ultracodeAvailable !== undefined && { ultracodeAvailable }) });
      if (supportsUltra && config.ultracode && (event.kind === 'snapshot' || event.kind === 'settings' &&
          (event.data.ultracode !== undefined || event.data.ultracodeAvailable !== undefined))) {
        if (ultracodeAvailable === false) warnUltra('当前模型不支持超强模式');
        else if (ultracode === false) warnUltra('超强模式未生效');
      }
      const temporary = session instanceof Session && (
        event.kind === 'settings' ? session.isTemporaryModeEvent(event.seq) : session.autoPermission
      );
      if (permissionMode) {
        if (temporary) {
          if (permissionMode !== prior.settings.permissionMode) (options.onTemporaryMode ?? hooks.onTemporaryMode)?.(permissionMode);
        } else if (permissionMode !== (applied?.permissionMode ?? config.permissionMode)) {
          config = { ...config, permissionMode };
          if (applied) applied.permissionMode = permissionMode;
          hooks.onMode?.(permissionMode);
        } else if (prior.settings.permissionMode !== undefined && permissionMode !== prior.settings.permissionMode) {
          (options.onTemporaryMode ?? hooks.onTemporaryMode)?.(permissionMode);
        }
      }
    }
    if (state.phase !== prior.phase || state.phaseToolUseId !== prior.phaseToolUseId) {
      if (main.phase) hooks.onPhase?.(main.phase, state.phaseToolUseId);
    }
    if (state.background !== prior.background) {
      const tasks = active();
      hooks.onBackgroundTasks?.(tasks.filter(t => t.awaited).length);
      hooks.onPersistentTasks?.(tasks.filter(t => !t.awaited).length);
      if (!tasks.length && prior.background.length) hooks.onTasksEmpty?.();
    }
    if (state.context && state.context !== prior.context) {
      const { usedTokens, windowSource, windowTokens } = state.context;
      if (usedTokens === null || !windowSource || triggerWindowSources.includes(windowSource)) {
        options.onContext?.(state.context);
        if (ran && usedTokens !== null && windowTokens) {
          compaction.usage(usedTokens, windowTokens, state.context.compactAt);
        }
      }
    }
    if (state.compaction && state.compaction !== prior.compaction) {
      if (state.compaction.phase === 'done') compactedAt = event.ts;
      // Claude 自己压缩时由钩子当场带回内容。
      compaction.compaction(state.compaction, event.ts, compactByHook);
    }
    if (state.status !== 'exited' && (event.kind === 'status' || state.status !== prior.status || event.kind === 'snapshot')
      && !(event.kind === 'snapshot' && started && state.status === 'idle')) {
      change(state.status, state.error?.message);
    }
    if (event.kind === 'background' || event.kind === 'turn.end' || event.kind === 'queue') hooks.onWaiting?.(main.waitingDetail());
    checkBoundary();
    arm();
  }
  async function read(s: EngineSession, ready: ReturnType<typeof signal>) {
    let first = true;
    try {
      for await (const event of s.events(undefined, { signal: abort.signal })) {
        if (abort.signal.aborted) break;
        if (projection && (event.kind === 'turn.end' || event.kind === 'snapshot')) await projection.sync();
        receive(event);
        consumed = event.seq;
        if (barrier && consumed >= barrier.seq) barrier.done();
        if (first) { first = false; ready.resolve(); }
      }
      if (first || !closing) throw fault('SESSION_CLOSED', '会话事件流结束');
    } catch (error) {
      if (first) ready.reject(error);
      else { report('会话事件', error); shutdown(); }
    }
  }
  /** 回退后清掉还指着旧回合的东西 */
  function afterRewind() {
    compaction.reset();
    cards?.cancel();
    legacy = [];
    carrier = swallowed = undefined;
    syncCards();
    options.onRewound?.();
  }
  /** 上次回退没等到结果，先按引擎的历史对齐再做别的 */
  async function settleRewind(s: EngineSession) {
    if (!(s instanceof Session) || !s.unsettledRewind) return;
    const done = await s.settleRewind();
    if (done) {
      await projection?.sync();
      afterRewind();
      // 作废旧编号使启动时的整批许可失效，按剩余原件重新核对后放行。
      const lane = s.registry.mailbox;
      if (lane.holdReasons(sessionId).includes('restart')) {
        lane.recoveryPermit(sessionId, () => closing ? undefined : session)?.();
      } else lane.wakeHead(sessionId);
    }
  }
  function requireSettled() {
    if (!settled()) throw fault('CONFLICT', '会话还有排队消息、待答复卡片、后台任务或压缩，请处理后再试');
  }
  function failStartup(error: unknown): never {
    startupError = error;
    report('启动', error);
    shutdown();
    throw error;
  }
  function open() {
    if (!opening) {
      opening = Promise.resolve().then(() => {
        startInputs = options.inputs?.();
        seenInputs = JSON.stringify(startInputs);
        return options.open();
      }).then(async s => {
        if (s.sessionId !== sessionId) throw fault('CONFLICT', '会话编号不匹配');
        const info = await s.info();
        if (info.account.accountId !== accountId || info.account.type !== engine || info.cwd !== cwd) {
          throw fault('CONFLICT', '会话账号、引擎或工作区不匹配');
        }
        session = s;
        if (closing) return s;
        if (s instanceof Session) {
          s.renderInput = renderInput;
          s.consumeCompact = consumeCompact;
        }
        // HTTP 仍读 TranscriptStore，只投影由运行时持久化的历史。
        if (history === 'runtime') {
          projection = new CodexProjection(s, cwd, s instanceof Session ? {
            pending: () => s.store.intents('rewind', sessionId)[0]?.step === 'done',
            done: () => s.store.finishIntent(sessionId, 'rewind'),
          } : undefined);
        }
        cards = new SessionCards(s, () => { hooks.onPrompts?.(list()); arm(); }, {
          countdown: init.promptCountdown,
        });
        const ready = signal();
        reader = read(s, ready);
        await ready.promise;
        await settleRewind(s);
        if (s instanceof Session) {
          if (recoveryClaim) {
            const saved = s.compactionRecord as CompactionRecord | undefined;
            const binding = saved?.completedBinding;
            if (closing || suspended() || compactPaused() || recoveryClaim.epoch !== cancelled || recoveryClaim.bindingEpoch !== s.store.bindingEpoch(sessionId) ||
                !saved || !isDeepStrictEqual(saved, recoveryClaim.record) || saved.stage !== 'inject' ||
                !binding?.nativeId || binding.nativeId !== s.record.native?.id || binding.engine !== engine || binding.accountId !== accountId ||
                saved.origin === 'native' || saved.origin === 'quota' || saved.work?.delivery?.kind === 'interrupted' ||
                saved.terminalClaimed || !s.registry.isCurrent(s) || s.busy || s.store.hasAnyInflight(sessionId) ||
                s.registry.mailbox.hasPending(sessionId) || s.store.receipts.hasPending(sessionId) ||
                options.compactRetryAllowed?.(main, saved) === false) {
              throw fault('CANCELLED', '压缩恢复许可已失效');
            }
          }
          compaction.recover();
          if (compaction.active) s.registry.mailbox.applyHoldSync(sessionId, 'compact');
        }
        return s;
      }).catch(failStartup);
      change('starting');
    }
    return opening;
  }
  /** quiet：失败由调用方处理，不在会话状态里报错；begin：轮到执行时先调用，早于可能失败的启动 */
  function run<T>(action: string, fn: (s: EngineSession) => Promise<T>, quiet = false, begin?: () => void): Promise<T> {
    pending++;
    const task = chain.then(async () => {
      if (closing) throw startupError ?? fault('SESSION_CLOSED', '会话正在关闭');
      begin?.();
      const s = await open();
      if (closing) throw fault('SESSION_CLOSED', '会话正在关闭');
      await settleRewind(s);
      return fn(s);
    });
    chain = task.then(() => {}, error => { if (!closing && !quiet) report(action, error); }).finally(() => { pending--; arm(); });
    return task;
  }
  /** 排空期间换号显式允许加载会话时的当前会话，用于超时或关闭时立即取消启动 */
  let loading: Session | undefined;
  /** 换号加载还在查模型时，关闭服务用它立即放弃等待 */
  let cancelQuery: (() => void) | undefined;
  function shutdown() {
    if (closing || exited) return;
    closing = true;
    pendingConfig = undefined;
    evolveMonitor.cancelOpen();
    cancelled++;
    clearTimeout(idle);
    cancelResume();
    releaseOwner = undefined;
    compaction.dispose();
    cards?.cancel();
    if (loading) void loading.close({ drain: false }).catch(() => {});
    cancelQuery?.();
    void chain.then(async () => {
      // 已要求停下，或卡片还没人答复：等不到回合自然结束
      try { await session?.close({ drain: !!gate?.reason && !forced && !state.requests.length }); }
      finally {
        if (session instanceof Session && session.renderInput === renderInput) {
          session.renderInput = undefined;
          session.consumeCompact = undefined;
        }
      }
      // 等待读者处理完 close 之前已发布的终帧，再解除订阅。
      if (session && reader && consumed >= 0) {
        const { lastSeq } = await session.info();
        if (lastSeq > consumed) await Promise.race([reader, new Promise<void>(done => { barrier = { seq: lastSeq, done }; })]);
      }
      abort.abort();
      await reader;
      cards?.cancel();
      await options.release?.();
      exited = true;
      status = 'exited';
      unsubscribe?.();
      try { hooks.onStatus(status, lastError); } finally { hooks.onExit(); }
      closed.resolve();
    }).catch(error => { report('关闭', error); closed.reject(error); });
  }
  async function configure(s: EngineSession, patch: ConfigureSession) {
    const result = await s.configure(patch);
    if (options.onConfigured && (result.fields.model || result.fields.effort)) {
      options.onConfigured(await s.info(), result);
    }
    for (const [key, field] of Object.entries(result.fields)) {
      if (!field.error) continue;
      if (key === 'ultracode') warnUltra('超强模式设置未确认，请以实际状态为准');
      else throw new EngineFault(field.error);
    }
    return result;
  }
  async function apply(s: EngineSession, next: SessionConfig, seq = desiredSeq) {
    if (next.permissionMode !== undefined && next.permissionMode !== 'plan' && next.permissionMode !== 'auto') {
      throw fault('INVALID_ARGUMENT', '权限模式无效');
    }
    const info = await s.info();
    const patch: ConfigureSession = {};
    // 首轮已由启动参数设置。记录请求值而不是回读值，避免失败后每轮重试。
    const previous = applied ?? init.config;
    if (supportsUltra && next.ultracode !== undefined && next.ultracode !== !!previous.ultracode) {
      patch.ultracode = next.ultracode;
    }
    if (patch.ultracode !== undefined || next.model !== previous.model) ultraWarning = undefined;
    if (next.model && next.model !== info.model) patch.model = next.model;
    if (next.effort && next.effort !== (info.effort ?? 'default')) patch.effort = next.effort === 'default' ? null : next.effort;
    let configured = Object.keys(patch).length ? await configure(s, patch) : undefined;
    // 若并发外部 PATCH 抢先改了模型/强度，以引擎最新状态复核并补齐，避免停在旧值。
    const after = configured ? await s.info() : info;
    const retry: ConfigureSession = {};
    if (!patch.model && next.model && next.model !== after.model) retry.model = next.model;
    if (patch.effort === undefined && next.effort && next.effort !== (after.effort ?? 'default')) {
      retry.effort = next.effort === 'default' ? null : next.effort;
    }
    if (Object.keys(retry).length) configured = await configure(s, retry);
    const plan = next.permissionMode === 'plan';
    const currentPlan = (applied?.permissionMode ?? state.settings.permissionMode) === 'plan';
    if (plan !== currentPlan) await s.invoke('plan', 'set', { on: plan });
    const latest = configured ? await s.info() : info;
    const actualModel = configured?.fields.model && !configured.fields.model.error
      ? (configured.fields.model.actual ?? latest.model) : latest.model;
    const actualEffort = configured?.fields.effort && !configured.fields.effort.error
      ? ((configured.fields.effort.actual ?? 'default') as Effort) : ((latest.effort ?? 'default') as Effort);
    applied = { ...next, model: actualModel, effort: actualEffort };
    if (configured && desiredSeq === seq) config = { ...config, model: actualModel, effort: actualEffort };
  }
  function local(s: EngineSession) {
    if (!(s instanceof Session)) throw fault('UNSUPPORTED', '恢复和暂扣需要本机运行时');
    return s;
  }
  function guard(allowed: () => boolean) {
    const token = cancelled;
    return () => !closing && !planPending() && !gate?.holding && !gate?.reason && token === cancelled && allowed();
  }
  /**
   * 查模型的进程不归会话管，放进会话命令里就会挡住关闭和回滚。先在外面查好，apply 随后直接用驱动的缓存。
   * 放弃等待后，查询进程由驱动自己的时限或宿主关闭回收。
   */
  async function queryModels(s: Session, expired: Promise<never>) {
    const info = await s.info();
    // 与 apply 用同一份基准，apply 要查时这里一定先查过。
    const { model, effort } = applied ?? info;
    const same = (!config.model || config.model === model)
      && (!config.effort || config.effort === 'default' || config.effort === effort);
    if (same || s.live) return;
    const cancelled = new Promise<never>((_, reject) => {
      cancelQuery = () => reject(fault('CANCELLED', '会话已关闭'));
    });
    if (closing) cancelQuery?.();
    try { await Promise.race([s.engine.models({ account: info.account }), expired, cancelled]); }
    finally { cancelQuery = undefined; }
  }
  async function probe(s: EngineSession, allowDuringDrain = false) {
    if (!closing && (allowDuringDrain || (!gate?.holding && !gate?.reason)) && s instanceof Session) {
      if (allowDuringDrain) {
        const timeoutMs = init.timings?.requestTimeoutMs ?? 180_000;
        loading = s;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const expired = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            void s.close({ drain: false }).catch(() => {});
            reject(fault('TIMEOUT', '加载会话超时'));
          }, timeoutMs);
        });
        expired.catch(() => {});
        try {
          if (configureBeforeLoad) {
            await queryModels(s, expired);
            await Promise.race([apply(s, config), expired]);
            if (closing) throw fault('CANCELLED', '会话已关闭');
          }
          const starting = s.start();
          starting.catch(() => {});
          await Promise.race([starting, expired]);
        } catch (error) {
          if (closing && !timedOut) throw fault('CANCELLED', '会话已关闭');
          throw error;
        } finally {
          clearTimeout(timer);
          if (loading === s) loading = undefined;
        }
        if (configureBeforeLoad) {
          const { model, effort } = s.state().settings;
          if (model) config = { ...config, model, ...(effort ? { effort } : {}) };
        }
      } else {
        await s.start();
      }
    }
    if (!closing && status === 'starting') change(s.state().status === 'exited' ? 'idle' : s.state().status);
  }
  function expand(text: string) {
    try { return init.expandText?.(text) ?? text; }
    catch (error) { report('展开消息', error); return text; }
  }
  function renderInput(item: EngineQueueItem) {
    const part = item.content[0];
    if (part?.type !== 'text' || item.content.length !== 1 || item.meta?.displayText !== undefined
        || item.meta?.compactInject || item.meta?.legacyReply || item.messageId === headId) return;
    const { text } = part;
    // 自动续接按系统头预留，但向用户展示和写入历史的仍是可见的继续消息。
    if (item.messageId === continuationId) {
      item = { ...item, source: undefined };
    }
    const system = item.source === 'system';
    const prefix = system ? [] : notes;
    const now = system || text.startsWith('/') ? undefined : limits();
    const told = now && init.announced?.get();
    const changed = now && told ? changeNotice(told, now, { wireTools: null }) : null;
    const expanded = system ? text : [...(changed ? [changed] : []), ...prefix, expand(text)].join('\n');
    const content: EngineMessage['content'] = [{ type: 'text', text: expanded }];
    if (!system) host.appendImages?.(text, content);
    let body = { ...item, content, meta: { ...item.meta, ...(expanded !== text || content.length > 1 ? { displayText: text } : {}) } };
    const record = compaction.injecting;
    // 上次没投成又轮到同一条时仍由它带回。
    if (record && !text.startsWith('/') && (carrier === item.messageId || !carried(record))) {
      body = { ...body, ...carry(body, record, contextText(record, expanded), text) };
    }
    return { body, committed() {
      streak.reset();
      if (now) init.announced?.set(now);
      if (!prefix.length) return;
      notes = notes.filter(n => !prefix.includes(n));
      for (const n of prefix) promptStore?.removeNote(sessionId, n);
    } };
  }
  function submit(...[text, next, id = randomUUID(), mode = 'next', origin, source, auto]: Parameters<MainEngine['send']>): Promise<void> {
    config = { ...next };
    const seq = ++desiredSeq;
    const token = cancelled;
    const delivery = options.sendStop?.();
    return run('发送', async s => {
      if (cancelled !== token) throw fault('CANCELLED', '发送已中断');
      if (planPending()) throw fault('CONFLICT', '旧计划已暂停，不能继续发送');
      const compact = /^\/compact(?:\s+(.*))?$/s.exec(text);
      if (compact) {
        const blocked = compactBlocked();
        if (blocked) throw fault('CONFLICT', blocked);
        if (compactPaused()) throw fault('CONFLICT', '会话已暂停，不能压缩');
        if (!suspended()) await apply(s, next, seq);
        if (compactPaused()) throw fault('CONFLICT', '会话已暂停，不能压缩');
        const denied = options.manualCompactError?.();
        if (denied) throw fault('CONFLICT', denied);
        if (closing || cancelled !== token) throw fault('CANCELLED', '发送已中断');
        compaction.start('manual', compact[1]);
        return;
      }
      if (id !== headId && (compaction.active || gate?.holding || gate?.reason)) {
        await local(s).registry.mailbox.accept({ sessionId, messageId: id, text, mode: acp ? 'later' : mode,
          config: next, origin, source, ...(auto && { auto: true }) });
        return;
      }
      const input: EngineMessage = { messageId: id, mode: mode === 'next' && !acp ? 'steer' : 'queue', source,
        content: [{ type: 'text', text }], meta: { origin, ...(auto && { auto: true }) } };
      if (!suspended() && !compaction.active) await apply(s, next, seq);
      if (closing || cancelled !== token) throw fault('CANCELLED', '发送已中断');
      // 有消息暂扣到交接之后时，整理指令不能排在它们后面。
      if (planPending()) throw fault('CONFLICT', '旧计划已暂停，不能继续发送');
      const result = id === headId ? await local(s).send(input, () => !suspended()) : await s.send(input);
      if (!result) throw fault('CONFLICT', '会话正忙，未发送');
      // 前一条还没结清时只排队不开轮，不会再有状态事件。
      if (!closing && status === 'starting' && result.state === 'queued' && s instanceof Session && !s.busy) change('idle');
    }, origin === 'compact-request', () => delivery?.bind(main)).catch(error => {
      if (origin === 'compact-request') throw error;
      if (carrier === id) carrier = undefined;
      if (delivery === undefined) options.onSendFailed?.(id, error);
      else options.onSendFailed?.(id, error, delivery);
      throw error;
    }).finally(() => delivery?.release());
  }
  const main: LocalMainEngine = {
    get closing() { return closing; },
    engine, accountId, sessionId, cwd, pid: undefined,
    caps: mainCaps(engine),
    get reportedStatus() { return status; },
    get status() {
      // 热进程投递时不会再发启动事件。排空须等正在交付的回合，不能把未知回执也算作启动中。
      return status === 'idle' && session instanceof Session && session.awaitingTurnStart ? 'starting' : status;
    },
    get config() { return config; },
    prepareMainDelivery(item, next, urgent, current, begin) {
      const valid = guard(current);
      const seq = desiredSeq;
      return run('准备投递', async s => {
        const target = local(s);
        if (!valid() || compaction.active || (!urgent && target.busy && (acp || item.mode !== 'steer'))) {
          return { status: 'busy' as const };
        }
        // 排队期间用户显式更新过的设置优先；等待配置时的新设置由后续串行命令应用。
        if (next && seq === desiredSeq && (!settingsOrder || configOrder.after(item, settingsOrder))) config = { ...next };
        await apply(s, config, seq);
        if (!valid()) return { status: 'busy' as const };
        return target.prepareDelivery(item, urgent, 'main');
      }, true, begin);
    },
    get phase() {
      const p = state.phase;
      return p === 'generating' || p === 'waiting-user' || p === 'tool-running' || p === 'tool-boundary' ? p : null;
    },
    get phaseToolUseId() { return state.phaseToolUseId; }, get exited() { return exited; },
    get alive() { return !closing && (started || !!opening || pending > 0); },
    get holdingForRestart() { return !!gate?.holding; }, get draining() { return !!gate?.reason; },
    get turnId() { return state.turn?.turnId; },
    get autoTurn() { return session instanceof Session && session.autoPermission; },
    get awaitingBackground() { return !!state.turn && active().some(t => t.awaited); },
    get resetPending() { return dirty; }, get compactedAt() { return compactedAt; },
    get liveChangedAt() { return liveChangedAt; }, get liveDisabled() { return liveDisabled; },
    profileId: init.profileId?.() ?? null, startPeerPrompt: init.peerPrompt?.() ?? null,
    get compactRetryPending() { return compaction.retryPending; },
    startCompactRecovery(record, bindingEpoch) {
      if (started || opening || closing) throw fault('CONFLICT', '会话已有恢复者');
      recoveryClaim = { record: structuredClone(record), epoch: cancelled, bindingEpoch };
      main.start();
    },
    start() {
      if (started || closing) return;
      started = true;
      const token = cancelled;
      void run('启动', async s => {
        try {
          if (token === cancelled) await apply(s, config);
          if (token === cancelled && !closing) await probe(s);
          else if (status === 'starting') change('idle');
        }
        catch (error) { failStartup(error); }
      });
    },
    shutdown, kill: shutdown, killSync: shutdown, whenClosed: () => closed.promise,
    send(...args) {
      if (closing) throw fault('SESSION_CLOSED', '会话正在关闭');
      // 整理指令必须等系统头预留完成，调用方才能结束交接准备阶段。
      if (args[4] === 'compact-request' || (headId && args[2] === headId)) return submit(...args);
      void submit(...args).catch(() => {});
    },
    async inject(text) {
      if (closing || suspended() || compaction.active || !state.turn || !(session instanceof Session) || !session.steerable) return;
      await session.sendSteer({ messageId: randomUUID(), source: 'system', mode: 'steer', content: [{ type: 'text', text }] });
    },
    pushExternal(e) { if (!closing) frame(e); },
    interrupt(accepted) {
      cancelled++;
      cancelResume();
      evolveMonitor.cancelOpen();
      cards?.cancel();
      if (closing) return;
      // 系统头投递占用 run 串行链，必须直接中断当前启动或已开轮的驱动。
      if (retryOwner) void retryOwner.interrupt(undefined, accepted).catch(error => report('中断', error));
      else void run('中断', s => s instanceof Session && accepted ? s.interrupt(undefined, accepted) : s.interrupt());
      // 先中断再放行，免得暂存消息被这次中断带走。
      const owner = releaseOwner;
      const cancelledCompact = compaction.cancel();
      releaseOwner = undefined;
      if (cancelledCompact) {
        swallowed = undefined;
        void run('释放暂扣', async s => {
          // 中断也在命令链上；排到放行时可能已经有了新的占用者。
          if (owner && (owner.session !== s || !owner.session.registry.isCurrent(owner.session) ||
              owner.session.store.bindingEpoch(sessionId) !== owner.bindingEpoch || owner.session.compactionRecord)) return false;
          return release(s);
        });
      }
    },
    loadSession: opts => run('加载会话', s => probe(s, opts?.allowDuringDrain === true)),
    retryHead(text, next, allowed) {
      const ready = guard(() => !compaction.active && allowed());
      const seq = ++desiredSeq;
      return run('重试', async s => {
        if (!ready()) return false;
        await apply(s, next, seq);
        if (!ready()) return false;
        const input: EngineMessage = { messageId: randomUUID(), source: 'system', content: [{ type: 'text', text }] };
        retryOwner = local(s);
        try { return !!await retryOwner.send(input, ready); }
        finally { retryOwner = undefined; }
      }, true);
    },
    settleUnknown: (messageId, choice) => run('核对投递', async s => {
      const target = local(s);
      if (suspended() || !target.registry.isCurrent(target)) return false;
      const { ok } = await target.registry.mailbox.resolve(sessionId, messageId, choice);
      if (!closing && status === 'starting') change('idle');
      return ok;
    }, true),
    resumeInterrupted(turnId, text, allowed, separateTail) {
      const ready = guard(() => !compactPaused() && allowed() && session instanceof Session && !session.registry.mailbox.blocksOrdinary(sessionId));
      const resume = async (current: Session) => {
        const result = await current.resumeInterrupted(turnId, text, ready, separateTail);
        return !!result && result.state !== 'duplicate';
      };
      // 只把登记排到命令链中，链外等待受理，否则压缩解扣无法入链。
      return run('恢复回合', async s => {
        if (afterCompact || !ready()) return { result: false };
        if (!compaction.active && !compaction.retryPending) {
          const injecting = compaction.injecting;
          if (!injecting || injecting.terminalClaimed || injecting.origin === 'native' || injecting.origin === 'quota') {
            return { result: await resume(local(s)) };
          }
        }
        const result = new Promise<boolean>((resolve, reject) => {
          const store = local(s).store;
          const emptyTurn = store.inflightTurnId(sessionId) === turnId && !store.turnInput(sessionId, turnId).length;
          afterCompact = { attempt: compaction.injecting, emptyTurn, cancel: () => resolve(false), async run(current) {
            try { const accepted = await resume(current); resolve(accepted); return accepted; }
            catch (error) { reject(error); throw error; }
          } };
        });
        if (!compaction.active && !compaction.retryPending) compaction.recover();
        return { result };
      }).then(({ result }) => result);
    },
    suspendTurn,
    dropTurn: () => { if (session instanceof Session) session.unsuspend(); },
    holdForHandoff(messageId) {
      headId = messageId;
      parked = true;
      return run('交接', async s => {
        if (legacy.length) { legacy = legacy.filter(p => p.kind === 'plan'); syncCards(); }
      }, true);
    },
    startQuotaCompact: () => run('压缩', async s => {
      await apply(s, config);
      if (compactPaused() || suspended() || compactBlocked()) throw fault('CONFLICT', '会话已暂停，不能压缩');
      compaction.start('quota');
    }, true),
    requestCompaction(focus) {
      const blocked = compactBlocked();
      if (blocked) return blocked;
      return compaction.request(focus) ? undefined : '压缩请求未受理，请检查会话状态后重试。';
    },
    toolGate: () => gate?.reason && !closing ? DRAIN_STOP_REASONS[gate.reason] : null,
    toolBatch(calls) {
      const now = limits();
      // 没有可用的调研角色或停用了委派时不提醒
      if (!now || now.deny.includes(DELEGATE_TOOL_NAME) || !enabledDelegateCoreAgents(now.disabledAgents).size) return null;
      const hit = streak.record(calls);
      return hit && searchStreakReminder(hit.rounds, hit.calls);
    },
    compactContext: allowed => (compaction.active || compaction.injecting ? null : contextText(undefined, '', allowed) || null),
    fork: messageId => run('分支', async s => {
      requireSettled();
      const fork = await s.invoke('fork', 'create', { messageId, track: true });
      const native = options.nativeId(fork.sessionId);
      if (!native) throw fault('CONFLICT', '缺少分支原生会话编号');
      return native;
    }),
    rewind: (target, discard) => run('回退', async s => {
      let result;
      if (projection) {
        requireSettled();
        result = await projection.rewind(target, discard);
      } else {
        // 目标无效时不能白白取消压缩。
        if (s instanceof Session) s.store.point(sessionId, target);
        cancelResume();
        const cancelledCompact = compaction.cancel();
        try { result = await s.invoke('rewind', 'apply', DeliveryLane.rewindRequest(target, discard, true)); }
        catch (error) {
          if (cancelledCompact) { swallowed = undefined; await release(s); }
          throw error;
        }
      }
      afterRewind();
      return { rewound: true, prefillText: result.prefill?.map(p => p.type === 'text' ? p.text : `@"${p.path}"`).join('') ?? '' };
    }),
    async sendNow(id) {
      if (suspended()) throw fault('CONFLICT', '排空期间无法立即发送');
      // 准备本身需要进入 run，等待信箱时不可占住宿主命令链。
      const result = await local(await open()).registry.mailbox.sendNow(sessionId, id);
      if (!result.ok) throw fault('CONFLICT', result.error ?? '无法立即发送');
      return result;
    },
    async cancelQueued(id) {
      const result = await local(await open()).registry.mailbox.cancel(sessionId, id);
      if (!result.ok) { report('撤回', fault('CONFLICT', '消息已开始或投递未确认')); return result; }
      options.onDelivery?.(id);
      if (carrier === id) carrier = undefined;
      return result;
    },
    queueItems: queue, promptItems: list,
    intent: (text, tool) => cards && !closing ? cards.intent(text, tool) : Promise.reject(fault('SESSION_CLOSED', '会话不可用')),
    compactChoice: prompt => cards && !closing ? cards.compact(prompt) : Promise.reject(fault('SESSION_CLOSED', '会话不可用')),
    cancelIntent: id => cards?.cancelIntent(id) ?? false,
    reply(id: string, reply: PromptReply) {
      if (reply.kind === 'approve' || reply.kind === 'revise') return false;
      const old = legacy.find(p => p.id === id);
      if (old && !closing) {
        if (old.kind !== 'question' || planPending() || replying.has(id)) return false;
        const text = reply.kind === 'skip' ? '跳过问题' : reply.kind === 'answer' && reply.answers && typeof reply.answers === 'object'
            && !Array.isArray(reply.answers) && Object.values(reply.answers).every(v => typeof v === 'string') ? JSON.stringify(reply.answers) : null;
        if (typeof text !== 'string' || !text.trim()) return false;
        replying.add(id);
        void run('恢复答复', async s => {
          if (!legacy.includes(old)) {
            if (!cards?.accepts(id, reply) || !(await cards.reply(id, reply)).ok) throw fault('CONFLICT', '卡片已变更');
            return;
          }
          if (planPending() || gate?.holding || gate?.reason || s.state().requests.length) throw fault('CONFLICT', '暂时无法答复旧卡片');
          const answer: EngineMessage = { messageId: `reply-${id}`, content: [{ type: 'text', text }], meta: { legacyReply: id } };
          if (!compaction.active) await apply(s, config);
          await s.send(answer);
        }).then(() => replying.delete(id), () => replying.delete(id));
        return true;
      }
      if (closing || !cards?.accepts(id, reply)) { report('审批', fault('CONFLICT', '卡片过期或答复无效')); return false; }
      void cards.reply(id, reply).then(result => {
        if (!result.ok) report('审批', fault('CONFLICT', '答复未被受理'));
      }).catch(error => report('审批', error));
      return true;
    },
    holdPrompt: (id, hold, manual) => cards?.hold(id, hold, manual) ?? false,
    retimePrompt: (id, seconds) => cards?.retime(id, seconds) ?? false,
    addPendingNote(note) {
      if (note === PLAN_APPROVED_NOTE) return;
      if (!notes.includes(note)) notes = [...notes, note];
      promptStore?.addNote(sessionId, note);
    },
    clearHeldForRestart() {
      parked = false;
      headId = undefined;
    },
    canReset,
    markInputsChanged: checkInputs,
    get configPending() { return pendingConfig !== undefined; },
    configureLive({ permissionMode, ...patch }, current) {
      const check = () => {
        if (closing || exited || session?.state().status === 'exited' || !current()) throw fault('CONFLICT', '会话已关闭或绑定已变更，配置未保存');
      };
      check();
      settingsOrder = configOrder.next();
      const seq = ++desiredSeq;
      if (!session) {
        config = { ...config, ...patch, effort: patch.effort === null ? 'default' : patch.effort ?? config.effort,
          permissionMode: permissionMode ?? config.permissionMode };
        return;
      }
      pendingConfig = seq;
      return run('配置', async s => {
        check();
        const result: Awaited<ReturnType<ConfigPorts['live']>> = Object.keys(patch).length
          ? await s.configure(patch) : { revision: 0, fields: {} };
        check();
        const fields = result.fields;
        if (permissionMode !== undefined) {
          try {
            await s.invoke('plan', 'set', { on: permissionMode === 'plan' });
            fields.permissionMode = { effective: 'now', actual: permissionMode };
          } catch (e) {
            fields.permissionMode = { effective: 'now', error: e instanceof EngineFault ? e.error :
              { code: 'CONFLICT', retryable: false, message: '权限模式设置失败' } };
          }
        }
        const next = { ...config };
        if (fields.model && !fields.model.error) next.model = fields.model.actual ??= (await s.info()).model;
        if (fields.effort && !fields.effort.error) next.effort = fields.effort.actual ?? 'default';
        if (fields.ultracode && !fields.ultracode.error) next.ultracode = patch.ultracode;
        if (fields.permissionMode && !fields.permissionMode.error) next.permissionMode = permissionMode;
        check();
        if (Object.keys(patch).length && result.revision < settingsRevision) throw fault('CONFLICT', '配置回执已过期');
        if (options.onConfigured && (fields.model || fields.effort)) {
          const info = await s.info();
          check();
          options.onConfigured(info, result);
        }
        applied = next;
        if (desiredSeq === seq) config = next;
        return result;
      }, true).finally(() => { if (pendingConfig === seq) pendingConfig = undefined; });
    },
    liveApply: (deny, profileId, receipt) => run('工具配置', async s => {
      const result = await configure(s, { resources: { tools: { disable: deny } } });
      if (!result.fields.tools?.enforced && result.fields.tools?.effective !== 'now') throw fault('CONFLICT', '工具权限尚未生效');
      if (result.fields.tools) receipt?.(result.fields.tools);
      main.profileId = profileId;
      liveDisabled = deny.filter(name => !startInputs?.deny.includes(canonicalCosyeeToolName(name)));
      checkInputs();
    }),
    snapshot: () => ({ status, events: oldest ? orderedTurn() : turn.slice() }),
    waitingDetail: include => include || main.awaitingBackground ? waiting() : null,
    settleWaiting: () => hooks.onWaiting?.(main.waitingDetail()),
    request: (subtype, extra = {}) => run('会话控制', async s => {
      if (!main.caps.controlRequests.includes(subtype)) throw fault('UNSUPPORTED', '未提供此控制能力');
      if (subtype === 'rename_session') {
        if (typeof extra.title !== 'string') throw fault('UNSUPPORTED', '未提供此控制能力');
        await configure(s, { title: extra.title });
      }
      const response = control?.(s instanceof Session ? s : undefined, subtype, extra);
      const raw = response ? await response : null;
      if (subtype === 'get_context_usage') {
        if (raw) return { ...raw };
        const ctx = await s.context() ?? state.context;
        // 旧面板的原始响应中 totalTokens 是已用量，maxTokens 才是窗口。
        return { totalTokens: ctx?.usedTokens, maxTokens: ctx?.windowTokens, percentage: ctx?.percent };
      }
      if (subtype === 'get_settings') return { ...state.settings, ...raw };
      if (raw) return raw;
      if (subtype === 'rename_session') return {};
      throw fault('UNSUPPORTED', '未提供此控制能力');
    }),
    initInfo: () => run('初始化信息', async () => initFrame),
  };
  const unsubscribe = gate?.subscribe(() => {
    if (closing) return;
    if (!gate.reason) forced = false;
    if (!suspended() && (compaction.active || compaction.injecting)) compaction.recover();
    if (gate.reason === 'handoff') void main.holdForHandoff().then(() => checkBoundary(), error => report('交接', error));
    else checkBoundary();
  });
  return main;
}
