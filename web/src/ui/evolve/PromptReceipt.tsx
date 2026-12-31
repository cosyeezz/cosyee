import { useState } from 'react';
import { isRemoteHost, reqRemote } from '../../core/api';
import { Chevron } from '../context/Fold';
import { Button, TextField } from '../kit';
import './PromptReceipt.css';

// 只展示 receiptTrace 的枚举及计数，不回显响应原文或错误正文。
const statuses = {
  attempted: '已尝试，尚未确认受理', accepted: '已受理', failed: '失败', unknown: '未知，无法确认是否受理',
};
const positions = { prompt: '主输入', steer: '轮中追加' };
const evidence = {
  'driver.call': '已调用驱动', 'prompt.resolve': '输入调用已完成', 'turn.start': '轮次已开始',
  'steer.consumed': '追加消息已消费', rejected: '驱动拒绝', unconfirmed: '未获确认', history: '历史记录',
};
const strategyLabels = { included: '已装配', standard: '跳过（Standard）', unavailable: '跳过（委派条件不满足）' };
interface Trace {
  assembly?: { delivery: number; ultra: number; strategy: keyof typeof strategyLabels };
  status: keyof typeof statuses;
  position: keyof typeof positions;
  evidence: keyof typeof evidence;
  driverGeneration: number | null;
  attempt: number | null;
  system: 'unknown';
}

function ReceiptForm({ sessionId }: { sessionId: string }) {
  const [id, setId] = useState('');
  const [result, setResult] = useState<Trace | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lookup = async () => {
    const messageId = id.trim();
    if (!messageId || busy) return;
    setResult(undefined);
    setError('');
    // 与 HTTP 路由的 isSafeId 一致，避免误把粘贴的正文放进查询串。
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(messageId)) {
      setError('消息编号限 1–80 位字母、数字、下划线或短横线。');
      return;
    }
    setBusy(true);
    try {
      const query = new URLSearchParams({ sessionId, messageId });
      const { receipt } = await reqRemote<{ receipt: Trace | null }>('GET', `/api/evolve/prompt-receipt?${query}`);
      if (receipt !== null && (!receipt || !Object.hasOwn(statuses, receipt.status)
        || !Object.hasOwn(positions, receipt.position) || !Object.hasOwn(evidence, receipt.evidence)
        || (receipt.assembly !== undefined && (!receipt.assembly || !Number.isSafeInteger(receipt.assembly.delivery)
          || !Number.isSafeInteger(receipt.assembly.ultra) || typeof receipt.assembly.strategy !== 'string'
          || !Object.hasOwn(strategyLabels, receipt.assembly.strategy)))
        || receipt.system !== 'unknown' || ![receipt.driverGeneration, receipt.attempt].every((n) => n === null || Number.isSafeInteger(n)))) {
        setError('回执格式不对，无法确认消息状态。');
      } else setResult(receipt);
    } catch {
      setError('查询失败，请稍后重试。消息是否受理仍未知。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="cz-pp-seg__body" onSubmit={(e) => { e.preventDefault(); void lookup(); }}>
      <div className="cz-receipt__query">
        <TextField size="sm" aria-label="消息编号" placeholder="输入当前会话的消息编号" autoComplete="off"
          value={id} readOnly={busy} onChange={(e) => { setId(e.target.value); setResult(undefined); setError(''); }} />
        <Button type="submit" size="sm" disabled={busy || !id.trim()}>{busy ? '查询中…' : '查询'}</Button>
      </div>
      {error && <span role="alert">{error}</span>}
      {result !== undefined && <div role="status" className="cz-receipt__result">
        <b>消息：{result ? statuses[result.status] : '未知，未查到回执'}</b>
        <span>系统段是否采用：未知</span>
        {result && <>
          {result.assembly && <span>本代启动装配：主责 v{result.assembly.delivery} 已装配；Ultra v{result.assembly.ultra} {strategyLabels[result.assembly.strategy]}</span>}
          <span>位置：{positions[result.position]}（{result.position}）</span>
          <span>依据：{evidence[result.evidence]}（{result.evidence}）</span>
          {result.driverGeneration !== null && <span>驱动代次：{result.driverGeneration}</span>}
          {result.attempt !== null && <span>尝试序号：{result.attempt}</span>}
        </>}
      </div>}
    </form>
  );
}

export function PromptReceipt({ sessionId }: { sessionId: string }) {
  const [open, setOpen] = useState(false);
  if (!sessionId || isRemoteHost()) return null;
  return (
    <section className="cz-pp-seg cz-receipt">
      <button type="button" className="cz-pp-seg__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <b>消息回执</b>
        <span className="cz-pp-seg__meta">只读 · 当前会话 <Chevron open={open} size={12} /></span>
      </button>
      {open && <ReceiptForm sessionId={sessionId} />}
    </section>
  );
}
