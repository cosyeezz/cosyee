import {
  familyOfKind, isAccountDeltaChain, type AccountKind, type AccountRow, type LoginFlowView,
  type ManageReceipt, type TopologyChange, type TopologyView,
} from '@cosyee/shared';
import { accountStore, refreshAccount } from './accounts';
import { api, socket } from './api';
import { LoginInProgressError, type ManageClient } from '../ui/manage/client';
import { requiresReview, TopologyModel } from '../ui/evolve/topology/topology';

const encode = encodeURIComponent;
// 未识别的字段一律走管理视图重读，避免误用旧的认证、路由或操作资格。
const displayFields = new Set(['label', 'running', 'quota', 'unifiedQuota', 'lastTest', 'resetProbe']);
function displayChange(before: AccountRow, row: AccountRow) {
  if (before === row) return true;
  const keys = Object.keys(row) as (keyof AccountRow)[];
  return keys.every(key => displayFields.has(key) || before[key] === row[key]
    || (key === 'login' && JSON.stringify(before.login) === JSON.stringify(row.login)))
    && Object.keys(before).every(key => displayFields.has(key) || key in row);
}
const account = (kind: AccountKind, id: string) => `accounts/${kind}/${encode(id)}`;
const login = (id: string) => `logins/${encode(id)}`;

function uiId() {
  const key = 'cz-manage-ui-client';
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(key, id);
    return id;
  } catch { throw new Error('请允许本地存储后再登录'); }
}

export class ManageError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code === 'login-owned-elsewhere' ? '请在发起登录的界面继续' : status === 409 ? '账号正在使用或状态已变化，请刷新后重试'
      : status === 403 ? '当前界面无权操作' : status === 404 ? '账号或登录流程不存在'
      : status === 400 ? '请检查输入和账号支持的操作' : status === 503 ? '服务尚未就绪' : '账号管理请求失败，请重试');
  }
}

// 账号快照已由主界面订阅。推送可能先到，校验完整版本链后只交付缺少的后缀。
function merge(result: ManageReceipt<unknown>) {
  const revision = accountStore.getSnapshot()?.revision;
  if (revision === undefined) return;
  if (!Number.isSafeInteger(result.revision)) return accountStore.reconnect();
  if (revision >= result.revision) return;
  if (result.deltas === undefined) {
    if (result.delta?.revision === result.revision) accountStore.apply(result.delta);
    else accountStore.reconnect();
    return;
  }
  if (result.delta !== null || !isAccountDeltaChain(result.deltas, result.revision)) return accountStore.reconnect();
  const start = result.deltas.findIndex(d => d.baseRevision === revision);
  if (start < 0) return accountStore.reconnect();
  for (const frame of result.deltas.slice(start)) {
    accountStore.apply(frame);
    if ((accountStore.getSnapshot()?.revision ?? -1) < frame.revision) break;
  }
}

export function createManageClient(): ManageClient {
  const topology = new TopologyModel();
  let lifecycle = new AbortController();
  let initialView: Promise<void> | undefined;
  let rows: AccountRow[] | undefined;
  const index = new Map<string, AccountRow>();
  async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (path === 'logins' || path.startsWith('logins/') || /^accounts\/[^/]+\/[^/]+\/route$/.test(path)) {
      headers['x-cosyee-ui-client'] = uiId();
    }
    const scope = lifecycle.signal;
    let response: Response;
    let data;
    try {
      response = await fetch(`/api/manage/${path}`, {
        method: body === undefined ? 'GET' : 'POST', headers, cache: 'no-store', redirect: 'error',
        signal: signal ? AbortSignal.any([scope, signal]) : scope, body: body === undefined ? undefined : JSON.stringify(body),
      });
      data = await response.json();
    } catch { throw new ManageError(0); }
    if (scope.aborted || signal?.aborted) throw new ManageError(0);
    if (!response.ok) {
      // 不透传任意响应正文、请求参数或解析异常。
      if (data?.code === 'login-in-progress' && typeof data.flowId === 'string') {
        throw new LoginInProgressError({ code: data.code, flowId: data.flowId, message: '这个账号正在登录中' });
      }
      throw new ManageError(response.status, typeof data?.code === 'string' ? data.code : undefined);
    }
    if (data && typeof data === 'object' && 'revision' in data && 'delta' in data) {
      merge(data);
      return data.value;
    }
    return data;
  }

  function writable() {
    const { view } = topology.snapshot();
    if (!view || view.readOnly || view.blocked) throw new Error(view?.blocked || '网络配置只读');
  }
  async function change(changes: TopologyChange[]) {
    writable();
    if (topology.snapshot().busy || topology.snapshot().review) throw new Error('请先完成上一次修改');
    const review = await topology.previewMany(changes);
    if (review?.impact && !review.conflict && !requiresReview(changes, review.impact)) {
      writable();
      await topology.confirm();
    }
    if (!topology.snapshot().review) return;
    // 确认框复用原网络面板；只有应用成功才向调用方报告成功。
    const signal = lifecycle.signal;
    await new Promise<void>((resolve, reject) => {
      const stop = () => { off(); signal.removeEventListener('abort', cancel); };
      const cancel = () => { stop(); reject(new Error('已取消修改')); };
      const off = topology.subscribe(() => {
        const state = topology.snapshot();
        if (state.review) return;
        if (state.busy !== 'apply') return cancel();
        stop(); resolve();
      });
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  return {
    topology,
    async listAccounts(kind) {
      const [list] = await Promise.all([request<Awaited<ReturnType<ManageClient['listAccounts']>>>(`accounts${kind ? `?kind=${kind}` : ''}`), accountStore.ensure()]);
      return list;
    },
    async getCapabilities(kind) {
      const list = await request<Awaited<ReturnType<ManageClient['getCapabilities']>>>('capabilities');
      return kind ? list.filter(c => c.kind === kind) : list;
    },
    getAccountDisplayMeta(kind, id) {
      const current = accountStore.getSnapshot()?.rows;
      if (current !== rows) {
        rows = current;
        index.clear();
        for (const row of rows ?? []) index.set(`${row.family}:${row.id}`, row);
      }
      const row = index.get(`${familyOfKind(kind)}:${id}`);
      if (!row) return;
      const title = ('name' in row && row.name) || ('nickname' in row && row.nickname) || ('email' in row && row.email) || row.label || id;
      return { row, title, plan: row.plan, note: row.label !== title ? row.label : undefined,
        quotaWindows: row.unifiedQuota.windows.flatMap(w => w.usedPercent == null || w.unavailableReason ? [] : [
          { key: w.key, label: w.label, usedPercent: w.usedPercent, reported: w.severity, rejected: w.rejected, resetsAt: w.resetsAt },
        ]) };
    },
    removed: () => accountStore.getSnapshot()?.removed ?? [],
    refresh: (kind, id) => refreshAccount({ family: familyOfKind(kind), id }),
    localImports: kind => request(`imports?kind=${kind}`),
    startLogin: input => request('logins', input),
    listLogins: () => request('logins'),
    getLogin: async id => {
      try { return await request<LoginFlowView>(login(id)); }
      catch (error) {
        if (error instanceof ManageError && error.status === 404) return null;
        throw error;
      }
    },
    submitLoginCode: (id, code) => request(`${login(id)}/code`, { code }),
    submitLoginAnswer: (id, promptId, value) => request(`${login(id)}/answer`, { promptId, value }),
    confirmInstallVm: id => request(`${login(id)}/install`, {}),
    retryLogin: id => request(`${login(id)}/retry`, {}),
    cancelLogin: id => request(`${login(id)}/cancel`, {}),
    updateLoginRoute: (id, route) => request(`${login(id)}/route`, { route }),
    resolveDuplicate: (id, decision) => request(`${login(id)}/duplicate`, { decision }),
    subscribeLoginEvents: listener => socket.on(message => {
      if (message.t === 'accounts.login') listener(message.event);
    }),
    onReconnect: listener => socket.onReconnect(listener),
    setRoute: (kind, id, route, options) => request(`${account(kind, id)}/route`, { route, ...options }),
    previewRemove: (kind, id) => request(`${account(kind, id)}/removal`),
    removeAccount: (kind, id) => request(`${account(kind, id)}/remove`, {}),
    purge: (kind, id) => request(`${account(kind, id)}/purge`, { confirm: 'purge' }),
    setDisabled: (kind, id, disabled) => request(`${account(kind, id)}/disabled`, { disabled }),
    setLabel: (kind, id, label) => request(`${account(kind, id)}/label`, { label }),
    setShown: (kind, id, shown) => request(`${account(kind, id)}/shown`, { shown }),
    setMaxRuns: (kind, id, maxRuns) => request(`${account(kind, id)}/max-runs`, { maxRuns }),
    setDisplayGroup: (kind, id, groupId) => request(`${account(kind, id)}/group`, { groupId }),
    confirmInitialPlace: (kind, id, place) => request(`${account(kind, id)}/place`, { place }),
    setActive: (kind, accountId) => request('active', { kind, accountId }),
    setDelegateDefault: (group, accountId) => request('delegate-default', { group, accountId }),
    dedupe: family => request('dedupe', { family }),
    groups: () => request('groups'),
    changeGroup: input => request('groups', input),
    testAccount: (kind, id, signal) => request(`${account(kind, id)}/test`, {}, signal),
    runAction: (kind, id, action, payload) => request(`${account(kind, id)}/actions/${action}`, payload ?? {}),
    models: (kind, id, refresh) => request(`${account(kind, id)}/models?refresh=${refresh ? 1 : 0}`),
    modelMap: (kind, id) => request(`model-map?kind=${kind}&id=${encode(id)}`),
    groupModelMap: tag => request(`model-map?tag=${encode(tag)}`),
    saveGroupModelMap: (tag, models) => request('model-map', { tag, models }),
    previewApiModels: input => request('api-models', input),
    async getEnvironment() {
      if (!topology.snapshot().view) await (initialView ?? topology.reload());
      const { view, error } = topology.snapshot();
      if (!view) throw new Error(error || '无法读取网络配置');
      return view;
    },
    addNodes: async changes => { await change(changes); return null; },
    removeNode: id => change([{ op: 'node.remove', id }]),
    refreshSubscription: id => change([{ op: 'subscription.refresh', id }]),
    removeSubscription: id => change([{ op: 'subscription.remove', id }]),
    async testNodes(ids) {
      writable();
      if (topology.snapshot().testing) throw new Error('正在测速');
      await topology.testNodes(ids);
      const { error } = topology.snapshot();
      if (error) throw new Error(error);
    },
    async vmAction(action) {
      writable();
      if (topology.snapshot().busy || topology.snapshot().review) throw new Error('请先完成上一次修改');
      await topology.run({ action });
      const { error } = topology.snapshot();
      if (error) throw new Error(error);
    },
    vmPolicy: signal => api.vmPolicy(signal),
    saveVmPolicy: policy => api.saveVmPolicy(policy),
    subscribeState(listener) {
      if (lifecycle.signal.aborted) lifecycle = new AbortController();
      let last: TopologyView | undefined;
      const off = topology.subscribe(() => {
        const { view } = topology.snapshot();
        if (view && view !== last) listener(last = view);
      });
      const signal = lifecycle.signal;
      initialView = new Promise<void>(resolve => {
        const finish = () => { offReady(); signal.removeEventListener('abort', finish); resolve(); };
        const offReady = topology.subscribe(() => {
          const { view, error } = topology.snapshot();
          if (view || error) finish();
        });
        signal.addEventListener('abort', finish, { once: true });
      });
      void initialView.then(() => { if (!signal.aborted) initialView = undefined; });
      const disconnect = topology.connect();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let previous = accountStore.getSnapshot();
      const unsubscribe = accountStore.subscribe(() => {
        timer ??= setTimeout(() => {
          timer = undefined;
          const next = accountStore.getSnapshot();
          const old = previous;
          previous = next;
          // 采样、运行数和备注的增量已在展示快照中。涉及路由、认证或成员变化仍重读管理视图。
          const displayOnly = !!old && !!next && old.rows !== next.rows && old.rows.length === next.rows.length
            && old.removed === next.removed && old.families === next.families && old.displayGroups === next.displayGroups
            && old.apiGroups === next.apiGroups && old.delegateDefaults === next.delegateDefaults
            && next.rows.every((row, i) => displayChange(old.rows[i]!, row));
          listener(undefined, displayOnly);
        }, 100);
      });
      return () => {
        clearTimeout(timer); lifecycle.abort(); initialView = undefined; unsubscribe(); off(); disconnect(); index.clear(); rows = undefined;
      };
    },
  };
}
