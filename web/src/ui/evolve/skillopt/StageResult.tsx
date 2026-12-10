// 五阶段结果区：锁定页 / 未做引导 / 结构检查 / 准备用例 / 效果评估 / 改进正文 / 触发评估。
import { useEffect, useState, type ReactNode } from 'react';
import {
  SKILL_PATTERN_LABEL,
  SKILL_STAGE_LABEL,
  TRIGGER_PASS_BAR,
  type SkillCase,
  type SkillCheck,
  type SkillOptView,
  type SkillStageActionInput,
  type SkillStageKey,
  type SkillStageView,
} from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import { Button, Switch } from '../../kit';
import { SideDiff } from '../DiffView';
import { diffLines, diffStat } from '../model';
import { fmtTok, Num, RECHECK_TEXT, spot, ST_TEXT, STAGE_LIST, tokOf, vars, type DrawerState } from './types';

const CASE_SRC_LABEL: Record<SkillCase['source'], { text: string; cls: string }> = {
  report: { text: '上报', cls: 'is-rep' },
  official: { text: '官方补', cls: 'is-off' },
  user: { text: '用户补', cls: 'is-usr' },
};

const STAGE_INTRO: Record<SkillStageKey, string> = {
  struct: '按官方 skill-creator 清单做程序与模型双项结构检查，识别结构模式并找出不合规项。',
  cases: '整理代表性测试提示与期望条目：优先从历史上报提取，不足时按官方规范补齐，并按 60% 开发集 / 40% 留出集划分。',
  effect: '在独立会话中用开发集对比「带 skill」与「不带 skill」的通过率、token 用量与耗时，可选盲评。',
  improve: '根据结构检查问题或效果评估失败项改写 SKILL.md 与引用文件，经留出集验收后由模型决定是否保留；服务端自动写入，可随时撤销。',
  trigger: '用当前 description 跑 should / should-not 查询，测试集准确率 ≥ 80% 达标；低于门槛则最多 5 轮改写 description，比原版更好时自动写入，可随时撤销。',
};

export interface StageResultProps {
  optView: SkillOptView | null;
  stageIndex: number;
  stageView: SkillStageView;
  busy: boolean;
  blind: boolean;
  setBlind: (v: boolean) => void;
  onSelectStage: (index: number) => void;
  onStart: (stage: SkillStageKey, opts?: { note?: string; blind?: boolean }) => void;
  onAction: (stage: SkillStageKey, action: SkillStageActionInput['action']) => void;
  onOpenDrawer: (d: DrawerState) => void;
  onOpenCheckFile: (check: SkillCheck) => void;
}

export function StageResult({
  optView,
  stageIndex,
  stageView,
  busy,
  blind,
  setBlind,
  onSelectStage,
  onStart,
  onAction,
  onOpenDrawer,
  onOpenCheckFile,
}: StageResultProps) {
  const [fileIdx, setFileIdx] = useState(0);
  const [addingCase, setAddingCase] = useState(false);
  const [caseNote, setCaseNote] = useState('');

  const key = STAGE_LIST[stageIndex]!.key;
  const label = SKILL_STAGE_LABEL[key];
  const record = optView?.stages[key];
  const lock = stageView === 'todo' ? optView?.locks[key] ?? null : null;

  useEffect(() => {
    setFileIdx(0);
    setAddingCase(false);
    setCaseNote('');
  }, [optView?.target, key]);

  const isRecheck = stageView === 'stale' && !!optView?.staleBy?.[key];
  const head = (summary: ReactNode, actions: ReactNode) => (
    <div className="so-res__head">
      <span className={`so-res__state is-${isRecheck ? 'recheck' : stageView}`}><i />{isRecheck ? RECHECK_TEXT : ST_TEXT[stageView]}</span>
      <span className="so-res__sum">{summary}</span>
      <span className="so-res__acts">{actions}</span>
    </div>
  );

  // 1. 硬依赖锁定页
  if (lock) {
    const needIdx = lock.includes('用例') ? 1 : 0;
    const needLabel = STAGE_LIST[needIdx]!.label;
    return (
      <div className="so-res">
        {head(<>{lock}：{label}要用到「{needLabel}」的结果</>, null)}
        <div className="so-locked">
          <span className="so-locked__ic"><Icon name="lock" size={16} /></span>
          <p>完成「{needLabel}」后自动解锁。也可以把它标成「已跳过」，但这一阶段仍需要前一阶段的产物。</p>
          <Button size="sm" variant="primary" onClick={() => onSelectStage(needIdx)}>去{needLabel}</Button>
        </div>
      </div>
    );
  }

  const running = stageView === 'run';
  const canSkip = !running && stageView !== 'skip';

  // 通用未做页（无历史结果）
  const hasContent =
    (key === 'struct' && (record?.checks?.length ?? 0) > 0) ||
    (key === 'cases' && (record?.cases?.length ?? 0) > 0) ||
    (key === 'effect' && !!record?.effect) ||
    (key === 'improve' && !!record?.improve) ||
    (key === 'trigger' && !!record?.trigger);

  if (stageView === 'todo' && !hasContent) {
    return (
      <div className="so-res">
        {head(record?.summary || `尚未运行${label}`, (
          <>
            {key === 'effect' && (
              <label className="so-inline-switch">
                <Switch size="sm" checked={blind} onCheckedChange={setBlind} aria-label="盲评" />
                盲评
              </label>
            )}
            {canSkip && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(key, 'skip')}>跳过</Button>
            )}
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => onStart(key, key === 'effect' ? { blind } : undefined)}
            >
              开始{label}
            </Button>
          </>
        ))}
        {key === 'trigger' && (
          <div className="so-kpis">
            <div className="so-kpi">
              <span className="so-kpi__k">上次测试集准确率</span>
              <span className="so-kpi__v">—</span>
              <span className="so-kpi__d">还没跑过</span>
            </div>
          </div>
        )}
        <p className="so-empty">{STAGE_INTRO[key]}</p>
      </div>
    );
  }

  // 2. 结构检查
  if (key === 'struct') {
    const checks = record?.checks ?? [];
    const bad = checks.filter((c) => !c.stale && c.ok === false).length;
    const warn = checks.filter((c) => !c.stale && c.ok === 'warn').length;
    const staleCount = checks.filter((c) => c.stale).length;
    const patternLabel = optView?.pattern ? SKILL_PATTERN_LABEL[optView.pattern] : null;
    return (
      <div className="so-res">
        {head(
          record?.summary || (
            <>
              官方清单 {checks.length} 项
              {bad > 0 && <> · <em className="is-bad">{bad} 项问题</em></>}
              {warn > 0 && <> · {warn} 项提醒</>}
              {staleCount > 0 && <> · {staleCount} 项待重新检查</>}
            </>
          ),
          <>
            {canSkip && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(key, 'skip')}>跳过</Button>}
            {!running && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStart(key)}>重新检查</Button>}
          </>,
        )}
        {patternLabel && (
          <div className="so-pattern">
            <span className="so-pattern__k">结构模式</span>
            <span className="so-pattern__v">{patternLabel}</span>
            <span className="so-pattern__note">首次由模型判定</span>
          </div>
        )}
        {checks.length > 0 ? (
          <ul className="so-checks">
            {checks.map((c, i) => {
              const rowCls = c.stale ? 'stale' : c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'warn';
              return (
                <li key={c.id || c.rule} style={vars({ '--i': i })}>
                  <button
                    type="button"
                    className={`so-check-row is-${rowCls}`}
                    onPointerMove={spot}
                    onClick={() => onOpenCheckFile(c)}
                  >
                    <i className="so-check-row__ic">
                      {c.stale ? '·' : c.ok === true ? <Icon name="check" size={10} /> : '!'}
                    </i>
                    <span className="so-check-row__rule">{c.rule}</span>
                    <span className="so-check-row__by">{c.by === 'program' ? '程序' : '模型'}</span>
                    <span
                      className="so-check-row__val"
                      title={c.stale ? (c.value ? `待重新检查 · ${c.value}` : '待重新检查') : (c.value || '—')}
                    >
                      {c.stale ? (
                        <>
                          <span className="so-check-row__stale-tag">待重新检查</span>
                          {c.value ? ` · ${c.value}` : ''}
                        </>
                      ) : (
                        c.value || '—'
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="so-empty">{running ? '正在执行结构检查…' : STAGE_INTRO.struct}</p>
        )}
      </div>
    );
  }

  // 3. 准备用例
  if (key === 'cases') {
    const cases = record?.cases ?? [];
    const repCount = cases.filter((c) => c.source === 'report').length;
    const offCount = cases.filter((c) => c.source === 'official').length;
    const usrCount = cases.filter((c) => c.source === 'user').length;
    const sumParts = [
      `${cases.length} 个用例`,
      repCount > 0 && `${repCount} 个来自历史上报`,
      offCount > 0 && `${offCount} 个按官方补`,
      usrCount > 0 && `${usrCount} 个用户补充`,
    ].filter(Boolean).join(' · ');

    return (
      <div className="so-res">
        {head(
          record?.summary || sumParts,
          <>
            {!running && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAddingCase((v) => !v)}>
                补用例
              </Button>
            )}
            {canSkip && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(key, 'skip')}>跳过</Button>}
            {!running && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStart(key)}>重做</Button>}
          </>,
        )}
        {addingCase && !running && (
          <form
            className="so-note-bar"
            onSubmit={(e) => {
              e.preventDefault();
              const note = caseNote.trim();
              if (!note) return;
              onStart('cases', { note });
              setCaseNote('');
              setAddingCase(false);
            }}
          >
            <input
              type="text"
              value={caseNote}
              onChange={(e) => setCaseNote(e.target.value)}
              placeholder="描述要补充的场景或边界用例…"
              aria-label="补充用例说明"
            />
            <Button size="sm" variant="primary" type="submit" disabled={busy || !caseNote.trim()}>发送</Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setAddingCase(false)}>取消</Button>
          </form>
        )}
        {cases.length > 0 ? (
          <ul className="so-cases">
            {cases.map((c, i) => {
              const src = CASE_SRC_LABEL[c.source] ?? CASE_SRC_LABEL.official;
              const isHoldout = c.split === 'holdout';
              const splitLabel = isHoldout ? '留出' : '开发';
              return (
                <li key={c.id} style={vars({ '--i': i })}>
                  <button
                    type="button"
                    className="so-case"
                    onPointerMove={spot}
                    onClick={() =>
                      onOpenDrawer({
                        kind: 'text',
                        title: `用例 ${c.id}`,
                        sub: `${splitLabel}集 · ${src.text} · ${c.expectations.length} 条期望`,
                        tok: tokOf(`${c.prompt}\n${c.expectations.join('\n')}`),
                        body: `${c.prompt}\n\n期望：\n${c.expectations.map((e) => `- ${e}`).join('\n')}`,
                      })
                    }
                  >
                    <span className="so-case__id">{c.id}</span>
                    <span className="so-case__p">{c.prompt}</span>
                    <span className={`so-case__split ${isHoldout ? 'is-holdout' : 'is-dev'}`}>{splitLabel}</span>
                    <span className={`so-case__src ${src.cls}`}>{src.text}</span>
                    <span className="so-case__exp">{c.expectations.length} 条期望</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="so-empty">{running ? '正在准备用例…' : STAGE_INTRO.cases}</p>
        )}
      </div>
    );
  }

  // 4. 效果评估
  if (key === 'effect') {
    const eff = record?.effect;
    const runs = eff?.runs ?? [];
    const totalW = runs.reduce((a, r) => a + r.withPass, 0);
    const totalB = runs.reduce((a, r) => a + r.basePass, 0);
    const totalOf = runs.reduce((a, r) => a + r.total, 0);
    const pw = totalOf > 0 ? Math.round((totalW / totalOf) * 100) : 0;
    const pb = totalOf > 0 ? Math.round((totalB / totalOf) * 100) : 0;
    const prevRuns = record?.prevEffect?.runs ?? [];
    const prevW = prevRuns.reduce((a, r) => a + r.withPass, 0);
    const prevOf = prevRuns.reduce((a, r) => a + r.total, 0);
    const prevPw = prevOf > 0 ? Math.round((prevW / prevOf) * 100) : null;
    const tokDiffPct = eff?.withTokens !== undefined && eff?.baseTokens && eff.baseTokens > 0
      ? Math.round(((eff.withTokens - eff.baseTokens) / eff.baseTokens) * 100)
      : null;

    return (
      <div className="so-res">
        {head(
          record?.summary || (eff ? `${eff.model ? `${eff.model} · ` : ''}每个用例 ${eff.runsPerCase} 次 · 对照：不带 skill` : '效果评估'),
          <>
            <label className="so-inline-switch">
              <Switch size="sm" checked={blind} onCheckedChange={setBlind} aria-label="盲评" />
              盲评
            </label>
            {canSkip && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(key, 'skip')}>跳过</Button>}
            {!running && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStart(key, { blind })}>重新评估</Button>}
          </>,
        )}
        {eff ? (
          <>
            <div className="so-kpis">
              <div className="so-kpi" style={vars({ '--i': 0 })}>
                <span className="so-kpi__k">通过率</span>
                <span className="so-kpi__v"><Num value={pw} /><small>%</small></span>
                <span className={`so-kpi__d${pw >= pb ? ' is-up' : ' is-down'}`}>
                  对照 {pb}% · {pw >= pb ? `+${pw - pb}` : `${pw - pb}`}
                </span>
                {prevPw !== null && (
                  <span className={`so-kpi__d is-prev${pw >= prevPw ? ' is-up' : ' is-down'}`}>
                    带 skill 通过率 {prevPw}% → {pw}%
                  </span>
                )}
              </div>
              {eff.withTokens !== undefined && (
                <div className="so-kpi" style={vars({ '--i': 1 })}>
                  <span className="so-kpi__k">用量</span>
                  <span className="so-kpi__v"><Num value={eff.withTokens / 1000} digits={1} /><small>k tok</small></span>
                  {eff.baseTokens !== undefined && (
                    <span className={`so-kpi__d${tokDiffPct !== null && tokDiffPct > 0 ? ' is-down' : ' is-up'}`}>
                      对照 {fmtTok(eff.baseTokens)}{tokDiffPct !== null ? ` · ${tokDiffPct >= 0 ? `+${tokDiffPct}` : tokDiffPct}%` : ''}
                    </span>
                  )}
                </div>
              )}
              {eff.withSeconds !== undefined && (
                <div className="so-kpi" style={vars({ '--i': 2 })}>
                  <span className="so-kpi__k">耗时</span>
                  <span className="so-kpi__v"><Num value={eff.withSeconds} /><small>s</small></span>
                  {eff.baseSeconds !== undefined && (
                    <span className="so-kpi__d">
                      对照 {eff.baseSeconds}s · {eff.withSeconds >= eff.baseSeconds ? `+${eff.withSeconds - eff.baseSeconds}s` : `${eff.withSeconds - eff.baseSeconds}s`}
                    </span>
                  )}
                </div>
              )}
              {eff.blind && (
                <div className="so-kpi" style={vars({ '--i': 3 })}>
                  <span className="so-kpi__k">盲评</span>
                  <span className="so-kpi__v"><Num value={eff.blind.win} /><small> 胜</small></span>
                  <span className="so-kpi__d">{eff.blind.tie} 平 · {eff.blind.lose} 负</span>
                </div>
              )}
            </div>
            {runs.length > 0 && (
              <>
                <ul className="so-bars">
                  {runs.map((r, i) => (
                    <li key={r.caseId} style={vars({ '--i': i })}>
                      <button
                        type="button"
                        className="so-bar"
                        onPointerMove={spot}
                        onClick={() =>
                          onOpenDrawer({
                            kind: 'text',
                            title: `用例 ${r.caseId} · 评分`,
                            sub: `带 skill ${r.withPass}/${r.total} · 对照 ${r.basePass}/${r.total}`,
                            tok: r.grading ? tokOf(r.grading) : undefined,
                            body: r.grading || `带 skill 通过 ${r.withPass}/${r.total} 条期望，对照通过 ${r.basePass}/${r.total} 条期望。`,
                          })
                        }
                      >
                        <span className="so-bar__id">用例 {r.caseId}</span>
                        <span className="so-bar__track">
                          <i className="is-with" style={vars({ '--p': r.total > 0 ? r.withPass / r.total : 0 })} />
                          <i className="is-base" style={{ left: `${r.total > 0 ? (r.basePass / r.total) * 100 : 0}%` }} />
                        </span>
                        <span className="so-bar__v">{r.withPass}/{r.total}<small> · {r.basePass}</small></span>
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="so-legend"><i className="is-with" />带 skill<i className="is-base" />不带 skill · 点一行看 grader 逐条判定</p>
              </>
            )}
          </>
        ) : (
          <p className="so-empty">{running ? '正在执行效果评估…' : STAGE_INTRO.effect}</p>
        )}
      </div>
    );
  }

  // 5. 改进正文
  if (key === 'improve') {
    const imp = record?.improve;
    const files = imp?.files ?? [];
    const activeIdx = Math.min(fileIdx, Math.max(0, files.length - 1));
    const curFile = files[activeIdx];
    const pending = imp?.decision === 'pending';
    const applied = imp?.decision === 'applied';
    const discarded = imp?.decision === 'discarded';
    const reverted = imp?.decision === 'reverted';

    return (
      <div className="so-res">
        {head(
          record?.summary || (imp ? `迭代 ${imp.iteration}${imp.note ? ` · ${imp.note}` : ''}` : '改进正文'),
          <>
            {pending && (
              <>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('improve', 'discard')}>放弃</Button>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => onAction('improve', 'apply')}>采用改动</Button>
              </>
            )}
            {applied && (
              <>
                <span className="so-decision is-applied">已自动采用</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('improve', 'revert')}>撤销</Button>
              </>
            )}
            {discarded && <span className="so-decision is-discarded">模型判定不保留</span>}
            {reverted && <span className="so-decision is-reverted">已撤销</span>}
            {!pending && canSkip && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(key, 'skip')}>跳过</Button>
            )}
            {!running && !pending && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStart(key)}>重做</Button>
            )}
          </>,
        )}
        {discarded && imp?.reason && (
          <div className="so-reason">{imp.reason}</div>
        )}
        {imp?.holdout && (
          <div className={`so-holdout ${imp.holdout.passed ? 'is-ok' : 'is-bad'}`}>
            <span className="so-holdout__tag">{imp.holdout.passed ? '验收通过' : '验收未通过'}</span>
            <span className="so-holdout__stat">
              留出集 {imp.holdout.pass}/{imp.holdout.total} 通过
              {imp.holdout.baselinePass !== undefined ? `（原版 ${imp.holdout.baselinePass}/${imp.holdout.total}）` : ''}
            </span>
            {imp.holdout.note && <span className="so-holdout__note">{imp.holdout.note}</span>}
          </div>
        )}
        {curFile ? (
          <>
            <div className="so-files" role="tablist" aria-label="改动文件">
              {files.map((x, i) => {
                const s = diffStat(diffLines(x.before, x.after));
                return (
                  <button
                    key={x.path}
                    type="button"
                    role="tab"
                    aria-selected={i === activeIdx}
                    className={`so-file${i === activeIdx ? ' is-on' : ''}`}
                    onClick={() => setFileIdx(i)}
                  >
                    <span className="so-file__p">{x.path}</span>
                    <span className="so-file__s"><b className="is-add">+{s.add}</b><b className="is-del">−{s.del}</b></span>
                    <span className="so-file__t">{fmtTok(tokOf(x.before))} → {fmtTok(tokOf(x.after))}</span>
                  </button>
                );
              })}
              <button
                type="button"
                className="so-textbtn so-files__full"
                onClick={() =>
                  onOpenDrawer({
                    kind: 'text',
                    title: curFile.path,
                    sub: '改后全文',
                    tok: tokOf(curFile.after),
                    body: curFile.after,
                  })
                }
              >
                看全文
              </button>
            </div>
            <SideDiff before={curFile.before} after={curFile.after} />
          </>
        ) : (
          <p className="so-empty">{running ? '正在生成改进方案…' : discarded ? '本轮未保留文件改动。' : STAGE_INTRO.improve}</p>
        )}
      </div>
    );
  }

  // 6. 触发评估
  const trig = record?.trigger;
  const hasDescDiff = trig?.descBefore !== undefined && trig?.descAfter !== undefined;
  const trigPending = hasDescDiff && trig?.decision === 'pending';
  const trigApplied = trig?.decision === 'applied';
  const trigDiscarded = trig?.decision === 'discarded';
  const trigReverted = trig?.decision === 'reverted';
  const passBar = trig?.passBar ?? TRIGGER_PASS_BAR;
  const barPct = Math.round(passBar * 100);
  const displayScore = trig ? (trig.bestScore ?? trig.baseScore) : undefined;
  const scorePct = displayScore !== undefined ? Math.round(displayScore * 100) : null;
  const trigPassed = trig?.passed ?? (displayScore !== undefined ? displayScore >= passBar : undefined);

  return (
    <div className="so-res">
      {head(
        record?.summary || (trig
          ? `${scorePct !== null ? `准确率 ${scorePct}% · 门槛 ${barPct}% · ` : ''}${trig.queries} 条查询 · 训练 ${trig.train} / 测试 ${trig.test} · 每条 ${trig.runsPerQuery} 次`
          : '触发评估'),
        <>
          {trigPending && (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('trigger', 'discard')}>放弃</Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onAction('trigger', 'apply')}>采用改动</Button>
            </>
          )}
          {trigApplied && (
            <>
              <span className="so-decision is-applied">已自动采用</span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction('trigger', 'revert')}>撤销</Button>
            </>
          )}
          {trigDiscarded && <span className="so-decision is-discarded">模型判定不保留</span>}
          {trigReverted && <span className="so-decision is-reverted">已撤销</span>}
          {canSkip && !trigPending && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(key, 'skip')}>跳过</Button>}
          {!running && !trigPending && (
            <Button size="sm" variant={trig ? 'ghost' : 'primary'} disabled={busy} onClick={() => onStart(key)}>
              {trig ? '重新评估' : '开始触发评估'}
            </Button>
          )}
        </>,
      )}
      {trigDiscarded && trig?.reason && (
        <div className="so-reason">{trig.reason}</div>
      )}
      {trig ? (
        <>
          <div className="so-kpis">
            <div className="so-kpi" style={vars({ '--i': 0 })}>
              <span className="so-kpi__k">测试集准确率</span>
              <span className="so-kpi__v">
                {scorePct !== null ? <><Num value={scorePct} /><small>%</small></> : '—'}
              </span>
              <span className={`so-kpi__d${trigPassed === true ? ' is-up' : trigPassed === false ? ' is-down' : ''}`}>
                {scorePct !== null ? `准确率 ${scorePct}% · 门槛 ${barPct}%` : `门槛 ${barPct}%`}
                {trig.baseScore !== undefined && trig.bestScore !== undefined
                  ? ` · 原版 ${Math.round(trig.baseScore * 100)}%`
                  : ''}
              </span>
            </div>
            <div className="so-kpi" style={vars({ '--i': 1 })}>
              <span className="so-kpi__k">查询集</span>
              <span className="so-kpi__v"><Num value={trig.queries} /><small> 条</small></span>
              <span className="so-kpi__d">训练 {trig.train} / 测试 {trig.test}</span>
            </div>
          </div>
          {trig.stolen && trig.stolen.length > 0 && (
            <div className="so-stolen">
              <span className="so-stolen__t">被其他 skill 抢走 {trig.stolen.length} 条</span>
              <ul>
                {trig.stolen.map((x, i) => (
                  <li key={`${x.query}-${i}`}>
                    <span className="so-stolen__q" title={x.query}>{x.query}</span>
                    <span className="so-stolen__by">→ {x.by.split(':').pop() || x.by}</span>
                    <span className="so-stolen__n">{x.count} / {x.runs} 次</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {hasDescDiff && <SideDiff before={trig.descBefore!} after={trig.descAfter!} />}
        </>
      ) : (
        <p className="so-empty">{running ? '正在执行触发评估…' : STAGE_INTRO.trigger}</p>
      )}
    </div>
  );
}
