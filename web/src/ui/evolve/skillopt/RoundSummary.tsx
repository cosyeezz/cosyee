// 一轮优化结束汇总卡：trigger 达到 pass/issue 且未 stale 时展示在阶段条下方，可折叠。
import { useState } from 'react';
import {
  SKILL_STAGE_LABEL,
  SKILL_STAGES,
  TRIGGER_PASS_BAR,
  type SkillEffectResult,
  type SkillOptView,
  type SkillStageKey,
} from '@cosyee/shared';
import { Chevron } from '../../context/Fold';
import { Button } from '../../kit';
import { codepointLen, STAGE_LIST, stripFrontmatterBody, vars } from './types';

export const REEVAL_EFFECT_NOTE =
  '优化后复评：用现有开发集评估当前版本，结果将与上一轮效果评估对比';

const DECISION_LABEL: Record<string, { text: string; cls: string }> = {
  applied: { text: '已自动采用', cls: 'is-applied' },
  discarded: { text: '未保留', cls: 'is-discarded' },
  reverted: { text: '已撤销', cls: 'is-reverted' },
  pending: { text: '待确认', cls: 'is-reverted' },
};

function effectRates(eff: SkillEffectResult | undefined): { withPct: number; basePct: number } | null {
  const runs = eff?.runs ?? [];
  const total = runs.reduce((a, r) => a + r.total, 0);
  if (total <= 0) return null;
  const w = runs.reduce((a, r) => a + r.withPass, 0);
  const b = runs.reduce((a, r) => a + r.basePass, 0);
  return { withPct: Math.round((w / total) * 100), basePct: Math.round((b / total) * 100) };
}

export interface RoundSummaryProps {
  optView: SkillOptView;
  busy: boolean;
  onSelectStage: (index: number) => void;
  onStartEffect: (note: string) => void;
}

export function RoundSummary({ optView, busy, onSelectStage, onStartEffect }: RoundSummaryProps) {
  const [open, setOpen] = useState(true);

  const trigView = optView.view.trigger;
  if (trigView !== 'pass' && trigView !== 'issue') return null;

  const imp = optView.stages.improve.improve;
  const trig = optView.stages.trigger.trigger;
  const effRec = optView.stages.effect;
  const structView = optView.view.struct;
  const structChecks = optView.stages.struct.checks ?? [];

  // 1. 正文字数 改前 → 改后（仅 SKILL.md 去掉 frontmatter 按码点计）
  const skillMdDiff = imp?.files.find((f) => f.path === 'SKILL.md');
  const bodyBefore = skillMdDiff ? codepointLen(stripFrontmatterBody(skillMdDiff.before)) : null;
  const bodyAfter = skillMdDiff ? codepointLen(stripFrontmatterBody(skillMdDiff.after)) : null;

  // 2. description 字数 改前 → 改后
  const descBefore = trig?.descBefore !== undefined ? codepointLen(trig.descBefore) : null;
  const descAfter = trig?.descAfter !== undefined ? codepointLen(trig.descAfter) : null;

  // 3. 效果评估（含上一轮对比）
  const curEff = effectRates(effRec.effect);
  const prevEff = effectRates(effRec.prevEffect);

  // 4. 留出集
  const holdout = imp?.holdout;

  // 5. 触发准确率
  const passBar = trig?.passBar ?? TRIGGER_PASS_BAR;
  const barPct = Math.round(passBar * 100);
  const trigBasePct = trig?.baseScore !== undefined ? Math.round(trig.baseScore * 100) : null;
  const trigBestPct = trig?.bestScore !== undefined ? Math.round(trig.bestScore * 100) : null;

  // 6. 结构复检状态
  const activeChecks = structChecks.filter((c) => !c.stale);
  const badCount = activeChecks.filter((c) => c.ok === false).length;
  const warnCount = activeChecks.filter((c) => c.ok === 'warn').length;
  const structStatusText =
    structView === 'run'
      ? '复检中'
      : structView === 'pass'
        ? '通过'
        : structView === 'issue'
          ? '有问题'
          : structView === 'stale'
            ? '待复检'
            : '未检';
  const structDetailText =
    structView === 'run'
      ? '已自动发起结构复检…'
      : structView === 'pass' || structView === 'issue'
        ? badCount === 0 && warnCount === 0
          ? '无问题或提醒'
          : [badCount > 0 && `${badCount} 项问题`, warnCount > 0 && `${warnCount} 项提醒`].filter(Boolean).join(' · ')
        : '内容变更后尚未复检';

  // 7. 需复评列表
  const staleStages = SKILL_STAGES.filter((k) => optView.view[k] === 'stale');
  const recheckGroups: { reason: string; stages: SkillStageKey[] }[] = [];
  const pushGroup = (reason: string, k: SkillStageKey) => {
    const hit = recheckGroups.find((g) => g.reason === reason);
    if (hit) hit.stages.push(k);
    else recheckGroups.push({ reason, stages: [k] });
  };
  for (const k of staleStages) {
    const by = optView.staleBy?.[k];
    if (by === 'improve') pushGroup('基于改前正文', k);
    else if (by === 'trigger') pushGroup('基于改前描述', k);
    else pushGroup('文件已变更', k);
  }

  const impDec = imp?.decision ? DECISION_LABEL[imp.decision] : null;
  const trigDec = trig?.decision ? DECISION_LABEL[trig.decision] : null;
  const effectDisabled = busy || optView.view.effect === 'run' || Boolean(optView.locks.effect);

  return (
    <section className={`so-round${open ? ' is-open' : ''}`} aria-label="本轮优化汇总">
      <div className="so-round__head">
        <button
          type="button"
          className="so-round__toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="so-round__title">本轮优化汇总</span>
          <span className={`so-res__state is-${trigView}`}>
            <i />
            {trigView === 'pass' ? '已完成' : '触发未达标'}
          </span>
          {recheckGroups.length > 0 && (
            <span className="so-round__hint">{staleStages.length} 项待复评</span>
          )}
          <Chevron open={open} size={11} />
        </button>
        <Button
          size="sm"
          variant="ghost"
          disabled={effectDisabled}
          title={optView.locks.effect || '用现有开发集复评当前版本并与上一轮对比'}
          onClick={() => onStartEffect(REEVAL_EFFECT_NOTE)}
        >
          复评效果
        </Button>
      </div>

      {open && (
        <div className="so-round__body">
          <div className="so-round__changes">
            <span className="so-round__ck">本轮变更</span>
            <div className="so-round__citems">
              <span className="so-round__citem">
                <span className="so-round__clabel">正文</span>
                {impDec ? (
                  <span className={`so-decision ${impDec.cls}`}>{impDec.text}</span>
                ) : (
                  <span className="so-round__cdim">未运行</span>
                )}
                {imp?.changeId && <code className="so-round__cid">{imp.changeId}</code>}
              </span>
              <span className="so-round__citem">
                <span className="so-round__clabel">描述</span>
                {trigDec ? (
                  <span className={`so-decision ${trigDec.cls}`}>{trigDec.text}</span>
                ) : (
                  <span className="so-round__cdim">未改动</span>
                )}
                {trig?.changeId && <code className="so-round__cid">{trig.changeId}</code>}
              </span>
            </div>
          </div>

          <div className="so-kpis so-round__kpis">
            <div className="so-kpi" style={vars({ '--i': 0 })}>
              <span className="so-kpi__k">正文字数</span>
              <span className="so-kpi__v so-round__v">
                {bodyBefore !== null && bodyAfter !== null ? `${bodyBefore} → ${bodyAfter}` : '—'}
                {bodyBefore !== null && bodyAfter !== null && <small> 字</small>}
              </span>
              <span className="so-kpi__d">
                {bodyBefore !== null && bodyAfter !== null
                  ? `变化 ${bodyAfter - bodyBefore >= 0 ? `+${bodyAfter - bodyBefore}` : bodyAfter - bodyBefore} 字`
                  : '本轮未改 SKILL.md'}
              </span>
            </div>

            <div className="so-kpi" style={vars({ '--i': 1 })}>
              <span className="so-kpi__k">描述字数</span>
              <span className="so-kpi__v so-round__v">
                {descBefore !== null && descAfter !== null ? `${descBefore} → ${descAfter}` : '—'}
                {descBefore !== null && descAfter !== null && <small> 字</small>}
              </span>
              <span className="so-kpi__d">
                {descBefore !== null && descAfter !== null
                  ? `变化 ${descAfter - descBefore >= 0 ? `+${descAfter - descBefore}` : descAfter - descBefore} 字`
                  : '本轮未改描述'}
              </span>
            </div>

            <div className="so-kpi" style={vars({ '--i': 2 })}>
              <span className="so-kpi__k">效果评估</span>
              <span className="so-kpi__v so-round__v">
                {curEff ? `${curEff.withPct}% / ${curEff.basePct}%` : '—'}
              </span>
              <span className={`so-kpi__d is-prev${prevEff && curEff ? (curEff.withPct >= prevEff.withPct ? ' is-up' : ' is-down') : ''}`}>
                {prevEff && curEff
                  ? `带 skill 通过率 ${prevEff.withPct}% → ${curEff.withPct}%`
                  : curEff
                    ? '带 skill / 不带 skill'
                    : '尚未评估'}
              </span>
            </div>

            <div className="so-kpi" style={vars({ '--i': 3 })}>
              <span className="so-kpi__k">留出集</span>
              <span className="so-kpi__v so-round__v">
                {holdout ? `${holdout.pass}/${holdout.total}` : '—'}
              </span>
              <span className={`so-kpi__d${holdout ? (holdout.passed ? ' is-up' : ' is-down') : ''}`}>
                {holdout
                  ? `${holdout.baselinePass !== undefined ? `原版 ${holdout.baselinePass}/${holdout.total} · ` : ''}${holdout.passed ? '通过' : '未通过'}`
                  : '无留出集记录'}
              </span>
            </div>

            <div className="so-kpi" style={vars({ '--i': 4 })}>
              <span className="so-kpi__k">触发准确率</span>
              <span className="so-kpi__v so-round__v">
                {trigBasePct !== null && trigBestPct !== null
                  ? `${trigBasePct}% → ${trigBestPct}%`
                  : trigBestPct !== null
                    ? `${trigBestPct}%`
                    : trigBasePct !== null
                      ? `${trigBasePct}%`
                      : '—'}
              </span>
              <span className={`so-kpi__d${trig?.passed === true ? ' is-up' : trig?.passed === false ? ' is-down' : ''}`}>
                门槛 {barPct}% · {trig?.passed === true ? '达标' : trig?.passed === false ? '未达标' : '已记录'}
              </span>
            </div>

            <div className="so-kpi" style={vars({ '--i': 5 })}>
              <span className="so-kpi__k">结构复检</span>
              <span className="so-kpi__v so-round__v">{structStatusText}</span>
              <span className={`so-kpi__d${structView === 'pass' ? ' is-up' : structView === 'issue' ? ' is-down' : ''}`}>
                {structDetailText}
              </span>
            </div>
          </div>

          {recheckGroups.length > 0 && (
            <div className="so-round__recheck">
              <span className="so-round__rk">需复评</span>
              <ul className="so-round__rlist">
                {recheckGroups.map((g) => (
                  <li key={g.reason} className="so-round__ritem">
                    <span className="so-round__rstages">
                      {g.stages.map((k, idx) => {
                        const stageIdx = STAGE_LIST.findIndex((s) => s.key === k);
                        return (
                          <span key={k}>
                            {idx > 0 && '、'}
                            <button
                              type="button"
                              className="so-round__link"
                              onClick={() => stageIdx >= 0 && onSelectStage(stageIdx)}
                            >
                              {SKILL_STAGE_LABEL[k]}
                            </button>
                          </span>
                        );
                      })}
                    </span>
                    <span className="so-round__rwhy">{g.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
