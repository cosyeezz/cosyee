// 上下文面板「本会话」组的「讨论定稿」：模型用 record_decision 记的、纠正意图理解时自动记的、用户手动加的结论。
// 按会话存在服务端，压缩后整份重新注入给模型；这里可查看、修改、删除、手动新增。
// 数据：挂载 / 换会话时 GET 一次，之后跟随 WebSocket { t: 'decisions' } 的完整快照。
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { Decision, DecisionSource } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { Fold, useFoldOpen } from './Fold';
import './DecisionsSection.css';

const SOURCE_LABEL: Record<DecisionSource, string> = { model: '模型', correction: '纠正', user: '手动' };
const SOURCE_TITLE: Record<DecisionSource, string> = {
  model: '模型在讨论中用 record_decision 记下',
  correction: '你在意图确认卡纠正理解时自动记下',
  user: '你在这里手动添加',
};
const DECISION_MAX = 1000;
const REASON_MAX = 300;
const DECISIONS_CACHE_MAX = 12;
const decisionsCache = new Map<string, { items: Decision[]; sig: string }>();

function readDecisionsCache(id: string): Decision[] | null {
  const hit = decisionsCache.get(id);
  if (!hit) return null;
  decisionsCache.delete(id);
  decisionsCache.set(id, hit);
  return hit.items;
}

function writeDecisionsCache(id: string, items: Decision[]): Decision[] {
  const sig = JSON.stringify(items);
  const prev = decisionsCache.get(id);
  if (prev && prev.sig === sig) {
    decisionsCache.delete(id);
    decisionsCache.set(id, prev);
    return prev.items;
  }
  decisionsCache.delete(id);
  decisionsCache.set(id, { items, sig });
  while (decisionsCache.size > DECISIONS_CACHE_MAX) {
    const oldest = decisionsCache.keys().next().value;
    if (oldest === undefined) break;
    decisionsCache.delete(oldest);
  }
  return items;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const DecisionsSection = memo(function DecisionsSection({ sessionId }: { sessionId: string | null }) {
  const [open, toggleOpen] = useFoldOpen('decisions');
  const [items, setItems] = useState<Decision[] | null>(() => (sessionId ? readDecisionsCache(sessionId) : null));
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const sid = useRef(sessionId);
  sid.current = sessionId;

  useEffect(() => {
    const cached = sessionId ? readDecisionsCache(sessionId) : null;
    setItems(cached);
    setError(null);
    setEditing(null);
    if (!sessionId) return;
    let alive = true;
    api.decisions(sessionId).then(
      (r) => {
        if (!alive) return;
        const stable = writeDecisionsCache(sessionId, r.items);
        setItems((prev) => (prev === stable ? prev : stable));
      },
      (e) => { if (alive) setError(errText(e)); },
    );
    const off = socket.on((m) => {
      if (m.t === 'decisions' && m.sessionId === sessionId) {
        const stable = writeDecisionsCache(sessionId, m.items);
        setItems((prev) => (prev === stable ? prev : stable));
      }
    });
    return () => { alive = false; off(); };
  }, [sessionId]);

  /** 被后来条目取代的编号：列表里淡显 */
  const replaced = new Set((items ?? []).map((d) => d.replaces).filter((n): n is number => typeof n === 'number'));
  const live = (items ?? []).filter((d) => !replaced.has(d.n)).length;

  const run = useCallback(async (task: () => Promise<{ items: Decision[] }>) => {
    const at = sid.current;
    const r = await task();
    if (at && sid.current === at) {
      const stable = writeDecisionsCache(at, r.items);
      setItems((prev) => (prev === stable ? prev : stable));
    }
  }, []);

  if (!sessionId) return null;
  return (
    <Fold
      title="讨论定稿"
      icon="flag"
      count={items ? items.length : undefined}
      empty="暂无"
      extra={items && items.length ? `${live} 条有效` : undefined}
      open={open}
      onToggle={toggleOpen}
    >
      <div className="cz-dec">
        <p className="cz-dec__hint">讨论中定下的结论，压缩后会整份重新告诉模型。</p>
        {error && !items && <p className="cz-dec__empty" role="alert">读取失败：{error}</p>}
        {!items && !error && <p className="cz-dec__empty">读取中…</p>}
        {items && items.length === 0 && editing !== 'new' && <p className="cz-dec__empty">还没有记录</p>}
        {items && items.length > 0 && (
          <ol className="cz-dec__list">
            {items.map((d) => (
              <li key={d.n} className={`cz-dec__item${replaced.has(d.n) ? ' is-replaced' : ''}`}>
                {editing === d.n ? (
                  <DecisionForm
                    initial={d}
                    submitLabel="保存"
                    onCancel={() => setEditing(null)}
                    onSubmit={async (v) => {
                      await run(() => api.editDecision(sessionId, d.n, v));
                      setEditing(null);
                    }}
                  />
                ) : (
                  <>
                    <div className="cz-dec__top">
                      <span className="cz-dec__n">#{d.n}</span>
                      <span className={`cz-dec__src is-${d.source}`} title={SOURCE_TITLE[d.source]}>{SOURCE_LABEL[d.source]}</span>
                      {d.replaces !== undefined && <span className="cz-dec__meta">取代 #{d.replaces}</span>}
                      {replaced.has(d.n) && <span className="cz-dec__meta">已被取代</span>}
                      {d.edited && <span className="cz-dec__meta">已改</span>}
                      <span className="cz-dec__acts">
                        <button type="button" className="cz-dec__icon" title="修改" aria-label={`修改第 ${d.n} 条`} onClick={() => setEditing(d.n)}>
                          <Icon name="pencil" size={13} />
                        </button>
                        <ConfirmActionButton
                          icon="trash"
                          label={`删除第 ${d.n} 条`}
                          confirmText={`删除第 ${d.n} 条定稿？`}
                          note="压缩后不再告诉模型这一条"
                          className="cz-dec__icon"
                          onConfirm={() => { void run(() => api.deleteDecision(sessionId, d.n)).catch((e) => setError(errText(e))); }}
                        />
                      </span>
                    </div>
                    <div className="cz-dec__text">{d.decision}</div>
                    {d.reason && <div className="cz-dec__reason">{d.reason}</div>}
                  </>
                )}
              </li>
            ))}
          </ol>
        )}
        {error && items && <p className="cz-dec__err" role="alert">{error}</p>}
        {editing === 'new' ? (
          <div className="cz-dec__item is-new">
            <DecisionForm
              submitLabel="添加"
              onCancel={() => setEditing(null)}
              onSubmit={async (v) => {
                await run(() => api.addDecision(sessionId, v));
                setEditing(null);
              }}
            />
          </div>
        ) : (
          items && (
            <button type="button" className="cz-dec__add" onClick={() => { setError(null); setEditing('new'); }}>
              <Icon name="plus" size={13} />
              添加一条
            </button>
          )
        )}
      </div>
    </Fold>
  );
});

function DecisionForm({ initial, submitLabel, onSubmit, onCancel }: {
  initial?: Decision;
  submitLabel: string;
  onSubmit: (v: { decision: string; reason: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const [decision, setDecision] = useState(initial?.decision ?? '');
  const [reason, setReason] = useState(initial?.reason ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const ok = decision.trim().length > 0 && decision.length <= DECISION_MAX && reason.length <= REASON_MAX;
  const submit = async () => {
    if (!ok || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({ decision: decision.trim(), reason: reason.trim() });
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };
  return (
    <form
      className="cz-dec__form"
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') { e.stopPropagation(); onCancel(); }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); }
      }}
    >
      <textarea
        ref={ref}
        className="cz-dec__input is-area"
        rows={3}
        placeholder="结论"
        aria-label="结论"
        value={decision}
        onChange={(e) => setDecision(e.target.value)}
      />
      <input
        className="cz-dec__input"
        placeholder="一句理由（可空）"
        aria-label="理由"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      {err && <p className="cz-dec__err" role="alert">{err}</p>}
      <div className="cz-dec__form-foot">
        <span className={`cz-dec__count${decision.length > DECISION_MAX || reason.length > REASON_MAX ? ' is-over' : ''}`}>
          {decision.length}/{DECISION_MAX} · {reason.length}/{REASON_MAX}
        </span>
        <button type="button" className="cz-dec__btn" onClick={onCancel}>取消</button>
        <button type="submit" className="cz-dec__btn is-primary" disabled={!ok || busy}>{busy ? '保存中…' : submitLabel}</button>
      </div>
    </form>
  );
}
