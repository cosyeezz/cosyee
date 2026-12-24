// 任务拆成的块：按依赖分步，同一步里的可以同时做；点开看预计改的文件。
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { StatusDot, type StatusDotProps } from '../kit';
import { BLOCK_LABEL, type BlockState, type TaskBlock, type TaskMember } from './types';

const DOT: Record<BlockState, Pick<StatusDotProps, 'tone' | 'color'>> = {
  waiting: { tone: 'muted' },
  building: { color: 'var(--dot-running)' },
  testing: { tone: 'accent' },
  returned: { tone: 'warn' },
  blocked: { color: 'var(--dot-attention)' },
  paused: { tone: 'warn' },
  queued: { tone: 'accent' },
  merged: { tone: 'ok' },
};

/** 按依赖分层：第 0 层没有依赖；引用不存在的块或循环依赖时按已知部分放置 */
export function blockLevels(blocks: readonly TaskBlock[]): TaskBlock[][] {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const depth = (b: TaskBlock, seen: ReadonlySet<string>): number =>
    b.deps.reduce((max, id) => {
      const dep = byId.get(id);
      return dep && !seen.has(id) ? Math.max(max, depth(dep, new Set([...seen, id])) + 1) : max;
    }, 0);
  const out: TaskBlock[][] = [];
  for (const b of blocks) (out[depth(b, new Set([b.id]))] ??= []).push(b);
  return out.filter(Boolean);
}

function BlockRow({ b, owner }: { b: TaskBlock; owner?: TaskMember }) {
  const [open, setOpen] = useState(false);
  return (
    <li className={`cz-hub-block is-${b.state}`}>
      <button type="button" className="cz-hub-block__main" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="cz-hub-block__mark">
          {b.state === 'merged' ? <Icon name="check" size={13} className="cz-hub-block__ok" /> : <StatusDot {...DOT[b.state]} />}
        </span>
        <span className="cz-hub-block__text">
          <span className="cz-hub-block__title">{b.title}</span>
          <span className="cz-hub-block__sub">
            {owner ? `${owner.name}：${owner.doing}` : b.note ?? '还没有分配'}
          </span>
        </span>
        <span className="cz-hub-block__state">{BLOCK_LABEL[b.state]}{b.returns ? ` · 第 ${b.returns} 次` : ''}</span>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
      </button>
      {open && (
        <div className="cz-hub-block__more">
          {owner && b.note && <p>{b.note}</p>}
          <p>{b.independentTest ? '单独测试' : '全部合入后统一测试'}</p>
          <ul className="cz-hub-files">{b.files.map((f) => <li key={f}>{f}</li>)}</ul>
        </div>
      )}
    </li>
  );
}

export function BlockList({ blocks, members }: { blocks: readonly TaskBlock[]; members: readonly TaskMember[] }) {
  if (!blocks.length) return <p className="cz-hub-empty__text">方案定下来后，这里列出拆成的每一块。</p>;
  const levels = blockLevels(blocks);
  return (
    <div className="cz-hub-blocks">
      {levels.map((list, i) => (
        <section key={i} className="cz-hub-blocks__level">
          <div className="cz-hub-group__label">
            第 {i + 1} 步
            <span>{list.length > 1 ? `${list.length} 块可同时做` : i > 0 ? '等上一步合入' : ''}</span>
          </div>
          <ul>{list.map((b) => <BlockRow key={b.id} b={b} owner={members.find((m) => m.id === b.owner)} />)}</ul>
        </section>
      ))}
    </div>
  );
}
