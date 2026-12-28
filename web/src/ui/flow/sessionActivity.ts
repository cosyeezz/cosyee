// 会话级活动汇总：从全部 turns 派生子代理、技能、MCP 三类数据（纯函数，不改 reducer）。
import type { DelegateJobInfo, SessionActivity as ActivitySummary, ActivitySubagent, SkillLoad, SubagentRun, Turn } from '@cosyee/shared';
import { mergeDelegateRun } from '../../core/delegateState';
import { isTurnActive } from './format';
import { groupMcpCalls, type McpServerGroup } from './mcp';

export interface ActivityRun {
  turnId: string;
  run: SubagentRun;
}

export interface SessionActivity {
  runs: ActivityRun[];
  skills: SkillLoad[];
  mcp: McpServerGroup[];
  /** 各类是否正在进行：进行中的轮用到了它（同一轮内两次调用之间不算停），或有子代理还在跑 */
  live: { runs: boolean; skills: boolean; mcp: boolean };
}

// 旧轮对象引用不变，按 Turn 缓存每轮的 MCP 分组；mcpServers 变化时失效
const turnMcpCache = new WeakMap<Turn, { key: string; groups: McpServerGroup[] }>();

function getTurnMcp(turn: Turn, mcpServers: readonly string[], key: string): McpServerGroup[] {
  const hit = turnMcpCache.get(turn);
  if (hit && hit.key === key) return hit.groups;
  const groups = groupMcpCalls(turn.steps, mcpServers);
  turnMcpCache.set(turn, { key, groups });
  return groups;
}

/** 收集整个会话的子代理、技能与 MCP 调用 */
export function collectActivity(turns: readonly Turn[], mcpServers: readonly string[]): SessionActivity {
  const runs: ActivityRun[] = [];
  const runIndex = new Map<string, number>();
  const skills: SkillLoad[] = [];
  const mcp: McpServerGroup[] = [];
  const mcpByServer = new Map<string, McpServerGroup>();
  const mcpKey = mcpServers.join('\0');
  const live = { runs: false, skills: false, mcp: false };

  for (const turn of turns) {
    const active = isTurnActive(turn);
    if (active && turn.subagents.length > 0) live.runs = true;

    // 子代理按 toolUseId 去重：顺序取首次出现的位置，内容与 turnId 取最后一份（跨轮恢复的最新副本）
    for (const run of turn.subagents) {
      const idx = runIndex.get(run.toolUseId);
      if (idx === undefined) {
        runIndex.set(run.toolUseId, runs.length);
        runs.push({ turnId: turn.id, run });
      } else {
        runs[idx] = { turnId: turn.id, run };
      }
    }

    // 技能：各轮依次拼接；已结束的轮里仍是 loading 的按 loaded 处理
    if (turn.skills && turn.skills.length > 0) {
      if (active) live.skills = true;
      for (const s of turn.skills) {
        skills.push(!active && s.status === 'loading' ? { ...s, status: 'loaded' } : s);
      }
    }

    // MCP：逐轮分组后按服务器、工具合并；已结束的轮没等到结果的调用不算 running
    const turnGroups = getTurnMcp(turn, mcpServers, mcpKey);
    if (active && turnGroups.length > 0) live.mcp = true;
    for (const g of turnGroups) {
      let merged = mcpByServer.get(g.server);
      if (!merged) {
        merged = { server: g.server, tools: [], running: false, failed: false, callCount: 0 };
        mcpByServer.set(g.server, merged);
        mcp.push(merged);
      }
      merged.callCount += g.callCount;
      if (active && g.running) merged.running = true;
      if (g.failed) merged.failed = true;
      for (const t of g.tools) {
        const tRunning = active && t.running;
        let mt = merged.tools.find((x) => x.tool === t.tool);
        if (!mt) {
          mt = { tool: t.tool, calls: [...t.calls], running: tRunning, failed: t.failed };
          merged.tools.push(mt);
        } else {
          mt.calls.push(...t.calls);
          if (tRunning) mt.running = true;
          if (t.failed) mt.failed = true;
        }
      }
    }
  }

  // 后台委派不随主轮结束
  if (runs.some((r) => r.run.status === 'running')) live.runs = true;
  return { runs, skills, mcp, live };
}

/** 汇总里、但所在轮还没加载的子代理：先用汇总信息建一行，点开时再按需加载所在轮 */
export interface PlaceholderRun extends ActivityRun {
  placeholder: true;
}

function placeholderTurn(s: ActivitySubagent): Turn {
  return {
    id: `t${s.turn}`,
    userText: '',
    attachments: [],
    status: s.status === 'running' ? 'running' : s.status === 'error' ? 'error' : 'done',
    statusText: '',
    steps: [],
    answer: '',
    subagents: [],
    skills: [],
    startedAt: s.startedAt ?? 0,
    ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
  } as Turn;
}

function placeholderRun(s: ActivitySubagent): SubagentRun {
  const { status, delegateState } = s;
  return {
    toolUseId: s.toolUseId,
    title: s.title,
    ...(s.subagentType ? { subagentType: s.subagentType } : {}),
    ...(s.delegate ? { delegate: true } : {}),
    ...(s.taskId ? { taskId: s.taskId } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.route ? { route: s.route } : {}),
    ...(s.background ? { background: true } : {}),
    ...(delegateState ? { delegateState } : {}),
    status,
    turn: placeholderTurn({ ...s, status }),
  };
}

/**
 * 已加载的委派行缺路线时用汇总补上：路线事件只随实时流推送、不进主会话记录，
 * 重新打开会话后从历史还原的委派没有 route，行首会退回通用图标。
 */
function withSummaryRoute(hit: ActivityRun, s: ActivitySubagent): ActivityRun {
  const run = hit.run;
  if (run.delegate !== true || run.route || !s.route) return hit;
  return {
    ...hit,
    run: {
      ...run,
      route: s.route,
      ...(!run.model && s.model ? { model: s.model } : {}),
      ...(!run.effort && s.effort ? { effort: s.effort } : {}),
      ...(!run.subagentType && s.subagentType ? { subagentType: s.subagentType } : {}),
    },
  };
}

/**
 * 用服务端汇总补全懒加载下没加载到的部分：
 * - 已加载的委派缺路线时用汇总里的路线补上
 * - 子代理：按汇总的顺序列出全部；已加载的用实时 run，没加载的建占位行（叠加委派任务快照的状态）；汇总之后新出现的排在最后
 * - 技能：所在轮早于已加载第一轮（turnOffset）的，按汇总补在前面
 * - MCP：汇总次数减去已加载且已结束轮次的次数，差额记为 hidden（还没加载的调用）
 */
export function mergeActivitySummary(
  local: SessionActivity,
  turns: readonly Turn[],
  summary: ActivitySummary | null | undefined,
  opts: { turnOffset: number; mcpServers: readonly string[]; delegates?: readonly DelegateJobInfo[] },
): SessionActivity {
  if (!summary && !local.runs.some(r => r.run.delegate)) return local;
  const active = new Set(turns.filter(isTurnActive).map(t => t.id));
  const jobs = new Map((opts.delegates ?? []).map((j) => [j.toolUseId, j]));

  const loaded = new Map(local.runs.map((r) => [r.run.toolUseId, r]));
  const runs: ActivityRun[] = [];
  const seen = new Set<string>();
  for (const s of summary?.subagents ?? []) {
    if (seen.has(s.toolUseId)) continue;
    seen.add(s.toolUseId);
    const hit = loaded.get(s.toolUseId);
    const job = jobs.get(s.toolUseId);
    const row = hit ? withSummaryRoute(hit, s) : { turnId: `t${s.turn}`, run: placeholderRun(s), placeholder: true } as PlaceholderRun;
    runs.push({ ...row, run: mergeDelegateRun(row.run, s, job) });
  }
  for (const r of local.runs) {
    if (seen.has(r.run.toolUseId)) continue;
    const job = jobs.get(r.run.toolUseId);
    // tool_use 先于任务创建；未收到任务快照时不展示尚未受理的新卡。
    if (r.run.delegate && !job && !r.run.background && r.run.status === 'running' && active.has(r.turnId)) continue;
    runs.push(r.run.delegate ? { ...r, run: mergeDelegateRun(r.run, undefined, job) } : r);
  }
  const live = { ...local.live, runs: runs.some(r => r.run.status === 'running') ||
    turns.some(t => active.has(t.id) && t.subagents.some(r => !r.delegate)) };
  if (!summary) return { ...local, runs, live };

  const older: SkillLoad[] = summary.skills
    .filter((s) => s.turn < opts.turnOffset)
    .map((s, i) => ({ id: `summary:${s.turn}:${i}`, name: s.name, source: s.source, status: s.status, historyId: s.historyId }));
  const skills = older.length > 0 ? [...older, ...local.skills] : local.skills;

  // 已加载且已结束轮次里各工具的调用次数（进行中的轮不在汇总里，不能抵扣）
  const doneCalls = new Map<string, number>();
  const mcpKey = opts.mcpServers.join('\0');
  for (const t of turns) {
    if (isTurnActive(t)) continue;
    for (const g of getTurnMcp(t, opts.mcpServers, mcpKey)) {
      for (const tool of g.tools) {
        const k = `${g.server}\0${tool.tool}`;
        doneCalls.set(k, (doneCalls.get(k) ?? 0) + tool.calls.length);
      }
    }
  }
  const mcp: McpServerGroup[] = local.mcp.map((g) => ({ ...g, tools: g.tools.map((t) => ({ ...t })) }));
  const byServer = new Map(mcp.map((g) => [g.server, g]));
  for (const m of summary.mcp) {
    const hidden = m.calls - (doneCalls.get(`${m.server}\0${m.tool}`) ?? 0);
    if (hidden <= 0) continue;
    let g = byServer.get(m.server);
    if (!g) {
      g = { server: m.server, tools: [], running: false, failed: false, callCount: 0 };
      byServer.set(m.server, g);
      mcp.push(g);
    }
    let tool = g.tools.find((t) => t.tool === m.tool);
    if (!tool) {
      tool = { tool: m.tool, calls: [], running: false, failed: false };
      g.tools.push(tool);
    }
    tool.hidden = (tool.hidden ?? 0) + hidden;
    g.callCount += hidden;
  }

  return { runs, skills, mcp, live };
}
