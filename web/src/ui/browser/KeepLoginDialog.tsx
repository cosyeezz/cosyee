// 内置浏览器「保持登录」管理弹窗：查看定期保活站点状态、添加网址、立即检查、删除。
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { KeepLoginInput, KeepLoginItem, ServerMsg } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Badge, Button, Dialog, IconButton, TextField } from '../kit';
import './KeepLoginDialog.css';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface KeepLoginDialogClient {
  list(profile?: string): Promise<{ items: KeepLoginItem[] }>;
  upsert(input: KeepLoginInput): Promise<KeepLoginItem>;
  remove(id: string): Promise<unknown>;
  check(id: string): Promise<KeepLoginItem>;
  subscribe(l: (m: ServerMsg) => void): () => void;
}

const defaultClient: KeepLoginDialogClient = {
  list: (p) => api.keepLoginList(p),
  upsert: (i) => api.keepLoginUpsert(i),
  remove: (id) => api.keepLoginDelete(id),
  check: (id) => api.keepLoginCheck(id),
  subscribe: (l) => socket.on(l),
};

function formatCheckTime(ts?: number): string {
  if (!ts) return '未检查';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatExpiry(ts?: number): string | null {
  if (!ts) return null;
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return '已过期';
  const days = Math.ceil(diffMs / 86_400_000);
  if (days <= 60) return `${days} 天后`;
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function statusMeta(item: KeepLoginItem): { cls: string; label: string } {
  switch (item.lastResult) {
    case 'ok': return { cls: 'is-ok', label: '正常' };
    case 'logged_out': return { cls: 'is-danger', label: '需登录' };
    case 'risk': return { cls: 'is-warn', label: '风控退避' };
    case 'error': return { cls: 'is-muted', label: '检查失败' };
    default: return { cls: 'is-muted', label: '未检查' };
  }
}

export interface KeepLoginDialogProps {
  profile: string;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
  client?: KeepLoginDialogClient;
}

export function KeepLoginDialog({ profile, onClose, onOpenUrl, client = defaultClient }: KeepLoginDialogProps) {
  const [items, setItems] = useState<KeepLoginItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const r = await client.list(profile);
      setItems(r.items ?? []);
      setError(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [client, profile]);

  useEffect(() => {
    setLoading(true);
    void reload();
    return client.subscribe((m) => {
      if (m.t === 'browser.login.changed' || m.t === 'browser.login') {
        void reload();
      }
    });
  }, [client, reload]);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    const raw = url.trim();
    if (!raw || adding) return;
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    setAdding(true);
    setError(null);
    try {
      await client.upsert({ profile, url: normalized, name: name.trim() || undefined, source: 'manual', enabled: true });
      setUrl('');
      setName('');
      await reload();
    } catch (err) {
      setError(errText(err));
    } finally {
      setAdding(false);
    }
  };

  const handleCheck = async (id: string) => {
    setCheckingId(id);
    setError(null);
    try {
      const updated = await client.check(id);
      setItems((prev) => prev.map((x) => (x.id === id ? updated : x)));
    } catch (err) {
      setError(errText(err));
    } finally {
      setCheckingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setError(null);
    try {
      await client.remove(id);
      setItems((prev) => prev.filter((x) => x.id !== id));
    } catch (err) {
      setError(errText(err));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <Dialog title="保持登录" size="md" dismiss="outside" onClose={onClose}>
      <div className="cz-kldlg">
        <p className="cz-kldlg__hint">
          后台定期用隐藏标签访问下列网址以续期登录态；掉线时会在顶部提醒。
        </p>

        <form className="cz-kldlg__add" onSubmit={(e) => void handleAdd(e)}>
          <TextField
            size="sm"
            className="cz-kldlg__url"
            placeholder="https://example.com"
            aria-label="网址"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={adding}
          />
          <TextField
            size="sm"
            className="cz-kldlg__name"
            placeholder="名称（可选）"
            aria-label="名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={adding}
          />
          <Button type="submit" size="sm" variant="primary" loading={adding} disabled={!url.trim()}>
            添加
          </Button>
        </form>

        {error && <div className="cz-kldlg__err" role="alert">{error}</div>}

        {loading ? (
          <div className="cz-kldlg__empty">正在加载…</div>
        ) : items.length === 0 ? (
          <div className="cz-kldlg__empty">当前身份还没有需要保持登录的网址</div>
        ) : (
          <ul className="cz-kldlg__list" aria-label="保持登录列表">
            {items.map((item) => {
              const st = statusMeta(item);
              const exp = formatExpiry(item.cookieExpiresAt);
              const busy = checkingId === item.id || deletingId === item.id;
              return (
                <li key={item.id} className="cz-kldlg__row">
                  <span className={`cz-kldlg__dot ${st.cls}`} title={st.label} aria-label={st.label} />
                  <div className="cz-kldlg__info">
                    <div className="cz-kldlg__top">
                      <button
                        type="button"
                        className="cz-kldlg__link"
                        title={`在浏览器中打开 ${item.url}`}
                        onClick={() => onOpenUrl(item.url)}
                      >
                        {item.name || item.expectHost || item.url}
                      </button>
                      {item.source === 'mail' && <Badge variant="neutral">邮箱</Badge>}
                      {item.lastResult === 'logged_out' && <Badge variant="danger">需登录</Badge>}
                      {item.lastResult === 'risk' && <Badge variant="warn">风控</Badge>}
                    </div>
                    <div className="cz-kldlg__sub" title={item.url}>{item.url}</div>
                    <div className="cz-kldlg__meta">
                      上次检查：{formatCheckTime(item.lastCheckAt)}
                      {exp ? ` · 预计过期：${exp}` : ''}
                      {item.error ? ` · ${item.error}` : ''}
                    </div>
                  </div>
                  <div className="cz-kldlg__ops">
                    <IconButton
                      size="sm"
                      title="立即检查"
                      aria-label={`立即检查 ${item.name || item.url}`}
                      disabled={busy}
                      onClick={() => void handleCheck(item.id)}
                    >
                      <Icon name="refresh" size={13} />
                    </IconButton>
                    <IconButton
                      size="sm"
                      title="删除"
                      aria-label={`删除 ${item.name || item.url}`}
                      disabled={busy}
                      onClick={() => void handleDelete(item.id)}
                    >
                      <Icon name="trash" size={13} />
                    </IconButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
