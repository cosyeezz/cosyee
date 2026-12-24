// 任务走到哪一步：意图 → 方案 → 框架 → 开发 → 测试 → 合入 → 交付
import { STAGES, type StageId } from './types';

export function StageRail({ stage, skipped = [], finished = false }: { stage: StageId; skipped?: readonly StageId[]; finished?: boolean }) {
  const now = STAGES.findIndex((s) => s.id === stage);
  return (
    <ol className="cz-hub-rail" aria-label="任务阶段">
      {STAGES.map((s, i) => {
        const skip = skipped.includes(s.id);
        const st = skip ? 'skip' : finished || i < now ? 'done' : i === now ? 'now' : 'todo';
        return (
          <li key={s.id} className={`cz-hub-rail__step is-${st}`} aria-current={st === 'now' ? 'step' : undefined} title={skip ? '这个任务不需要这一步' : undefined}>
            <span className="cz-hub-rail__bar" />
            <span className="cz-hub-rail__name">{s.label}</span>
          </li>
        );
      })}
    </ol>
  );
}
