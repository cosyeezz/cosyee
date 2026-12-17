// 自定义域名邮箱（Cloudflare Email Routing）：挂在管理邮箱页底部，与 IMAP 账号列表隔离。
// 未配置时引导填写 API Token；已配置时按域名整块展示状态、默认转发与新别名列表。
import { useEffect, useState } from 'react';
import type { MailRoutingDomain } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Select,
  StatusDot,
  TextField,
  type StatusDotTone,
} from '../../kit';
import type { MailClient } from '../mailClient';
import type { MailData } from '../useMailData';
import { AliasCard } from './AliasCard';
import { AliasCreateDialog } from './AliasCreateDialog';
import { domainHealth, useMailRouting } from './useMailRouting';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface MailRoutingSectionProps {
  data: Pick<MailData, 'accounts' | 'navigate' | 'pickAcct'>;
  client: MailClient;
}

/** 域名默认转发邮箱编辑行 */
function DomainDefaultRow({
  domain,
  busy,
  onSave,
}: {
  domain: MailRoutingDomain;
  busy?: string | null;
  onSave: (email: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(domain.defaultTo);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const verified = domain.destinations.filter((d) => d.verified).map((d) => d.email);

  useEffect(() => setDraft(domain.defaultTo), [domain.defaultTo]);

  const save = async () => {
    const email = draft.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) {
      setErr('请填写有效的转发邮箱');
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      await onSave(email);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="cz-domain-card__default">
      <span className="cz-domain-card__default-k">转发至</span>
      <div className="cz-domain-card__default-row">
        <TextField
          type="email"
          size="sm"
          autoComplete="off"
          placeholder="新别名默认转发到的邮箱"
          value={draft}
          invalid={!!err}
          onChange={(e) => { setDraft(e.target.value); setErr(null); }}
          aria-label="域名默认转发邮箱"
        />
        {verified.length > 0 && (
          <Select
            size="sm"
            aria-label="从已验证地址选择默认转发"
            placeholder="已验证地址"
            className="cz-domain-card__default-sel"
            value={verified.some((em) => em.toLowerCase() === draft.trim().toLowerCase()) ? draft.trim().toLowerCase() : ''}
            options={verified.map((em) => ({ value: em.toLowerCase(), label: em }))}
            onValueChange={(v) => { setDraft(v); setErr(null); }}
          />
        )}
        <Button
          size="sm"
          loading={saving}
          disabled={saving || !!busy || draft.trim().toLowerCase() === domain.defaultTo.trim().toLowerCase()}
          onClick={() => void save()}
        >
          保存
        </Button>
      </div>
      {err && <div className="cz-mail-err" role="alert">{err}</div>}
    </div>
  );
}

export function MailRoutingSection({ data, client }: MailRoutingSectionProps) {
  const routing = useMailRouting(client);
  const { overview, loading, refreshing, error, busy } = routing;
  const [token, setToken] = useState('');
  const [tokenErr, setTokenErr] = useState<string | null>(null);
  const [changingToken, setChangingToken] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [createFor, setCreateFor] = useState<MailRoutingDomain | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const configured = !!overview?.configured && overview.tokenValid;
  /** 本地有 Token 但已失效（401/403）：仍提供断开连接入口，便于清除本地保存的 Token */
  const staleToken = !!overview?.configured && !overview.tokenValid;
  const showTokenForm = !configured || changingToken;

  const submitToken = async () => {
    if (!token.trim()) {
      setTokenErr('请填写 Cloudflare API Token');
      return;
    }
    setTokenErr(null);
    try {
      await routing.saveToken(token);
      setToken('');
      setChangingToken(false);
    } catch (e) {
      setTokenErr(errText(e));
    }
  };

  const clearToken = async () => {
    setActionErr(null);
    try {
      await routing.clearToken();
      setConfirmClear(false);
      setChangingToken(false);
      setToken('');
    } catch (e) {
      setActionErr(errText(e));
    }
  };

  return (
    <section className="cz-routing" aria-label="自定义域名邮箱">
      <div className="cz-routing__head">
        <h2 className="cz-routing__title">自定义域名邮箱</h2>
        <div className="cz-routing__head-ops">
          {overview?.configured && (
            <Button size="sm" variant="neutral" loading={refreshing} disabled={refreshing} onClick={() => void routing.refresh()}>
              <Icon name="refresh" size={13} />
              刷新
            </Button>
          )}
          {configured && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton size="sm" aria-label="域名邮箱操作" title="更多操作">
                  <Icon name="more" size={15} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => { setChangingToken(true); setTokenErr(null); setActionErr(null); }}>
                  更换 Token
                </DropdownMenuItem>
                <DropdownMenuItem className="cz-routing-menu-danger" onSelect={() => { setConfirmClear(true); setActionErr(null); }}>
                  断开连接
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {loading ? (
        <div className="cz-mail-accts__hint">正在读取 Cloudflare 域名…</div>
      ) : (
        <>
          {error && (
            <div className="cz-mail-err" role="alert">
              {error}
            </div>
          )}
          {overview?.configured && !overview.tokenValid && overview.error && !error && (
            <div className="cz-mail-err" role="alert">{overview.error}</div>
          )}
          {actionErr && <div className="cz-mail-err" role="alert">{actionErr}</div>}

          {showTokenForm && (
            <div className="cz-routing-guide">
              {!configured ? (
                <>
                  <div className="cz-routing-guide__title">{staleToken ? '重新连接 Cloudflare' : '连接 Cloudflare'}</div>
                  <p className="cz-mail-accts__hint">
                    通过 Cloudflare Email Routing 管理自定义域名邮箱别名，创建的前缀会转发到你的接收邮箱。
                  </p>
                  <p className="cz-mail-accts__hint">
                    需要创建一个带以下权限的 API Token：
                    <strong> Zone:Read</strong>、<strong>Email Routing:Edit</strong>、
                    <strong> Email Routing Addresses:Edit</strong>。
                  </p>
                </>
              ) : (
                <div className="cz-routing-guide__title">更换 API Token</div>
              )}
              <div className="cz-routing-token-row">
                <TextField
                  type="password"
                  autoComplete="off"
                  placeholder="粘贴 Cloudflare API Token"
                  aria-label="Cloudflare API Token"
                  value={token}
                  onChange={(e) => { setToken(e.target.value); setTokenErr(null); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void submitToken();
                    }
                  }}
                />
                <Button variant="primary" loading={busy === 'token'} disabled={!!busy} onClick={() => void submitToken()}>
                  连接 Cloudflare
                </Button>
                {staleToken && (
                  <Button variant="ghost" disabled={!!busy} onClick={() => { setConfirmClear(true); setActionErr(null); }}>
                    断开连接
                  </Button>
                )}
                {configured && (
                  <Button variant="ghost" disabled={!!busy} onClick={() => { setChangingToken(false); setToken(''); setTokenErr(null); }}>
                    取消
                  </Button>
                )}
              </div>
              <p className="cz-mail-accts__hint">Token 只保存在本机，不会在界面回显；启用保险箱时加密存储。</p>
              {tokenErr && <div className="cz-mail-err" role="alert">{tokenErr}</div>}
            </div>
          )}

          {configured && (
            <>
              {overview.domains.length === 0 ? (
                <p className="cz-mail-accts__hint">该 Token 下没有可管理的域名，或缺少 Email Routing 权限。</p>
              ) : (
                <div className="cz-routing-domains">
                  {overview.domains.map((domain) => {
                    const health = domainHealth(domain);
                    const tone: StatusDotTone = health.ok ? 'ok' : domain.status === 'misconfigured' ? 'danger' : 'muted';
                    return (
                      <section key={domain.zoneId} className="cz-domain-card" aria-label={`域名 ${domain.name}`}>
                        <div className="cz-domain-card__head">
                          <div className="cz-domain-card__title-wrap">
                            <h3 className="cz-domain-card__name">{domain.name}</h3>
                            <span className="cz-domain-card__status">
                              <StatusDot tone={tone} />
                              <span>{health.label}</span>
                            </span>
                          </div>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={!!busy}
                            onClick={() => setCreateFor(domain)}
                          >
                            <Icon name="plus" size={13} />
                            新建邮箱
                          </Button>
                        </div>

                        {health.errors.length > 0 && (
                          <ul className="cz-domain-card__errs" role="alert">
                            {health.errors.map((msg, i) => (
                              <li key={i}>{msg}</li>
                            ))}
                          </ul>
                        )}

                        <DomainDefaultRow
                          domain={domain}
                          busy={busy}
                          onSave={(email) => routing.setDomainDefault(domain.zoneId, email)}
                        />

                        {domain.aliases.length === 0 ? (
                          <p className="cz-mail-accts__hint">还没有邮箱别名，点「新建邮箱」创建一个。</p>
                        ) : (
                          <div className="cz-alias-grid">
                            {domain.aliases.map((alias) => (
                              <AliasCard
                                key={alias.id}
                                domain={domain}
                                alias={alias}
                                data={data}
                                busy={busy}
                                onUpdate={(patch) => routing.updateAlias(domain.zoneId, alias.id, patch)}
                                onDelete={() => routing.deleteAlias(domain.zoneId, alias.id)}
                              />
                            ))}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </>
      )}

      {confirmClear && (
        <div className="cz-routing-confirm" role="dialog" aria-label="断开 Cloudflare 连接">
          <p className="cz-mail-accts__hint">断开后会删除本机保存的 API Token，Cloudflare 上的别名与转发配置不受影响。</p>
          <div className="cz-mail-form__ops">
            <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>取消</Button>
            <Button size="sm" variant="danger" loading={busy === 'clear'} onClick={() => void clearToken()}>断开连接</Button>
          </div>
        </div>
      )}

      {createFor && (
        <AliasCreateDialog
          domain={createFor}
          busy={busy === `create:${createFor.zoneId}`}
          onClose={() => setCreateFor(null)}
          onCreate={(input) => routing.createAlias(createFor.zoneId, input)}
        />
      )}
    </section>
  );
}
