// 已解决页的一条变更：时间、原因、改了哪些文件（行级 diff，可展开）、单条回退。
import { useMemo, useState } from 'react';
import type { EvolveChange } from '@cosyee/shared';
import { Chevron, Reveal } from '../context/Fold';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { formatTokens } from '../context/formatTokens';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { collapseDiff, diffLines, diffStat, fmtAvg, fmtChangeRate, fmtPct, VERDICT_LABEL, VERDICT_TITLE } from './model';

function FileDiff({ file, before, after }: { file: string; before: string; after: string }) {
  const [open, setOpen] = useState(false);
  const { rows, add, del } = useMemo(() => {
    const ops = diffLines(before, after);
    return { rows: collapseDiff(ops), ...diffStat(ops) };
  }, [before, after]);
  return (
    <div className="cz-evolve-file">
      <button type="button" className="cz-evolve-file__head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Chevron open={open} size={13} />
        <span className="cz-evolve-file__name" title={file}>{file}</span>
        <span className="cz-evolve-file__stat"><b className="is-add">+{add}</b> <b className="is-del">-{del}</b></span>
      </button>
      <Reveal open={open}>
        <pre className="cz-evolve-diff">
          {rows.map((r, i) =>
            r.t === 'gap' ? (
              <span className="cz-evolve-diff__gap" key={i}>… 省略 {r.n} 行未改动</span>
            ) : (
              <span className={`cz-evolve-diff__line is-${r.t}`} key={i}>
                <i aria-hidden="true">{r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}</i>
                {r.text || ' '}
              </span>
            ),
          )}
        </pre>
      </Reveal>
    </div>
  );
}

export function ChangeCard({
  change,
  busy,
  onRevert,
}: {
  change: EvolveChange;
  busy?: boolean;
  onRevert: (id: string) => void;
}) {
  const reverted = typeof change.revertedAt === 'number';
  const verdict = reverted ? undefined : change.verdict;
  return (
    <article className={`cz-evolve-change${reverted ? ' is-reverted' : ''}`}>
      <header className="cz-evolve-change__head">
        <span className="cz-evolve-change__time">{formatAbsoluteTime(change.at)}</span>
        <span className="cz-evolve-dim">{change.files.length} 个文件</span>
        {reverted && <span className="cz-evolve-tag is-warn" title={formatAbsoluteTime(change.revertedAt!)}>已回退</span>}
        {verdict && (
          <span className={`cz-evolve-tag is-verdict is-${verdict}`} title={VERDICT_TITLE[verdict]}>{VERDICT_LABEL[verdict]}</span>
        )}
        <span className="cz-evolve-change__sp" />
        {!reverted && (
          <ConfirmActionButton
            icon="undo"
            text="回退"
            className="cz-evolve-btn is-small"
            safe
            label="回退这条变更"
            confirmText="回退这条变更？"
            note="文件会恢复到这次改动之前的内容。"
            confirmLabel="回退"
            requireConfirm
            disabled={busy}
            onConfirm={() => onRevert(change.id)}
          />
        )}
      </header>
      {!reverted && change.rates && (
        <div className="cz-evolve-change__rates">
          <span>改动前 7 天：{fmtChangeRate(change.rates.before)}</span>
          <span>改动后 7 天：{fmtChangeRate(change.rates.after)}</span>
          {!!change.regressions?.length && <span className="is-bad">复发 {change.regressions.length} 次</span>}
        </div>
      )}
      {change.replay && (
        <div className="cz-evolve-change__rates" title={`回放评测 ${formatAbsoluteTime(change.replay.at)}：同一批题目分别派带 / 不带项目知识的子代理定位文件`}>
          <span>回放 {change.replay.questions} 题（带知识 / 不带）</span>
          <span>召回 {fmtPct(change.replay.withHello.recall)} / {fmtPct(change.replay.withoutHello.recall)}</span>
          <span>工具调用 {fmtAvg(change.replay.withHello.avgToolCalls)} / {fmtAvg(change.replay.withoutHello.avgToolCalls)}</span>
          <span>token {formatTokens(change.replay.withHello.avgTokens)} / {formatTokens(change.replay.withoutHello.avgTokens)}</span>
          {change.replay.note && <span className="cz-evolve-dim">{change.replay.note}</span>}
        </div>
      )}
      {change.reasons.length > 0 && (
        <ul className="cz-evolve-change__reasons">
          {change.reasons.map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      )}
      {change.files.map((f) => <FileDiff key={f.file} file={f.file} before={f.before} after={f.after} />)}
    </article>
  );
}
