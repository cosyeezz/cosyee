// 子代理浮层底部固定统计区：标题行展示模型 / 思考强度 / 账号(后端) / 请求数 / 耗时 / 状态等元信息，
// 整行可点击展开 / 收起（默认展开），展开内容复用 UsageBoard(layout="dock") 展示四块统计卡片。
import { Fragment, useEffect, useId, useMemo, useState } from 'react';
import {
  BUILTIN_PRICES,
  type AccountEntry, type ApiModelMap, type CliModelCost, type DelegateAccountGroup, type DelegateBackendId, type DelegateJobInfo,
  type PriceTable, type SubagentAccountOption, type SubagentConfig, type SubagentRun,
  type Turn, type UsageBilling, type UsageTrack,
} from '@cosyee/shared';
import { DELEGATE_STATE_LABEL, isDelegateUnfinished, resolveDelegateState } from '../../core/delegateState';
import { Chevron } from '../context/Fold';
import { UsageBoard } from '../context/UsageBoard';
import { resolveSubagentContextWindow } from '../context/usageStats';
import { effortText, formatDuration, prettyModel, runParams } from './format';
import './SubagentStatsDock.css';

import { BACKEND_LABEL } from './subagentLabels';
import { machineLabel, useLocalMachine } from '../../core/localMachine';
export { BACKEND_LABEL };

export interface ResolvedDelegateRoute {
  backend: DelegateBackendId | 'remote';
  group?: DelegateAccountGroup;
  accountId?: string;
  model: string | null;
  effort: string | null;
}

/** 委派子代理的路线：服务端上报的实际值优先（设置以后改了也不变），旧记录没有时才按当前设置推算 */
export function resolveDelegateRoute(run: SubagentRun, cfg?: SubagentConfig | null): ResolvedDelegateRoute | null {
  if (run.delegate !== true) return null;
  if (run.route) return { backend: run.route.backend, accountId: run.route.accountId, model: run.route.model ?? null, effort: run.route.effort ?? null };
  if (!cfg) return null;
  const r = (run.subagentType ? cfg.delegate.agents?.[run.subagentType] : undefined) ?? cfg.delegate.default ?? null;
  return r ? { backend: r.backend, group: r.group, model: r.model, effort: r.effort } : null;
}

const defaultGroupOption = (
  subagentAccounts: readonly SubagentAccountOption[] | undefined,
  group: DelegateAccountGroup,
): SubagentAccountOption | undefined =>
  subagentAccounts?.find((a) => a.group === group && a.delegateDefault)
  ?? subagentAccounts?.find((a) => a.group === group);

/** 根据 AccountEntry 判断计费方式（与主会话 MainApp 一致） */
export function billingOfAccount(acc: AccountEntry | undefined): UsageBilling {
  if (!acc?.api) return 'subscription';
  const base = acc.api.baseUrl.trim();
  return !base || /^https?:\/\/api\.anthropic\.com(\/|$)/i.test(base) ? 'api' : 'thirdParty';
}

/** 推算子代理的计费方式：原生跟随主会话；委派按路线账号类型（Claude 订阅/agy/codex/codebuddy/kiro/Kiro CLI → subscription，dsh 按量 → api，API → api/thirdParty） */
export function resolveSubagentBilling(opts: {
  run: SubagentRun;
  subagents?: SubagentConfig | null;
  subagentAccounts?: readonly SubagentAccountOption[];
  accounts?: readonly AccountEntry[];
  sessionBilling?: UsageBilling;
}): UsageBilling {
  const { run, subagents, subagentAccounts, accounts, sessionBilling = 'subscription' } = opts;
  if (run.delegate !== true) return sessionBilling;
  const route = resolveDelegateRoute(run, subagents);
  if (!route) return sessionBilling;
  if (route.backend === 'agy' || route.backend === 'codex' || route.backend === 'codebuddy' || route.backend === 'kirocli') return 'subscription';
  if (route.backend === 'dsh') return 'api';
  if (route.backend === 'pi') {
    const opt = route.accountId
      ? subagentAccounts?.find((a) => a.backend === 'pi' && a.id === route.accountId)
      : defaultGroupOption(subagentAccounts, 'pi');
    return opt?.subscription === true ? 'subscription' : 'api';
  }
  // claude 委派：有实际 accountId 优先查完整 AccountEntry（可区分官方 API 与第三方地址），否则按配置的账号类型判断
  if (route.accountId) {
    const acc = accounts?.find((a) => a.id === route.accountId);
    if (acc) return billingOfAccount(acc);
    const opt = subagentAccounts?.find((a) => a.backend === 'claude' && a.id === route.accountId);
    if (opt) return opt.group === 'api' ? 'api' : 'subscription';
  } else if (route.group) {
    if (route.group === 'api') {
      const opt = defaultGroupOption(subagentAccounts, 'api');
      const acc = opt ? accounts?.find((a) => a.id === opt.id) : undefined;
      return acc ? billingOfAccount(acc) : 'api';
    }
    return 'subscription';
  }
  return sessionBilling;
}

/** 推算子代理的账号与后端展示文案 */
export function resolveSubagentAccountText(opts: {
  run: SubagentRun;
  subagents?: SubagentConfig | null;
  subagentAccounts?: readonly SubagentAccountOption[];
  /** 本机机器名；委派目标是本机时后端显示「本机」而非「远端」 */
  localMachine?: string | null;
}): string {
  const { run, subagents, subagentAccounts, localMachine = null } = opts;
  if (run.delegate !== true) return '主会话账号';
  const route = resolveDelegateRoute(run, subagents);
  if (!route) return '委派账号';
  const backend = route.backend === 'remote' && machineLabel(route.accountId ?? '', localMachine) === '本机' ? '本机' : BACKEND_LABEL[route.backend];
  const label = route.backend === 'remote'
    ? route.accountId
    : route.accountId
      ? subagentAccounts?.find((a) => a.backend === route.backend && a.id === route.accountId)?.label
      : route.group
        ? defaultGroupOption(subagentAccounts, route.group)?.label
        : undefined;
  if (backend === '本机') return '本机';
  return label ? `${label} (${backend})` : backend;
}

/**
 * 委派回退说明：配置的路线还没开始就失败、换了默认重跑时返回 { short, detail }，否则 null。
 * short 放标题行，detail 放展开区（含原来的后端 / 账号 / 模型与失败原因）
 */
export function resolveSubagentFallback(opts: {
  run: SubagentRun;
  subagentAccounts?: readonly SubagentAccountOption[];
}): { short: string; detail: string } | null {
  const fb = opts.run.delegate === true ? opts.run.route?.fallback : undefined;
  if (!fb) return null;
  const backend = BACKEND_LABEL[fb.from.backend] ?? fb.from.backend;
  const label = opts.subagentAccounts?.find((a) => a.backend === fb.from.backend && a.id === fb.from.accountId)?.label;
  const from = [label ? `${backend}「${label}」` : backend, fb.from.model ? prettyModel(fb.from.model) : ''].filter(Boolean).join(' · ');
  const to = fb.to === 'accountDefault' ? '同账号的默认模型' : fb.to === 'chain' ? '备选账号类型' : '默认路线';
  if (fb.skipped) {
    return { short: `已改用${to}`, detail: `配置的 ${from} 暂不可用：${fb.reason.trim()}。这次直接用${to}运行。` };
  }
  return {
    short: `已改用${to}`,
    detail: `配置的 ${from} 没能开始：${fb.reason.trim()}。已改用${to}重新运行。`,
  };
}

export interface SubagentStatsDockProps {
  run: SubagentRun;
  turns: Turn[];
  subagents?: SubagentConfig | null;
  subagentAccounts?: readonly SubagentAccountOption[];
  accounts?: readonly AccountEntry[];
  sessionBilling?: UsageBilling;
  pricing?: PriceTable;
  cliCost?: readonly CliModelCost[];
  modelMap?: ApiModelMap | null;
  job?: DelegateJobInfo;
  /** 默认是否展开（默认 true） */
  defaultOpen?: boolean;
}

export function SubagentStatsDock({
  run,
  turns,
  subagents,
  subagentAccounts,
  accounts,
  sessionBilling = 'subscription',
  pricing = BUILTIN_PRICES,
  cliCost,
  modelMap,
  job,
  defaultOpen = true,
}: SubagentStatsDockProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const state = resolveDelegateState(run, job);
  const unfinished = isDelegateUnfinished(state);
  const ticking = state === 'running' || state === 'resuming';

  // 运行中 / 续跑中每秒刷新耗时；暂停时静止
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);

  const params = runParams(run, subagents);
  const points = run.cache ?? [];

  const billing = useMemo(
    () => resolveSubagentBilling({ run, subagents, subagentAccounts, accounts, sessionBilling }),
    [run, subagents, subagentAccounts, accounts, sessionBilling],
  );

  const windowTokens = useMemo(
    () => resolveSubagentContextWindow({ run, cliCost, modelMap, fallbackModel: params.model }),
    [run, cliCost, modelMap, params.model],
  );

  const track = useMemo<UsageTrack>(
    () => ({
      points,
      window: windowTokens,
      breakdown: null,
      billing,
    }),
    [points, windowTokens, billing],
  );

  const localMachine = useLocalMachine(run.route?.backend === 'remote');
  const accountText = resolveSubagentAccountText({ run, subagents, subagentAccounts, localMachine });
  const fallback = resolveSubagentFallback({ run, subagentAccounts });
  const startedAt = job?.startedAt ?? (run.turn.startedAt > 0 ? run.turn.startedAt : undefined);
  const endedAt = job?.endedAt ?? run.turn.endedAt;
  const durationMs = startedAt != null ? (unfinished ? Math.max(0, now - startedAt) : endedAt != null ? Math.max(0, endedAt - startedAt) : null) : null;

  const metaItems = [
    prettyModel(params.model),
    effortText(params.effort),
    accountText,
    `${points.length} 次请求`,
    durationMs !== null ? formatDuration(durationMs) : '',
    DELEGATE_STATE_LABEL[state],
    run.subagentType,
    run.background && unfinished ? '后台' : '',
    job && job.pending > 0 ? `排队 ${job.pending} 条` : '',
  ].filter(Boolean);

  const summary = metaItems.join(' · ');

  return (
    <section className={`cz-subdock${open ? ' is-open' : ''}`} aria-label="子代理用量统计">
      <button
        type="button"
        className="cz-subdock__head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((v) => !v)}
        title={summary}
      >
        <Chevron open={open} size={13} />
        <span className="cz-subdock__meta">
          {metaItems.map((item, i) => (
            <Fragment key={i}>
              {i > 0 && ' '}
              <span className="cz-subdock__meta-item">
                {i < metaItems.length - 1 ? `${item} ·` : item}
              </span>
            </Fragment>
          ))}
        </span>
        {fallback && (
          <span className="cz-subdock__fallback" title={fallback.detail}>
            {fallback.short}
          </span>
        )}
      </button>
      <div id={bodyId} className={`cz-subdock__wrap${open ? ' is-open' : ''}`} aria-hidden={!open}>
        <div className="cz-subdock__inner">
          <div className="cz-subdock__body">
            {fallback && (
              <p className="cz-subdock__notice" role="note">
                {fallback.detail}
              </p>
            )}
            {points.length > 0 ? (
              <UsageBoard
                track={track}
                pricing={pricing}
                layout="dock"
                turns={turns}
                model={params.model}
              />
            ) : (
              <div className="cz-subdock__empty">
                {state === 'paused'
                  ? '任务已暂停，服务重启后将继续执行'
                  : ticking
                    ? '等待首次模型请求后显示用量统计…'
                    : '暂无用量统计数据'}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
