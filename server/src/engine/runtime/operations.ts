import { randomUUID } from 'node:crypto';
import type { AccountRef, ConfigField, ConfigureResult, ConfigureSession } from '@cosyee/shared';
import { fault, type DriverPatch } from '../contract.js';
import { accountKey, asFault, mergePolicy, resolveResources, supported } from './common.js';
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
    const models = site ? await site.driver.models(site.account) : await s.engine.models({ account: r.account });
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
  }
  if (patch.effort !== undefined && !fields.effort) {
    if (!s.engine.has('effort')) failed('effort', fault('UNSUPPORTED', '不支持思考强度'));
    else {
      changes.effort = patch.effort;
      requested.push('effort');
    }
  }
  const keys = (['tools', 'skills', 'mcp'] as const).filter((key) => patch.resources?.[key] !== undefined);
  const resources = patch.resources ? mergePolicy(r.resources, patch.resources) : r.resources;
  if (patch.resources || patch.systemPrompt !== undefined) {
    const request = s.engine.request({ ...r, resources, systemPrompt: patch.systemPrompt ?? r.systemPrompt });
    const result = await resolveResources(s.registry.resources, { ...request, paths: s.paths });
    if (s.live) await s.registry.placement.mount(r.account, result.mounts, r.cwd);
    if (patch.resources) {
      changes.resources = result.resources;
      requested.push(...keys);
    }
    if (patch.systemPrompt !== undefined) {
      changes.systemPrompt = result.systemPrompt;
      requested.push('systemPrompt');
    }
  }
  const applied = s.live && Object.keys(changes).length ? await s.live.configure(changes) : {};
  for (const key of requested) {
    const value = applied[key] ?? { effective: 'next-start' as const };
    fields[key] = value;
    if (value.error) continue;
    if (key === 'model') value.actual = r.model = value.actual ?? changes.model!;
    if (key === 'effort') value.actual = r.effort = value.actual ?? changes.effort ?? undefined;
    if (key === 'systemPrompt') r.systemPrompt = patch.systemPrompt;
    if (key === 'tools' || key === 'skills' || key === 'mcp') {
      r.resources = { ...r.resources, [key]: resources?.[key] };
    }
    if (value.effective === 'next-start' && s.live) s.restart = true;
  }
  if (changes.resources && !fields.tools?.error) s.tools = new Set(changes.resources.cosyeeTools.map((t) => t.name));
  if (patch.title !== undefined) {
    r.title = patch.title;
    fields.title = { effective: 'now' };
  }
  s.saveConfiguration(r, saved => {
    if (fields.model && !fields.model.error) saved.model = r.model;
    if (fields.effort && !fields.effort.error) saved.effort = r.effort;
    if (fields.systemPrompt && !fields.systemPrompt.error) saved.systemPrompt = r.systemPrompt;
    for (const key of keys) {
      if (fields[key] && !fields[key].error) saved.resources = { ...saved.resources, [key]: r.resources?.[key] };
    }
    if (fields.title) saved.title = r.title;
    r.revision = ++saved.revision;
  });
  const revision = r.revision;
  if (s.restart && !s.busy) {
    await s.stop();
    await s.start();
  }
  s.stream.publish('settings', { revision, model: r.model, effort: r.effort ?? null });
  s.changed();
  return { revision, fields };
}

export async function invoke(s: Session, cap: string, op: string, payload: unknown) {
  supported(s.engine.has(cap));
  const r = s.record;
  const p = payload as { messageId?: string; title?: string; focus?: string; on: boolean; taskId: string; toolUseId: string };
  if (cap === 'subagents' && op === 'history') {
    const history = s.engine.adapter.nativeHistory;
    supported(history?.subagent && r.native);
    return history.subagent(r.native, r.cwd, p.toolUseId, (payload as { query?: object }).query ?? {});
  }
  if (cap === 'plan' && r.unattended) throw fault('UNSUPPORTED', '无人答复会话不可进入计划模式');
  const live = await s.start();
  switch (cap + '.' + op) {
    case 'background.stop':
      supported(live.stopBackground);
      return { ok: await live.stopBackground(p.taskId) };
    case 'compact.start':
      supported(live.compact);
      await live.compact({ focus: p.focus, operationId: randomUUID() });
      return {};
    case 'plan.set':
      supported(live.plan);
      await live.plan(p.on);
      return {};
    case 'rewind.apply':
    case 'fork.create': {
      if (s.busy) throw fault('CONFLICT', '请在回合结束后操作');
      if (cap === 'rewind' && !p.messageId) throw fault('INVALID_ARGUMENT', '缺少回退消息');
      const { row, anchor, dropTurns, prefill } = s.store.point(s.sessionId, p.messageId);
      if (cap === 'rewind') {
        supported(live.rewind);
        const native = await live.rewind({ anchor, dropTurns });
        s.saveConfiguration(r, saved => {
          s.store.branch(s.sessionId, row);
          saved.native = native;
        });
        r.native = native;
        return { prefill };
      }
      supported(live.fork);
      const native = await live.fork({ anchor, dropTurns });
      const fork = s.registry.add(s.engine, {
        cwd: r.cwd, account: r.account, kind: r.kind, model: r.model, effort: r.effort, resources: r.resources,
        systemPrompt: r.systemPrompt, title: p.title ?? r.title, parent: { sessionId: s.sessionId }, unattended: r.unattended,
      }, { native });
      s.store.branch(s.sessionId, row, fork.sessionId);
      return { sessionId: fork.sessionId };
    }
    default: throw fault('UNSUPPORTED', '未声明的能力操作');
  }
}

