import { useEffect, useState } from 'react';
import { MODEL_ALIASES, type AccountKind, type ApiModelMap, type ManagedAccountView, type ModelAlias } from '@cosyee/shared';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Button, Dialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Switch, TextField } from '../kit';
import { PiModelsDialog } from '../sidebar/PiModelsDialog';
import { AccountCatalog } from './AccountModelsDialog';
import { accountFacts } from './accountFacts';
import type { ManageClient } from './client';
import { kindTitle } from './logic';
import { mergeAliases } from './modelsApi';
import { ListDetail, ListItem, PageHead } from './shell';
import type { PageNotice, RunManageTask } from './types';
import './models.css';

export interface ModelsPageProps {
  accounts: ManagedAccountView[];
  client: ManageClient;
  busyKeys: ReadonlySet<string>;
  runTask: RunManageTask;
  notice: PageNotice | null;
  onAdd: (kind: AccountKind) => void;
  onEdit?: (account: ManagedAccountView) => void;
}

const keyOf = (a: ManagedAccountView) => `${a.kind}:${a.id}`;
const nameIn = (client: ManageClient, a: ManagedAccountView) => client.getAccountDisplayMeta?.(a.kind, a.id)?.title || a.label || a.id;
const providers: AccountKind[] = ['api', 'codex', 'kiro', 'pi', 'dsh'];

export function ModelsPage(props: ModelsPageProps) {
  const [selected, select] = useState<string>();
  const [detail, show] = useState(false);
  const accounts = props.accounts.filter(a => a.authClass === 'api');
  const account = accounts.find(a => keyOf(a) === selected) ?? accounts[0];
  const notice = props.notice && <div className={`cz-mg-notice${props.notice.tone === 'danger' ? ' is-bad' : ''}`} role="status">{props.notice.text}</div>;
  return <section className="models-page" aria-label="模型配置">
    <ListDetail label="API 提供方" showDetail={detail && !!account} list={<>
      <PageHead title="API 提供方" />
      {accounts.map(a => <ListItem key={keyOf(a)} label={nameIn(props.client, a)} icon={<BrandIcon kind={a.kind} size={16} />}
        selected={a === account} meta={a.disabled ? '已停用' : undefined} onClick={() => { select(keyOf(a)); show(true); }} />)}
      {!account && <>{notice}<p>还没有 API 账号</p></>}
      <DropdownMenu><DropdownMenuTrigger asChild><Button size="sm"><Icon name="plus" size={14} />添加提供方</Button></DropdownMenuTrigger>
        <DropdownMenuContent>{providers.map(kind => <DropdownMenuItem key={kind} onSelect={() => props.onAdd(kind)}>
          <BrandIcon kind={kind} />{kindTitle(kind)}</DropdownMenuItem>)}</DropdownMenuContent>
      </DropdownMenu>
    </>} detail={account && <>
      <PageHead title={nameIn(props.client, account)} meta={kindTitle(account.kind)} onBack={() => show(false)}>
        <Switch aria-label="启用提供方" checked={!account.disabled} disabled={props.busyKeys.has(keyOf(account))}
          onCheckedChange={enabled => void props.runTask(keyOf(account), () => props.client.setDisabled(account.kind, account.id, !enabled))} />
      </PageHead>
      {notice}
      <Provider key={keyOf(account)} {...props} account={account} />
    </>} />
  </section>;
}

function Provider({ client, account, onEdit, runTask, busyKeys }: ModelsPageProps & { account: ManagedAccountView }) {
  const { kind, id, family, capabilities } = account;
  const row = client.getAccountDisplayMeta?.(kind, id)?.row;
  const source = row?.family === 'claude' ? row : undefined;
  const origin = source?.api?.origin ?? (row?.family === 'dsh' ? row.origin : undefined);
  const inherited = source?.modelMap?.followsGroup || source?.api?.followsGroup;
  const map = source?.api?.models ?? source?.kiro?.models ?? {};
  const { actions, canTest } = accountFacts(account, row);
  const canMap = actions.some(a => a.name === 'model-map');
  const custom = actions.some(a => a.name === 'manage-models') && actions.some(a => a.name === 'models-view');
  const [dialog, open] = useState<'catalog' | 'custom' | 'aliases'>();
  const [models, setModels] = useState<string[]>();
  const [revision, reload] = useState(0);
  const [failed, fail] = useState(false);
  const busy = busyKeys.has(keyOf(account));
  useEffect(() => {
    let live = true;
    setModels(undefined); fail(false);
    const load = async () => {
      if (custom) return (await client.runAction(kind, id, 'models-view', {}) as { models: string[] }).models;
      if (canMap && account.place !== 'vm') return (await client.modelMap(kind, id)).models;
      return (await client.accountModels(family, id)).list?.models.map(m => m.value) ?? [];
    };
    void load().then(items => { if (live) setModels(items); }, () => { if (live) fail(true); });
    return () => { live = false; };
  }, [client, kind, id, family, custom, canMap, account.place, revision]);
  const close = () => open(undefined);
  return <div className="cz-mc-body models-body">
    <div className="models-row"><span>API 地址</span><b>{origin || (source?.api ? 'https://api.anthropic.com' : '由提供方管理')}</b></div>
    <div className="models-row"><span>API 密钥</span><b>{account.loggedIn ? '已保存' : '未登录'}</b>
      {onEdit && capabilities.supportsRelogin && !account.reloginProblem && <Button size="sm" aria-label="修改地址和密钥" onClick={() => onEdit(account)}>修改</Button>}
    </div>
    <h4><span>模型{models && <small>{models.length}</small>}</span>
      {capabilities.supportsTest && canTest && <Button size="sm" disabled={busy || account.disabled} onClick={() => void runTask(keyOf(account), async () => {
        const result = await client.testAccount(kind, id);
        if (!result.ok) throw new Error('连接测试失败，请检查地址和密钥');
        return result;
      }, { pending: '正在测试连接…', success: r => `${r.model} 连接正常 · ${r.ms} ms` })}>测试连接</Button>}
      <Button size="sm" onClick={() => open(custom ? 'custom' : 'catalog')}>{custom ? '管理模型' : '模型与别名'}</Button>
    </h4>
    {failed ? <p>读取模型失败 <Button size="sm" onClick={() => reload(v => v + 1)}>重试</Button></p> : !models ? <p role="status">正在读取…</p> :
      !models.length ? <p>暂无模型</p> : <ul>{models.map(model => <li key={model} title={model}>{model}</li>)}</ul>}
    {canMap && <><h4><span>别名映射</span><Button size="sm" onClick={() => open('aliases')}>修改映射</Button></h4>
      {MODEL_ALIASES.map(alias => <div key={alias} className="models-row"><span>{alias}</span><b>{map.alias?.[alias]?.id || '—'}</b></div>)}
    </>}
    {dialog === 'catalog' && <Dialog title={`${nameIn(client, account)} · 模型与别名`} dismiss="outside" onClose={() => { close(); reload(v => v + 1); }}>
      <AccountCatalog client={client} backend={family} account={id} />
    </Dialog>}
    {dialog === 'custom' && <PiModelsDialog id={id} title={nameIn(client, account)} onClose={close} load={async body => {
      if (body.action !== 'save') return await client.runAction(kind, id, 'models-view', { preview: body.action === 'preview' }) as { range: 'auto' | 'specified'; models: string[] };
      await client.runAction(kind, id, 'manage-models', body.range === 'specified' ? { mode: 'list', models: body.models ?? [] } : { mode: 'auto' });
      reload(v => v + 1);
      return { range: body.range ?? 'auto', models: body.models ?? [] };
    }} />}
    {dialog === 'aliases' && <Aliases initial={inherited ? {} : map} busy={busy} close={close} save={async models => {
      const ok = await runTask(keyOf(account), async () => { await client.runAction(kind, id, 'model-map', { models }); return true; });
      if (ok) { close(); reload(v => v + 1); }
      return !!ok;
    }} />}
  </div>;
}

function Aliases({ initial, busy, save, close }: { initial: ApiModelMap; busy: boolean; save(m: ApiModelMap): Promise<boolean>; close(): void }) {
  const [base] = useState(initial);
  const [edits, edit] = useState<Partial<Record<ModelAlias, string>>>({});
  const [error, fail] = useState(false);
  return <Dialog title="修改别名映射" dismiss="form" busy={busy} onClose={close} footer={<>
    <Button onClick={close}>取消</Button><Button variant="primary" disabled={busy || !Object.keys(edits).length} onClick={async () => fail(!await save(mergeAliases(base, edits)))}>保存</Button>
  </>}>
    <div className="models-aliases">{MODEL_ALIASES.map(key => <label key={key} className="models-row"><span>{key}</span>
      <TextField aria-label={key} placeholder="实际模型 ID" value={edits[key] ?? base.alias?.[key]?.id ?? ''} onChange={e => edit({ ...edits, [key]: e.target.value })} />
    </label>)}{error && <p role="alert">映射保存失败，请检查模型 ID 后重试。</p>}</div>
  </Dialog>;
}
