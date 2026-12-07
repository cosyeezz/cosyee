// diff 展示：行级 diff + 相邻「删除段 / 新增段」按序配对做词级高亮。
// DiffView 吃 before / after 两段文本，或一段统一 diff 字符串；FileDiff 是已解决页与待审批页共用的「文件名 + 折叠 diff」。
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Chevron, Reveal } from '../context/Fold';
import { collapseDiff, diffLines, diffStat, parseUnifiedDiff, wordDiff, type DiffOp, type DiffRow, type WordSeg } from './model';

function Segs({ segs }: { segs: WordSeg[] }) {
  return (
    <>
      {segs.map((s, i) => (s.changed ? <mark className="cz-evolve-diff__w" key={i}>{s.text}</mark> : <Fragment key={i}>{s.text}</Fragment>))}
    </>
  );
}

function Line({ t, children }: { t: DiffOp['t']; children: ReactNode }) {
  return (
    <span className={`cz-evolve-diff__line is-${t}`}>
      <i aria-hidden="true">{t === 'add' ? '+' : t === 'del' ? '-' : ' '}</i>
      {children}
    </span>
  );
}

function renderRows(rows: DiffRow[]): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.t === 'gap') {
      out.push(
        <span className="cz-evolve-diff__gap" key={i}>{r.n > 0 ? `… 省略 ${r.n} 行未改动` : '…'}</span>,
      );
      i++;
      continue;
    }
    if (r.t === 'same') {
      out.push(<Line t="same" key={i}>{r.text || ' '}</Line>);
      i++;
      continue;
    }
    // 一段连续的删除 + 紧随其后的新增：按序配对
    const dels: string[] = [];
    const adds: string[] = [];
    const start = i;
    while (i < rows.length && rows[i]!.t === 'del') dels.push((rows[i++] as DiffOp).text);
    while (i < rows.length && rows[i]!.t === 'add') adds.push((rows[i++] as DiffOp).text);
    const pairs = Math.min(dels.length, adds.length);
    const pairSegs = Array.from({ length: pairs }, (_, k) => wordDiff(dels[k]!, adds[k]!));
    dels.forEach((text, k) => {
      out.push(<Line t="del" key={`${start}d${k}`}>{k < pairs ? <Segs segs={pairSegs[k]!.a} /> : text || ' '}</Line>);
    });
    adds.forEach((text, k) => {
      out.push(<Line t="add" key={`${start}a${k}`}>{k < pairs ? <Segs segs={pairSegs[k]!.b} /> : text || ' '}</Line>);
    });
  }
  return out;
}

export type DiffViewProps = { before: string; after: string; diff?: undefined } | { diff: string; before?: undefined; after?: undefined };

export function DiffView(props: DiffViewProps) {
  const { before, after, diff } = props;
  const rows = useMemo<DiffRow[]>(
    () => (diff !== undefined ? parseUnifiedDiff(diff) : collapseDiff(diffLines(before ?? '', after ?? ''))),
    [before, after, diff],
  );
  return <pre className="cz-evolve-diff">{renderRows(rows)}</pre>;
}

export function FileDiff({ file, before, after }: { file: string; before: string; after: string }) {
  const [open, setOpen] = useState(false);
  const { add, del } = useMemo(() => diffStat(diffLines(before, after)), [before, after]);
  return (
    <div className="cz-evolve-file">
      <button type="button" className="cz-evolve-file__head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Chevron open={open} size={13} />
        <span className="cz-evolve-file__name" title={file}>{file}</span>
        <span className="cz-evolve-file__stat"><b className="is-add">+{add}</b> <b className="is-del">-{del}</b></span>
      </button>
      <Reveal open={open}>
        <DiffView before={before} after={after} />
      </Reveal>
    </div>
  );
}

/** 左右并排 diff 的单行：删除段与新增段逐行配对，配对行做词级高亮 */
export type SideDiffRow = { l?: string; r?: string; kind: 'same' | 'mod' | 'del' | 'add' } | { gap: number };

export function pairRows(ops: DiffOp[], ctx = 2): SideDiffRow[] {
  const rows = collapseDiff(ops, ctx);
  const out: SideDiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.t === 'gap') { out.push({ gap: r.n }); i++; continue; }
    if (r.t === 'same') { out.push({ l: r.text, r: r.text, kind: 'same' }); i++; continue; }
    const dels: string[] = [];
    const adds: string[] = [];
    while (i < rows.length && rows[i]!.t === 'del') dels.push((rows[i++] as DiffOp).text);
    while (i < rows.length && rows[i]!.t === 'add') adds.push((rows[i++] as DiffOp).text);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const l = dels[k];
      const rr = adds[k];
      out.push({ l, r: rr, kind: l !== undefined && rr !== undefined ? 'mod' : l !== undefined ? 'del' : 'add' });
    }
  }
  return out;
}

/** 合并被单个偶然重合字符隔开的相邻改动段，避免词级高亮碎裂及折行时相邻 <mark> 矩形框相交 */
function coalesceSideSegs(segs: WordSeg[]): WordSeg[] {
  const out: WordSeg[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const prev = out[out.length - 1];
    const next = segs[i + 1];
    if (!s.changed && s.text.length <= 1 && prev?.changed && next?.changed) {
      prev.text += s.text + next.text;
      i++;
      continue;
    }
    if (prev && prev.changed === s.changed) prev.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

function SideWords({ segs }: { segs: WordSeg[] }) {
  const merged = coalesceSideSegs(segs);
  return <>{merged.map((s, i) => (s.changed ? <mark key={i}>{s.text}</mark> : <Fragment key={i}>{s.text}</Fragment>))}</>;
}

/** 左右并排 diff：改前 / 改后分两列，修改行内标词级高亮 */
export function SideDiff({ before, after }: { before: string; after: string }) {
  const pairs = useMemo(() => pairRows(diffLines(before, after)), [before, after]);
  let ln = 0;
  let rn = 0;
  return (
    <div className="so-sdiff" role="table" aria-label="左右对比">
      <div className="so-sdiff__hd" role="row"><span role="columnheader">改前</span><span role="columnheader">改后</span></div>
      {pairs.map((p, i) => {
        if ('gap' in p) {
          ln += p.gap;
          rn += p.gap;
          return <div key={i} className="so-sdiff__gap" role="row"><span>⋯ 未改动 {p.gap} 行</span></div>;
        }
        const w = p.kind === 'mod' ? wordDiff(p.l!, p.r!) : null;
        const lno = p.l !== undefined ? ++ln : null;
        const rno = p.r !== undefined ? ++rn : null;
        return (
          <div key={i} className={`so-sdiff__row is-${p.kind}`} role="row">
            <span className={`so-sdiff__cell is-l${p.l === undefined ? ' is-empty' : ''}`} role="cell">
              <i className="so-sdiff__no">{lno ?? ''}</i>
              <span className="so-sdiff__txt">{w ? <SideWords segs={w.a} /> : p.l}</span>
            </span>
            <span className={`so-sdiff__cell is-r${p.r === undefined ? ' is-empty' : ''}`} role="cell">
              <i className="so-sdiff__no">{rno ?? ''}</i>
              <span className="so-sdiff__txt">{w ? <SideWords segs={w.b} /> : p.r}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}
