import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { SkillScanRow, SkillSyncResult, SkillSyncSelection } from '@cosyee/shared';
import { Button } from '../kit/Button';
import { StatusDot, type StatusDotTone } from '../kit/StatusDot';
import './SkillImportPanel.css';

interface Props {
  scan: (signal: AbortSignal) => Promise<SkillScanRow[]>;
  sync: (selections: SkillSyncSelection[], signal: AbortSignal) => Promise<SkillSyncResult[]>;
}

type Decision = 'sync' | NonNullable<SkillSyncSelection['choice']>;
type Label = [string, StatusDotTone];
const states: Record<SkillScanRow['state'], Label> = {
  new: ['新增', 'accent'], equal: ['已相同', 'ok'], 'source-changed': ['来源已更新', 'accent'],
  'local-changed': ['目标有本地改动', 'warn'], conflict: ['冲突', 'warn'],
  'source-missing': ['来源已消失，保留目标', 'muted'], invalid: ['无效或不可访问', 'danger'],
  'native-only': ['仅原生可用', 'muted'],
};
const outcomes: Record<SkillSyncResult['outcome'], Label> = {
  installed: ['已安装', 'ok'], updated: ['已更新', 'ok'], skipped: ['已跳过', 'muted'],
  conflict: ['仍有冲突', 'warn'], stale: ['预览已过期', 'warn'], failed: ['未确认完成', 'danger'],
};
const changeNames = { add: '新增', update: '修改', remove: '删除' };
const batchLimit = 512;
const pageSize = 30;

function preview(row: SkillScanRow) {
  const counts = { add: 0, update: 0, remove: 0 };
  const folders = { add: 0, update: 0, remove: 0 };
  for (const item of row.changes) {
    counts[item.change]++;
    if (item.path.endsWith('/')) folders[item.change]++;
  }
  const writable = !!row.revision && ['new', 'source-changed', 'conflict', 'local-changed'].includes(row.state);
  const review = row.requiresChoice || row.state === 'conflict' || row.state === 'local-changed';
  const destination = `${row.range}/${row.name.normalize('NFC').toLowerCase()}`;
  return { row, counts, folders, writable, review, destination };
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function failure(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return '没有权限，请检查当前会话。';
  if (status === 409) return '预览已过期，请重新扫描。';
  return '操作未确认完成，请重新扫描核对。';
}

function Entry({ item, decision, choose, result, locked, occupied }: {
  item: ReturnType<typeof preview>;
  decision?: Decision;
  choose: (value?: Decision) => void;
  result?: Label;
  locked: boolean;
  occupied: boolean;
}) {
  const { row, counts, folders, writable, review } = item;
  const group = useId();
  const [shown, setShown] = useState(0);
  const [text, tone] = result ?? states[row.state];
  const title = `${row.agent} · ${row.range === 'project' ? '项目' : '全局'}`;
  return (
    <section className="skill-import__entry" aria-label={`${title} · ${row.name}`}>
      <div className="skill-import__line">
        {writable && !review && !locked ? (
          <label className="ui-checkbox">
            <input className="ui-checkbox__input" type="checkbox" checked={decision === 'sync'}
              onChange={e => choose(e.target.checked ? 'sync' : undefined)} />
            <span className="ui-checkbox__box" aria-hidden="true" />
            <strong>{row.name}</strong>
          </label>
        ) : <strong>{row.name}</strong>}
        <span>{title}</span>
        <span className="skill-import__state"><StatusDot tone={tone} />{text}</span>
        <span>{row.files} 个文件 · {size(row.bytes)}</span>
      </div>
      <div className="skill-import__line">
        <span>来源：<bdi>{row.source}</bdi></span>
        <span>目标：<bdi>{row.target}</bdi></span>
      </div>
      {(writable || row.changes.length > 0) && (
        <div className="skill-import__line">
          <Button variant="ghost" aria-expanded={!!shown} onClick={() => setShown(shown ? 0 : 50)}>
            {shown ? '收起差异' : '查看差异'}
          </Button>
          <span>文件新增 {counts.add - folders.add} · 修改 {counts.update} · 删除 {counts.remove - folders.remove}</span>
          {(folders.add > 0 || folders.remove > 0) && <span>子目录新增 {folders.add} · 删除 {folders.remove}</span>}
          {!locked && review && writable && <strong>{decision === 'replace' ? '将替换目标' : decision === 'keep' ? '将跳过此来源' : '查看差异后选择'}</strong>}
        </div>
      )}
      {shown > 0 && (
        <div className="skill-import__diff">
          {row.changes.slice(0, shown).map(({ path, change }, index) => (
            <div key={index}>{changeNames[change]} · <bdi>{path}</bdi></div>
          ))}
          {shown < row.changes.length && <Button onClick={() => setShown(shown + 50)}>显示更多差异</Button>}
          {!locked && writable && review && (
            <>
              <div>替换会让目标目录与此来源一致，目标独有的文件和本地改动将丢失。</div>
              <div className="skill-import__line">
                {(['keep', 'replace'] as const).map(value => (
                  <label key={value} className="ui-radio" aria-disabled={value === 'replace' && occupied}>
                    <input type="radio" className="ui-radio__input" name={group} checked={decision === value}
                      disabled={value === 'replace' && occupied} onChange={() => choose(value)} />
                    <span className="ui-radio__dot" aria-hidden="true" />
                    {value === 'keep' ? '保留目标' : '替换目标'}
                  </label>
                ))}
                {decision && <Button variant="ghost" onClick={() => choose()}>取消选择</Button>}
              </div>
              {occupied && <div>同一目标已选择其他来源。</div>}
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function SkillImportPanel({ scan, sync }: Props) {
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [phase, setPhase] = useState<'idle' | 'scan' | 'ready' | 'sync' | 'done'>('idle');
  const [items, setItems] = useState<ReturnType<typeof preview>[]>([]);
  const [choices, setChoices] = useState(new Map<string, Decision>());
  const [results, setResults] = useState(new Map<string, Label>());
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  const [generation, setGeneration] = useState(0);
  const busy = phase === 'scan' || phase === 'sync';
  const ready = phase === 'ready';
  const { selections, targets, destructive, duplicate } = useMemo(() => {
    const selections: SkillSyncSelection[] = [];
    const targets = new Set<string>();
    let destructive = false, duplicate = false;
    for (const { row, writable, review, destination, counts } of items) {
      const choice = choices.get(row.id);
      if (!writable || !choice || review !== (choice !== 'sync')) continue;
      const { id, revision } = row;
      selections.push(choice === 'sync' ? { id, revision } : { id, revision, choice });
      if (choice !== 'keep') {
        if (targets.has(destination)) duplicate = true;
        targets.add(destination);
        if (choice === 'replace' || counts.remove) destructive = true;
      }
    }
    return { selections, targets, destructive, duplicate };
  }, [items, choices]);
  const blocked = selections.length > batchLimit || duplicate;

  async function run(action: 'scan' | 'sync') {
    if (request.current || (action === 'sync' && (!ready || blocked || !selections.length))) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPhase(action);
    setError('');
    try {
      if (action === 'scan') {
        setItems([]);
        setPage(0);
        setChoices(new Map());
        setResults(new Map());
        const rows = await scan(signal);
        if (signal.aborted) return;
        setGeneration(n => n + 1);
        setItems(rows.map(preview));
        setPhase('ready');
      } else {
        const response = await sync(selections, signal);
        if (signal.aborted) return;
        const byId = new Map(response.map(r => [r.id, outcomes[r.outcome]]));
        setResults(new Map(selections.map(({ id }) => [id, byId.get(id) ?? outcomes.failed])));
        setPhase('done');
      }
    } catch (err) {
      if (signal.aborted) return;
      setError(failure(err));
      if (action === 'sync') setResults(new Map(selections.map(({ id }) => [id, outcomes.failed])));
      setPhase('done');
    } finally {
      request.current = null;
    }
  }

  const start = page * pageSize;
  const visible = items.slice(start, start + pageSize);
  const simple = visible.filter(item => item.writable && !item.review);
  return (
    <div className="skill-import">
      <div>原生技能只读，仅单向同步到同范围的共享目录（全局 ~/.agents/skills 或项目 .agents/skills）。内置技能不变，CLI 仍可能自行加载原生技能。</div>
      <div className="skill-import__line">
        <Button variant={ready ? 'neutral' : 'primary'} disabled={busy} onClick={() => run('scan')}>
          {phase === 'scan' ? '扫描中…' : phase === 'idle' ? '扫描原生技能' : '重新扫描'}
        </Button>
        {ready && items.length > 0 && <>
          <span>共 {items.length} 项</span>
          {simple.length > 1 && <Button variant="ghost" onClick={() => {
            const next = new Map(choices);
            for (const { row } of simple) next.set(row.id, 'sync');
            setChoices(next);
          }}>选中本页无冲突项</Button>}
          {choices.size > 0 && <Button variant="ghost" onClick={() => setChoices(new Map())}>清空选择</Button>}
          <Button variant={destructive ? 'danger' : 'primary'} disabled={blocked || !selections.length} onClick={() => run('sync')}>
            {destructive ? '确认覆盖' : selections.length && !targets.size ? '确认保留' : '同步所选'}（{selections.length}）
          </Button>
        </>}
        <span role="status">
          {ready && !items.length && '未发现原生技能'}
          {phase === 'sync' && '同步中…'}
          {phase === 'done' && !error && `已返回 ${results.size} 项结果，继续同步请重新扫描。`}
        </span>
      </div>
      {error && <div role="alert">{error}</div>}
      {ready && blocked && <div role="alert">{duplicate ? '同一目标只能选择一个来源。' : `每次最多选择 ${batchLimit} 项。`}</div>}
      {items.length > pageSize && <div className="skill-import__line">
        <Button disabled={!page} onClick={() => setPage(page - 1)}>上一页</Button>
        <span>{page + 1} / {Math.ceil(items.length / pageSize)}</span>
        <Button disabled={start + pageSize >= items.length} onClick={() => setPage(page + 1)}>下一页</Button>
      </div>}
      {visible.map(item => {
        const id = item.row.id;
        const decision = choices.get(id);
        return <Entry key={`${generation}:${id}`} item={item} decision={decision} locked={!ready} result={results.get(id)}
          occupied={decision !== 'replace' && targets.has(item.destination)}
          choose={value => setChoices(previous => {
            const next = new Map(previous);
            if (value) next.set(id, value);
            else next.delete(id);
            return next;
          })} />;
      })}
    </div>
  );
}
