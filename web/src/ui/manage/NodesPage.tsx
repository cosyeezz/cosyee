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
import type { AccountDisplayMeta, ManageEnvironment } from './types';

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
  onShowAccount,
}: {
  accounts: readonly ManagedAccountView[];
  env: ManageEnvironment;
  client: ManageClient;
  getMeta?: (id: string) => AccountDisplayMeta | undefined;
  back: NodeReturn | null;
  onShowAccount: (a: ManagedAccountView) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Removing | null>(null);
  const { nodes, subscriptions, vm } = env;
  // 测速在虚拟机里跑，没装时测不了
  const noTest = vmUnavailable(vm)
    ? vmUnavailableReason(vm)
    : vm.version || vm.state === 'running'
      ? null
      : '装好虚拟机后才能测速';
  const manual = nodes.filter((n) => !subscriptions.some((s) => s.id === n.subscriptionId));

  const titleOf = (a: ManagedAccountView) => getMeta?.(a.id)?.title || a.label || a.id;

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
            <IconButton size="sm" aria-label={`「${n.name}」更多操作`}>
              <Icon name="more" size={15} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onEscapeKeyDown={(e) => e.stopImmediatePropagation()}>
            <DropdownMenuItem disabled={!!noTest} onSelect={() => void client.testNodes([n.id])}>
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
      {back && (
        <div className="cz-mg-back" role="status">
          <span>{back.text}</span>
          <Button size="sm" variant="ghost" onClick={back.onCancel}>返回</Button>
        </div>
      )}
      <div className="cz-am-main__head">
        <h3 className="cz-am-main__title">代理节点</h3>
        <span className="cz-am-main__count">{nodes.length} 个</span>
        {nodes.length > 0 && (
          <div className="cz-am-head-acts">
            <Button
              size="sm"
              variant="ghost"
              disabled={!!noTest}
              onClick={() => void client.testNodes(nodes.map((n) => n.id))}
            >
              全部测速
            </Button>
            <Button size="sm" onClick={() => setAdding(true)}>
              <Icon name="plus" size={13} />
              添加节点
            </Button>
          </div>
        )}
      </div>
      {nodes.length === 0 ? (
        <div className="cz-mg-first">
          <AddNodes onAdd={(c) => client.addNodes(c)} />
        </div>
      ) : (
        <div className="cz-mg-scroll">
          {noTest && <p className="cz-mg-note">{noTest}</p>}
          {subscriptions.map((s) => {
            const own = nodes.filter((n) => n.subscriptionId === s.id);
            return (
              <div key={s.id} className="cz-am-grp" role="group" aria-label={s.name}>
                <div className="cz-am-grp__head">
                  <span className="cz-am-grp__name">{s.name}</span>
                  <span className="cz-am-grp__count">{own.length}</span>
                  <span className="cz-am-grp__fill" />
                  <Button size="sm" variant="ghost" onClick={() => void client.refreshSubscription(s.id)}>
                    更新订阅
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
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
      {adding && (
        <Dialog title="添加节点" dismiss="form" size="lg" onClose={() => setAdding(false)}>
          <AddNodes onAdd={(c) => client.addNodes(c)} onDone={() => setAdding(false)} />
        </Dialog>
      )}
      {removing && (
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
                  void (removing.kind === 'node'
                    ? client.removeNode(removing.id)
                    : client.removeSubscription(removing.id));
                  setRemoving(null);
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
