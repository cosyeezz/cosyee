import { useState } from 'react';
import { isRemoteHost, reqRemote } from '../../core/api';
import { Chevron } from '../context/Fold';
import { Button, TextField } from '../kit';
import './PromptCatalog.css';

interface Entry {
  key: string;
  at: string;
  audience: string;
  event: string;
  text: string;
  editable: boolean;
  mode?: 'standard' | 'ultra';
  order: number;
}
interface Unit { id: string; version: number; entries: Entry[] }

const capabilities: Record<string, string> = {
  delivery: '交付', execution: '执行模式', 'delegate-events': '委派事件', recovery: '恢复',
  interaction: '提问与技能', collaboration: '跨机会话', notes: '纪要与压缩', evolution: '问题上报', roles: '角色',
};
const outlets: Record<string, string> = {
  system: '系统段', role: '角色', tool: '工具', parameter: '参数', skill: '技能', task: '任务',
  result: '结果', notice: '通知', resume: '续接', fragment: '共享片段',
};
function label(names: Record<string, string>, id: string) {
  return typeof names[id] === 'string' ? `${names[id]} · ${id}` : id;
}

function validUnit(unit: Unit) {
  return typeof unit?.id === 'string' && Number.isFinite(unit.version) && Array.isArray(unit.entries)
    && unit.entries.every((e) => e && Number.isFinite(e.order)
      && [e.key, e.at, e.audience, e.event, e.text].every((v) => typeof v === 'string'));
}

function CatalogGroup({ unit }: { unit: Unit }) {
  const [open, setOpen] = useState(false);
  const { entries } = unit;
  return (
    <section>
      <button type="button" className="cz-pp-seg__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{label(capabilities, unit.id)}</span>
        <span className="cz-pp-seg__meta">v{unit.version} · {entries.length} 项 <Chevron open={open} size={11} /></span>
      </button>
      {open && entries.map((entry) => (
        <article className="cz-catalog__entry" key={entry.key}>
          <div className="cz-catalog__meta">
            <b>{entry.key}</b><span>顺序 {entry.order}</span><span>出口：{label(outlets, entry.at)}</span>
            <span>受众：{label({ main: '主会话', child: '子会话', both: '主会话和子会话' }, entry.audience)}</span>
            <span>触发条件：{entry.event}{entry.mode && ` · 仅 ${entry.mode === 'ultra' ? 'Ultra' : 'Standard'}`}</span>
          </div>
          <pre className="cz-pp-seg__text" aria-label="出厂模板">{entry.text}</pre>
        </article>
      ))}
      {open && !entries.length && <p className="cz-pp-lead">暂无模板</p>}
    </section>
  );
}

export function PromptCatalog() {
  const [open, setOpen] = useState(false);
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  if (isRemoteHost()) return null;

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const data = await reqRemote<{ units: Unit[] }>('GET', '/api/evolve/prompt-catalog');
      if (!Array.isArray(data?.units) || !data.units.every(validUnit)) throw new Error('目录格式不对');
      setUnits(data.units.map((unit) => ({ ...unit, entries: [...unit.entries].sort((a, b) => a.order - b.order) })));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };
  const query = search.trim().toLowerCase();
  const matches = open && query ? units?.flatMap((unit) => {
    if (label(capabilities, unit.id).toLowerCase().includes(query)) return [unit];
    const entries = unit.entries.filter((entry) => label(outlets, entry.at).toLowerCase().includes(query));
    return entries.length ? [{ ...unit, entries }] : [];
  }) : units;
  return (
    <section className="cz-pp-seg cz-catalog">
      <button type="button" className="cz-pp-seg__head" aria-expanded={open} onClick={() => {
        if (!open && !units && !loading) void load();
        setOpen(!open);
      }}>
        <b>能力目录</b>
        <span className="cz-pp-seg__meta">只读 · 出厂定义 <Chevron open={open} size={12} /></span>
      </button>
      {open && <div className="cz-pp-seg__body">
        <p className="cz-pp-lead">这里展示出厂模板，不代表当前会话实际发送的内容。</p>
        {loading && <span role="status">正在读取目录…</span>}
        {error && <div role="alert">读取失败：{error} <Button size="sm" variant="ghost" onClick={load}>重试</Button></div>}
        {units && (units.length ? <>
          <TextField type="search" size="sm" aria-label="查找能力或出口" placeholder="查找能力或出口"
            value={search} onChange={(e) => setSearch(e.target.value)} />
          <div>
            {matches?.length ? matches.map((unit) => <CatalogGroup key={unit.id} unit={unit} />)
              : <span role="status">没有匹配的能力或出口</span>}
          </div>
        </> : <span>暂无能力定义</span>)}
      </div>}
    </section>
  );
}
