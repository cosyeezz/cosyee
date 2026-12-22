// 自定义域名邮箱（Cloudflare Email Routing）：挂在管理邮箱页底部，与 IMAP 账号列表隔离。
// 未配置时引导填写 API Token；已配置时按域名整块展示状态、默认转发与新别名列表。
import { useEffect, useState } from 'react';
import type { MailRoutingDomain } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import {
  Badge,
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
import { AliasMark, DomainMark, FlowArrow, ForwardMark, InboxMark } from './RoutingGlyphs';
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
    <div className="cz-domain__default">
      <div className="cz-domain__default-head">
        <span className="cz-domain__default-k"><ForwardMark size={14} />默认转发</span>
        <span className="cz-domain__default-hint">新别名默认转发到这个地址</span>
      </div>
      <div className="cz-domain__default-row">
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
            className="cz-domain__default-sel"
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
  const stateTone: StatusDotTone = loading
    ? 'muted'
    : error && !overview
      ? 'danger'
      : staleToken
        ? 'danger'
        : configured
          ? 'ok'
          : 'muted';
  const stateLabel = loading
    ? '正在读取'
    : error && !overview
      ? '读取失败'
      : staleToken
        ? 'Token 已失效'
        : configured
          ? 'Cloudflare 已连接'
          : '未连接';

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
    <section className="ui-surface cz-routing" aria-label="自定义域名邮箱">
      <header className="cz-mail-panel-head">
        <span className="cz-mail-panel-head__mark is-domain" aria-hidden="true"><DomainMark size={20} /></span>
        <div className="cz-mail-panel-head__main">
          <div className="cz-mail-panel-head__title-row">
            <h2 className="cz-mail-panel-head__title">自定义域名邮箱</h2>
            <span className={`cz-routing__state is-${stateTone}`}>
              <StatusDot tone={stateTone} />
              <span>{stateLabel}</span>
            </span>
          </div>
          <p className="cz-mail-panel-head__desc">用 Cloudflare Email Routing 把自定义域名别名转发到已有接收邮箱。</p>
        </div>
        <div className="cz-mail-panel-head__ops">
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
      </header>

      {loading ? (
        <div className="cz-routing__loading" role="status" aria-live="polite">
          <span className="cz-routing__loading-ic cz-mail-spin" aria-hidden="true"><Icon name="refresh" size={18} /></span>
          <div className="cz-routing__loading-main">
            <div className="cz-routing__loading-text">正在读取 Cloudflare 域名…</div>
            <div className="cz-routing__loading-bars" aria-hidden="true">
              <span className="ui-skeleton" />
              <span className="ui-skeleton" />
            </div>
          </div>
        </div>
      ) : (
        <>
          {error && (
            <div className="cz-routing__alert" role="alert">
              <span className="cz-routing__alert-ic" aria-hidden="true"><Icon name="alert" size={15} /></span>
              <div className="cz-routing__alert-body">
                <span className="cz-routing__alert-msg">{error}</span>
                {!overview && (
                  <Button size="sm" variant="neutral" loading={refreshing} disabled={refreshing} onClick={() => void routing.refresh()}>
                    重试
                  </Button>
                )}
              </div>
            </div>
          )}
          {overview?.configured && !overview.tokenValid && overview.error && !error && (
            <div className="cz-routing__alert" role="alert">
              <span className="cz-routing__alert-ic" aria-hidden="true"><Icon name="alert" size={15} /></span>
              <div className="cz-routing__alert-body"><span className="cz-routing__alert-msg">{overview.error}</span></div>
            </div>
          )}
          {actionErr && (
            <div className="cz-routing__alert" role="alert">
              <span className="cz-routing__alert-ic" aria-hidden="true"><Icon name="alert" size={15} /></span>
              <div className="cz-routing__alert-body"><span className="cz-routing__alert-msg">{actionErr}</span></div>
            </div>
          )}

          {showTokenForm && (
            <div className="cz-routing__setup">
              {!configured ? (
                <>
                  <div className="cz-routing__flow" aria-hidden="true">
                    <span className="cz-routing__flow-node"><span className="cz-routing__flow-ic"><DomainMark size={15} /></span>自定义域名</span>
                    <FlowArrow />
                    <span className="cz-routing__flow-node"><span className="cz-routing__flow-ic"><AliasMark size={15} /></span>邮箱别名</span>
                    <FlowArrow />
                    <span className="cz-routing__flow-node"><span className="cz-routing__flow-ic"><InboxMark size={15} /></span>接收邮箱</span>
                  </div>
                  <div className="cz-routing__setup-head">
                    <div className="cz-routing__setup-title">{staleToken ? '重新连接 Cloudflare' : '连接 Cloudflare'}</div>
                    <p className="cz-mail-accts__hint">通过 Cloudflare Email Routing 管理自定义域名邮箱别名，创建的前缀会转发到你的接收邮箱。</p>
                  </div>
                  <div className="cz-routing__perms">
                    <span className="cz-routing__perms-k">需要带以下权限的 API Token</span>
                    <div className="cz-routing__perms-list">
                      <Badge variant="neutral" className="cz-routing__perm">Zone:Read</Badge>
                      <Badge variant="neutral" className="cz-routing__perm">Email Routing:Edit</Badge>
                      <Badge variant="neutral" className="cz-routing__perm">Email Routing Addresses:Edit</Badge>
                    </div>
                  </div>
                </>
              ) : (
                <div className="cz-routing__setup-head"><div className="cz-routing__setup-title">更换 API Token</div></div>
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
                <div className="cz-routing__empty">
                  <span className="cz-routing__empty-art" aria-hidden="true"><DomainMark size={22} /></span>
                  <div className="cz-routing__empty-body">
                    <div className="cz-routing__empty-title">暂无可用域名</div>
                    <p className="cz-mail-accts__hint">该 Token 下没有可管理的域名，或缺少 Email Routing 权限。</p>
                  </div>
                </div>
              ) : (
                <div className="cz-routing-domains">
                  {overview.domains.map((domain) => {
                    const health = domainHealth(domain);
                    const tone: StatusDotTone = health.ok ? 'ok' : domain.status === 'misconfigured' ? 'danger' : 'muted';
                    const verified = domain.destinations.filter((d) => d.verified).length;
                    return (
                      <section key={domain.zoneId} className="cz-domain-card cz-domain" aria-label={`域名 ${domain.name}`}>
                        <div className="cz-domain__head">
                          <span className="cz-domain__glyph" aria-hidden="true"><DomainMark size={17} /></span>
                          <div className="cz-domain__title-wrap">
                            <div className="cz-domain__title-line">
                              <h3 className="cz-domain__name">{domain.name}</h3>
                              <span className="cz-domain__status"><StatusDot tone={tone} /><span>{health.label}</span></span>
                            </div>
                            <div className="cz-domain__meta">
                              <span className="cz-domain__meta-item"><AliasMark size={12} />{domain.aliases.length} 个别名</span>
                              <span className="cz-domain__meta-item"><InboxMark size={12} />{verified} 个已验证接收邮箱</span>
                            </div>
                          </div>
                          <Button
                            size="sm"
                            variant="neutral"
                            disabled={!!busy}
                            onClick={() => setCreateFor(domain)}
                          >
                            <Icon name="plus" size={13} />
                            新建邮箱
                          </Button>
                        </div>

                        {health.errors.length > 0 && (
                          <div className="cz-domain__errs" role="alert">
                            <span className="cz-domain__errs-ic" aria-hidden="true"><Icon name="alert" size={14} /></span>
                            <ul className="cz-domain__errs-list">
                              {health.errors.map((msg, i) => <li key={i}>{msg}</li>)}
                            </ul>
                          </div>
                        )}

                        <DomainDefaultRow
                          domain={domain}
                          busy={busy}
                          onSave={(email) => routing.setDomainDefault(domain.zoneId, email)}
                        />

                        <div className="cz-domain__aliases">
                          <div className="cz-domain__aliases-head">
                            <span className="cz-domain__aliases-title">邮箱别名</span>
                            <span className="cz-domain__aliases-count">{domain.aliases.length}</span>
                          </div>
                          {domain.aliases.length === 0 ? (
                            <div className="cz-domain__empty">
                              <span className="cz-domain__empty-art" aria-hidden="true"><AliasMark size={18} /></span>
                              <p className="cz-mail-accts__hint">还没有邮箱别名，点「新建邮箱」创建一个。</p>
                            </div>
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
                        </div>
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
