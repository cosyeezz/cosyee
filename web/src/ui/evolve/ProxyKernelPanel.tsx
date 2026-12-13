// 应用代理「内置内核」档位：内核状态、订阅管理（链接导入 / 粘贴内容、更新、指定内核、删除）、节点列表（选择、测速）。
// 订阅按格式自动选 mihomo 或 Xray；切节点只换网关上游，不重启内核。订阅链接与节点信息是敏感数据，界面只显示主机名。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProxyKernelKind, ProxyKernelState, ProxyKernelView, ProxyNodeView, ProxySubscriptionView } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { Icon } from '../icons/Icon';
import { Button, IconButton, Select, StatusDot, TextField, type SelectOption } from '../kit';

const POLL_MS = 15_000;
const POLL_BUSY_MS = 2000;
const CONFIRM_MS = 3000;

const KERNEL_LABEL: Record<ProxyKernelKind, string> = { mihomo: 'mihomo', xray: 'Xray' };
const KIND_OPTIONS: readonly SelectOption<'auto' | ProxyKernelKind>[] = [
  { value: 'auto', label: '自动' },
  { value: 'mihomo', label: 'mihomo' },
  { value: 'xray', label: 'Xray' },
];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function isProxyKernelView(v: unknown): v is ProxyKernelView {
  const o = v as ProxyKernelView | null;
  return !!o && typeof o === 'object' && Array.isArray(o.subscriptions) && Array.isArray(o.nodes) && Array.isArray(o.kernels);
}

/** 延迟分档：<300 好，<800 一般，其余差 */
export function delayTone(ms: number | null): 'ok' | 'warn' | 'danger' | null {
  if (ms === null) return null;
  return ms < 300 ? 'ok' : ms < 800 ? 'warn' : 'danger';
}

/** 粘贴框内容判定：单行 http(s) 链接按订阅链接导入，其余按订阅正文 */
export function splitImportInput(raw: string): { url: string } | { content: string } | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^https?:\/\/\S+$/i.test(v)) return { url: v };
  return { content: v };
}

function kernelLine(k: ProxyKernelState): { tone: 'ok' | 'warn' | 'danger' | 'muted'; text: string } {
  if (k.installing) return { tone: 'warn', text: '下载中…' };
  if (!k.installed) return { tone: k.error ? 'danger' : 'muted', text: k.error ? '下载失败' : '未安装' };
  if (k.running) return { tone: 'ok', text: '运行中' };
  if (k.error) return { tone: 'danger', text: '已停止' };
  return { tone: 'muted', text: '未启用' };
}

export interface ProxyKernelPanelProps {
  active: boolean;
  /** 还没切到内核档：导入成功后再启用 */
  pending: boolean;
  onActivate: () => Promise<void>;
  onCancel: () => void;
  /** 订阅 / 节点变化后刷新上方的上游状态 */
  onChanged: () => void;
  onNotice: (msg: string) => void;
}

export function ProxyKernelPanel({ active, pending, onActivate, onCancel, onChanged, onNotice }: ProxyKernelPanelProps) {
  const [view, setView] = useState<ProxyKernelView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [multi, setMulti] = useState(false);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(() => {
    api.proxyKernel().then(
      (v) => { if (alive.current) { if (isProxyKernelView(v)) { setView(v); setError(null); } else setError('内核状态格式不对'); } },
      (e) => { if (alive.current) setError(errText(e)); },
    );
  }, []);

  const installing = !!view?.kernels.some((k) => k.installing);
  useEffect(() => {
    if (!active) return;
    return startVisibleInterval(load, installing ? POLL_BUSY_MS : POLL_MS, { immediate: true });
  }, [active, load, installing]);

  useEffect(() => {
    if (!confirmDel) return;
    const t = setTimeout(() => setConfirmDel(null), CONFIRM_MS);
    return () => clearTimeout(t);
  }, [confirmDel]);

  const run = async (key: string, fn: () => Promise<ProxyKernelView>, ok?: string): Promise<boolean> => {
    setFailed(null);
    setBusy(key);
    try {
      const v = await fn();
      if (!alive.current) return true;
      if (isProxyKernelView(v)) setView(v);
      if (ok) onNotice(ok);
      onChanged();
      return true;
    } catch (e) {
      setFailed(key);
      onNotice(errText(e));
      return false;
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const importSub = async (allowDirect = false) => {
    const input = splitImportInput(draft);
    if (!input) { onNotice('请填写订阅链接或粘贴订阅内容'); return; }
    const done = await run('import', () => api.proxyAddSubscription(allowDirect ? { ...input, allowDirect } : input), '已导入订阅');
    if (!done || !alive.current) return;
    setDraft('');
    setMulti(false);
    if (pending) await onActivate();
  };

  if (!view) {
    return <div className="cz-evolve-sec__empty">{error ? `读不到内核状态：${error}` : '读取中…'}</div>;
  }

  const subName = new Map(view.subscriptions.map((s) => [s.id, s.name]));
  const selected = view.nodes.find((n) => n.id === view.selected) ?? null;
  const groups = view.subscriptions.map((s) => ({ sub: s, nodes: view.nodes.filter((n) => n.subId === s.id) }));
  const testable = view.nodes.some((n) => n.localPort !== null);

  const importBox = (
    <div className={`cz-evolve-kernel__import${multi ? ' is-multi' : ''}`}>
      {multi ? (
        <textarea
          className="ui-textarea cz-evolve-kernel__paste"
          rows={5}
          aria-label="订阅内容"
          placeholder="粘贴分享链接（每行一个，vless:// vmess:// trojan:// ss:// hy2:// tuic://）、Clash 配置或 Xray 配置"
          spellCheck={false}
          value={draft}
          disabled={busy === 'import'}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <TextField
          size="sm"
          className="cz-evolve-proxy__url"
          aria-label="订阅链接"
          placeholder="订阅链接 https://…"
          spellCheck={false}
          autoComplete="off"
          value={draft}
          disabled={busy === 'import'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void importSub(); }}
          onPaste={(e) => {
            // 粘进多行内容时自动切到多行框，不丢换行
            const text = e.clipboardData.getData('text');
            if (/\n/.test(text.trim())) { e.preventDefault(); setDraft(text); setMulti(true); }
          }}
        />
      )}
      <div className="cz-evolve-kernel__import-acts">
        {failed === 'import' && ('url' in (splitImportInput(draft) ?? {})) && (
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void importSub(true)}>直连下载</Button>
        )}
        <Button size="sm" variant={pending ? 'primary' : 'neutral'} disabled={busy === 'import' || !draft.trim()} onClick={() => void importSub()}>
          {busy === 'import' ? '导入中…' : pending ? '导入并启用' : '导入'}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy === 'import'} onClick={() => { setMulti(!multi); }}>
          {multi ? '改填链接' : '粘贴内容'}
        </Button>
        {pending && <Button size="sm" variant="ghost" onClick={onCancel}>取消</Button>}
      </div>
    </div>
  );

  return (
    <div className="cz-evolve-kernel">
      <dl className="cz-evolve-proxy__kv">
        <dt>内核</dt>
        <dd>
          {view.kernels.map((k) => {
            const line = kernelLine(k);
            return (
              <span key={k.kind} className="cz-evolve-kernel__core" title={k.error}>
                <StatusDot tone={line.tone} />
                <span>{KERNEL_LABEL[k.kind]}</span>
                {k.version && <span className="cz-evolve-dim cz-evolve-net__mono">{k.version}</span>}
                <span className="cz-evolve-dim">{line.text}</span>
                {!k.installed && !k.installing && (
                  <Button size="sm" variant="ghost" disabled={busy === `install:${k.kind}`} onClick={() => void run(`install:${k.kind}`, () => api.proxyInstallKernel(k.kind))}>
                    {k.error ? '重试' : '下载'}
                  </Button>
                )}
                {!k.installed && !k.installing && (k.error || failed === 'install:' + k.kind) && (
                  <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void run('install:' + k.kind, () => api.proxyInstallKernel(k.kind, true))}>直连下载</Button>
                )}
              </span>
            );
          })}
        </dd>
      </dl>
      {view.kernels.filter((k) => k.error).map((k) => (
        <div key={k.kind} className="cz-evolve-proxy__err cz-evolve-kernel__note">{KERNEL_LABEL[k.kind]}：{k.error}</div>
      ))}
      {view.vaultLocked && (
        <div className="cz-evolve-proxy__warn" role="status">
          <Icon name="lock" size={14} />
          <span>vault 已锁定，读不出订阅，内核无法启动。解锁 vault 后自动恢复。</span>
        </div>
      )}

      <h4 className="cz-evolve-proxy__sub">订阅</h4>
      {view.subscriptions.length > 0 && (
        <ul className="cz-evolve-kernel__subs">
          {view.subscriptions.map((s) => (
            <SubRow
              key={s.id}
              sub={s}
              busy={busy}
              confirming={confirmDel === s.id}
              onKind={(kind) => void run(`kind:${s.id}`, () => api.proxyPatchSubscription(s.id, { kind }), '已切换内核')}
              onUpdate={() => void run(`update:${s.id}`, () => api.proxyUpdateSubscription(s.id), `已更新「${s.name}」`)}
              onRemove={() => {
                if (confirmDel !== s.id) { setConfirmDel(s.id); return; }
                setConfirmDel(null);
                void run(`del:${s.id}`, () => api.proxyRemoveSubscription(s.id), `已删除「${s.name}」`);
              }}
            />
          ))}
        </ul>
      )}
      {importBox}
      <div className="cz-evolve-net__hint">
        {view.storage === 'vault' ? '订阅链接和节点信息加密保存在 vault。' : '订阅链接和节点信息保存在本机（仅当前用户可读），启用 vault 后自动迁入加密存储。'}
        {' '}订阅每 12 小时经当前节点自动更新。
      </div>

      {view.nodes.length > 0 && (
        <>
          <div className="cz-evolve-kernel__nodes-head">
            <h4 className="cz-evolve-proxy__sub">节点</h4>
            <span className="cz-evolve-dim">{selected ? `当前：${selected.name}` : '未选择'}</span>
            <Button
              size="sm"
              variant="ghost"
              className="cz-evolve-proxy__refresh"
              disabled={busy === 'test' || !testable}
              title={testable ? '经各节点请求 generate_204 测延迟' : '内核未运行，无法测速'}
              onClick={() => void run('test', () => api.proxyTestNodes())}
            >
              {busy === 'test' ? '测速中…' : '测速'}
            </Button>
          </div>
          <div className="cz-evolve-kernel__nodes" role="radiogroup" aria-label="代理节点">
            {groups.map(({ sub, nodes }) => (
              <div key={sub.id} className="cz-evolve-kernel__group">
                {groups.length > 1 && <div className="cz-evolve-kernel__group-title">{subName.get(sub.id)}</div>}
                {nodes.map((n) => (
                  <NodeRow
                    key={n.id}
                    node={n}
                    checked={n.id === view.selected}
                    disabled={busy === 'select'}
                    onSelect={() => void run('select', () => api.proxySelectNode(n.id))}
                  />
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function SubRow({ sub, busy, confirming, onKind, onUpdate, onRemove }: {
  sub: ProxySubscriptionView;
  busy: string | null;
  confirming: boolean;
  onKind: (k: 'auto' | ProxyKernelKind) => void;
  onUpdate: () => void;
  onRemove: () => void;
}) {
  const meta = [
    sub.source === 'url' ? sub.host : '粘贴的内容',
    `${sub.nodeCount} 个节点`,
    `${formatAbsoluteTime(sub.updatedAt)} 更新`,
    sub.fetchedVia ? `经${sub.fetchedVia}获取` : null,
  ].filter(Boolean).join(' · ');
  const updating = busy === `update:${sub.id}`;
  return (
    <li className="cz-evolve-kernel__sub">
      <div className="cz-evolve-kernel__sub-main">
        <div className="cz-evolve-kernel__sub-title">
          <span className="cz-evolve-kernel__sub-name">{sub.name}</span>
          {sub.effective && <span className="cz-evolve-tag">{KERNEL_LABEL[sub.effective]}</span>}
        </div>
        <div className="cz-evolve-dim cz-evolve-kernel__sub-meta">{meta}</div>
        {sub.lastError && <div className="cz-evolve-proxy__err cz-evolve-kernel__note">更新失败：{sub.lastError}</div>}
        {sub.errors.length > 0 && (
          <div className="cz-evolve-dim cz-evolve-kernel__note" title={sub.errors.join('\n')}>{sub.errors.length} 条无法解析，已跳过</div>
        )}
      </div>
      <div className="cz-evolve-kernel__sub-acts">
        <Select
          size="sm"
          aria-label={`${sub.name} 使用的内核`}
          options={KIND_OPTIONS}
          value={sub.kind}
          disabled={busy === `kind:${sub.id}`}
          renderValue={(o) => (sub.kind === 'auto' && sub.detected ? `自动（${KERNEL_LABEL[sub.detected]}）` : o?.label)}
          onValueChange={onKind}
        />
        {sub.source === 'url' && (
          <IconButton size="sm" aria-label={`更新 ${sub.name}`} title="重新拉取订阅" disabled={updating} onClick={onUpdate}>
            <Icon name="refresh" size={14} className={updating ? 'is-spinning' : undefined} />
          </IconButton>
        )}
        {confirming ? (
          <Button size="sm" variant="danger" disabled={busy === `del:${sub.id}`} onClick={onRemove}>确认删除</Button>
        ) : (
          <IconButton size="sm" aria-label={`删除 ${sub.name}`} title="删除订阅" onClick={onRemove}>
            <Icon name="trash" size={14} />
          </IconButton>
        )}
      </div>
    </li>
  );
}

function NodeRow({ node, checked, disabled, onSelect }: { node: ProxyNodeView; checked: boolean; disabled: boolean; onSelect: () => void }) {
  const tone = delayTone(node.delayMs);
  const unsupported = node.kernel === null;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      className={`cz-evolve-kernel__node${checked ? ' is-on' : ''}`}
      disabled={disabled || unsupported}
      title={unsupported ? `${node.name}：所在订阅的内核不支持这个节点，可把订阅的内核改为「自动」或 mihomo` : `${node.name}\n${node.type} · ${node.server}:${node.port}`}
      onClick={() => { if (!checked) onSelect(); }}
    >
      <span className="cz-evolve-kernel__radio" aria-hidden />
      <span className="cz-evolve-kernel__node-name">{node.name}</span>
      <span className="cz-evolve-tag is-layer">{node.type}</span>
      <span className={`cz-evolve-kernel__delay${tone ? ` is-${tone}` : ''}`}>
        {unsupported ? '不支持' : node.delayMs !== null ? `${node.delayMs} ms` : node.delayError ?? ''}
      </span>
    </button>
  );
}
