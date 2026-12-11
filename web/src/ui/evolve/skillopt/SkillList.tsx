// Skill 页左列：按来源分组的 Skill 列表 + 批量模式/移除 + 撤销提示 + 官方上游版本。
import { useMemo, useState } from 'react';
import type { SkillMode, SkillStageKey, SkillStageView, SkillUpstreamInfo } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import { Button, Dialog } from '../../kit';
import { groupSkillsBySource } from '../../context/skillGrouping';
import { fmtStageTime, fromUiMode, MODE_TEXT, RECHECK_TEXT, spot, ST_TEXT, STAGE_LIST, toUiMode, type MergedSkill, type UiMode } from './types';

function Pips({
  st,
  staleBy,
  compact,
}: {
  st: SkillStageView[];
  staleBy?: Partial<Record<SkillStageKey, SkillStageKey>>;
  compact?: boolean;
}) {
  return (
    <span
      className={`so-pips${compact ? ' is-compact' : ''}`}
      aria-label={st
        .map((x, i) => {
          const item = STAGE_LIST[i];
          const isRecheck = x === 'stale' && !!item && !!staleBy?.[item.key];
          return `${item?.short ?? ''}${isRecheck ? RECHECK_TEXT : ST_TEXT[x]}`;
        })
        .join('，')}
    >
      {st.map((x, i) => {
        const key = STAGE_LIST[i]?.key;
        const isRecheck = x === 'stale' && !!key && !!staleBy?.[key];
        return <i key={i} className={`so-pip is-${isRecheck ? 'recheck' : x}`} />;
      })}
    </span>
  );
}

function ModeDot({ mode }: { mode: UiMode }) {
  return <span className={`so-mdot is-${mode}`} aria-label={MODE_TEXT[mode]} />;
}

export interface SkillListProps {
  skills: MergedSkill[];
  loading: boolean;
  selId: string | null;
  onSel: (id: string) => void;
  canBatchMode: boolean;
  canBatchRemove: boolean;
  onBatchMode: (names: string[], mode: SkillMode) => void;
  onBatchRemove: (names: string[]) => void;
  undoAvailable: boolean;
  onUndo: () => void;
  upstream: SkillUpstreamInfo | null;
  upstreamBusy: boolean;
  onCheckUpstream: () => void;
  /** 「触发冲突」入口：已确认冲突对数（null = 还没检测过）、是否检测中、是否正在看这个视图 */
  conflict?: { confirmed: number | null; running: boolean; on: boolean; onOpen: () => void } | null;
}

export function SkillList({
  skills,
  loading,
  selId,
  onSel,
  canBatchMode,
  canBatchRemove,
  onBatchMode,
  onBatchRemove,
  undoAvailable,
  onUndo,
  upstream,
  upstreamBusy,
  onCheckUpstream,
  conflict,
}: SkillListProps) {
  const [selecting, setSelecting] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [confirmRemove, setConfirmRemove] = useState<string[] | null>(null);

  const groups = useMemo(() => groupSkillsBySource(skills), [skills]);
  const validChecked = useMemo(() => {
    const ids = new Set(skills.map((s) => s.id));
    const next = new Set<string>();
    for (const id of checked) if (ids.has(id)) next.add(id);
    return next;
  }, [skills, checked]);

  const checkedItems = useMemo(
    () => skills.filter((s) => validChecked.has(s.id)),
    [skills, validChecked],
  );
  const removableNames = useMemo(
    () => checkedItems.filter((s) => s.removable).map((s) => s.name),
    [checkedItems],
  );
  const modeNames = useMemo(
    () => checkedItems.filter((s) => s.ctx !== null).map((s) => s.name),
    [checkedItems],
  );

  const toggleSelecting = () => {
    setSelecting((v) => !v);
    setChecked(new Set());
    setConfirmRemove(null);
  };

  const canSelect = (canBatchMode || canBatchRemove) && skills.length > 0;
  const checkedTime = upstream?.checkedAt ? fmtStageTime(upstream.checkedAt) : null;
  const upstreamWarn = upstream?.error
    ? `检查失败：${upstream.error}`
    : upstream?.latest && upstream.latest !== upstream.commit
      ? `发现新版 ${upstream.latest}（未生效，沿用 ${upstream.commit}）`
      : null;

  return (
    <aside className="so-list" aria-label="Skill 列表">
      <div className="so-list__head">
        <span className="so-list__title">Skills</span>
        <span className="so-list__count">{skills.length}</span>
        {canSelect && (
          <button type="button" className="so-textbtn" onClick={toggleSelecting}>
            {selecting ? '完成' : '选择'}
          </button>
        )}
      </div>
      <div className="so-list__scroll">
        {conflict && skills.length > 0 && !selecting && (
          <button
            type="button"
            className={`so-row cz-spot is-conflict${conflict.on ? ' is-on' : ''}`}
            onPointerMove={spot}
            onClick={conflict.onOpen}
            aria-pressed={conflict.on}
            title="检查哪些 skill 会抢同一类请求"
          >
            <span className="so-row__ic" aria-hidden="true"><Icon name="swap-h" size={12} /></span>
            <span className="so-row__name">触发冲突</span>
            {conflict.running ? (
              <span className="so-row__badge is-run" aria-label="检测中" />
            ) : conflict.confirmed !== null && (
              <span className={`so-row__badge${conflict.confirmed > 0 ? ' is-bad' : ''}`} aria-label={`已确认 ${conflict.confirmed} 对`}>
                {conflict.confirmed}
              </span>
            )}
          </button>
        )}
        {groups.map((g) => (
          <div key={g.key} className="so-list__grp" data-skill-group={g.key}>
            <div className="so-list__glabel">{g.label}</div>
            {g.items.map((s) => {
              const on = s.id === selId && !conflict?.on;
              const ck = validChecked.has(s.id);
              const uiMode = s.mode ? toUiMode(s.mode) : null;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`so-row cz-spot${on && !selecting ? ' is-on' : ''}${ck ? ' is-checked' : ''}${uiMode === 'off' ? ' is-off' : ''}`}
                  onPointerMove={spot}
                  onClick={() => {
                    if (!selecting) {
                      onSel(s.id);
                      return;
                    }
                    setConfirmRemove(null);
                    const next = new Set(validChecked);
                    if (ck) next.delete(s.id);
                    else next.add(s.id);
                    setChecked(next);
                  }}
                  aria-pressed={selecting ? ck : on}
                  title={s.name}
                >
                  {selecting ? (
                    <span className={`so-check${ck ? ' is-on' : ''}`} aria-hidden="true">
                      {ck && <Icon name="check" size={10} />}
                    </span>
                  ) : (
                    uiMode && <ModeDot mode={uiMode} />
                  )}
                  <span className="so-row__name">{s.short}</span>
                  {!s.isPlugin && !s.isProject && s.row && <Pips st={s.stages} staleBy={s.staleBy} compact />}
                </button>
              );
            })}
          </div>
        ))}
        {skills.length === 0 && (
          <div className="so-list__empty">{loading ? '读取中…' : '没有 skill'}</div>
        )}
      </div>

      {undoAvailable && !selecting && (
        <div className="so-undo-bar" role="status">
          <span>已批量更新模式</span>
          <button type="button" className="so-textbtn" onClick={onUndo}>撤销</button>
        </div>
      )}

      {selecting && (
        <div className="so-batch" role="toolbar" aria-label="批量设置">
          <div className="so-batch__top">
            <span className="so-batch__n">已选 <b>{validChecked.size}</b></span>
            {canBatchRemove && (
              <button
                type="button"
                className="so-batch__btn is-danger so-batch__rm"
                disabled={removableNames.length === 0}
                title={removableNames.length === 0 ? '只有自装 skill 可以移除' : `移除 ${removableNames.length} 个自装 skill`}
                onClick={() => {
                  if (removableNames.length > 0) setConfirmRemove(removableNames);
                }}
              >
                移除{removableNames.length > 0 ? ` (${removableNames.length})` : ''}
              </button>
            )}
          </div>
          {canBatchMode && (
            <span className="so-batch__acts">
              {(['on', 'manual', 'off'] as UiMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  className="so-batch__btn"
                  disabled={modeNames.length === 0}
                  onClick={() => {
                    onBatchMode(modeNames, fromUiMode(m));
                    setChecked(new Set());
                    setConfirmRemove(null);
                  }}
                >
                  <ModeDot mode={m} />
                  {MODE_TEXT[m]}
                </button>
              ))}
            </span>
          )}
        </div>
      )}

      {upstream && (
        <div className="so-upstream">
          <button
            type="button"
            className="so-upstream__btn"
            disabled={upstreamBusy}
            title={`官方 ${upstream.commit}${checkedTime ? ` · ${checkedTime}` : ''}（点击检查官方 skill-creator 更新）`}
            onClick={onCheckUpstream}
          >
            <Icon name="refresh" size={11} />
            <span className="so-upstream__txt">
              {upstreamBusy ? (
                '检查官方版本中…'
              ) : (
                <>
                  官方 {upstream.commit}
                  {checkedTime && <span className="so-upstream__at"> · {checkedTime}</span>}
                </>
              )}
            </span>
          </button>
          {upstreamWarn && <span className="so-upstream__warn">{upstreamWarn}</span>}
        </div>
      )}

      {confirmRemove && confirmRemove.length > 0 && (
        <Dialog
          title={`移除 ${confirmRemove.length} 个自装 skill？`}
          size="md"
          dismiss="form"
          alert
          onClose={() => setConfirmRemove(null)}
          footer={({ close, leave }) => (
            <>
              <Button data-autofocus onClick={close}>取消</Button>
              <Button
                variant="danger"
                className="is-solid"
                onClick={() => {
                  onBatchRemove(confirmRemove);
                  setChecked(new Set());
                  leave();
                }}
              >
                移除 {confirmRemove.length} 个 skill
              </Button>
            </>
          )}
        >
          <p className="ui-dialog__text">目录会移到备份，新会话生效。</p>
        </Dialog>
      )}
    </aside>
  );
}
