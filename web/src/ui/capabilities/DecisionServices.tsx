import { useEffect, useRef, useState } from 'react';
import type { DecisionEndpoint, DecisionRegistryView, DecisionStatus } from '@cosyee/shared';
import { Button } from '../kit/Button';
import { Select } from '../kit/Select';
import { StatusDot } from '../kit/StatusDot';
import { TextField } from '../kit/TextField';
import './DecisionServices.css';

type Endpoint = DecisionEndpoint & { secret?: string };
type Defaults = DecisionRegistryView['defaults'];
type Draft = { revision: string; endpoints: Endpoint[]; defaults: Defaults };
type Props = {
  read: (signal: AbortSignal) => Promise<DecisionRegistryView>;
  save: (value: Draft, signal: AbortSignal) => Promise<DecisionRegistryView>;
  test: (value: { revision: string; id: string }, signal: AbortSignal) => Promise<{ connected: boolean; registry: DecisionRegistryView }>;
  onDirty?: (dirty: boolean) => void;
};

const protocols = [
  { value: 'jev', label: 'Jev' }, { value: 'gemini', label: 'Google Gemini Decisions' },
  { value: 'decision2', label: 'Decision 2.0' }, { value: 'compatible', label: '兼容协议' },
] as const;
const methods = [
  { value: 'none', label: '无需认证' }, { value: 'bearer', label: 'Bearer' },
  { value: 'api-key', label: 'X-API-Key' }, { value: 'google', label: 'X-Goog-API-Key' },
] as const;
const routes = [
  ['default', '全局默认'], ['discovery', '能力发现'], ['categories', '分类判断'], ['candidates', '候选筛选'],
] as const;
const healthText = {
  unknown: '状态未知', ok: '正常', timeout: '连接超时', invalid: '响应无效', unavailable: '服务不可用', unauthorized: '认证失败',
};

function Usage({ status }: { status?: DecisionStatus }) {
  const health = status?.health ?? 'unknown';
  return <div className="decision-services__row">
    <span><StatusDot tone={health === 'unknown' ? 'muted' : health === 'ok' ? 'ok' : 'danger'} /> {healthText[health]}</span>
    <span>请求 {status?.requests ?? '—'} · 成功 {status?.succeeded ?? '—'} · 失败 {status?.failed ?? '—'}</span>
    <span>输入 {status?.input ?? '—'} · 输出 {status?.output ?? '—'}</span>
    {status?.latencyMs != null && <span>耗时 {status.latencyMs} ms</span>}
    {status?.lastAt != null && <span>最近请求 {new Date(status.lastAt).toLocaleString()}</span>}
  </div>;
}

function issue(e: Endpoint) {
  if (!e.label.trim()) return '请填写服务名称';
  let url: URL;
  try { url = new URL(e.url); } catch { return '请填写完整的服务地址'; }
  if (url.username || url.password || url.search || url.hash) return '地址不能包含凭据、查询参数或片段';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    return '非本机地址必须使用 HTTPS';
  }
  if (!e.model.trim()) return '请填写模型';
  if (e.auth !== 'none' && !(e.secret ? e.secret.trim() : e.configured)) return '请为当前地址、协议和认证方式填写密钥';
  if (!Number.isInteger(e.timeoutMs) || e.timeoutMs < 20 || e.timeoutMs > 60000) return '超时须为 20–60000 毫秒的整数';
  if (!(e.threshold >= 0 && e.threshold <= 1)) return '阈值须在 0–1 之间';
}

function credentialNote(mode: DecisionRegistryView['credentialMode'], storage: DecisionEndpoint['credentialStorage']) {
  const policy = mode === 'local-vault' ? '新密钥由本机隐私库密封，仅存本机，不创建同步条目。'
    : mode === 'memory' ? '未启用隐私库，新密钥仅存于服务进程内，重启后需重填。'
    : mode === 'locked' ? '隐私库已锁定、正在恢复或不可用。决策服务和配置修改已暂停，可刷新状态重查。'
    : '新密钥的存放方式未知。';
  if (!storage || storage === mode) return policy;
  if (storage === 'local-vault') return policy + '当前密钥由本机隐私库密封。';
  return policy + '当前密钥仅存于服务进程内，重启后需重填。' +
    (mode === 'local-vault' ? '启用隐私库不会自动保存旧密钥，可重填后保存。' : '');
}

type Action = 'read' | 'save' | 'test';
const progress = { read: '正在读取…', save: '正在保存…', test: '正在测试连接…' };

export function DecisionServices({ read, save, test, onDirty }: Props) {
  const [saved, setSaved] = useState<DecisionRegistryView>();
  const [draft, setDraft] = useState<Draft>();
  const [storage, setStorage] = useState(new Map<string, DecisionEndpoint['credentialStorage']>());
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState<Action | null>('read');
  const [stale, setStale] = useState(false);
  const [message, setMessage] = useState('');
  const active = useRef<AbortController | null>(null);
  const dirtyRef = useRef(onDirty);
  const item = draft?.endpoints.find(e => e.id === selected) ?? draft?.endpoints[0];
  const dirty = !!draft && !!saved && (draft.endpoints.length !== saved.endpoints.length ||
    draft.endpoints.some((e, i) => e !== saved.endpoints[i] && (e.secret !== undefined ||
      (Object.keys(saved.endpoints[i]) as (keyof DecisionEndpoint)[]).some(k => e[k] !== saved.endpoints[i][k]))) ||
    routes.some(([k]) => draft.defaults[k] !== saved.defaults[k]));

  useEffect(() => { dirtyRef.current = onDirty; }, [onDirty]);
  useEffect(() => { dirtyRef.current?.(dirty); }, [dirty]);

  const paused = saved?.credentialMode === 'locked' || !!saved?.storageError;
  async function run(action: Action, discard = false) {
    if (active.current || (action !== 'read' && paused)) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(action);
    setMessage('');
    try {
      let view: DecisionRegistryView;
      let result = '';
      if (action === 'read') view = await read(signal);
      else if (action === 'save' && draft && dirty && !stale) {
        view = await save(draft, signal);
        result = '已保存';
      } else if (action === 'test' && saved && item && !issue(item) && !dirty && !stale) {
        const response = await test({ id: item.id, revision: saved.revision }, signal);
        if (signal.aborted) return;
        view = response.registry;
        if (view.revision !== saved.revision) {
          setStale(true);
          setMessage('测试期间配置已更改，请重新读取。');
          return;
        }
        result = response.connected ? '连接成功' : '连接失败';
      } else return;
      if (signal.aborted) return;
      // A status refresh must never rebase edits (especially secrets) onto another revision.
      if (action === 'read' && !discard && dirty && saved) {
        const changed = view.revision !== saved.revision || view.storageError;
        setSaved({ ...saved, credentialMode: view.credentialMode, storageError: view.storageError,
          status: changed ? saved.status : view.status });
        if (changed || stale) {
          setStale(true);
          setMessage('配置已更改，已保留草稿。请重新读取后再编辑。');
        } else {
          setStorage(new Map(view.endpoints.map(e => [e.id, e.credentialStorage])));
        }
        return;
      }
      // Display-only metadata and response credentials never enter the next save.
      setStorage(new Map(view.endpoints.map(e => [e.id, e.credentialStorage])));
      const endpoints = view.endpoints.map(({ id, label, protocol, auth, url, model, timeoutMs, threshold, configured }) =>
        ({ id, label, protocol, auth, url, model, timeoutMs, threshold, configured }));
      setSaved({ ...view, endpoints });
      setDraft({ revision: view.revision, endpoints, defaults: view.defaults });
      setStale(false);
      setMessage(result);
    } catch (error) {
      if (signal.aborted) return;
      const status = (error as { status?: number } | null)?.status;
      if (status === 409 || (action === 'test' && status === 400)) {
        setStale(true);
        setMessage(status === 409 ? '配置已被修改，请重新读取后再编辑。' : '配置可能已过期，请重新读取并检查协议。');
      } else if (status === 401 || status === 403 || status === 423) {
        setMessage('权限不足，请在本机确认访问权限后重试。');
      } else {
        setMessage(action === 'read' ? '读取失败，请重试。' : action === 'save' ? '保存失败，请检查配置后重试。' : '测试失败，请检查配置或刷新状态。');
      }
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setBusy(null);
      }
    }
  }

  // The parent remounts on scope changes. A new callback identity must not discard edits.
  useEffect(() => {
    void run('read');
    return () => {
      active.current?.abort();
      active.current = null;
      dirtyRef.current?.(false);
    };
  }, []);

  if (!draft || !saved) return <div className="decision-services__row">
    <span role="status">{busy ? progress[busy] : message}</span>
    {!busy && <Button onClick={() => run('read')}>重新读取</Button>}
  </div>;

  if (saved.storageError) return <div role="alert" className="decision-services__row">
    决策服务配置无法读取。已保留原文件，暂停外发和配置写入。能力发现仍可使用本地检索。
    <Button loading={busy === 'read'} onClick={() => run('read')}>重新读取</Button>
  </div>;

  const locked = !!busy || stale || paused;
  const options = draft.endpoints.map((e, i) => ({ value: e.id, label: `${i + 1} · ${e.label.trim() || '未命名'}` }));
  const invalid = draft.endpoints.findIndex(e => issue(e));
  function change(next: Draft) {
    if (active.current || locked) return;
    setMessage('');
    setDraft(next);
  }
  function edit(update: Partial<Endpoint>) {
    if (!item || !draft) return;
    const next = { ...item, ...update };
    // Invalidate both credential sources, even if the user later switches back.
    if (next.url !== item.url || next.auth !== item.auth || next.protocol !== item.protocol) {
      next.configured = false;
      delete next.secret;
    }
    if (!next.secret) delete next.secret;
    change({ ...draft, endpoints: draft.endpoints.map(e => e === item ? next : e) });
  }
  function add() {
    if (!draft) return;
    const id = `svc-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`;
    const next: Endpoint = { id, label: '', url: '', model: '', protocol: 'jev', auth: 'bearer', configured: false, timeoutMs: 10000, threshold: 0.5 };
    change({ ...draft, endpoints: [...draft.endpoints, next] });
    setSelected(id);
  }
  function remove() {
    if (!item || !draft) return;
    const defaults = { ...draft.defaults };
    for (const [key] of routes) if (defaults[key] === item.id) delete defaults[key];
    change({ ...draft, defaults, endpoints: draft.endpoints.filter(e => e !== item) });
    setSelected('');
  }
  return <div className="decision-services" aria-busy={!!busy}>
    <div className="decision-services__note">
      {credentialNote(saved.credentialMode, item?.configured ? storage.get(item.id) : undefined)}
      能力发现需要外发时，须另按作用域授权。
    </div>
    <div className="decision-services__row">
      {item ? <Select aria-label="当前服务" className="decision-services__grow" value={item.id} options={options} disabled={!!busy}
        onValueChange={id => { setSelected(id); if (!stale) setMessage(''); }} /> : <span>尚未配置服务</span>}
      <Button disabled={locked || options.length >= 40} onClick={add}>添加服务</Button>
      {item && <Button variant="danger" disabled={locked} onClick={remove}>删除服务</Button>}
    </div>
    {item && <div key={item.id} className="decision-services__grid">
      <label>服务名称<TextField disabled={locked} maxLength={100} value={item.label} onChange={e => edit({ label: e.target.value })} /></label>
      <label>协议<Select aria-label="协议" disabled={locked} value={item.protocol} options={protocols} onValueChange={protocol => edit({ protocol })} /></label>
      <label className="decision-services__wide">完整地址<TextField disabled={locked} autoComplete="off" spellCheck={false} maxLength={2047} value={item.url} placeholder="https://" onChange={e => edit({ url: e.target.value })} /></label>
      <label>模型<TextField disabled={locked} maxLength={256} value={item.model} onChange={e => edit({ model: e.target.value })} /></label>
      <label>认证方式<Select aria-label="认证方式" disabled={locked} options={methods} value={item.auth} onValueChange={auth => edit({ auth })} /></label>
      {item.auth !== 'none' && <label className="decision-services__wide">密钥<TextField type="password" autoComplete="new-password" spellCheck={false} disabled={locked} maxLength={8192}
        value={item.secret ?? ''} placeholder={item.configured ? '已配置，留空不变' : '请输入密钥'} onChange={e => edit({ secret: e.target.value })} /></label>}
      <label>超时（毫秒）<TextField type="number" min={20} max={60000} disabled={locked} value={Number.isNaN(item.timeoutMs) ? '' : item.timeoutMs} onChange={e => edit({ timeoutMs: e.target.valueAsNumber })} /></label>
      <label>判断阈值<TextField type="number" min={0} max={1} step="any" disabled={locked} value={Number.isNaN(item.threshold) ? '' : item.threshold} onChange={e => edit({ threshold: e.target.valueAsNumber })} /></label>
    </div>}
    {item && <>
      <Usage status={saved.endpoints.some(e => e.id === item.id && e.model === item.model && e.url === item.url &&
        e.auth === item.auth && e.protocol === item.protocol && e.configured === item.configured && !item.secret) ? saved.status[item.id] : undefined} />
      <div className="decision-services__row">
        <Button disabled={locked || dirty || !!issue(item)} onClick={() => run('test')}>测试连接</Button>
        <span className="decision-services__note">仅测试已保存的服务，发送固定样本，可能收费。</span>
      </div>
      <div className="decision-services__grid decision-services__routes">
        {routes.map(([key, title]) => {
          const inherit = key === 'default' ? '不使用' : key !== 'discovery' && draft.defaults.discovery ? '继承能力发现' : '继承全局默认';
          return <label key={key}>{title}<Select aria-label={title} disabled={locked} value={draft.defaults[key] ?? '-'}
            options={[{ value: '-', label: inherit }, ...options]} onValueChange={id => {
              const defaults = { ...draft.defaults };
              if (id === '-') delete defaults[key];
              else defaults[key] = id;
              change({ ...draft, defaults });
            }} /></label>;
        })}
      </div>
    </>}
    <div className="decision-services__row decision-services__footer">
      <span role="status">{busy ? progress[busy] : message || (invalid >= 0 ? `服务 ${invalid + 1}：${issue(draft.endpoints[invalid])}` : dirty ? '有未保存的修改' : '')}</span>
      {dirty && <Button variant="ghost" disabled={!!busy} onClick={() => run('read', true)}>放弃修改并重新读取</Button>}
      <Button variant="ghost" disabled={!!busy} onClick={() => run('read')}>刷新状态</Button>
      <Button variant="primary" disabled={locked || !dirty || invalid >= 0} onClick={() => run('save')}>保存配置</Button>
    </div>
  </div>;
}
