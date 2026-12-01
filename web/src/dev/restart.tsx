// 服务重启横幅 & 委派状态调试页：http://127.0.0.1:5173/?dev=restart
// 参数：&theme=dark|light&banner=idle|draining|draining-no-cd|drained|offline&delegate=all|running|resuming|paused|done|error|stopped
import { useEffect, useMemo, useState } from 'react';
import type { DelegateJobInfo, DelegateJobState, DrainStateView, SubagentRun, Turn } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../app/MainApp.css';
import { DELEGATE_STATE_LABEL } from '../core/delegateState';
import { DrainBanner } from '../ui/app/DrainBanner';
import { DelegateContext } from '../ui/flow/delegateContext';
import { SessionDock } from '../ui/flow/SessionDock';
import { SubagentOverlay } from '../ui/flow/SubagentOverlay';
import './restart.css';

type BannerMode = 'idle' | 'draining' | 'draining-no-cd' | 'drained' | 'offline';
type DelegateFilter = 'all' | DelegateJobState;

const ALL_STATES: readonly DelegateJobState[] = ['running', 'resuming', 'paused', 'done', 'error', 'stopped'];

const SAMPLE_TITLES: Record<DelegateJobState, string> = {
  running: '扫描前端依赖并校验类型定义',
  resuming: '分析测试覆盖率并补齐边界用例',
  paused: '整理接口变更清单与迁移步骤',
  done: '生成样式变量核对报告',
  error: '验证远端仓库同步状态',
  stopped: '批量检查历史日志归档',
};

function makeTurn(id: string, status: Turn['status'], answer = '', reason?: string): Turn {
  return {
    id,
    userText: '',
    attachments: [],
    startedAt: Date.now() - 42_000,
    endedAt: status === 'running' ? undefined : Date.now() - 6_000,
    status,
    statusText: '',
    steps: [],
    subagents: [],
    answer,
    reason,
  };
}

function buildSampleRuns(): { runs: SubagentRun[]; jobs: DelegateJobInfo[] } {
  const now = Date.now();
  const runs: SubagentRun[] = [];
  const jobs: DelegateJobInfo[] = [];

  for (const state of ALL_STATES) {
    const id = `dev-delegate-${state}`;
    const isUnfinished = state === 'running' || state === 'resuming' || state === 'paused';
    const runStatus: SubagentRun['status'] = isUnfinished ? 'running' : state === 'error' ? 'error' : 'done';
    const answer =
      state === 'done'
        ? '已完成核对，所有组件样式均复用设计变量。'
        : state === 'stopped'
          ? '（已停止）已处理前 3 个目录，剩余任务已中止。'
          : state === 'error'
            ? '远端连接超时，请稍后重试。'
            : '';
    const run: SubagentRun = {
      toolUseId: id,
      title: SAMPLE_TITLES[state],
      delegate: true,
      background: true,
      model: state === 'resuming' || state === 'paused' ? 'gpt-5.3-codex' : 'claude-sonnet-4-5-20250929',
      effort: 'medium',
      status: runStatus,
      delegateState: state === 'resuming' || state === 'paused' || state === 'stopped' ? state : undefined,
      turn: makeTurn(`turn-${id}`, runStatus, answer, state === 'error' ? '连接超时' : undefined),
      route: {
        backend: state === 'resuming' || state === 'paused' ? 'codex' : 'claude',
        accountId: state === 'resuming' || state === 'paused' ? 'dev-codex' : 'dev-claude',
        model: state === 'resuming' || state === 'paused' ? 'gpt-5.3-codex' : 'claude-sonnet-4-5-20250929',
        effort: 'medium',
      },
    };
    runs.push(run);
    jobs.push({
      toolUseId: id,
      conversationId: `conv-${state}`,
      description: SAMPLE_TITLES[state],
      background: true,
      state,
      startedAt: now - 42_000,
      endedAt: isUnfinished ? undefined : now - 6_000,
      pending: state === 'resuming' ? 1 : 0,
      tail: answer,
      error: state === 'error' ? '连接超时' : undefined,
    });
  }
  return { runs, jobs };
}

function readParam<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const v = new URLSearchParams(location.search).get(key);
  return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

export default function RestartDevPage() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => readParam('theme', ['dark', 'light'] as const, 'dark'));
  const [reduceMotion, setReduceMotion] = useState(false);
  const [bannerMode, setBannerMode] = useState<BannerMode>(() =>
    readParam('banner', ['idle', 'draining', 'draining-no-cd', 'drained', 'offline'] as const, 'draining'),
  );
  const [deadlineAt, setDeadlineAt] = useState(() => Date.now() + 45_000);
  const [delegateFilter, setDelegateFilter] = useState<DelegateFilter>(() =>
    readParam('delegate', ['all', ...ALL_STATES] as const, 'all'),
  );
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  const [lastAction, setLastAction] = useState<string>('');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (reduceMotion) document.documentElement.dataset.motion = 'reduce';
    else delete document.documentElement.dataset.motion;
    return () => {
      delete document.documentElement.dataset.motion;
    };
  }, [reduceMotion]);

  const drainState = useMemo<DrainStateView>(() => {
    if (bannerMode === 'draining') {
      return { active: true, phase: 'draining', reason: 'rebuild', startedAt: Date.now() - 5_000, deadlineAt };
    }
    if (bannerMode === 'draining-no-cd') {
      return { active: true, phase: 'draining', reason: 'rebuild', startedAt: Date.now() - 5_000 };
    }
    if (bannerMode === 'drained') {
      return { active: true, phase: 'drained', reason: 'rebuild', startedAt: Date.now() - 18_000 };
    }
    return { active: false, phase: 'idle' };
  }, [bannerMode, deadlineAt]);

  const { runs, jobs } = useMemo(() => buildSampleRuns(), []);
  const shownRuns = useMemo(
    () => (delegateFilter === 'all' ? runs : runs.filter((r) => r.toolUseId === `dev-delegate-${delegateFilter}`)),
    [runs, delegateFilter],
  );
  const dockTurns = useMemo<Turn[]>(
    () => [
      {
        id: 'dev-turn-1',
        userText: '示例主轮',
        attachments: [],
        startedAt: Date.now() - 60_000,
        endedAt: Date.now() - 10_000,
        status: 'done',
        statusText: '',
        steps: [],
        subagents: shownRuns,
        answer: '',
      },
    ],
    [shownRuns],
  );
  const openRun = useMemo(() => runs.find((r) => r.toolUseId === openRunId) ?? null, [runs, openRunId]);

  const delegateActions = useMemo(
    () => ({
      stop: (toolUseId: string) => setLastAction(`已点击停止：${toolUseId}`),
    }),
    [],
  );

  const selectBanner = (mode: BannerMode) => {
    if (mode === 'draining') setDeadlineAt(Date.now() + 45_000);
    setBannerMode(mode);
  };

  return (
    <div className="rs-dev">
      <div className="rs-dev__wrap">
        <header className="rs-dev__head">
          <div>
            <h1 className="rs-dev__title">服务重启与委派状态调试页</h1>
            <p className="rs-dev__sub">切换横幅状态、断线接管与委派任务六种状态；点击任意委派行可预览详情浮层。</p>
          </div>
          <div className="rs-dev__bar">
            <button
              type="button"
              className={`rs-dev__btn${theme === 'dark' ? ' is-active' : ''}`}
              onClick={() => setTheme('dark')}
            >
              深色主题
            </button>
            <button
              type="button"
              className={`rs-dev__btn${theme === 'light' ? ' is-active' : ''}`}
              onClick={() => setTheme('light')}
            >
              浅色主题
            </button>
            <button
              type="button"
              className={`rs-dev__btn${reduceMotion ? ' is-active' : ''}`}
              onClick={() => setReduceMotion((v) => !v)}
            >
              {reduceMotion ? '已减少动效' : '标准动效'}
            </button>
          </div>
        </header>

        <section className="rs-dev__card" aria-label="重启中横幅预览">
          <div className="rs-dev__card-head">
            <h2 className="rs-dev__card-title">1. 重启中横幅</h2>
            <div className="rs-dev__bar">
              {(
                [
                  ['draining', '准备重启（含倒计时）'],
                  ['draining-no-cd', '准备重启（无倒计时）'],
                  ['drained', '即将重启'],
                  ['offline', '断线重连接管'],
                  ['idle', '空闲（隐藏）'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`rs-dev__btn${bannerMode === mode ? ' is-active' : ''}`}
                  onClick={() => selectBanner(mode)}
                >
                  {label}
                </button>
              ))}
              {bannerMode === 'draining' && (
                <button type="button" className="rs-dev__btn" onClick={() => setDeadlineAt(Date.now() + 45_000)}>
                  重置 45s
                </button>
              )}
            </div>
          </div>

          <div className="rs-dev__stage">
            <div className="rs-dev__stage-hint">主会话流区域（横幅浮于输入框上方，与断线重连提示同位置平滑切换）</div>
            <DrainBanner state={drainState} hidden={bannerMode === 'offline'} />
            {bannerMode === 'offline' && (
              <div className="cz-app__notice cz-app__notice--warn" role="status">
                连接已断开，正在重连…
              </div>
            )}
            <div className="rs-dev__composer-mock">输入消息…</div>
          </div>
        </section>

        <section className="rs-dev__card" aria-label="委派任务状态预览">
          <div className="rs-dev__card-head">
            <h2 className="rs-dev__card-title">2. 委派任务状态（running / resuming / paused / done / error / stopped）</h2>
            <div className="rs-dev__bar">
              <button
                type="button"
                className={`rs-dev__btn${delegateFilter === 'all' ? ' is-active' : ''}`}
                onClick={() => setDelegateFilter('all')}
              >
                全部状态
              </button>
              {ALL_STATES.map((st) => (
                <button
                  key={st}
                  type="button"
                  className={`rs-dev__btn${delegateFilter === st ? ' is-active' : ''}`}
                  onClick={() => setDelegateFilter(st)}
                >
                  {st}（{DELEGATE_STATE_LABEL[st]}）
                </button>
              ))}
            </div>
          </div>

          <div className="rs-dev__dock-wrap">
            <DelegateContext.Provider value={delegateActions}>
              <SessionDock
                turns={dockTurns}
                sessionKey={`restart-dev-${delegateFilter}`}
                onOpenSubagent={(_turnId, toolUseId) => setOpenRunId(toolUseId)}
              />
            </DelegateContext.Provider>
          </div>
          {lastAction && <p className="rs-dev__log">{lastAction}</p>}
        </section>
      </div>

      <SubagentOverlay
        run={openRun}
        onClose={() => setOpenRunId(null)}
        delegates={jobs}
        onDelegateStop={(toolUseId) => setLastAction(`浮层已点击停止：${toolUseId}`)}
      />
    </div>
  );
}
