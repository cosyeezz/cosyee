import { useEffect, useState } from 'react';
import type { KeepLoginItem, KeepLoginRuleValidation, KeepLoginRuleVersion, KeepLoginStatus } from '@cosyee/shared';
import { Button, Dialog, IconButton, Select, TextField } from '../kit';
import { Icon } from '../icons/Icon';
import { defaultClient, errText, type LoginClient } from './loginClient';
import { labels } from './loginFormat';

export function locateLogin(id: string) {
  window.dispatchEvent(new CustomEvent('cosyee:login', { detail: { id } }));
}
export const sourceLabel = { user: '用户专用', builtin: '内置专用', generic: '通用' };
const branches = { match: '账号匹配', mismatch: '账号不符', logged_out: '明确退出', missing_evidence: '依据不足' };

export function RuleButton({ item, client = defaultClient, load }: {
  item: KeepLoginItem; client?: LoginClient; load?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const title = item.ruleSource === 'generic' ? '新增专用判断逻辑' : '优化判断逻辑';
  return <>
    <IconButton size="sm" variant="ghost" title={title} aria-label={title + ' · ' + item.account}
      onClick={() => setOpen(true)}><Icon name="shield" size={15} /></IconButton>
    {open && <RuleDialog key={item.id} {...{ item, client, title, load }} close={() => setOpen(false)} />}
  </>;
}

export function RuleDialog({ item, client, title, close, load, profile }: {
  item: KeepLoginItem; client: LoginClient; title: string; close: () => void; load?: () => void; profile?: string;
}) {
  const [expected, setExpected] = useState<KeepLoginStatus>('unknown');
  const [marker, setMarker] = useState('');
  const [versions, setVersions] = useState<KeepLoginRuleVersion[]>([]);
  const [summary, setSummary] = useState('');
  const [draft, setDraft] = useState('');
  const [fallback, setFallback] = useState<'builtin' | 'generic'>();
  const [result, setResult] = useState<KeepLoginRuleValidation>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void client.action(item.id, 'ruleHistory').then(r => {
      if (!active) return;
      setVersions((r.active?.forked ? r.heads : r.versions) ?? []);
      setDraft(r.draft?.summary ?? '');
      setFallback(r.fallbackSource);
    }, e => { if (active) setError(errText(e)); });
    return () => { active = false; };
  }, [client, item.id, item.ruleVersion, result]);
  const submit = async (versionId?: string) => {
    setBusy(true);
    setError('');
    setSummary('');
    setResult(undefined);
    try {
      const response = await client.action(item.id, versionId ? 'ruleRollback' : 'rulePropose',
        { targetVersionId: versionId, parent: item.ruleVersion, expected, marker: marker.trim(), merge: !!versionId && item.ruleForked });
      setSummary(response.summary || response.version?.summary || '');
      setResult(response.validation ?? { ok: response.ok, autoSaved: response.autoSaved ?? response.ok, gaps: [], cases: [] });
      load?.();
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return <Dialog scrimClassName="cz-login-dialog-scrim" title={title} size="md" dismiss="form" busy={busy} onClose={close}
    footer={<>
      <Button size="sm" variant="ghost" disabled={busy} onClick={close}>关闭</Button>
      <Button size="sm" variant="primary" loading={busy} disabled={item.ruleForked || !marker.trim()} onClick={() => void submit()}>验证建议</Button>
    </>}>
    <div className="cz-login-form">
      <strong>{item.siteId} · {profile || item.profile || '未绑定'}</strong>
      <span>{sourceLabel[item.ruleSource]} · {item.ruleVersion}</span>
      <span>当前判定为{labels[item.status]}，{item.reason}</span>
      <label className="ui-field">你认为正确的结果
        <Select value={expected} onValueChange={v => setExpected(v as KeepLoginStatus)}
          options={Object.entries(labels).filter(([value]) => value !== 'error').map(([value, label]) => ({ value, label }))} />
      </label>
      <label className="ui-field">页面上能核对的公开标志
        <TextField maxLength={40} value={marker} placeholder="例如「退出登录」，不要输入账号或密码" onChange={e => setMarker(e.target.value)} />
      </label>
      <span>验证通过后自动生效，适用于此网站的全部账号。请勿粘贴页面内容或验证码。</span>
      {draft && <span>上次草稿 · {draft}</span>}
      {summary && <p>{summary}</p>}
      {error && <span role="alert">{error}</span>}
      {result && <div role="status">
        <strong>{result.autoSaved ? '已生效' : '保留为草稿'}</strong>
        {result.gaps?.map(g => <p key={g}>{g}</p>)}
        {result.cases?.map((c, i) => <p key={i}>{c.simulated ? '模拟' : '实测'} · {branches[c.branch]} · {labels[c.before]} → {labels[c.after]} · {c.reason}</p>)}
      </div>}
      {item.ruleForked && <span role="alert">检测到多个分支，请比较历史版本。</span>}
      {versions.map(v => <div className="cz-login-line" key={v.id}>
        <span>{new Date(v.createdAt).toLocaleString()} · {v.summary} · {v.id}</span>
        <Button size="sm" disabled={busy || v.id === item.ruleVersion} onClick={() => void submit(v.id)}>{item.ruleForked ? '采用此分支并验证' : '回滚到此版本'}</Button>
      </div>)}
      {(item.ruleForked || item.ruleSource === 'user') && fallback && <Button size="sm" disabled={busy}
        onClick={() => void submit(fallback)}>移除覆盖并恢复{sourceLabel[fallback]}规则</Button>}
    </div>
  </Dialog>;
}
