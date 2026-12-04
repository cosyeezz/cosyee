// 管家会话流：你的话、前台回复、派活回执、结果卡片、歧义选择。数据是演示数据。
import { useState, type ReactNode } from 'react';
import { Receipt } from './Receipt';
import { ResultCard } from './ResultCard';

export interface LocalMsg {
  id: number;
  text: string;
}

function UserMsg({ children }: { children: ReactNode }) {
  return (
    <div className="cz-hub-user">
      <div className="cz-hub-user__bubble">{children}</div>
    </div>
  );
}

function FrontMsg({ children }: { children: ReactNode }) {
  return <div className="cz-hub-front">{children}</div>;
}

/** 歧义：前台给候选让你点 */
function Ambiguity({ onOpen }: { onOpen: (id: number) => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  const cands = [
    { id: 12, t: '退款接口幂等' },
    { id: 14, t: '退货单导出 CSV' },
  ];
  return (
    <FrontMsg>
      {picked == null ? (
        <>
          <p>和两件进行中的事都沾边，指哪一件？</p>
          <div className="cz-hub-opts">
            {cands.map((c) => (
              <button key={c.id} type="button" className="cz-hub-opt" onClick={() => setPicked(c.id)}>
                <span className="cz-hub-opt__id">#{c.id}</span> {c.t}
              </button>
            ))}
            <button type="button" className="cz-hub-opt cz-hub-opt--ghost" onClick={() => setPicked(0)}>都不是，新开一件</button>
          </div>
        </>
      ) : (
        <Receipt
          id={picked || 19}
          title={cands.find((c) => c.id === picked)?.t ?? '推送前检查'}
          machine="本机"
          how={picked ? '已追加' : '新开'}
          onOpen={onOpen}
        />
      )}
    </FrontMsg>
  );
}

export function HubFlow({ onOpen, local }: { onOpen: (id: number) => void; local: readonly LocalMsg[] }) {
  return (
    <div className="cz-hub-flow">
      <div className="cz-hub-day">今天</div>
      <UserMsg>支付服务的退款接口改成幂等；另外看看 nightly 为啥挂了</UserMsg>
      <FrontMsg>
        <p>拆成两件：</p>
        <Receipt id={12} title="退款接口幂等" machine="本机" how="接着「支付重构」做，带上 3 条历史结论" onOpen={onOpen} />
        <Receipt id={13} title="nightly 失败排查" machine="build-box" how="新开" onOpen={onOpen} />
      </FrontMsg>

      <ResultCard
        id={13}
        title="nightly 失败排查"
        machine="build-box"
        elapsed="用时 6 分钟"
        state="done"
        conclusion="Node 24 下 sqlite 模块路径变了，测试启动就崩；已在 CI 固定 Node 22，nightly 重跑通过。"
        verify="重跑 nightly 通过"
        actions="推送 ci/pin-node22 分支"
        onOpen={onOpen}
      />

      <UserMsg>退款那个顺便加个单测</UserMsg>
      <FrontMsg>
        <Receipt id={12} title="退款接口幂等" machine="本机" how="已追加到当前这一轮" onOpen={onOpen} />
      </FrontMsg>

      <ResultCard
        id={12}
        title="退款接口幂等"
        machine="本机"
        elapsed="用时 18 分钟"
        state="attention"
        conclusion="按 requestId 去重，重复请求返回首次结果；单测已补。"
        decision={{ q: '旧版客户端会重复传同一个 requestId 但金额不同，要兼容吗？', options: ['兼容 7 天后拒绝', '直接拒绝'] }}
        deviation="对账脚本没改：没有生产库只读权限。"
        verify="测试 42/42 通过"
        onOpen={onOpen}
      />

      <UserMsg>改完的推一下</UserMsg>
      <Ambiguity onOpen={onOpen} />

      {local.map((m) => (
        <div key={m.id} className="cz-hub-local">
          <UserMsg>{m.text}</UserMsg>
          <FrontMsg>
            <Receipt title="前台尚未接入" how="这句话只留在本地，没有发给任何执行方" />
          </FrontMsg>
        </div>
      ))}
    </div>
  );
}

