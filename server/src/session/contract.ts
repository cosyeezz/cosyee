import type { AccountRef } from '@cosyee/shared';
import type { EngineRegistry, NativeSessionRef } from '../engine/contract.js';
import type { SessionEngines } from '../engine/sessionEngines.js';

export interface Identity { sessionId: string; projectId: string; userId: string; manager: string; title?: string }
export type Lifecycle = 'normal' | 'archived' | 'deleted';
export interface BindingHistory extends Binding { startedAt: number; endedAt: number | null }
export interface Config {
  account: AccountRef;
  cwd: string;
  model: string;
  effort: string;
  permissionMode: string;
  promptRef: string;
}
export interface Relation { parentId: string; childId: string; kind: 'delegate' | 'independent' | 'branch' | 'handoff' | 'reference' }
export interface Relations {
  relation(childId: string): Relation | null;
  children(parentId: string, after?: string, limit?: number): Relation[];
}
export interface Binding { version: number; config: Config; native: NativeSessionRef }
export interface Switch {
  sessionId: string;
  expected: number;
  target: Config;
  native: NativeSessionRef;
  reason: string;
  turnId: string | null;
  safe: boolean;
}
export interface Confirmation {
  sessionId: string;
  handoffId: string;
  expected: number;
  target: Config;
  native: NativeSessionRef;
  safe: boolean;
}
export interface Sources {
  registry?: Pick<EngineRegistry, 'session'>;
  legacy?: Pick<SessionEngines, 'has' | 'get'>;
  mailbox?: (id: string) => unknown;
  delegate?: (id: string) => unknown;
  permissions?: (id: string) => unknown;
  context?: (id: string) => unknown;
}
