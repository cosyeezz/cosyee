// 代理节点页：列表、订阅分组、添加节点、测速与删除保护。
import { useState } from 'react';
import type { ManagedAccountView, TopologyChange, TopologyNode } from '@cosyee/shared';
import { AddNodeBox } from '../evolve/topology/AddNodeDialog';
import { Latency } from '../evolve/topology/NodePicker';
import { vmUnavailable, vmUnavailableReason } from '../evolve/topology/dialogs';
import { Icon } from '../icons/Icon';
import {
  Button,
  Dialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
} from '../kit';
import { DialogError } from '../sidebar/accountDialogParts';
import type { ManageClient } from './client';
import { usersOf } from './logic';
import { NodeIcon } from './NodeIcon';
import type {
  AccountDisplayMeta,
  ManageEnvironment,
  PageNotice,
  RunManageTask,
  SnapshotState,
} from './types';

/** 从新增账号、改连接方式或登录途中跳过来：选好节点要回去接着做 */
export interface NodeReturn {
  text: string;
  button: string;
  onUse: (node: TopologyNode) => void;
  onCancel: () => void;
}

type Removing = {
  kind: 'node' | 'sub';
  id: string;
  name: string;
  users: ManagedAccountView[];
};

/** 粘贴节点或订阅；没加成时原因留在输入框下面，内容不丢 */
function AddNodes({
  onAdd,
  onDone,
}: {
  onAdd: ManageClient['addNodes'];
  onDone?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (changes: TopologyChange[]) => {
    setBusy(true);
    setError(null);
    const failed = await onAdd(changes).catch((e: unknown) =>
      (e instanceof Error ? e.message : '没有加上，请再试一次'),
    );
    setBusy(false);
    if (failed) setError(failed);
    else onDone?.();
  };
  return (
    <>
      <AddNodeBox busy={busy} onSubmit={(c) => void submit(c)} />
      {error && <DialogError>{error}</DialogError>}
    </>
  );
}

export function NodesPage({
  accounts,
  env,
  client,
  getMeta,
  back,
  notice,
  busyKeys,
  runTask,
  snapshotState = 'ready',
  snapshotError,
  onRetrySnapshot,
  onShowAccount, onAdvanced,
}: {
  accounts: readonly ManagedAccountView[];
  env: ManageEnvironment;
  client: ManageClient;
  getMeta?: (a: ManagedAccountView) => AccountDisplayMeta | undefined;
  back: NodeReturn | null;
  notice?: PageNotice | null;
  busyKeys: ReadonlySet<string>;
  runTask: RunManageTask;
  snapshotState?: SnapshotState;
  snapshotError?: string | null;
  onRetrySnapshot?: () => void;
  onShowAccount: (a: ManagedAccountView) => void;
  onAdvanced: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Removing | null>(null);
  const { nodes, subscriptions, vm } = env;
  const locked = env.blocked || (env.readOnly ? '网络配置只读' : '');
  // 测速在虚拟机里跑，没装时测不了
  const noTest = vmUnavailable(vm)
    ? vmUnavailableReason(vm)
    : vm.version || vm.state === 'running'
      ? null
      : '装好虚拟机后才能测速';
  const manual = nodes.filter((n) => !subscriptions.some((s) => s.id === n.subscriptionId));

  const titleOf = (a: ManagedAccountView) => getMeta?.(a)?.title || a.label || a.id;

  const row = (n: TopologyNode) => {
    const users = usersOf(accounts, n.id);
    return (
      <li key={n.id} className="cz-mg-node">
        <NodeIcon node={n} />
        <span className="cz-mg-node__main">
          <span className="cz-mg-node__name" title={n.name}>{n.name}</span>
          <span className="cz-mg-node__sub">
            {n.protocol}
            {users.length > 0 ? ` · ${users.length} 个账号在用` : ''}
            {n.state === 'failed' && n.error ? ` · ${n.error}` : ''}
          </span>
        </span>
        <Latency node={n} />
        {back && (
          <Button
            size="sm"
            disabled={n.state === 'failed' || n.state === 'testing'}
            onClick={() => back.onUse(n)}
          >
            {back.button}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton disabled={!!locked} size="sm" aria-label={`「${n.name}」更多操作`}>
              <Icon name="more" size={15} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onEscapeKeyDown={(e) => e.stopImmediatePropagation()}>
            <DropdownMenuItem
              disabled={!!noTest || busyKeys.has(`node-test-${n.id}`)}
              onSelect={() => void runTask(`node-test-${n.id}`, () => client.testNodes([n.id]), {
                pending: `正在测试「${n.name}」…`,
                success: `已完成「${n.name}」测速`,
                refresh: true,
              })}
            >
              <Icon name="refresh" size={13} />
              <span className="ui-menu__label">测速</span>
            </DropdownMenuItem>
            {!n.subscriptionId && (
              <DropdownMenuItem
                className="cz-mg-danger"
                onSelect={() => setRemoving({ kind: 'node', id: n.id, name: n.name, users })}
              >
                <Icon name="trash" size={13} />
                <span className="ui-menu__label">删除</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
    );
  };

  return (
    <section className="cz-mg-page" role="tabpanel" aria-label="代理节点">
      {locked && <DialogError>{locked}</DialogError>}
      {back && (
        <div className="cz-mg-back" role="status">
          <span>{back.text}</span>
          <Button size="sm" variant="ghost" onClick={back.onCancel}>返回</Button>
        </div>
      )}
      <div className="cz-am-main__head">
        {client.topology && <Button size="sm" onClick={onAdvanced}>高级网络设置</Button>}
        <h3 className="cz-am-main__title">代理节点</h3>
        <span className="cz-am-main__count">{nodes.length} 个</span>
        {nodes.length > 0 && (
          <div className="cz-am-head-acts">
            <Button
              size="sm"
              variant="ghost"
              disabled={!!locked || !!noTest || busyKeys.has('node-test-all')}
              loading={busyKeys.has('node-test-all')}
              onClick={() => void runTask('node-test-all', () => client.testNodes(nodes.map((n) => n.id)), {
                pending: '正在测试全部节点…',
                success: '已完成全部节点测速',
                refresh: true,
              })}
            >
              全部测速
            </Button>
            <Button disabled={!!locked} size="sm" onClick={() => setAdding(true)}>
              <Icon name="plus" size={13} />
              添加节点
            </Button>
          </div>
        )}
      </div>
      {notice && (
        <div
          className={`cz-mg-notice${notice.tone === 'danger' ? ' is-bad' : ''}`}
          role={notice.tone === 'danger' ? 'alert' : 'status'}
        >
          {notice.text}
        </div>
      )}
      {snapshotState === 'loading' ? (
        <div className="cz-mg-state" role="status">正在读取代理节点…</div>
      ) : snapshotState === 'error' ? (
        <div className="cz-mg-state is-bad" role="alert">
          <span>{snapshotError ?? '读取代理节点失败'}</span>
          {onRetrySnapshot && (
            <Button size="sm" variant="primary" onClick={onRetrySnapshot}>
              重试
            </Button>
          )}
        </div>
      ) : nodes.length === 0 ? (
        <div className="cz-mg-first">
          {!locked && <AddNodes onAdd={(c) => client.addNodes(c)} />}
        </div>
      ) : (
        <div className="cz-mg-scroll">
          {noTest && <p className="cz-mg-note">{noTest}</p>}
          {subscriptions.map((s) => {
            const own = nodes.filter((n) => n.subscriptionId === s.id);
            const refreshKey = `sub-refresh-${s.id}`;
            return (
              <div key={s.id} className="cz-am-grp" role="group" aria-label={s.name}>
                <div className="cz-am-grp__head">
                  <span className="cz-am-grp__name">{s.name}</span>
                  <span className="cz-am-grp__count">{own.length}</span>
                  <span className="cz-am-grp__fill" />
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!locked || busyKeys.has(refreshKey)}
                    loading={busyKeys.has(refreshKey)}
                    onClick={() => void runTask(refreshKey, () => client.refreshSubscription(s.id), {
                      pending: `正在更新订阅「${s.name}」…`,
                      success: `已更新订阅「${s.name}」`,
                      refresh: true,
                    })}
                  >
                    更新订阅
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!locked}
                    onClick={() => setRemoving({
                      kind: 'sub',
                      id: s.id,
                      name: s.name,
                      users: own.flatMap((n) => usersOf(accounts, n.id)),
                    })}
                  >
                    删除
                  </Button>
                </div>
                {s.error && <p className="cz-mg-note is-bad">{s.error}</p>}
                <ul className="cz-mg-nodes">{own.map(row)}</ul>
              </div>
            );
          })}
          {manual.length > 0 && (
            <div className="cz-am-grp" role="group" aria-label="单独添加">
              {subscriptions.length > 0 && (
                <div className="cz-am-grp__head">
                  <span className="cz-am-grp__name">单独添加</span>
                  <span className="cz-am-grp__count">{manual.length}</span>
                </div>
              )}
              <ul className="cz-mg-nodes">{manual.map(row)}</ul>
            </div>
          )}
        </div>
      )}
      {!locked && adding && (
        <Dialog title="添加节点" dismiss="form" size="lg" onClose={() => setAdding(false)}>
          <AddNodes onAdd={(c) => client.addNodes(c)} onDone={() => setAdding(false)} />
        </Dialog>
      )}
      {!locked && removing && (
        <Dialog
          key={removing.id}
          title={removing.users.length ? `「${removing.name}」还在使用` : `删除「${removing.name}」？`}
          dismiss="form"
          alert
          onClose={() => setRemoving(null)}
          footer={({ close, leave }) => (removing.users.length ? (
            <Button data-autofocus onClick={close}>知道了</Button>
          ) : (
            <>
              <Button data-autofocus onClick={close}>取消</Button>
              <Button
                variant="danger"
                onClick={() => leave(() => {
                  const target = removing;
                  setRemoving(null);
                  void runTask(
                    `remove-${target.kind}-${target.id}`,
                    () => (target.kind === 'node'
                      ? client.removeNode(target.id)
                      : client.removeSubscription(target.id)),
                    {
                      success: `已删除「${target.name}」`,
                      refresh: true,
                    },
                  );
                })}
              >
                删除
              </Button>
            </>
          ))}
        >
          {removing.users.length ? (
            <>
              <p className="cz-adlg__text">先给下面的账号换线路，再来删除。</p>
              <ul className="cz-mg-users">
                {removing.users.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      className="ui-link"
                      onClick={() => {
                        setRemoving(null);
                        onShowAccount(a);
                      }}
                    >
                      {titleOf(a)}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="cz-adlg__text">
              {removing.kind === 'sub' ? '订阅里的节点会一起删除。' : '删除后要用得重新添加。'}
            </p>
          )}
        </Dialog>
      )}
    </section>
  );
}
