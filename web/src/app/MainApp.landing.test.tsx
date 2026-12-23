// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountRow, AccountSnapshot, ServerMsg, SessionSummary } from '@cosyee/shared';
import { api, socket } from '../core/api';
import { accountStore } from '../core/accounts';
import { MainApp } from './MainApp';

// 只挂载主会话列，保留真实的 MainApp → Composer → ModelMenu。
vi.mock('../ui/layout/AppShell', () => ({ AppShell: ({ main }: { main: ReactNode }) => main }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = Date.UTC(2026, 10, 16, 10);
const session: SessionSummary = {
  id: 's1', cwd: '/mock', title: '模拟会话', lastActiveAt: at, dot: null, pinned: null,
  engine: 'codex', account: 'default', config: { engine: 'codex', model: 'astra', effort: 'high' },
};
const codex = {
  id: 'default', label: '', plan: null, active: true, isDefault: true, disabled: false, delegateDefault: false,
  showInQuota: true, maxRuns: 12, displayGroupId: null,
  login: { status: 'loggedIn', checkedAt: at, expiresAt: null, lastLoginAt: at },
  family: 'codex', authMode: 'chatgpt', quota: { status: 'unavailable', checkedAt: null, fetchedAt: null, value: null },
} satisfies AccountRow;

const state = { installed: true, duplicates: 0, login: null };
const snapshot = (rows: AccountRow[]): AccountSnapshot => ({
  revision: 1, rows, removed: [], apiGroups: {}, displayGroups: [], delegateDefaults: {},
  families: { claude: state, agy: state, codex: state, dsh: state, pi: state,
    codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } } },
});

let root: Root | null = null;
let host: HTMLElement;
const listeners = new Set<(msg: ServerMsg) => void>();
const flush = async () => {
  for (let i = 0; i < 12; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const emit = (msg: ServerMsg) => act(async () => { for (const fn of listeners) fn(msg); });
const editor = () => host.querySelector<HTMLElement>('.cz-app__composer [contenteditable="true"]')!;
const enter = async (text: string) => {
  await act(async () => {
    editor().textContent = text;
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
};
const sent = () => vi.mocked(socket.send).mock.calls.map(([m]) => m).filter((m) => m.t === 'send');

/** 没有本地记录的首次打开；last 指定的接口等其他数据都到了才返回 */
async function open(from: 'list' | 'pin' = 'list', last = '/api/bootstrap') {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const pin = from === 'pin' ? [session] : [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === last) await held;
    if (url === '/api/bootstrap') return Response.json({ homeDir: '/mock/home', defaults: { model: 'sonnet', effort: 'medium' }, lastDraftEngine: 'codex' });
    if (url === '/api/workspaces') return Response.json({ current: session.cwd, list: [{ path: session.cwd, name: 'mock' }] });
    if (url.startsWith('/api/sessions?')) return Response.json([session]);
    if (url === '/api/pins') return Response.json(pin);
    if (url === '/api/deleted') return Response.json([]);
    if (url.includes('/history?')) return Response.json({ entries: [] });
    if (url.includes('/subagent-costs?')) return Response.json({ items: [] });
    if (url === '/api/proxy/status') return Response.json({ readiness: { state: 'off', since: 0 } });
    if (url === '/api/speech/usage') return Response.json({ anyStopped: false });
    if (url === '/api/collab/info') return Response.json({ workspace: null });
    if (url === '/api/evolve/skill-opt/sessions') return Response.json({ sessions: [] });
    return Response.json(null);
  }));
  await act(async () => root!.render(<MainApp />));
  await flush();
  release();
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal('WebSocket', vi.fn(() => { throw new Error('禁止连接'); }));
  vi.spyOn(socket, 'acquire').mockReturnValue(() => {});
  vi.spyOn(socket, 'send').mockImplementation(() => {});
  vi.spyOn(socket, 'on').mockImplementation((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; });
  vi.spyOn(api, 'accountSnapshot').mockResolvedValue(snapshot([codex]));
  vi.spyOn(api, 'usage').mockResolvedValue(null);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  listeners.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('启动时自动打开的会话', () => {
  it.each(['list', 'pin'] as const)('草稿记忆是 Codex 时恢复会话自己的模型，直接回车能发出（%s）', async (from) => {
    await open(from);
    expect(host.querySelector('.cz-model__trigger')?.textContent).toContain('astra');
    await enter('你好');
    expect(sent()).toMatchObject([{ sessionId: 's1', isNew: false, text: '你好', config: { engine: 'codex', model: 'astra', effort: 'high' } }]);
  });

  it('刚选中会话、还没渲染时账号快照到达，也不清空模型', async () => {
    vi.mocked(api.accountSnapshot).mockResolvedValue(snapshot([]));
    // viewed 在 selectSession 里调用；账号 store 的更新走同步渲染，会先于选中会话的那次渲染
    vi.spyOn(api, 'viewed').mockImplementationOnce(async () => {
      const baseRevision = accountStore.getSnapshot()!.revision;
      for (const fn of listeners) fn({ t: 'accounts.delta', delta: { baseRevision, revision: baseRevision + 1, upserts: [codex], removals: [] } });
      return { ok: true };
    });
    await open('pin', '/api/pins');
    expect(host.querySelector('.cz-model__trigger')?.textContent).toContain('astra');
  });

  it('会话模型为空时回车不发送，保留文字并提示', async () => {
    await open();
    await emit({ t: 'session.config', sessionId: 's1', config: { engine: 'codex', model: '', effort: 'default' } } as ServerMsg);
    await enter('别丢掉');
    expect(sent()).toEqual([]);
    expect(editor().textContent).toBe('别丢掉');
    expect(host.textContent).toContain('请选择模型后再发送');
  });
});

describe('服务端明确拒发后恢复原文', () => {
  const reject = (id: string, extra = {}) => emit({ t: 'send.rejected', sessionId: 's1', id, ...extra } as ServerMsg);
  const lastId = () => sent().at(-1)!.id!;

  it('只在收到同编号的拒发时写回，保留新草稿且只恢复一次', async () => {
    await open();
    await enter('原文');
    const id = lastId();
    expect(editor().textContent).toBe('');
    await emit({ t: 'error', sessionId: 's1', message: '通用错误' } as ServerMsg);
    await reject('99999999-9999-4999-8999-999999999999');
    await emit({ t: 'send.rejected', sessionId: 's2', id } as ServerMsg);
    expect(editor().textContent).toBe('');
    await act(async () => {
      editor().textContent = '新草稿';
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await reject(id);
    await reject(id);
    expect(editor().textContent!.match(/原文/g)).toHaveLength(1);
    expect(editor().textContent).toMatch(/^新草稿/);
    expect(sent()).toHaveLength(1);
  });

  it('引擎接收后即使再收到拒发也不恢复', async () => {
    await open();
    await enter('已接收');
    await emit({ t: 'event', sessionId: 's1', e: { type: 'cosyee_user', id: lastId(), text: '已接收' } } as ServerMsg);
    await reject(lastId());
    expect(editor().textContent).toBe('');
  });

  it('输入法组合期间暂缓，组合结束后自动写回', async () => {
    await open();
    await enter('稍后恢复');
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    await reject(lastId());
    expect(editor().textContent).toBe('');
    await act(async () => { editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect(editor().textContent).toBe('稍后恢复');
  });

  it('会话未开始时退回草稿，下次仍按新会话发送', async () => {
    await open();
    await enter('首条');
    expect(sent().at(-1)).toMatchObject({ isNew: false });
    await reject(lastId(), { retryNew: true });
    expect(editor().textContent).toBe('首条');
    expect(JSON.parse(localStorage.getItem('cz-new-draft-ids')!)).toEqual({ '/mock': 's1' });
  });
});
