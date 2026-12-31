import { randomUUID } from 'node:crypto';
import { isMainEngineId } from '@cosyee/shared';
import { ADAPTER_DECLARATIONS } from '../adapters/declarations.js';
import type { AccountRef, ConfigField, ConfigureResult, ConfigureSession, DelegateTuningPolicy, ResourcePolicy } from '@cosyee/shared';
import { DeliveryLane } from './deliveryLane.js';
import { resolvedTools, EngineFault, fault, type DriverPatch, type NativeSessionRef, type ResolvedResources } from '../contract.js';
import { AGENT_HOST_TOOL_NAMES } from '../shared/agentToolNames.js';
import { normalizeTuning } from '../resources/tools.js';
import { accountKey, asFault, mergePolicy, resolveResources, supported, tuningEqual } from './common.js';
import { migrateWithGate } from './gate.js';
import type { Session } from './session.js';

async function switchAccount(s: Session, ref: AccountRef) {
  const account = await s.engine.account(ref);
  const previous = s.record;
  if (accountKey(account) === accountKey(previous.account)) return;
  const adapter = s.engine.adapter;
  if (previous.native) supported(adapter.migrate);
  await s.registry.placement.prepare(account);
  await s.stop();
  const native = previous.native ? await migrateWithGate(s.registry.gate, previous.account, account, () =>
    adapter.migrate!({ native: previous.native!, from: previous.account.accountId,
      to: account.accountId, cwd: previous.cwd })) : undefined;
  await s.startSwitch(previous, { ...previous, account, native });
  s.egress(s.registry.placement.egress(account));
  if (!previous.ephemeral) {
    s.registry.mailbox.detach(s.sessionId);
    s.registry.mailbox.wakeHead(s.sessionId);
  }
}

interface ResourceFlagPatch {
  hasReadOnly: boolean;
  readOnly: boolean | undefined;
  hasTuning: boolean;
  tuning: DelegateTuningPolicy | undefined;
}

function mergeActiveResources(
  current: ResolvedResources | undefined,
  next: ResolvedResources,
  fields: ConfigureResult['fields'],
): ResolvedResources {
  if (!current) return next;
  const toolsOk = !fields.tools?.error;
  const skillsOk = !fields.skills?.error;
  const mcpOk = !fields.mcp?.error;
  return {
    revision: toolsOk && skillsOk && mcpOk ? next.revision : current.revision,
    tools: toolsOk ? next.tools : current.tools,
    cosyeeTools: resolvedTools(toolsOk ? next : current),
    agentBinding: (toolsOk ? next : current).agentBinding,
    tuning: toolsOk ? next.tuning : current.tuning,
    skills: skillsOk ? next.skills : current.skills,
    disabledSkills: skillsOk ? next.disabledSkills : current.disabledSkills,
    mcp: mcpOk ? next.mcp : current.mcp,
  };
}

function applyResourceFlags(base: ResourcePolicy | undefined, flags: ResourceFlagPatch): ResourcePolicy {
  const next: ResourcePolicy = { ...base };
  if (flags.hasReadOnly) {
    if (flags.readOnly === undefined) delete next.readOnly;
    else next.readOnly = flags.readOnly;
  }
  if (flags.hasTuning) {
    if (flags.tuning === undefined) delete next.tuning;
    else next.tuning = structuredClone(flags.tuning);
  }
  return next;
}

async function revertLive(s: Session, patch: DriverPatch, what: string) {
  if (!s.live) return;
  const warn = (message: string) => s.registry.options?.log?.('warn', `配置保存失败后${what}失败: ${message}`);
  try {
    for (const field of Object.values(await s.live.configure(patch))) if (field?.error) warn(field.error.message);
  } catch (e) { warn(asFault(e).message); }
}

export async function configure(s: Session, patch: ConfigureSession): Promise<ConfigureResult> {
  const fields: ConfigureResult['fields'] = {};
  const failed = (key: ConfigField, e: unknown) => { fields[key] = { effective: 'now', error: asFault(e).error }; };
  if (patch.account) {
    try {
      await switchAccount(s, patch.account);
      fields.account = { effective: 'now', actual: patch.account.accountId };
    } catch (e) {
      failed('account', e);
      if (s.recoveryInvalidated) return { revision: s.record.revision, fields };
    }
  }
  const r = s.record;
  const changes: DriverPatch = {};
  const requested: ConfigField[] = [];
  if (patch.model !== undefined || patch.effort != null) {
    // 正在运行的会话已经占用账号，排空时不可在同一条命令链里再次等闸门。
    const site = s.live ? await s.registry.placement.driver(r.account) : undefined;
    const models = site ? await site.driver.models(site.account) : await s.engine.modelsIfAvailable({ account: r.account });
    if (models !== null) {
      if (patch.effort != null && !models.find((m) => m.id === (patch.model ?? r.model))?.efforts.includes(patch.effort)) {
        failed('effort', fault('UNSUPPORTED', '所选模型不支持该思考强度'));
      }
      if (patch.model !== undefined) {
        if (!models.some((m) => m.id === patch.model)) failed('model', fault('MODEL_UNAVAILABLE', '所选模型不可用'));
        else {
          changes.model = patch.model;
          requested.push('model');
        }
      }
    } else if (patch.model !== undefined) {
      // 目录暂时拿不到（例如虚拟机未运行且无缓存）时不判不可用，先保存用户选择，待真正启动时由引擎校验。
      changes.model = patch.model;
      requested.push('model');
    }
  }
  if (patch.effort !== undefined && !fields.effort) {
    if (!s.engine.has('effort')) failed('effort', fault('UNSUPPORTED', '不支持思考强度'));
    else {
      changes.effort = patch.effort;
      requested.push('effort');
    }
  }
  const keys = (['tools', 'skills', 'mcp'] as const).filter((key) => patch.resources?.[key] !== undefined);
  const hasReadOnly = !!patch.resources && 'readOnly' in patch.resources;
  const hasTuning = !!patch.resources && 'tuning' in patch.resources;
  const prevReadOnly = r.resources?.readOnly;
  const prevTuning = normalizeTuning(r.resources?.tuning);
  const resources = patch.resources ? mergePolicy(r.resources, patch.resources) : r.resources;
  const readOnlyChanged = hasReadOnly && (!!prevReadOnly !== !!resources?.readOnly);
  const tuningChanged = hasTuning && !tuningEqual(prevTuning, resources?.tuning);
  if (patch.resources || patch.systemPrompt !== undefined) {
    const request = s.engine.request({ ...r, resources, systemPrompt: patch.systemPrompt ?? r.systemPrompt });
    const result = await resolveResources(s.registry.resources, { ...request, paths: s.paths, agentVersion: s.agentRegistrationVersion });
    if (s.live) await s.registry.placement.mount(r.account, result.mounts, r.cwd);
    if (patch.resources && (keys.length || readOnlyChanged || tuningChanged)) {
      changes.resources = resolvedTools(result.resources).some(t => AGENT_HOST_TOOL_NAMES.some(name => name === t.name))
        ? s.bindAgentResources(result.resources) : result.resources;
      requested.push(...keys);
      if ((readOnlyChanged || tuningChanged) && !keys.includes('tools')) requested.push('tools');
    }
    if (patch.systemPrompt !== undefined) {
      changes.systemPrompt = result.systemPrompt;
      requested.push('systemPrompt');
    }
  }
  // 超强模式由宿主保存，冷启动走启动参数；没有回执也不要求重启。
  if (patch.ultracode !== undefined && isMainEngineId(r.account.type) && ADAPTER_DECLARATIONS[r.account.type].controls.includes('apply_flag_settings')) changes.ultracode = patch.ultracode;
  const prevModel = r.model;
  const applied = s.live && Object.keys(changes).length ? await s.live.configure(changes) : {};
  if (applied.ultracode) fields.ultracode = applied.ultracode;
  const prevSnapshot = {
    model: r.model,
    effort: r.effort,
    systemPrompt: r.systemPrompt,
    title: r.title,
    resources: r.resources,
    revision: r.revision,
    tools: s.tools,
    restart: s.restart,
  };
  for (const key of requested) {
    const value = applied[key] ?? { effective: 'next-start' as const };
    fields[key] = value;
    if (value.error) continue;
    if (key === 'model') value.actual = r.model = value.actual ?? changes.model!;
    if (key === 'effort') value.actual = r.effort = value.actual ?? changes.effort ?? undefined;
    if (key === 'systemPrompt') r.systemPrompt = patch.systemPrompt;
    if (key === 'tools' || key === 'skills' || key === 'mcp') {
      if (keys.includes(key)) r.resources = { ...r.resources, [key]: resources?.[key] };
    }
    if (value.effective === 'next-start' && !value.enforced && s.live) s.restart = true;
  }
  // 委派设置影响驱动启动参数，enforced 仅表示工具准入已收紧，改动时必须重启。
  if (tuningChanged && s.live && !fields.tools?.error) s.restart = true;
  if ((hasReadOnly || hasTuning) && !fields.tools?.error) {
    r.resources = applyResourceFlags(r.resources, {
      hasReadOnly, readOnly: patch.resources?.readOnly,
      hasTuning, tuning: resources?.tuning,
    });
  }
  if (changes.resources && !fields.tools?.error) s.tools = new Set(resolvedTools(changes.resources).map((t) => t.name));
  if (patch.title !== undefined) {
    r.title = patch.title;
    fields.title = { effective: 'now' };
  }
  try {
    s.saveConfiguration(r, saved => {
      if (fields.model && !fields.model.error) saved.model = r.model;
      if (fields.effort && !fields.effort.error) saved.effort = r.effort;
      if (fields.systemPrompt && !fields.systemPrompt.error) saved.systemPrompt = r.systemPrompt;
      for (const key of keys) {
        if (fields[key] && !fields[key].error) saved.resources = { ...saved.resources, [key]: r.resources?.[key] };
      }
      if ((hasReadOnly || hasTuning) && !fields.tools?.error) {
        saved.resources = applyResourceFlags(saved.resources, {
          hasReadOnly, readOnly: r.resources?.readOnly,
          hasTuning, tuning: r.resources?.tuning,
        });
      }
      if (fields.title) saved.title = r.title;
      r.revision = ++saved.revision;
    });
  } catch (error) {
    // 落盘失败时还原内存记录；驱动已收到改动则当场收回资源权限并标记重启以回到已保存设置。
    r.model = prevSnapshot.model;
    r.effort = prevSnapshot.effort;
    r.systemPrompt = prevSnapshot.systemPrompt;
    r.title = prevSnapshot.title;
    r.resources = prevSnapshot.resources;
    r.revision = prevSnapshot.revision;
    s.refreshSpec?.();
    s.tools = prevSnapshot.tools;
    s.restart = s.live && Object.keys(changes).length > 0 ? true : prevSnapshot.restart;
    // 权限和模型分两次退，模型退不回去不能连累权限收回；模型退回后由驱动重发旧模型的窗口。
    if (changes.resources && s.activeResources) await revertLive(s, { resources: s.activeResources }, '收回驱动权限');
    if (changes.model !== undefined && !fields.model?.error && prevModel && prevModel !== changes.model) {
      await revertLive(s, { model: prevModel }, '退回驱动模型');
    }
    throw error;
  }
  // 仅在无存活驱动（冷会话或 configure 期间驱动退出）或本次配置要求重启驱动时，由运行层清旧窗口；
  // 存活驱动自行切模型时会由驱动发 context 事件，不在此覆盖。模型没存成就不清。
  if (fields.model && !fields.model.error && r.model !== prevModel && (!s.live || fields.model.effective === 'next-start')) {
    s.clearModelContext();
  }
  if (s.live && changes.resources && (!fields.tools?.error || !fields.skills?.error || !fields.mcp?.error)) {
    s.activeResources = mergeActiveResources(s.activeResources, changes.resources, fields);
  }
  // 正在启动的驱动用的是改动前的设置，接管后要在下一轮开始前重建。
  if (!s.live && Object.keys(changes).length) s.launchStale = true;
  const revision = r.revision;
  if (s.restart && !s.busy) {
    try {
      await s.reload();
    } catch (error) {
      if ((hasReadOnly || hasTuning) && !fields.tools?.error) {
        const revert: ResourceFlagPatch = { hasReadOnly, readOnly: prevReadOnly, hasTuning, tuning: prevTuning };
        try {
          let nextRevision = r.revision;
          s.saveConfiguration(r, saved => {
            saved.resources = applyResourceFlags(saved.resources, revert);
            nextRevision = ++saved.revision;
          });
          r.resources = applyResourceFlags(r.resources, revert);
          r.revision = nextRevision;
          s.refreshSpec?.();
        } catch (revertError) {
          s.registry.options?.log?.('warn', `配置重启失败后回滚保存失败: ${asFault(revertError).message}`);
        }
      }
      throw error;
    }
  }
  s.refreshSpec?.();
  s.stream.publish('settings', { revision, model: r.model, effort: r.effort ?? null });
  s.changed();
  return { revision, fields };
}

/** 子会话已登记，展示历史和绑定还没建完 */
export interface ForkIntent { from: string; messageId?: string; cwd: string; nativeId: string }

interface RewindIntent { messageId: string; discard: string[]; anchor?: string; dropTurns: number }

async function idleLive(s: Session) {
  let live = await s.start();
  if (!s.busy) return live;
  await live.interrupt();
  for (let i = 0; s.busy; i++) {
    if (i === 500) throw fault('CONFLICT', '当前回合没有停下，未回退');
    await new Promise(done => setTimeout(done, 20));
  }
  // 中断可能连同驱动一起结束。
  live = await s.start();
  return live;
}

/** 原生会话已回退：分支、作废的待发、压缩记录和意图一起提交 */
function finishRewind(s: Session, { messageId, discard }: RewindIntent, native: NativeSessionRef | undefined) {
  if (!Array.isArray(discard) || discard.some(id => typeof id !== 'string')) throw fault('CONFLICT', '回退缺少待发消息编号，无法确认');
  const r = s.record;
  const { row, prefill } = s.store.point(s.sessionId, messageId);
  let settle = () => {};
  let lastTurn = s.current.lastTurn;
  let usage = s.current.usage;
  s.saveConfiguration(r, saved => {
    s.store.branch(s.sessionId, row);
    lastTurn = s.store.lastTurn(s.sessionId);
    usage = lastTurn ? [...s.store.usages(s.sessionId, lastTurn.turnId)] : [];
    settle = s.registry.mailbox.discardInputs(s.sessionId, discard);
    s.saveCompaction(null);
    // 展示历史由宿主另行截断，留个标记，截完再删。
    if (s.engine.adapter.history === 'native') s.store.finishIntent(s.sessionId, 'rewind');
    else s.store.intent(s.sessionId, 'rewind', 'done', {});
    saved.native = native;
    delete saved.lastContext;
  });
  s.stream.rewound(lastTurn, usage);
  r.native = native;
  // 用量随历史一起变了，等引擎重新上报。
  s.resetContext();
  delete r.lastContext;
  s.unsettledRewind = false;
  s.refreshQueue();
  settle();
  return { prefill };
}

/** 上次回退没等到结果：原生会话已回退就补完记录，否则作废意图，历史保持原样 */
export async function settleRewind(s: Session) {
  const intent = s.store.intents<RewindIntent>('rewind', s.sessionId)[0];
  if (intent?.step !== 'started') { s.unsettledRewind = false; return; }
  const { anchor, dropTurns } = intent.data;
  const live = await idleLive(s);
  if (await live.rewound?.({ anchor, dropTurns })) return finishRewind(s, intent.data, s.record.native);
  s.store.finishIntent(s.sessionId, 'rewind');
  s.unsettledRewind = false;
}
/** 引擎明确答复没有执行，不必再核对 */
const REFUSED = new Set(['UNSUPPORTED', 'INVALID_ARGUMENT', 'SESSION_NOT_FOUND', 'CANCELLED']);

export async function invoke(s: Session, cap: string, op: string, payload: unknown) {
  supported(s.engine.has(cap));
  const r = s.record;
  const p = payload as { [DeliveryLane.rewindIds]?: string[]; messageId?: string; interrupt?: boolean; title?: string; track?: boolean; focus?: string; on: boolean; taskId: string; toolUseId: string };
  if (cap === 'subagents' && op === 'history') {
    const history = s.engine.adapter.nativeHistory;
    supported(history?.subagent && r.native);
    return history.subagent(r.native, r.cwd, p.toolUseId, (payload as { query?: object }).query ?? {});
  }
  const discard = cap === 'rewind' ? p[DeliveryLane.rewindIds] ?? s.store.pending(s.sessionId, true).map(item => item.messageId) : [];
  const live = await s.start();
  switch (cap + '.' + op) {
    case 'background.stop':
      supported(live.stopBackground);
      return { ok: await live.stopBackground(p.taskId) };
    case 'compact.start':
      supported(live.compact);
      await live.compact({ focus: p.focus, operationId: randomUUID() });
      return {};
    case 'rewind.apply': {
      if (!p.messageId) throw fault('INVALID_ARGUMENT', '缺少回退消息');
      supported(live.rewind);
      if (s.busy && !p.interrupt) throw fault('CONFLICT', '请在回合结束后操作');
      // 先确认目标有效，免得白白打断正在跑的回合。
      s.store.point(s.sessionId, p.messageId);
      const target = await idleLive(s);
      supported(target.rewind);
      const { anchor, dropTurns } = s.store.point(s.sessionId, p.messageId);
      const intent: RewindIntent = { messageId: p.messageId, anchor, dropTurns, discard };
      s.store.intent(s.sessionId, 'rewind', 'started', intent);
      s.unsettledRewind = true;
      let native: NativeSessionRef | undefined;
      try { native = await target.rewind({ anchor, dropTurns }); }
      catch (error) {
        if (error instanceof EngineFault && REFUSED.has(error.code)) {
          s.store.finishIntent(s.sessionId, 'rewind');
          s.unsettledRewind = false;
          throw error;
        }
        // 超时或断线时可能已经执行。当场核对一次，仍查不清就留着意图，下次操作前再核对。
        const done = await settleRewind(s).catch(() => undefined);
        if (!done) throw error;
        return done;
      }
      return finishRewind(s, intent, native);
    }
    case 'fork.create': {
      if (s.busy) throw fault('CONFLICT', '请在回合结束后操作');
      const { row, anchor, dropTurns } = s.store.point(s.sessionId, p.messageId);
      supported(live.fork);
      const native = await live.fork({ anchor, dropTurns });
      let fork: ReturnType<typeof s.registry.add> | undefined;
      try {
        return s.store.transaction(() => {
          fork = s.registry.add(s.engine, {
            cwd: r.cwd, account: r.account, kind: r.kind, model: r.model, effort: r.effort, resources: r.resources,
            systemPrompt: r.systemPrompt, title: p.title ?? r.title, parent: { sessionId: s.sessionId }, unattended: r.unattended,
          }, { native });
          s.store.branch(s.sessionId, row, fork.sessionId);
          if (p.track) {
            s.store.intent(fork.sessionId, 'fork', 'created',
              { from: s.sessionId, messageId: p.messageId, cwd: r.cwd, nativeId: native.id } satisfies ForkIntent);
          }
          return { sessionId: fork.sessionId };
        });
      } catch (error) {
        if (fork) s.registry.forget(fork);
        throw error;
      }
    }
    default: throw fault('UNSUPPORTED', '未声明的能力操作');
  }
}

