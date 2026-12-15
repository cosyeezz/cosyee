import type {
  KeepLoginCredentialCandidate,
  KeepLoginGroup,
  KeepLoginInput,
  KeepLoginItem,
  KeepLoginLoginResult,
  MailAccount,
  MailAccountInput,
  ScheduleRunRecord,
} from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { refreshJobId } from './loginFormat';

export interface LoginClient {
  list(): Promise<KeepLoginItem[]>;
  groups(): Promise<KeepLoginGroup[]>;
  saveGroups(groups: KeepLoginGroup[]): Promise<KeepLoginGroup[]>;
  saveProfileNote(id: string, note: string): Promise<void>;
  upsert(input: KeepLoginInput): Promise<KeepLoginItem>;
  remove(id: string): Promise<unknown>;
  /** 立即刷新（只读访问一次） */
  check(id: string): Promise<KeepLoginItem>;
  /** 一键登录（服务端在可见标签里分步填入账号、密码、2FA） */
  login(id: string): Promise<KeepLoginLoginResult>;
  /** 可关联的保险箱凭据（只有标题、用户名和标记，不含任何密文） */
  candidates(id: string): Promise<KeepLoginCredentialCandidate[]>;
  /** 定时任务里这条账号的执行记录 */
  history(id: string): Promise<ScheduleRunRecord[]>;
  /** 邮箱条目：读对应邮箱账号（不含任何密码明文） */
  mailAccount(id: string): Promise<MailAccount | null>;
  /** 邮箱条目：改网页登录用户名 / 密码（webPassword 空串不改、null 清除） */
  mailUpdate(id: string, input: Partial<MailAccountInput>): Promise<MailAccount>;
  subscribe?(onChange: () => void): () => void;
}

export const defaultClient: LoginClient = {
  list: async () => (await api.keepLoginList()).items ?? [],
  groups: async () => (await api.keepLoginGroups()).groups,
  saveGroups: async (groups) => (await api.keepLoginSaveGroups(groups)).groups,
  saveProfileNote: async (id, note) => { await api.keepLoginSaveProfileNote(id, note); },
  upsert: (i) => api.keepLoginUpsert(i),
  remove: (id) => api.keepLoginDelete(id),
  check: (id) => api.keepLoginCheck(id),
  login: (id) => api.keepLoginLogin(id),
  candidates: (id) => api.keepLoginCandidates(id),
  history: (id) => api.scheduleInternalHistory(refreshJobId(id)),
  mailAccount: async (id) => (await api.mailAccounts()).find((a) => a.id === id) ?? null,
  mailUpdate: (id, input) => api.mailUpdateAccount(id, input),
  subscribe: (onChange) => {
    const off1 = socket.on((m) => { if (m.t === 'browser.login.changed' || m.t === 'schedule.changed') onChange(); });
    const off2 = socket.onReconnect(onChange);
    return () => { off1(); off2(); };
  },
};

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
