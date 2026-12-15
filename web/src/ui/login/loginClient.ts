import type {
  KeepLoginGroup,
  KeepLoginInput,
  KeepLoginItem,
} from '@cosyee/shared';
import { api, socket } from '../../core/api';

export interface LoginClient {
  list(): Promise<KeepLoginItem[]>;
  groups(): Promise<KeepLoginGroup[]>;
  saveGroups(groups: KeepLoginGroup[]): Promise<KeepLoginGroup[]>;
  upsert(input: KeepLoginInput): Promise<KeepLoginItem>;
  /** 立即检查（只读访问一次） */
  check(id: string): Promise<KeepLoginItem>;
  /** 动作入口：open / confirm / verifyId / map / ruleHistory / rulePropose / ruleRollback */
  action(id: string, action: string, input?: unknown): Promise<any>;
  subscribe?(onChange: () => void): () => void;
}

export const defaultClient: LoginClient = {
  list: async () => (await api.keepLoginList()).items ?? [],
  groups: async () => (await api.keepLoginGroups()).groups,
  saveGroups: async (groups) => (await api.keepLoginSaveGroups(groups)).groups,
  upsert: (i) => api.keepLoginUpsert(i),
  check: (id) => api.keepLoginCheck(id),
  action: (id, action, input) => api.keepLoginAction(id, action, input),
  subscribe: (onChange) => {
    const off1 = socket.on((m) => {
      if (m.t === 'browser.login.changed' || m.t === 'schedule.changed' || m.t === 'vault.lock') onChange();
    });
    const off2 = socket.onReconnect(onChange);
    return () => { off1(); off2(); };
  },
};

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
