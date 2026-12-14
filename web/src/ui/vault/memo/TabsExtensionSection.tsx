// 保险箱设置 ·「Chrome 扩展」：生成配对码、已配对的 Chrome 用户、共享给、闲置门槛与不发正文的站点
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { TabsPairCodeResponse, TabsProfile, TabsUpdateProfileRequest } from '@cosyee/shared';
import { TABS_DEFAULT_THRESHOLD_DAYS } from '@cosyee/shared';
import { Button, Chip, Select, StatusDot, TextField } from '../../kit';
import { api } from '../../../core/api';
import { copyText } from '../../../core/browser';
import { Icon } from '../../icons/Icon';
import './TabsExtensionSection.css';

export interface TabsWebClient {
  pairCode(): Promise<TabsPairCodeResponse>;
  profiles(): Promise<TabsProfile[]>;
  updateProfile(id: string, patch: TabsUpdateProfileRequest): Promise<TabsProfile>;
  deletePairing(id: string): Promise<void>;
}

export const defaultTabsClient: TabsWebClient = {
  pairCode: () => api.tabsPairCode(),
  profiles: async () => (await api.tabsProfiles()).profiles,
  updateProfile: async (id, patch) => (await api.tabsUpdateProfile(id, patch)).profile,
  deletePairing: async (id) => {
    await api.tabsDeletePairing(id);
  },
};

/** 扩展每 30 分钟检查一次标签；在这个时间内连过就算在线 */
const ONLINE_MS = 35 * 60_000;
const POLL_MS = 4000;
const THRESHOLD_OPTIONS = [
  { value: '3', label: '3 天' },
  { value: '7', label: '7 天' },
  { value: '14', label: '14 天' },
  { value: '30', label: '30 天' },
  { value: 'off', label: '不自动归档' },
];

const errText = (e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  return /VAULT_DISABLED/.test(msg) ? '保险箱还没启用，先在工具箱「保险箱」里启用' : msg;
};

function seenText(at: number | null, now: number): string {
  if (at == null) return '还没连上';
  const d = Math.max(0, now - at);
  if (d < 60_000) return '刚刚在线';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前在线`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前在线`;
  return `${Math.floor(d / 86_400_000)} 天前在线`;
}

/** 输入框里的网址或域名 → 站点（小写主机名，去掉 www.） */
export function normalizeSite(input: string): string | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  let host = raw;
  try {
    host = new URL(raw.includes('://') ? raw : `http://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

const fmtCountdown = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export interface TabsExtensionSectionProps {
  client?: TabsWebClient;
  onToast: (msg: string) => void;
  /** 区块标题；null 时不渲染标题（工具箱「Chrome 扩展」面板里由外层步骤标题代替） */
  title?: string | null;
}

export function TabsExtensionSection({ client = defaultTabsClient, onToast, title = 'Chrome 扩展' }: TabsExtensionSectionProps) {
  const [profiles, setProfiles] = useState<TabsProfile[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [code, setCode] = useState<TabsPairCodeResponse | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const pairedBefore = useRef<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const list = await client.profiles();
      setProfiles(list);
      setLoadErr(null);
      return list;
    } catch (e) {
      setLoadErr(errText(e));
      return null;
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  // 有配对码时每秒走倒计时，并轮询是否有新配对
  useEffect(() => {
    if (!code) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const poll = window.setInterval(() => {
      void load().then((list) => {
        if (!list) return;
        const fresh = list.flatMap((p) => p.pairings.map((x) => ({ p, x }))).find(({ x }) => !pairedBefore.current.has(x.id));
        if (fresh) {
          setCode(null);
          onToast(`已配对：${fresh.p.name}`);
        }
      });
    }, POLL_MS);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [code, load, onToast]);

  useEffect(() => {
    if (code && now >= code.expiresAt) setCode(null);
  }, [code, now]);

  const genCode = async () => {
    setBusy('code');
    try {
      pairedBefore.current = new Set((profiles ?? []).flatMap((p) => p.pairings.map((x) => x.id)));
      const c = await client.pairCode();
      setNow(Date.now());
      setCode(c);
    } catch (e) {
      onToast(`生成配对码失败：${errText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const update = async (id: string, patch: TabsUpdateProfileRequest) => {
    const prev = profiles;
    setProfiles((list) => list?.map((p) => (p.id === id ? { ...p, ...patch } : p)) ?? list);
    try {
      const saved = await client.updateProfile(id, patch);
      setProfiles((list) => list?.map((p) => (p.id === id ? saved : p)) ?? list);
    } catch (e) {
      setProfiles(prev);
      onToast(`保存失败：${errText(e)}`);
    }
  };

  const revoke = async (p: TabsProfile) => {
    setBusy(`revoke-${p.id}`);
    try {
      for (const x of p.pairings) await client.deletePairing(x.id);
      await load();
      onToast(`已吊销 ${p.name} 的扩展连接`);
    } catch (e) {
      onToast(`吊销失败：${errText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="cz-vault-settings__group" aria-labelledby={title === null ? undefined : 'vault-set-tabs'}>
      {title !== null && (
        <h3 id="vault-set-tabs" className="cz-vault-settings__group-title">
          {title}
        </h3>
      )}
      <p className="cz-vault-settings__desc">
        扩展会把闲置标签归档到这里、整理书签栏。它只能存取标签归档，读不到保险箱里的其他内容；每个 Chrome 用户默认只看到自己的归档。
      </p>

      {code ? (
        <div className="cz-tabs-ext__pair" aria-live="polite">
          <span className="cz-tabs-ext__code" aria-label={`配对码 ${code.code.split('').join(' ')}`}>
            {code.code.slice(0, 3)}
            <span className="cz-tabs-ext__code-gap" />
            {code.code.slice(3)}
          </span>
          <span className="cz-tabs-ext__pair-hint">在扩展配对页输入，{fmtCountdown(code.expiresAt - now)} 后失效</span>
          <span className="cz-tabs-ext__pair-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void copyText(code.code).then((ok) => onToast(ok ? '已复制配对码' : '复制失败'))}
            >
              复制
            </Button>
            <Button variant="ghost" size="sm" disabled={busy === 'code'} onClick={() => void genCode()}>
              重新生成
            </Button>
          </span>
        </div>
      ) : (
        <div className="cz-tabs-ext__pair">
          <Button variant="neutral" size="sm" loading={busy === 'code'} onClick={() => void genCode()}>
            生成配对码
          </Button>
          <span className="cz-tabs-ext__pair-hint">一次性，10 分钟内有效</span>
        </div>
      )}

      {loadErr ? (
        <div className="cz-tabs-ext__state" role="alert">
          <span>读取已配对的 Chrome 用户失败：{loadErr}</span>
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : profiles == null ? (
        <div className="cz-tabs-ext__state">正在读取…</div>
      ) : profiles.length === 0 ? (
        <div className="cz-tabs-ext__state">还没有配对的 Chrome 用户</div>
      ) : (
        <ul className="cz-tabs-ext__list" aria-label="已配对的 Chrome 用户">
          {profiles.map((p) => (
            <ProfileBlock
              key={p.id}
              profile={p}
              others={profiles.filter((o) => o.id !== p.id)}
              now={now}
              revoking={busy === `revoke-${p.id}`}
              onUpdate={(patch) => void update(p.id, patch)}
              onRevoke={() => void revoke(p)}
              onToast={onToast}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

interface ProfileBlockProps {
  profile: TabsProfile;
  others: TabsProfile[];
  now: number;
  revoking: boolean;
  onUpdate: (patch: TabsUpdateProfileRequest) => void;
  onRevoke: () => void;
  onToast: (msg: string) => void;
}

function ProfileBlock({ profile: p, others, now, revoking, onUpdate, onRevoke, onToast }: ProfileBlockProps) {
  const [confirming, setConfirming] = useState(false);
  const [site, setSite] = useState('');
  const [days, setDays] = useState('14');
  const [exclude, setExclude] = useState('');
  const [adding, setAdding] = useState<'threshold' | 'exclude' | null>(null);

  useEffect(() => {
    if (!confirming) return;
    const t = window.setTimeout(() => setConfirming(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirming]);

  const lastSeen = p.pairings.reduce<number | null>(
    (m, x) => (x.lastSeenAt != null && (m == null || x.lastSeenAt > m) ? x.lastSeenAt : m),
    null,
  );
  const paired = p.pairings.length > 0;
  const online = paired && lastSeen != null && now - lastSeen < ONLINE_MS;
  const thresholds = Object.entries(p.siteThresholds).sort(([a], [b]) => a.localeCompare(b));

  const addThreshold = (e: FormEvent) => {
    e.preventDefault();
    const s = normalizeSite(site);
    if (!s) return onToast('请输入站点，例如 github.com');
    onUpdate({ siteThresholds: { ...p.siteThresholds, [s]: days === 'off' ? null : Number(days) } });
    setSite('');
    setAdding(null);
  };

  const addExclude = (e: FormEvent) => {
    e.preventDefault();
    const s = normalizeSite(exclude);
    if (!s) return onToast('请输入站点，例如 bank.com');
    if (!p.excludedSites.includes(s)) onUpdate({ excludedSites: [...p.excludedSites, s] });
    setExclude('');
    setAdding(null);
  };

  return (
    <li className="cz-tabs-ext__profile">
      <div className="cz-tabs-ext__head">
        <StatusDot tone={online ? 'ok' : 'muted'} aria-hidden />
        <span className="cz-tabs-ext__name">{p.name}</span>
        {p.email && <span className="cz-tabs-ext__meta">{p.email}</span>}
        <span className="cz-tabs-ext__seen">{paired ? seenText(lastSeen, now) : '已吊销'}</span>
        {paired && (
          <Button
            variant={confirming ? 'danger' : 'ghost'}
            size="sm"
            loading={revoking}
            onClick={() => (confirming ? (setConfirming(false), onRevoke()) : setConfirming(true))}
          >
            {confirming ? '确认吊销' : '吊销'}
          </Button>
        )}
      </div>

      <div className="cz-tabs-ext__field">
        <span className="cz-tabs-ext__label">共享给</span>
        <div className="cz-tabs-ext__chips">
          {others.length === 0 ? (
            <span className="cz-tabs-ext__empty">暂无其他 Chrome 用户</span>
          ) : (
            others.map((o) => {
              const on = p.shareTo.includes(o.id);
              return (
                <Chip
                  key={o.id}
                  size="sm"
                  selected={on}
                  aria-pressed={on}
                  title={on ? `${o.name} 能看到 ${p.name} 的归档` : `点一下让 ${o.name} 也能看到 ${p.name} 的归档`}
                  onClick={() =>
                    onUpdate({ shareTo: on ? p.shareTo.filter((x) => x !== o.id) : [...p.shareTo, o.id] })
                  }
                >
                  {on && <Icon name="check" size={11} />}
                  {o.name}
                </Chip>
              );
            })
          )}
        </div>
      </div>

      <div className="cz-tabs-ext__field">
        <span
          className="cz-tabs-ext__label"
          title={`未列出的站点闲置 ${TABS_DEFAULT_THRESHOLD_DAYS} 天后归档；扩展会按你恢复标签的次数自动放宽或收紧`}
        >
          闲置门槛
        </span>
        <div className="cz-tabs-ext__chips">
          {thresholds.map(([s, d]) => (
            <Chip
              key={s}
              size="sm"
              removeLabel={`${s} 恢复默认门槛`}
              onRemove={() => {
                const next = { ...p.siteThresholds };
                delete next[s];
                onUpdate({ siteThresholds: next });
              }}
            >
              {s} · {d == null ? '不归档' : `${d} 天`}
            </Chip>
          ))}
          {adding === 'threshold' ? (
            <form className="cz-tabs-ext__add" onSubmit={addThreshold} onKeyDown={(e) => e.key === 'Escape' && setAdding(null)}>
              <span className="cz-tabs-ext__site">
                <TextField
                  size="sm"
                  autoFocus
                  placeholder="github.com"
                  aria-label={`给 ${p.name} 添加站点门槛`}
                  value={site}
                  onChange={(e) => setSite(e.target.value)}
                />
              </span>
              <Select size="sm" aria-label="闲置天数" value={days} onValueChange={setDays} options={THRESHOLD_OPTIONS} />
              <Button type="submit" variant="neutral" size="sm" disabled={!site.trim()}>
                添加
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(null)}>
                取消
              </Button>
            </form>
          ) : (
            <Chip size="sm" className="cz-tabs-ext__more" onClick={() => setAdding('threshold')}>
              ＋ 站点
            </Chip>
          )}
        </div>
      </div>

      <div className="cz-tabs-ext__field">
        <span className="cz-tabs-ext__label" title="这些站点和保险箱里存了账号的站点，归档时不读取页面正文，只用标题和网址">
          不读正文
        </span>
        <div className="cz-tabs-ext__chips">
          {p.excludedSites.map((s) => (
            <Chip
              key={s}
              size="sm"
              removeLabel={`把 ${s} 移出名单`}
              onRemove={() => onUpdate({ excludedSites: p.excludedSites.filter((x) => x !== s) })}
            >
              {s}
            </Chip>
          ))}
          {adding === 'exclude' ? (
            <form className="cz-tabs-ext__add" onSubmit={addExclude} onKeyDown={(e) => e.key === 'Escape' && setAdding(null)}>
              <span className="cz-tabs-ext__site">
                <TextField
                  size="sm"
                  autoFocus
                  placeholder="bank.com"
                  aria-label={`给 ${p.name} 添加不读正文的站点`}
                  value={exclude}
                  onChange={(e) => setExclude(e.target.value)}
                />
              </span>
              <Button type="submit" variant="neutral" size="sm" disabled={!exclude.trim()}>
                添加
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(null)}>
                取消
              </Button>
            </form>
          ) : (
            <Chip size="sm" className="cz-tabs-ext__more" onClick={() => setAdding('exclude')}>
              ＋ 站点
            </Chip>
          )}
        </div>
      </div>
    </li>
  );
}
