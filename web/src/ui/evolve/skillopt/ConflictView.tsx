// Skill 页「触发冲突」视图：读主会话模型可见的全部 skill 描述，筛出疑似触发重叠的对，再用路由实测确认。
// 点 skill 名跳回它自己的五阶段页（target 优先，没有时按名称匹配）。
import { useState } from 'react';
import type { SkillConflictJob, SkillConflictReport } from '@cosyee/shared';
import { Chevron } from '../../context/Fold';
import { Icon } from '../../icons/Icon';
import { Button } from '../../kit';
import { fmtStageTime, Num, spot, vars } from './types';

type Pair = SkillConflictReport['pairs'][number];
type Query = Pair['queries'][number];

const NONE = '(无)';
const short = (name: string) => (name === NONE ? '无' : name.split(':').pop() || name);

/** 一条说法里各 skill 被选中的次数，a / b / 其他按固定顺序排 */
function pickParts(q: Query, a: string, b: string) {
  const entries = Object.entries(q.picks).filter(([, n]) => n > 0);
  const order = (k: string) => (k === a ? 0 : k === b ? 1 : k === NONE ? 3 : 2);
  return entries.sort((x, y) => order(x[0]) - order(y[0]) || y[1] - x[1]).map(([name, n]) => ({
    name,
    n,
    tone: name === a ? 'a' : name === b ? 'b' : name === NONE ? 'none' : 'other',
  }));
}

/** 说法的结论：归属方拿到多数时算对，否则标出来 */
function verdict(q: Query): { text: string; bad: boolean } {
  const top = Object.entries(q.picks).sort((x, y) => y[1] - x[1])[0];
  if (q.owner === null) return { text: '归属不明', bad: false };
  const hit = (q.picks[q.owner] ?? 0) * 2 > q.runs;
  return { text: `应归 ${short(q.owner)}`, bad: !hit && !!top };
}

function SkillName({ name, target, onPick }: { name: string; target?: string; onPick: (t: string) => void }) {
  return (
    <button type="button" className="so-cf-name" title={`查看 ${name}`} onClick={() => onPick(target ?? name)}>
      {short(name)}
    </button>
  );
}

function PairCard({ pair, i, onPick }: { pair: Pair; i: number; onPick: (t: string) => void }) {
  return (
    <li className={`so-cf-pair${pair.confirmed ? ' is-confirmed' : ''}`} style={vars({ '--i': i })}>
      <div className="so-cf-pair__top">
        <SkillName name={pair.a} target={pair.aTarget} onPick={onPick} />
        <Icon name="swap-h" size={12} />
        <SkillName name={pair.b} target={pair.bTarget} onPick={onPick} />
        <span className="so-cf-pair__why">{pair.reason}</span>
      </div>
      <ul className="so-cf-qs">
        {pair.queries.map((q, k) => {
          const parts = pickParts(q, pair.a, pair.b);
          const v = verdict(q);
          const runs = Math.max(1, q.runs);
          return (
            <li key={k} className="so-cf-q">
              <span className="so-cf-q__text" title={q.query}>{q.query}</span>
              <span className={`so-cf-q__owner${v.bad ? ' is-bad' : ''}`}>{v.text}</span>
              <span className="so-cf-q__picks" aria-label={parts.map((p) => `${short(p.name)} ${p.n} 次`).join('，')}>
                <span className="so-cf-q__track" aria-hidden="true">
                  {parts.map((p) => (
                    <i key={p.name} className={`is-${p.tone}`} style={{ flexGrow: p.n, flexBasis: 0 }} />
                  ))}
                  {parts.reduce((s, p) => s + p.n, 0) < runs && (
                    <i className="is-gap" style={{ flexGrow: runs - parts.reduce((s, p) => s + p.n, 0), flexBasis: 0 }} />
                  )}
                </span>
                <span className="so-cf-q__legend">
                  {parts.map((p) => `${short(p.name)} ${p.n}`).join(' · ')}
                  <small> / {q.runs}</small>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

export interface ConflictViewProps {
  job: SkillConflictJob | null;
  busy: boolean;
  onStart: () => void;
  onPick: (target: string) => void;
}

export function ConflictView({ job, busy, onStart, onPick }: ConflictViewProps) {
  const [restOpen, setRestOpen] = useState(false);
  const last = job?.last ?? null;
  const running = job?.status === 'running';
  const confirmed = last?.pairs.filter((p) => p.confirmed) ?? [];
  const rest = last?.pairs.filter((p) => !p.confirmed) ?? [];
  const overSkills = (last?.skills ?? [])
    .filter((s) => s.level !== 'ok')
    .sort((x, y) => (x.level === y.level ? y.descChars - x.descChars : x.level === 'reject' ? -1 : 1));
  const rejectN = overSkills.filter((s) => s.level === 'reject').length;
  const warnN = overSkills.length - rejectN;
  const budget = last?.descBudget ?? 2500;
  const totalOver = last ? (last.totalDescLevel ? last.totalDescLevel === 'warn' : last.totalDescChars > budget) : false;
  const pct = job && job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const lastAt = fmtStageTime(last?.at);

  return (
    <>
      <header className="so-head">
        <div className="so-head__id">
          <span className="so-head__name">触发冲突</span>
          <span className="so-head__full">
            {last
              ? `${lastAt ?? ''} · ${last.source === 'session' ? '主会话可见清单' : '默认清单'} · ${last.skills.length} 个 skill`
              : '读全部可见 skill 的描述找疑似重叠，再实测路由确认'}
          </span>
        </div>
        <span className="so-head__extra">
          <Button size="sm" variant={last ? 'ghost' : 'primary'} disabled={busy || running} onClick={onStart}>
            {running ? '检测中…' : last ? '重新检测' : '开始检测'}
          </Button>
        </span>
      </header>

      {running && (
        <div className="so-res so-cf-run" role="status">
          <div className="so-res__head">
            <span className="so-res__state is-run"><i />{job.phase === 'scan' ? '筛查描述' : '路由实测'}</span>
            <span className="so-res__sum">
              {job.phase === 'scan' ? '正在读描述找疑似重叠的对…' : `已测 ${job.done} / ${job.total} 次`}
            </span>
          </div>
          <span className="so-bar__track so-cf-run__track"><i style={{ width: `${job.phase === 'scan' ? 0 : pct}%` }} /></span>
        </div>
      )}

      {job?.status === 'failed' && (
        <div className="so-reason" role="alert">
          检测失败：{job.error || '未知原因'}{last ? '。下面是上一次成功的结果。' : ''}
        </div>
      )}

      {!last && !running && (
        <div className="so-res">
          <p className="so-empty">
            还没有检测过。检测会读取主会话里模型能看到的全部 skill 描述，挑出最多 10 对可能抢同一类请求的 skill，
            每对写几句双方都可能响应的请求，各让路由模型选 3 次；两边都被选中过、或应归属的一方没拿到多数，就算确认冲突。
          </p>
        </div>
      )}

      {last && (
        <>
          <div className="so-kpis">
            <div className="so-kpi" style={vars({ '--i': 0 })}>
              <span className="so-kpi__k">已确认冲突</span>
              <span className="so-kpi__v"><Num value={confirmed.length} /><small> 对</small></span>
              <span className={`so-kpi__d${confirmed.length > 0 ? ' is-down' : ' is-up'}`}>
                疑似 {last.pairs.length} 对{rest.length > 0 ? ` · 未确认 ${rest.length}` : ''}
              </span>
            </div>
            <div className="so-kpi" style={vars({ '--i': 1 })}>
              <span className="so-kpi__k">描述总字数</span>
              <span className="so-kpi__v"><Num value={last.totalDescChars} /><small> 字</small></span>
              <span className={`so-kpi__d${totalOver ? ' is-down' : ''}`}>预算 {budget}{totalOver ? ' · 已超' : ''}</span>
              <span className={`so-bar__track so-cf-budget${totalOver ? ' is-over' : ''}`}>
                <i style={{ width: `${Math.min(100, Math.round((last.totalDescChars / Math.max(1, budget)) * 100))}%` }} />
              </span>
            </div>
            <div className="so-kpi" style={vars({ '--i': 2 })}>
              <span className="so-kpi__k">描述超限</span>
              <span className="so-kpi__v"><Num value={rejectN} /><small> 拒绝 · {warnN} 警告</small></span>
              <span className="so-kpi__d" title="超 200 字拒绝写入，超 100 字警告">上限 200 · 建议 100</span>
            </div>
          </div>

          {overSkills.length > 0 && (
            <div className="so-res">
              <div className="so-res__head">
                <span className="so-res__sum">描述超限的 skill：在它的「触发评估」阶段改写描述，超拒绝线的改写后才能写入。</span>
              </div>
              <ul className="so-checks">
                {overSkills.map((s, i) => (
                  <li key={s.name} style={vars({ '--i': i })}>
                    <button
                      type="button"
                      className={`so-check-row cz-spot ${s.level === 'reject' ? 'is-bad' : 'is-warn'}`}
                      onPointerMove={spot}
                      onClick={() => onPick(s.target ?? s.name)}
                      title={`查看 ${s.name}`}
                    >
                      <i className="so-check-row__ic">!</i>
                      <span className="so-check-row__rule">{short(s.name)}</span>
                      <span className="so-check-row__by">{s.level === 'reject' ? '拒绝' : '警告'}</span>
                      <span className="so-check-row__val">{s.descChars} 字 · {s.level === 'reject' ? '上限 200' : '建议 100'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="so-res">
            <div className="so-res__head">
              <span className={`so-res__state ${confirmed.length > 0 ? 'is-issue' : 'is-pass'}`}>
                <i />{confirmed.length > 0 ? `${confirmed.length} 对冲突` : '没有确认的冲突'}
              </span>
              <span className="so-res__sum">
                {confirmed.length > 0
                  ? '点 skill 名进入它的「触发评估」阶段，在描述里写清和对方的边界。'
                  : rest.length > 0 ? '疑似重叠的对实测都能分开。' : '描述之间没有发现疑似重叠。'}
              </span>
            </div>
            {confirmed.length > 0 && (
              <ul className="so-cf-pairs">
                {confirmed.map((p, i) => <PairCard key={`${p.a}|${p.b}`} pair={p} i={i} onPick={onPick} />)}
              </ul>
            )}
            <div className="so-legend so-cf-legend" aria-hidden="true">
              <span><i className="is-a" />前一方</span>
              <span><i className="is-b" />后一方</span>
              <span><i className="is-other" />其他 skill</span>
              <span><i className="is-none" />都没选</span>
            </div>
          </div>

          {rest.length > 0 && (
            <section className={`so-hist${restOpen ? ' is-open' : ''}`}>
              <button type="button" className="so-hist__head" aria-expanded={restOpen} onClick={() => setRestOpen((v) => !v)}>
                <span className="so-hist__title">疑似但实测能分开</span>
                <span className="so-hist__n">{rest.length}</span>
                <Chevron open={restOpen} size={11} />
              </button>
              {restOpen && (
                <ul className="so-cf-pairs so-cf-rest">
                  {rest.map((p, i) => <PairCard key={`${p.a}|${p.b}`} pair={p} i={i} onPick={onPick} />)}
                </ul>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}
