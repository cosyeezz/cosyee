// 服务端「会话活动汇总」：基于 HistoryFilter.parsed() 的全量活跃分支一次遍历算出 SessionActivity，
// 合并原生子代理（meta.json + agent-*.jsonl）与委派子代理（不淘汰索引 + 内存实时任务表），
// 按「历史版本号 + 委派索引 mtime」做内存 LRU 缓存。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  type ActivityMcpCall,
  type ActivitySessionMsg,
  type ActivitySkill,
  type ActivitySubagent,
  type DelegateJobState,
  type SessionActivity,
  type SkillContent,
  parseDelegateNotification,
  parseSessionMsgFailures,
  parseSessionSendMsgId,
  parseSessionSendNewId,
  splitSessionMsgs,
} from '@cosyee/shared';
import type { DelegateIndexEntry, DelegateRecorder } from './delegate/record.js';
import { isSafeId } from './engine/shared/pathIds.js';
import type { Sessions } from './session/index.js';
import type { LocatedSession } from './session/types.js';
import { HistoryFilter, type ParsedHistory } from './engine/shared/history.js';
import { type Json, parseLine } from './engine/shared/jsonLines.js';
import { HttpError } from './workspaces.js';

/** 与 session/transcripts.ts HISTORY_FORMAT 保持一致 */
const HISTORY_FORMAT = 5;
const FORK_CHAIN_MAX = 20;
const CONCURRENCY = 16;
const DEFAULT_CACHE_MAX = 64;
const NATIVE_SUBAGENT_CACHE_MAX = 512;

interface NativeSubagentCacheEntry {
  jsonlMtimeMs: number;
  jsonlSize: number;
  metaMtimeMs: number;
  metaSize: number;
  data: NativeSubagentData;
}

const nativeSubagentCache = new Map<string, NativeSubagentCacheEntry>();

const COSYEE_TOOL_PREFIX = 'mcp__cosyee__';
const AGENT_START = 'mcp__cosyee__AgentStart';
const AGENT_APPEND = 'mcp__cosyee__AgentAppend';
const INTERRUPT_PREFIX = '[Request interrupted by user';
const CMD_NAME_RE = /<command-name>\s*([^<]*?)\s*<\/command-name>/;
const SKILL_BODY_RE = /^Base directory for this skill:[ \t]*([^\r\n]*)(?:\r?\n\r?\n?|$)([\s\S]*)$/;
const AGENT_ID_RE = /agentId:\s*([\w-]+)/;
const TASK_ID_RE = /<task-id>\s*([^<\s]+)\s*<\/task-id>/;
const TASK_STATUS_RE = /<status>\s*([^<\s]+)\s*<\/status>/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const isCosyeeTool = (name: string): boolean => name.startsWith(COSYEE_TOOL_PREFIX);
const isAgentName = (name: string): boolean => name === 'Agent' || name === 'Task';

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (isObj(c) && c.type === 'text' ? str(c.text) : typeof c === 'string' ? c : ''))
      .join('\n');
  }
  return '';
}

function userText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const b of arr(content)) {
    if (!isObj(b)) continue;
    if (b.type === 'tool_result') return null;
    if (b.type === 'text') parts.push(str(b.text));
  }
  return parts.join('\n');
}

function entryTime(raw: Record<string, unknown>, fallback: number): number {
  const t = typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN;
  return Number.isFinite(t) ? t : fallback;
}

function isAsyncLaunch(content: unknown, meta: unknown): boolean {
  return (
    (isObj(meta) && (meta.status === 'async_launched' || meta.isAsync === true)) ||
    textOf(content).includes('Async agent launched')
  );
}


/** 与前端 web/src/ui/flow/mcp.ts parseMcpName 一致 */
export function parseMcpName(name: string, known: readonly string[] = []): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5);
  let best: string | null = null;
  for (const k of known) {
    for (const cand of new Set([k, k.replace(/[^a-zA-Z0-9_-]/g, '_')])) {
      if (rest.startsWith(`${cand}__`) && rest.length > cand.length + 2 && (!best || cand.length > best.length)) best = cand;
    }
  }
  if (best) return { server: best, tool: rest.slice(best.length + 2) };
  const i = rest.indexOf('__');
  if (i <= 0 || i + 2 >= rest.length) return null;
  return { server: rest.slice(0, i), tool: rest.slice(i + 2) };
}

/** 单个原生子代理从 agent-<id>.meta.json 与 agent-<id>.jsonl 提取的汇总信息 */
export interface NativeSubagentData {
  agentId: string;
  toolUseId?: string;
  agentType?: string;
  description?: string;
  finished?: boolean;
  pickedEffortModel?: string;
  requestShape?: string;
  model?: string;
  effort?: string;
  firstTs?: number;
  lastTs?: number;
  /** 子代理内部工具调用次数（按 tool_use.id 去重） */
  toolCalls: Record<string, number>;
  /** 子代理内部非失败的 Skill 工具加载次数（按 skill 名计数） */
  skillCalls: Record<string, number>;
}

/** 读取一个原生子代理的 meta.json 与 jsonl（流式扫描，提取首末时间戳、实际模型、工具与技能次数）；按 mtime+size 缓存 */
export async function readNativeSubagentData(subDir: string, agentId: string): Promise<NativeSubagentData> {
  const file = path.join(subDir, `agent-${agentId}.jsonl`);
  const metaFile = path.join(subDir, `agent-${agentId}.meta.json`);
  const [stJsonl, stMeta] = await Promise.all([
    fs.promises.stat(file).catch(() => null),
    fs.promises.stat(metaFile).catch(() => null),
  ]);
  const jMtime = stJsonl ? stJsonl.mtimeMs : -1;
  const jSize = stJsonl ? stJsonl.size : -1;
  const mMtime = stMeta ? stMeta.mtimeMs : -1;
  const mSize = stMeta ? stMeta.size : -1;

  const hit = nativeSubagentCache.get(file);
  if (hit && hit.jsonlMtimeMs === jMtime && hit.jsonlSize === jSize && hit.metaMtimeMs === mMtime && hit.metaSize === mSize) {
    nativeSubagentCache.delete(file);
    nativeSubagentCache.set(file, hit);
    return hit.data;
  }

  let meta: Json = {};
  if (stMeta) {
    try {
      meta = JSON.parse(await fs.promises.readFile(metaFile, 'utf8')) as Json;
    } catch { /* 老会话没有 meta 或坏文件 */ }
  }

  const toolCalls: Record<string, number> = {};
  const seenTools = new Set<string>();
  const skillById = new Map<string, { name: string; error: boolean }>();
  let firstTs: number | undefined;
  let lastTs: number | undefined;
  let model: string | undefined;
  let effort: string | undefined;

  if (stJsonl) {
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line) continue;
        const e = parseLine(line);
        if (!e || typeof e !== 'object') continue;
        if (typeof e.timestamp === 'string') {
          const ts = Date.parse(e.timestamp);
          if (Number.isFinite(ts) && ts > 0) {
            if (firstTs === undefined) firstTs = ts;
            lastTs = ts;
          }
        }
        if (e.type === 'assistant') {
          const msg = e.message;
          if (isObj(msg)) {
            if (typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<')) model = msg.model;
            if (typeof e.effort === 'string' && e.effort) effort = e.effort;
            const content = Array.isArray(msg.content) ? msg.content : [];
            for (const b of content) {
              if (!isObj(b) || b.type !== 'tool_use') continue;
              const id = str(b.id);
              const name = str(b.name);
              if (!name) continue;
              if (id) {
                if (seenTools.has(id)) continue;
                seenTools.add(id);
              }
              toolCalls[name] = (toolCalls[name] ?? 0) + 1;
              if (name === 'Skill' && id) {
                const skillName = isObj(b.input) ? str(b.input.skill) : '';
                skillById.set(id, { name: skillName, error: false });
              }
            }
          }
        } else if (e.type === 'user' && isObj(e.message) && Array.isArray(e.message.content)) {
          for (const b of e.message.content) {
            if (!isObj(b) || b.type !== 'tool_result' || b.is_error !== true) continue;
            const id = str(b.tool_use_id);
            const sk = id ? skillById.get(id) : undefined;
            if (sk) sk.error = true;
          }
        }
      }
    } catch { /* 文件不存在或读失败 */ } finally {
      rl.close();
    }
  }

  const skillCalls: Record<string, number> = {};
  for (const sk of skillById.values()) {
    if (!sk.error && sk.name) skillCalls[sk.name] = (skillCalls[sk.name] ?? 0) + 1;
  }

  const data: NativeSubagentData = {
    agentId,
    ...(typeof meta.toolUseId === 'string' && meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
    ...(typeof meta.agentType === 'string' && meta.agentType ? { agentType: meta.agentType } : {}),
    ...(typeof meta.description === 'string' && meta.description ? { description: meta.description } : {}),
    ...(meta.finished === true ? { finished: true } : {}),
    ...(typeof meta.pickedEffortModel === 'string' && meta.pickedEffortModel ? { pickedEffortModel: meta.pickedEffortModel } : {}),
    ...(typeof meta.requestShape === 'string' && meta.requestShape ? { requestShape: meta.requestShape } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(firstTs !== undefined ? { firstTs } : {}),
    ...(lastTs !== undefined ? { lastTs } : {}),
    toolCalls,
    skillCalls,
  };
  if (stJsonl || stMeta) {
    nativeSubagentCache.delete(file);
    nativeSubagentCache.set(file, { jsonlMtimeMs: jMtime, jsonlSize: jSize, metaMtimeMs: mMtime, metaSize: mSize, data });
    if (nativeSubagentCache.size > NATIVE_SUBAGENT_CACHE_MAX) {
      const oldest = nativeSubagentCache.keys().next().value;
      if (oldest !== undefined) nativeSubagentCache.delete(oldest);
    }
  }
  return data;
}

function setDelegateState(sub: ActivitySubagent, state: DelegateJobState, taskId?: string, endedAt?: number, error?: string): void {
  const changed = taskId && sub.taskId && taskId !== sub.taskId;
  if (taskId) sub.taskId = taskId;
  sub.status = state === 'stopped' ? 'done' : state === 'paused' || state === 'resuming' ? 'running' : state;
  if (state === 'paused' || state === 'resuming' || state === 'stopped') sub.delegateState = state;
  else delete sub.delegateState;
  if (state === 'error' && error) sub.error = error;
  else if (state !== 'error' || changed) delete sub.error;
  if (sub.status === 'running' || changed) delete sub.endedAt;
  if (sub.status !== 'running' && endedAt !== undefined) sub.endedAt = endedAt;
  if (changed) delete sub.startedAt;
}

function applyDelegateEntry(sub: ActivitySubagent, entry: DelegateIndexEntry): ActivitySubagent {
  const next: ActivitySubagent = {
    ...sub,
    title: sub.title || entry.description || entry.agent || 'Agent',
    ...(sub.subagentType || entry.agent ? { subagentType: sub.subagentType || entry.agent } : {}),
  };
  setDelegateState(next, entry.state, entry.taskId, entry.endedAt, entry.error);

  if (entry.background || sub.background) next.background = true;
  const route = entry.route ?? sub.route;
  if (route) {
    next.route = route;
    if (route.model) next.model = route.model;
    if (route.effort) next.effort = route.effort;
  }
  if (entry.startedAt > 0) next.startedAt = entry.startedAt;
  return next;
}

export interface ComputeActivityOptions {
  /** 与活动汇总同生命周期，仅服务端保留。 */
  skillBodies?: Map<string, SkillContent>;
  version: string;
  nativeSubagents?: readonly NativeSubagentData[];
  delegateIndex?: readonly DelegateIndexEntry[];
  liveDelegates?: readonly DelegateIndexEntry[];
  knownMcpServers?: readonly string[];
  sessionRunning?: boolean;
}

/**
 * 纯函数：基于 HistoryFilter.parsed() 的全量活跃分支计算 SessionActivity。
 * 口径与前端 sessionActivity.ts / tools.ts / mcp.ts / core.ts / history.ts 保持一致。
 */
export function computeSessionActivity(parsed: ParsedHistory, opts: ComputeActivityOptions): SessionActivity {
  const { active, turnOpeners } = parsed;
  const knownMcp = opts.knownMcpServers ?? [];

  const subagents: ActivitySubagent[] = [];
  const subByToolId = new Map<string, ActivitySubagent>();
  const delegateBySession = new Map<string, ActivitySubagent>();
  const appendSessions = new Map<string, string>();
  const settleDelegate = (note: NonNullable<ReturnType<typeof parseDelegateNotification>>, at: number): void => {
    const sub = subByToolId.get(note.toolUseId);
    if (!sub?.delegate || (sub.taskId && note.taskId && sub.taskId !== note.taskId)) return;
    delegateBySession.set(note.conversationId, sub);
    setDelegateState(sub, note.status, note.taskId, at > 0 ? at : undefined, note.error);
  };
  const skills: ActivitySkill[] = [];
  const skillByToolId = new Map<string, ActivitySkill>();
  function rememberBody(skill: ActivitySkill, id: string, text: string) {
    const match = SKILL_BODY_RE.exec(text);
    if (!match?.[2] || skill.status === 'error') return;
    skill.historyId = id;
    opts.skillBodies?.set(id, { name: skill.name, dir: match[1]!.trim(), body: match[2], fromHistory: true });
  }
  const toolCalls: Record<string, { main: number; sub: number }> = {};
  const skillCalls: Record<string, { model: number; user: number; sub: number }> = {};

  // MCP：按首次出现顺序先按 server、再按 tool 分组计数（与 groupMcpCalls + collectActivity 一致）
  const mcpServerOrder: string[] = [];
  const mcpByServer = new Map<string, { order: string[]; counts: Map<string, number> }>();

  const seenTools = new Set<string>();
  const addToolCall = (name: string, side: 'main' | 'sub', delta = 1): void => {
    const c = toolCalls[name] ?? (toolCalls[name] = { main: 0, sub: 0 });
    c[side] += delta;
  };
  const addSkillCall = (name: string, kind: 'model' | 'user' | 'sub', delta = 1): void => {
    if (!name) return;
    const c = skillCalls[name] ?? (skillCalls[name] = { model: 0, user: 0, sub: 0 });
    c[kind] += delta;
  };
  const recordMcp = (name: string): void => {
    if (isCosyeeTool(name)) return;
    const parsedMcp = parseMcpName(name, knownMcp);
    if (!parsedMcp) return;
    let sg = mcpByServer.get(parsedMcp.server);
    if (!sg) {
      sg = { order: [], counts: new Map() };
      mcpByServer.set(parsedMcp.server, sg);
      mcpServerOrder.push(parsedMcp.server);
    }
    const prev = sg.counts.get(parsedMcp.tool);
    if (prev === undefined) {
      sg.order.push(parsedMcp.tool);
      sg.counts.set(parsedMcp.tool, 1);
    } else {
      sg.counts.set(parsedMcp.tool, prev + 1);
    }
  };

  let nextOpenerPtr = 0;
  let curTurn = -1;
  let lastTs = 0;
  let pendingCmd: string | null = null;
  /** 本轮非后台子代理，轮结束时按轮状态收尾 */
  let curTurnSubs: ActivitySubagent[] = [];
  /** 原生后台任务通知（taskId → status），用于补齐异步原生子代理的结束状态 */
  const nativeTaskStatus = new Map<string, { status: 'done' | 'error'; at?: number }>();
  /** 会话间消息：开轮消息里收到的 + AgentStart / AgentAppend 发出的，按出现顺序 */
  const sessionMsgs: ActivitySessionMsg[] = [];
  const sendByToolId = new Map<string, ActivitySessionMsg>();
  const sendByMsgId = new Map<string, ActivitySessionMsg>();
  const failSend = (m: ActivitySessionMsg, reason: string): void => {
    m.status = 'failed';
    if (reason) m.error = reason;
  };

  const settleCurTurnSubs = (status: 'done' | 'error', at: number): void => {
    for (const r of curTurnSubs) {
      if (r.status === 'running' && !r.background) {
        r.status = status;
        if (at > 0 && r.endedAt === undefined) r.endedAt = at;
      }
    }
  };

  for (let i = 0; i < active.length; i++) {
    const raw = active[i]!.entry;
    if (raw.isSidechain === true) continue;
    const at = entryTime(raw, lastTs);
    lastTs = at;

    // 轮次边界（与 analyzeActive 的 turnOpeners 完全对齐）
    if (nextOpenerPtr < turnOpeners.length && turnOpeners[nextOpenerPtr] === i) {
      if (curTurn >= 0) settleCurTurnSubs('done', at);
      curTurn = nextOpenerPtr++;
      curTurnSubs = [];
      pendingCmd = null;
      let openerText: string | null = null;
      if (raw.type === 'user') {
        const text = userText(isObj(raw.message) ? raw.message.content : undefined);
        openerText = text;
        const c = text !== null ? CMD_NAME_RE.exec(text) : null;
        if (c?.[1]) pendingCmd = c[1].replace(/^\//, '');
      } else if (raw.type === 'attachment' && isObj(raw.attachment)) {
        const p = raw.attachment.prompt;
        openerText = typeof p === 'string' ? p : userText(p);
      }
      if (openerText) {
        for (const seg of splitSessionMsgs(openerText)) {
          sessionMsgs.push({
            dir: 'in',
            peer: seg.sessionId,
            ...(seg.machine ? { machine: seg.machine } : {}),
            ...(seg.title ? { title: seg.title } : {}),
            text: seg.body,
            ...(at > 0 ? { at } : {}),
            turn: curTurn,
          });
        }
        for (const f of parseSessionMsgFailures(openerText)) {
          const m = sendByMsgId.get(f.msgId);
          if (m) failSend(m, f.reason);
        }
      }
      continue;
    }

    switch (raw.type) {
      case 'user': {
        const content = isObj(raw.message) ? raw.message.content : undefined;
        const text = userText(content);

        // 后台委派完成通知：落定对应的委派子代理
        if (text !== null && text.includes('delegate-notification')) {
          const note = parseDelegateNotification(text);
          if (note) {
            settleDelegate(note, at);
            break;
          }
        }

        // 原生后台子代理完成通知
        if (text !== null && text.includes('<task-notification>')) {
          const tid = TASK_ID_RE.exec(text)?.[1];
          const st = TASK_STATUS_RE.exec(text)?.[1];
          if (tid && st) {
            const mapped: 'done' | 'error' = st === 'failed' || st === 'killed' ? 'error' : 'done';
            nativeTaskStatus.set(tid, { status: mapped, ...(at > 0 ? { at } : {}) });
          }
          break;
        }

        // Claude 注入正文：有 sourceToolUseID 的归工具调用，其余归手动 /技能。
        if (raw.isMeta === true) {
          const sourceId = str(raw.sourceToolUseID);
          if (sourceId) {
            const skill = skillByToolId.get(sourceId);
            if (skill && text) rememberBody(skill, sourceId, text);
          } else if (curTurn >= 0 && text !== null && SKILL_BODY_RE.test(text) && pendingCmd) {
            const skill: ActivitySkill = {
              name: pendingCmd,
              source: 'user',
              status: 'loaded',
              turn: curTurn,
              ...(at > 0 ? { at } : {}),
            };
            rememberBody(skill, `user:${str(raw.uuid) || active[i]!.line}`, text);
            skills.push(skill);
            pendingCmd = null;
          }
          break;
        }

        if (raw.isCompactSummary === true) break;

        // tool_result 回填
        if (text === null) {
          if (curTurn < 0) break;
          for (const b of arr(content)) {
            if (!isObj(b) || b.type !== 'tool_result') continue;
            const id = str(b.tool_use_id);
            if (!id) continue;
            const isError = b.is_error === true;

            // 普通会话投递结果：成功拿到消息 id，失败记原因；新建会话时对方是返回文本里的新会话 id
            const send = sendByToolId.get(id);
            if (send) {
              const rt = textOf(b.content);
              if (isError) failSend(send, rt.trim());
              else {
                send.status = 'sent';
                const newId = parseSessionSendNewId(rt);
                if (newId) send.peer = newId;
                const msgId = parseSessionSendMsgId(rt);
                if (msgId) {
                  send.msgId = msgId;
                  sendByMsgId.set(msgId, send);
                }
              }
            }

            // kit 引擎直接在 tool_result 中携带正文。
            const sk = skillByToolId.get(id);
            if (sk && isError) sk.status = 'error';
            else if (sk) rememberBody(sk, id, textOf(b.content));

            // 子代理 tool_result
            const sub = subByToolId.get(id);
            const appendSession = appendSessions.get(id);
            if (!isError && (sub?.delegate || appendSession)) {
              const receipt = parseLine(textOf(b.content));
              if (receipt?.status === 'accepted') {
                const session = str(receipt.session_id).trim();
                const task = str(receipt.task_id).trim();
                if (sub && session) {
                  delegateBySession.set(session, sub);
                  if (task && !sub.taskId) sub.taskId = task;
                } else if (session === appendSession && task) {
                  // accepted 是续接新工作；queued / steer_requested 不换代。
                  const target = delegateBySession.get(session);
                  if (target && task !== target.taskId) {
                    setDelegateState(target, 'running', task);
                    if (at > 0) target.startedAt = at;
                  }
                }
              }
              continue;
            }
            if (sub) {
              if (!sub.delegate) {
                const agentId = AGENT_ID_RE.exec(textOf(b.content))?.[1] ?? (isObj(raw.toolUseResult) ? str(raw.toolUseResult.agentId) : '');
                if (agentId && !sub.taskId) sub.taskId = agentId;
                if (!isError && isAsyncLaunch(b.content, raw.toolUseResult)) {
                  sub.background = true;
                  continue;
                }
              } else {
                const error = textOf(b.content).trim();
                if (error) sub.error = error;
              }
              sub.status = isError ? 'error' : 'done';
              if (at > 0) sub.endedAt = at;
            }


          }
          break;
        }

        if (text.startsWith(INTERRUPT_PREFIX)) {
          if (curTurn >= 0) settleCurTurnSubs('error', at);
        }
        break;
      }

      case 'attachment': {
        const a = raw.attachment;
        if (!isObj(a) || a.type !== 'queued_command' || a.commandMode !== 'prompt') break;
        const prompt = typeof a.prompt === 'string' ? a.prompt : userText(a.prompt);
        const note = prompt ? parseDelegateNotification(prompt) : null;
        if (note) settleDelegate(note, at);
        break;
      }

      case 'assistant': {
        if (raw.isApiErrorMessage === true) {
          if (curTurn >= 0) settleCurTurnSubs('error', at);
          break;
        }
        if (curTurn < 0 || !isObj(raw.message)) break;
        const content = Array.isArray(raw.message.content) ? raw.message.content : [];
        for (const b of content) {
          if (!isObj(b) || b.type !== 'tool_use') continue;
          const id = str(b.id);
          const name = str(b.name);
          if (!id || !name) continue;
          if (seenTools.has(id)) continue;
          seenTools.add(id);

          const input = isObj(b.input) ? b.input : {};
          const start = name === AGENT_START || name === 'AgentStart';
          const independent = start && input.mode === 'independent';
          const delegate = start && !independent;
          if (delegate || isAgentName(name)) {
            addToolCall(delegate ? name : 'Agent', 'main');
            const subagentType = str(start ? input.type : input.subagent_type) || undefined;
            const title = str(input.description) || subagentType || 'Agent';
            const model = str(input.model) || undefined;
            const effort = str(input.effort) || undefined;
            const sub: ActivitySubagent = {
              toolUseId: id,
              title,
              ...(subagentType ? { subagentType } : {}),
              ...(delegate ? { delegate: true } : {}),
              ...(start ? { background: true } : {}),
              status: 'running',
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(at > 0 ? { startedAt: at } : {}),
              turn: curTurn,
            };
            subagents.push(sub);
            subByToolId.set(id, sub);
            curTurnSubs.push(sub);
            continue;
          }

          addToolCall(name, 'main');
          recordMcp(name);

          const append = name === AGENT_APPEND || name === 'AgentAppend';
          if (append && str(input.session_id).trim().startsWith('dlg_')) appendSessions.set(id, str(input.session_id).trim());
          if (independent || (append && str(input.session_id).trim() && !str(input.session_id).trim().startsWith('dlg_'))) {
            // 不传 session_id = 新建会话：对方 id 在工具结果里，结果到达时补上（见下方 result 处理）
            const peer = str(input.session_id).trim();
            const machine = str(input.machine).trim();
            const mode = input.mode === 'queue' ? 'queue' : 'steer';
            const m: ActivitySessionMsg = {
              dir: 'out',
              peer,
              ...(machine ? { machine } : {}),
              text: str(independent ? input.prompt : input.message),
              mode,
              status: 'sending',
              toolUseId: id,
              ...(at > 0 ? { at } : {}),
              turn: curTurn,
            };
            sessionMsgs.push(m);
            sendByToolId.set(id, m);
          }

          if (name === 'Skill') {
            const skillName = str(input.skill);
            const sk: ActivitySkill = {
              name: skillName,
              source: 'model',
              status: 'loaded',
              turn: curTurn,
              ...(at > 0 ? { at } : {}),
            };
            skills.push(sk);
            skillByToolId.set(id, sk);
          }
        }
        break;
      }

      case 'system': {
        if (raw.subtype === 'turn_duration' && curTurn >= 0) {
          settleCurTurnSubs('done', at);
        }
        break;
      }

      default:
        break;
    }
  }

  if (curTurn >= 0 && !opts.sessionRunning) {
    settleCurTurnSubs('done', lastTs);
  }
  // 没拿到结果的发送：会话已不在执行时算失败（所在轮被中断）
  if (!opts.sessionRunning) {
    for (const m of sendByToolId.values()) if (m.status === 'sending') failSend(m, '没有拿到发送结果（所在轮已中断）');
  }

  // 汇总主会话技能计数（失败不计、空名不计，与 tools.ts skillCallCounts 一致）
  for (const s of skills) {
    if (s.status !== 'error' && s.name) addSkillCall(s.name, s.source);
  }

  // 合并原生子代理数据（meta.json + agent-*.jsonl 首末时间戳、实际模型、sub 工具与技能计数）
  const nativeByToolId = new Map<string, NativeSubagentData>();
  const nativeByAgentId = new Map<string, NativeSubagentData>();
  for (const n of opts.nativeSubagents ?? []) {
    nativeByAgentId.set(n.agentId, n);
    if (n.toolUseId) nativeByToolId.set(n.toolUseId, n);
    for (const [tool, count] of Object.entries(n.toolCalls)) addToolCall(tool, 'sub', count);
    for (const [skill, count] of Object.entries(n.skillCalls)) addSkillCall(skill, 'sub', count);
  }

  for (const sub of subagents) {
    if (sub.delegate) continue;
    const nat = nativeByToolId.get(sub.toolUseId) ?? (sub.taskId ? nativeByAgentId.get(sub.taskId) : undefined);
    if (nat) {
      if (!sub.taskId) sub.taskId = nat.agentId;
      if (!sub.subagentType && nat.agentType) sub.subagentType = nat.agentType;
      if ((!sub.title || sub.title === 'Agent') && nat.description) sub.title = nat.description;
      if (nat.requestShape === 'background') sub.background = true;
      if (nat.model) sub.model = nat.model;
      else if (!sub.model && nat.pickedEffortModel) sub.model = nat.pickedEffortModel;
      if (!sub.effort && nat.effort) sub.effort = nat.effort;
      if (nat.finished && sub.status === 'running') sub.status = 'done';
      if (nat.firstTs !== undefined) sub.startedAt = nat.firstTs;
      if (nat.lastTs !== undefined && sub.status !== 'running') sub.endedAt = nat.lastTs;
    }
    if (sub.taskId) {
      const taskNote = nativeTaskStatus.get(sub.taskId);
      if (taskNote) {
        sub.status = taskNote.status;
        if (taskNote.at !== undefined && sub.endedAt === undefined) sub.endedAt = taskNote.at;
      }
    }
  }

  // 合并委派子代理索引（先落盘索引，再叠加内存实时任务表）
  const delegateByToolId = new Map<string, DelegateIndexEntry>();
  for (const e of opts.delegateIndex ?? []) delegateByToolId.set(e.toolUseId, e);

  for (let i = 0; i < subagents.length; i++) {
    const sub = subagents[i]!;
    if (!sub.delegate) continue;
    const entry = delegateByToolId.get(sub.toolUseId);
    if (entry) subagents[i] = applyDelegateEntry(sub, entry);
  }

  // 生成扁平 MCP 调用列表（按首次出现的 server → tool 顺序）
  const mcp: ActivityMcpCall[] = [];
  for (const server of mcpServerOrder) {
    const sg = mcpByServer.get(server)!;
    for (const tool of sg.order) {
      mcp.push({ server, tool, calls: sg.counts.get(tool)! });
    }
  }

  return overlayLiveDelegates({
    version: opts.version,
    subagents,
    skills,
    mcp,
    toolCalls,
    skillCalls,
    sessionMsgs,
  }, opts.liveDelegates ?? []);
}

/** 将内存 Manager 的实时委派状态叠加到缓存的 SessionActivity 上（无变化时直接返回原对象） */
function overlayLiveDelegates(activity: SessionActivity, live: readonly DelegateIndexEntry[]): SessionActivity {
  if (live.length === 0) return activity;
  const byTool = new Map<string, DelegateIndexEntry>();
  for (const e of live) byTool.set(e.toolUseId, e);

  let nextSubs: ActivitySubagent[] | null = null;
  for (let i = 0; i < activity.subagents.length; i++) {
    const sub = activity.subagents[i]!;
    if (!sub.delegate) continue;
    const entry = byTool.get(sub.toolUseId);
    if (!entry) continue;
    nextSubs ??= activity.subagents.slice();
    nextSubs[i] = applyDelegateEntry(sub, entry);
  }
  return nextSubs ? { ...activity, subagents: nextSubs } : activity;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function readParsedMainFile(file: string): Promise<ParsedHistory> {
  const f = new HistoryFilter();
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let lineNo = 0;
  try {
    for await (const line of rl) {
      lineNo++;
      if (line) f.push(line, lineNo);
    }
  } finally {
    rl.close();
  }
  return f.parsed();
}

async function collectNativeSubagents(loc: LocatedSession, chain: readonly string[]): Promise<{ subDir: string; agentId: string }[]> {
  const targets: { subDir: string; agentId: string }[] = [];
  const seen = new Set<string>();
  for (const sid of chain) {
    const subDir = path.join(loc.dir, sid, 'subagents');
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(subDir);
    } catch { /* 没有子代理目录 */ }
    const ids = names
      .map((n) => /^agent-(.+)\.jsonl$/.exec(n)?.[1])
      .filter((a): a is string => !!a && isSafeId(a))
      .sort();
    for (const agentId of ids) {
      if (seen.has(agentId)) continue;
      seen.add(agentId);
      targets.push({ subDir, agentId });
    }
  }
  return targets;
}

export interface SessionActivityDeps {
  sessions: Pick<Sessions, 'locate'> & Partial<Pick<Sessions, 'parsedHistory'>>;
  forkSrcOf?: (id: string) => string | null;
  delegateRecord?: Pick<DelegateRecorder, 'readIndex' | 'indexMtime'>;
  liveDelegateIndex?: (id: string) => DelegateIndexEntry[];
  cacheMax?: number;
}

interface ActivityCacheEntry {
  cacheKey: string;
  activity: SessionActivity;
  skillBodies: Map<string, SkillContent>;
}

export class SessionActivityService {
  private readonly cache = new Map<string, ActivityCacheEntry>();
  private readonly inflight = new Map<string, Promise<ActivityCacheEntry>>();
  private readonly cacheMax: number;

  constructor(private readonly deps: SessionActivityDeps) {
    this.cacheMax = Math.max(1, deps.cacheMax ?? DEFAULT_CACHE_MAX);
  }

  private forkChain(id: string): string[] {
    const chain = [id];
    for (let i = 0; i < FORK_CHAIN_MAX; i++) {
      const src = this.deps.forkSrcOf?.(chain[chain.length - 1]!);
      if (!src || chain.includes(src)) break;
      chain.push(src);
    }
    return chain;
  }

  private async indexMtimeSig(chain: readonly string[]): Promise<string> {
    if (!this.deps.delegateRecord) return '0';
    const mtimes = await Promise.all(chain.map((sid) => this.deps.delegateRecord!.indexMtime(sid)));
    return mtimes.join(',');
  }

  private async collectDelegateIndex(chain: readonly string[]): Promise<DelegateIndexEntry[]> {
    if (!this.deps.delegateRecord) return [];
    const out: DelegateIndexEntry[] = [];
    const seen = new Set<string>();
    for (const sid of chain) {
      const entries = await this.deps.delegateRecord.readIndex(sid);
      for (const e of entries) {
        if (seen.has(e.toolUseId)) continue;
        seen.add(e.toolUseId);
        out.push(e);
      }
    }
    return out;
  }

  async get(id: string, cwd: string): Promise<SessionActivity> {
    const { activity } = await this.entry(id, cwd);
    return overlayLiveDelegates(activity, this.deps.liveDelegateIndex?.(id) ?? []);
  }

  async skillContent(id: string, cwd: string, name: string, historyId: string): Promise<SkillContent | null> {
    const content = (await this.entry(id, cwd)).skillBodies.get(historyId);
    return content?.name === name ? content : null;
  }

  private async entry(id: string, cwd: string): Promise<ActivityCacheEntry> {
    const loc = await this.deps.sessions.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(loc.file);
    } catch {
      throw new HttpError(404, '会话不存在');
    }

    const historyVersion = `${HISTORY_FORMAT}.${st.size}.${st.mtimeMs}`;
    const chain = this.forkChain(id);
    const indexSig = await this.indexMtimeSig(chain);
    const cacheKey = `${historyVersion}|${indexSig}`;

    const hit = this.cache.get(loc.file);
    if (hit && hit.cacheKey === cacheKey) {
      this.cache.delete(loc.file);
      this.cache.set(loc.file, hit);
      return hit;
    }

    const inflightKey = `${id}\0${cwd}`;
    const pending = this.inflight.get(inflightKey);
    if (pending) return pending;

    const job = (async (): Promise<ActivityCacheEntry> => {
      const readMain = this.deps.sessions.parsedHistory
        ? this.deps.sessions.parsedHistory(loc.file, st)
        : readParsedMainFile(loc.file);
      const [parsed, nativeTargets, delegateIndex] = await Promise.all([
        readMain,
        collectNativeSubagents(loc, chain),
        this.collectDelegateIndex(chain),
      ]);
      const nativeSubagents = await mapLimit(nativeTargets, CONCURRENCY, ({ subDir, agentId }) =>
        readNativeSubagentData(subDir, agentId),
      );
      // 读取后刷新 indexMtime， 确保下次请求直接命中缓存
      const finalIndexSig = await this.indexMtimeSig(chain);
      const finalCacheKey = `${historyVersion}|${finalIndexSig}`;
      const version = `${historyVersion}.${finalIndexSig}`;
      const skillBodies = new Map<string, SkillContent>();
      const activity = computeSessionActivity(parsed, {
        skillBodies,
        version,
        nativeSubagents,
        delegateIndex,
      });
      this.cache.delete(loc.file);
      const entry = { cacheKey: finalCacheKey, activity, skillBodies };
      this.cache.set(loc.file, entry);
      if (this.cache.size > this.cacheMax) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      return entry;
    })().finally(() => {
      this.inflight.delete(inflightKey);
    });

    this.inflight.set(inflightKey, job);
    return job;
  }
}
