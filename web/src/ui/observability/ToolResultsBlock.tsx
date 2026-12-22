// 健康页的“大结果截短”：近 30 天省了多少、模型回查得多不多。服务端没有这个接口时不显示。
import { useEffect, useState } from 'react';

type Group = {
  name: string; results: number; tokens: number; shown: number; recalled: number; recalls: number;
  returned: number; limited: number; empty: number;
};
type Stats = { days: number; total: Group; engines: Group[] };

const engineNames: Record<string, string> = {
  claude: 'Claude', codex: 'Codex', pi: 'Pi', agy: 'Antigravity', codebuddy: 'CodeBuddy', dsh: 'DSH', kirocli: 'Kiro CLI', unknown: '未知引擎',
};
const tokens = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
const percent = (part: number, whole: number) => `${Math.round(part / whole * 100)}%`;

function detail(g: Group): string {
  return [
    `${g.results} 份`, `${tokens(g.tokens)} → ${tokens(g.shown)} Token`, `被回查 ${percent(g.recalled, g.results)}`,
    `每份平均回查 ${+(g.recalls / g.results).toFixed(2)} 次`,
  ].join(' · ');
}

export function ToolResultsBlock() {
  const [stats, setStats] = useState<Stats>();
  useEffect(() => {
    const abort = new AbortController();
    fetch('/api/tool-results/stats?days=30', { signal: abort.signal })
      .then(async response => {
        const value = response.ok ? await response.json() as Stats : undefined;
        if (!abort.signal.aborted && value?.total && Array.isArray(value.engines)) setStats(value);
      })
      .catch(() => { /* 没有接口就不显示 */ });
    return () => abort.abort();
  }, []);
  if (!stats) return null;
  const { total, engines, days } = stats;
  return <>
    <h3>大结果截短 · 近 {days} 天</h3>
    {!total.results ? <p>还没有截短过结果</p> : <>
      <p>{detail(total)}</p>
      <p>回查取回 {tokens(total.returned)} Token · 触到上限 {total.limited} 次 · 没有查到 {total.empty} 次</p>
      {engines.map(g => <div className="cz-health-row" key={g.name}>
        <strong>{engineNames[g.name] ?? g.name}</strong><span>{detail(g)}</span>
      </div>)}
    </>}
  </>;
}
