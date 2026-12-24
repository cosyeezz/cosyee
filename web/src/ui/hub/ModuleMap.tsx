// 架构图：模块方块 + 连线，标出新增和改动。位置由数据里的网格列、行决定，窄屏横向滚动。
import { useId } from 'react';
import type { ArchModule } from './types';

const W = 116, H = 44, GX = 52, GY = 32, PAD = 8;

export function ModuleMap({ modules, edges }: { modules: readonly ArchModule[]; edges: readonly { from: string; to: string }[] }) {
  const arrow = useId();
  if (!modules.length) return <p className="cz-hub-empty__text">这个任务不改动模块关系，没有架构图。</p>;
  const at = (m: ArchModule) => ({ x: PAD + m.x * (W + GX), y: PAD + m.y * (H + GY) });
  const width = PAD * 2 + (Math.max(...modules.map((m) => m.x)) + 1) * (W + GX) - GX;
  const height = PAD * 2 + (Math.max(...modules.map((m) => m.y)) + 1) * (H + GY) - GY;
  const byId = new Map(modules.map((m) => [m.id, m]));
  return (
    <div className="cz-hub-map">
      <div className="cz-hub-map__scroll" tabIndex={0} aria-label="架构图，可横向滚动">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="模块关系图">
          <defs>
            <marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M1 1L7 4L1 7" className="cz-hub-map__head" />
            </marker>
          </defs>
          {edges.map((e) => {
            const a = byId.get(e.from), b = byId.get(e.to);
            if (!a || !b) return null;
            const p = at(a), q = at(b);
            const hot = a.change !== 'none' && b.change !== 'none';
            const d = a.x === b.x
              ? `M${p.x + W / 2} ${p.y + (b.y > a.y ? H : 0)}V${q.y + (b.y > a.y ? 0 : H)}`
              : (() => {
                  const fwd = b.x > a.x, x1 = p.x + (fwd ? W : 0), x2 = q.x + (fwd ? 0 : W), mid = (x1 + x2) / 2;
                  return `M${x1} ${p.y + H / 2}C${mid} ${p.y + H / 2} ${mid} ${q.y + H / 2} ${x2} ${q.y + H / 2}`;
                })();
            return <path key={`${e.from}-${e.to}`} d={d} className={`cz-hub-map__edge${hot ? ' is-hot' : ''}`} markerEnd={`url(#${arrow})`} />;
          })}
          {modules.map((m) => {
            const p = at(m);
            return (
              <g key={m.id} className={`cz-hub-map__node is-${m.change}`}>
                <rect x={p.x} y={p.y} width={W} height={H} rx={10} />
                <text x={p.x + W / 2} y={p.y + H / 2} dy=".35em" textAnchor="middle">{m.name}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="cz-hub-map__legend">
        <span className="is-new">新增</span>
        <span className="is-changed">有改动</span>
        <span>不变</span>
      </div>
    </div>
  );
}
