import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { planHandoffMessage, type SessionConfig } from '@cosyee/shared';
import type { Pins } from '../../pins.js';
import type { DotState } from '../../state.js';
import { HttpError } from '../../workspaces.js';
import { toPendingPrompt, type PromptStore } from '../../claude/promptStore.js';
import type { Sessions } from '../index.js';
import type { SessionStore } from '../store.js';
import { separateAccount, type SwitchPorts } from './switchAccount.js';
import { HANDOFF_NOTES_COPIED_NOTE } from './handoffInstruction.js';

export interface PlanPorts extends Pick<SwitchPorts, 'runners' | 'cwdOf' | 'stops' | 'knownBinding' | 'engineAccount' | 'changed' | 'now'> {
  accounts?: NonNullable<SwitchPorts['accounts']> & { resolve?(id: string): { id: string } };
  sessions: Pick<Sessions, 'findCwd' | 'locate'>;
  sessionStore: Pick<SessionStore, 'configOf' | 'bind' | 'setOrigin'>;
  pins?: Pick<Pins, 'kind' | 'clear' | 'autoPin'>;
  dots: Pick<DotState, 'getInflight' | 'clearInflight' | 'viewed'>;
  promptStore?: Pick<PromptStore, 'read' | 'removePrompt'>;
  plans?: { upsert(id: string, record: { promptId: string; toolUseId?: string; status: 'handoff'; at: number; handoffTo: string }): void };
  fallback(id: string): SessionConfig;
  inherit(id: string, target: string, cwd: string): void;
  emitPrompts(id: string): void;
  quiet(id: string): void;
  copyNotes(id: string, target: string, cwd: string): boolean;
  queueInitNote(id: string, text: string): void;
  send(id: string, cwd: string, text: string, config: SessionConfig, opts: { isNew: true; msgId: string }): Promise<unknown>;
  pinsChanged(): void;
}

/** 计划卡直接交给新会话执行，不启动整理轮。 */
export async function planHandoff(p: PlanPorts, id: string, promptId: string, { account }: { account?: string }) {
  const runner = p.runners.get(id);
  const live = runner?.promptItems().find(item => item.id === promptId);
  const persisted = () => p.promptStore?.read(id).prompts.find(item => item.id === promptId);
  const saved = !live && persisted();
  const prompt = live ?? (saved ? toPendingPrompt(saved, { stale: true }) : null);
  if (!prompt || prompt.kind !== 'plan') throw new HttpError(409, '计划请求已失效');
  let plan = prompt.plan.trim();
  if (!plan && prompt.planFilePath) {
    try { plan = (await readFile(prompt.planFilePath, 'utf8')).trim(); } catch { /* 读不到按空处理 */ }
  }
  if (!plan) throw new HttpError(400, '计划内容为空');
  const cwd = runner?.cwd ?? p.cwdOf.get(id) ?? p.dots.getInflight(id)?.cwd ?? p.stops?.get(id)?.cwd ?? await p.sessions.findCwd(id);
  if (!cwd) throw new HttpError(404, '找不到会话的工作目录');
  let transcript: string | null = null;
  try { transcript = (await p.sessions.locate(id, p.cwdOf.get(id) ?? cwd))?.file ?? null; } catch { /* 找不到就省略 */ }
  if (saved ? !persisted() : !runner?.promptItems().some(item => item.id === promptId)) throw new HttpError(409, '计划请求已失效');

  const { permissionMode: _pm, ...config } = p.sessionStore.configOf(id) ?? runner?.config ?? p.fallback(id);
  const binding = p.knownBinding(id);
  const native = binding && separateAccount(binding.engine) ? { engine: binding.engine, accountId: binding.accountId } : null;
  if (native) {
    const target = account ?? native.accountId;
    if (!target || !p.engineAccount?.(native.engine, target)) throw new HttpError(400, '引擎账号不可用');
  } else if (account !== undefined) {
    if (!p.accounts) throw new HttpError(400, '多账号未启用');
    const check = p.accounts.validateTarget?.(account);
    if (check && !check.ok) throw new HttpError(check.code, check.error);
  }
  const newId = randomUUID();
  const tool = prompt.toolUseId ? { toolUseId: prompt.toolUseId } : {};
  p.plans?.upsert(id, { promptId, ...tool, status: 'handoff', at: p.now(), handoffTo: newId });
  p.sessionStore.setOrigin('plan', newId, { sessionId: id, ...tool });
  p.inherit(id, newId, cwd);
  p.dots.clearInflight(id);
  const unpinned = !!p.pins && p.pins.kind(id) !== 'manual';
  if (unpinned) p.pins!.clear(id);
  if (saved) {
    p.promptStore?.removePrompt(id, promptId);
    p.emitPrompts(id);
    p.dots.viewed(id);
  } else {
    p.quiet(id);
    runner!.interrupt();
  }
  if (native) p.sessionStore.bind(newId, { engine: native.engine, accountId: account ?? native.accountId });
  else if (p.accounts && account !== undefined) p.sessionStore.bind(newId, { engine: 'claude', accountId: account });
  else if (p.accounts) {
    const accountId = runner?.accountId ?? p.accounts.resolve?.(id)?.id;
    if (accountId) p.sessionStore.bind(newId, { engine: 'claude', accountId });
  }
  if (p.copyNotes(id, newId, cwd)) p.queueInitNote(newId, HANDOFF_NOTES_COPIED_NOTE);
  const text = planHandoffMessage({ plan, planFilePath: prompt.planFilePath, transcript });
  await p.send(newId, cwd, text, config, { isNew: true, msgId: randomUUID() });
  p.cwdOf.set(newId, cwd);
  if (p.pins?.autoPin(newId, cwd) || unpinned) p.pinsChanged();
  p.changed(id, cwd);
  return { sessionId: newId, cwd };
}
