import type { SessionConfig } from '@cosyee/shared';
import type { Pins } from '../../pins.js';
import type { DotState } from '../../state.js';
import { HttpError } from '../../workspaces.js';
import type { PromptStore } from '../../claude/promptStore.js';
import type { Sessions } from '../index.js';
import type { SessionStore } from '../store.js';
import type { SwitchPorts } from './switchAccount.js';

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

/** 兼容旧调用方的拒绝入口。迟到的回调也不能读取计划、消费旧卡或创建会话。 */
export async function planHandoff(_p: PlanPorts, _id: string, _promptId: string, _opts: { account?: string }): Promise<never> {
  throw new HttpError(410, '旧版计划审批已停用，请在管家中重新分析');
}
