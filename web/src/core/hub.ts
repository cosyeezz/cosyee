import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { sha256Js } from './twofa/totp';
import { uuid } from './browser';
import { BLOCK_LABEL, MEMBER_LABEL, ROLE_LABEL, STAGES,
  type FlowEntry, type HubAction, type HubItem, type SendTarget, type Workspace } from '../ui/hub/types';

export interface HubSnapshot {
  revision: number;
  items: HubItem[];
  flow: FlowEntry[];
  workspaces: Workspace[];
}

type Write = { text: string; target: SendTarget } | { action: HubAction };
// 目标和卡片字段顺序不影响重试；原文（含空白）和所有字段值仍参与比对。
function signature(body: Write) {
  return JSON.stringify(body, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

// 完整规范签名（含目标、卡 key、原文）取固定长度摘要，不在拒绝表中积累原文。
// 同步计算，避免在占用写锁前引入异步窗口；本地索引不代替服务端重放校验。
function conflictKey(sig: string) {
  return Array.from(sha256Js(new TextEncoder().encode(sig)), byte => byte.toString(16).padStart(2, '0')).join('');
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => typeof v === 'string';
const key = (v: unknown) => typeof v === 'string' && !!v.trim();
const itemId = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const strings = (v: unknown) => Array.isArray(v) && v.every(text);

type Row = Record<string, unknown>;
const stage = (v: unknown) => STAGES.some(s => s.id === v);
const labelled = (labels: object, v: unknown) => typeof v === 'string' && Object.hasOwn(labels, v);

// 只在单份快照的对应集合内判重，不跨任务、工作空间和会话流共享主键。
function rows(value: unknown, valid: (row: Row) => boolean, primary?: 'id' | 'key') {
  if (!Array.isArray(value)) return false;
  const seen = primary ? new Set<unknown>() : undefined;
  for (const row of value) {
    if (!record(row) || !valid(row)) return false;
    if (primary && seen) {
      if (seen.has(row[primary])) return false;
      seen.add(row[primary]);
    }
  }
  return true;
}

function validTask(t: unknown) {
  return record(t) && stage(t.stage) && (t.skipped === undefined || (Array.isArray(t.skipped) && t.skipped.every(stage)))
    && rows(t.blocks, b => key(b.id) && text(b.title) && labelled(BLOCK_LABEL, b.state) && strings(b.deps) && strings(b.files)
      && (b.owner === undefined || text(b.owner)) && (b.note === undefined || text(b.note))
      && (b.returns === undefined || Number.isFinite(b.returns)) && (b.independentTest === undefined || typeof b.independentTest === 'boolean'))
    && rows(t.members, m => key(m.id) && text(m.name) && labelled(ROLE_LABEL, m.role) && labelled(MEMBER_LABEL, m.status)
      && (m.tier === 'A' || m.tier === 'B' || m.tier === 'C' || m.tier === 'J') && text(m.doing)
      && (m.blockId === undefined || text(m.blockId)))
    && rows(t.modules, m => key(m.id) && text(m.name) && Number.isFinite(m.x) && Number.isFinite(m.y)
      && (m.change === 'none' || m.change === 'changed' || m.change === 'new'))
    && rows(t.edges, e => text(e.from) && text(e.to))
    && rows(t.revisions, r => Number.isFinite(r.version) && text(r.what) && text(r.why) && strings(r.affects)
      && typeof r.meaningChanged === 'boolean' && text(r.see))
    && rows(t.messages, m => key(m.id) && text(m.from) && text(m.to) && text(m.text) && text(m.at))
    && rows(t.log, l => text(l.at) && text(l.text));
}

function validFlow(row: Row) {
  if (!key(row.key) || (row.settled !== undefined && !text(row.settled))
    || (row.itemId !== undefined && !itemId(row.itemId))) return false;
  switch (row.kind) {
    case 'user': return text(row.text);
    case 'front': return (row.text === undefined || text(row.text)) && (row.receipts === undefined
      || rows(row.receipts, r => text(r.title) && text(r.how) && (r.id === undefined || itemId(r.id))
        && (r.machine === undefined || text(r.machine))));
    case 'notice': return text(row.text) && (row.tone === 'info' || row.tone === 'ok' || row.tone === 'warn');
    case 'result': return itemId(row.itemId);
    case 'choose': return text(row.question) && rows(row.candidates, c => itemId(c.id) && text(c.title));
    case 'match': return key(row.workspaceId) && text(row.text) && Number.isFinite(row.confidence) && Number.isFinite(row.seconds);
    case 'intent': return itemId(row.itemId) && text(row.goal) && strings(row.effects) && Number.isFinite(row.seconds);
    case 'decide': return itemId(row.itemId) && text(row.question)
      && rows(row.options, o => key(o.id) && text(o.label) && text(o.effect)
        && (o.danger === undefined || typeof o.danger === 'boolean'));
    case 'deliver': return itemId(row.itemId) && text(row.summary) && strings(row.alsoPushed)
      && strings(row.unverified) && strings(row.choices);
    default: return false;
  }
}

function validSnapshot(data: unknown): data is HubSnapshot {
  return record(data) && typeof data.revision === 'number' && Number.isSafeInteger(data.revision) && data.revision >= 0
    && rows(data.items, i => itemId(i.id) && text(i.title) && (i.task === undefined || validTask(i.task))
      && text(i.machine) && text(i.meta) && (i.canReply === undefined || typeof i.canReply === 'boolean')
      && (i.state === 'attention' || i.state === 'running' || i.state === 'done' || i.state === 'failed'), 'id')
    && rows(data.flow, validFlow, 'key')
    && rows(data.workspaces, w => key(w.id) && text(w.name)
      && text(w.path) && text(w.description) && strings(w.aliases) && typeof w.disabled === 'boolean' && text(w.lastUsed), 'id');
}

class HttpFailure extends Error {
  constructor(readonly status: number) { super(); }
}

async function request(controller: AbortController, body?: Write & { clientId: string }): Promise<HubSnapshot> {
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const path = !body ? '' : 'action' in body ? '/action' : '/send';
    const response = await fetch(`/api/hub${path}`, {
      method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new HttpFailure(response.status);
    const data: unknown = await response.json();
    if (!validSnapshot(data)) throw new Error('无效管家快照');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function writeError(error: unknown) {
  if (error instanceof HttpFailure) {
    if (error.status === 409) return '任务或操作已变化，请核对最新内容。';
    if (error.status === 403) return '不允许此操作，请核对工作空间或任务。';
    if (error.status === 400) return '请求有误，请检查输入。';
  }
  return '提交结果未确认，请用原内容和目标重试。';
}

// MainApp 持有，退出管家停止读；同一身份切回时保留未确认操作，不能因重连换号。
export function useHub(enabled: boolean, reconnectEpoch: number, identity: string | undefined) {
  const [snapshot, setSnapshot] = useState<HubSnapshot>();
  // ref 同步拦截上次渲染留下的回调；只有新 GET 可以解除只读，迟到的 POST 不行。
  const blocked = useRef(false);
  const [blockReason, setBlockReason] = useState('');
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [failedText, setFailedText] = useState<string>();
  const [busy, setBusy] = useState(false);
  const writing = useRef<AbortController | null>(null);
  const pending = useRef(new Map<string, string>());
  // 被拒操作单独记摘要与原号，不按条数淘汰，成功或切换身份时清除。
  const conflicts = useRef(new Map<string, string>());
  const refresh = useRef<(() => void) | null>(null);
  const version = useRef(-1);
  // 每次切换都换代，A → B → A 或关后重开也不复活旧回调。仅提交后的渲染可激活。
  const generation = useMemo(() => enabled && identity ? Symbol() : null, [enabled, identity]);
  const active = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    active.current = generation;
    return () => { active.current = null; };
  }, [generation]);
  const canSubmit = () => generation !== null && active.current === generation && !blocked.current;

  useLayoutEffect(() => {
    blocked.current = false;
    setBlockReason('');
    version.current = -1;
    setSnapshot(undefined);
    setReadError('');
    setError('');
    setFailedText(undefined);
    setBusy(false);
    return () => {
      refresh.current = null;
      writing.current?.abort();
      writing.current = null;
      pending.current.clear();
      conflicts.current.clear();
    };
  }, [identity]);

  function apply(next: HubSnapshot, refreshed = false) {
    if (next.revision < version.current) return;
    if (refreshed && blocked.current) {
      blocked.current = false;
      setBlockReason('');
    }
    if (!blocked.current) setReadError('');
    if (next.revision === version.current) return;
    version.current = next.revision;
    setSnapshot(next);
  }

  useLayoutEffect(() => {
    if (!enabled || !identity) return;
    let active: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      active?.abort();
      active = undefined;
    };
    const load = () => {
      stop();
      if (document.hidden) return;
      const controller = new AbortController();
      active = controller;
      const before = version.current;
      void request(controller).then(data => {
        if (active === controller) apply(data, true);
      }, e => {
        if (active !== controller) return;
        if (e instanceof HttpFailure && [401, 403, 503].includes(e.status)) {
          blocked.current = true;
          setReadError('');
          setBlockReason(e.status === 503 ? '管家服务暂不可用，已暂停提交，稍后自动重试。'
            : '无法访问管家，已暂停提交，请使用本机已登录的界面。');
        } else if (!blocked.current && before === version.current) {
          setReadError('未能刷新管家，内容可能已过期，稍后自动重试。');
        }
      }).finally(() => {
        if (active === controller) timer = setTimeout(load, 10_000);
      });
    };
    refresh.current = load;
    document.addEventListener('visibilitychange', load);
    load();
    return () => {
      stop();
      refresh.current = null;
      document.removeEventListener('visibilitychange', load);
    };
  }, [enabled, identity, reconnectEpoch]);

  async function submit(body: Write): Promise<boolean> {
    if (!canSubmit() || writing.current) return false;
    const sig = signature(body);
    const ids = pending.current;
    const rejected = conflicts.current;
    const key = conflictKey(sig);
    const known = ids.get(sig) ?? rejected.get(key);
    // 只限制新号。满额时被拒操作仍可按原号核对，若再超时则继续由拒绝表保号。
    if (!known && ids.size >= 32) {
      setError('待核对的操作过多，请先用原内容重试。');
      return false;
    }
    const clientId = known ?? uuid();
    if (ids.size < 32) ids.set(sig, clientId);
    const controller = new AbortController();
    writing.current = controller;
    setBusy(true);
    setError('');
    try {
      const data = await request(controller, { clientId, ...body });
      if (writing.current !== controller) return false;
      ids.delete(sig);
      rejected.delete(key);
      setFailedText(undefined);
      apply(data);
      return true;
    } catch (e) {
      if (writing.current !== controller) return false;
      if (e instanceof HttpFailure && [400, 403, 409].includes(e.status)) {
        ids.delete(sig);
        rejected.set(key, clientId);
      }
      // 刷新后原卡可能已被其他客户端处理，仍须能取回纠正或返工原文。
      setFailedText('text' in body ? body.text : 'text' in body.action ? body.action.text : undefined);
      setError(writeError(e));
      refresh.current?.();
      return false;
    } finally {
      if (writing.current === controller) {
        writing.current = null;
        setBusy(false);
      }
    }
  }

  function send(text: string, target: SendTarget) { return submit({ text, target }); }
  function action(a: HubAction) {
    if (!canSubmit()) return Promise.resolve(false);
    if (a.type === 'workspace' || a.type === 'match' || (a.type === 'deliver' && a.op === 'merge-push')) {
      setError('当前管家不支持此操作。');
      return Promise.resolve(false);
    }
    return submit({ action: a });
  }
  return { snapshot, busy, failedText, error: blockReason || error || readError,
    writable: enabled && !!identity && !!snapshot && !blockReason, send, action,
    reply: (itemId: number, text: string) => send(text, { kind: 'task', itemId }) };
}
