// 会话往来：本会话经 AgentStart / AgentAppend 与其他会话的收发记录（纯函数）。
// 已加载轮次从 turns 实时收集（发送状态跟着工具结果走），更早没加载的轮次用服务端汇总补齐；按对方会话分组成「一段对话」。
import {
  canonicalCosyeeToolName,
  parseSessionMsgFailures,
  parseSessionSendMsgId,
  parseSessionSendNewId,
  splitSessionMsgs,
  type ActivitySessionMsg,
  type SessionActivity,
  type Turn,
} from '@cosyee/shared';
import { isTurnActive, toolContentToText } from './format';

export interface TalkMsg extends ActivitySessionMsg {
  /** 列表 key：发出的用 tool_use id，收到的用「轮序号:序号」 */
  key: string;
}

export interface TalkThread {
  /** 对方会话 id */
  peer: string;
  /** 对方机器（任一条消息带的；本机发出的 out 不带） */
  machine?: string;
  /** 来源行里带的对方标题（最近一条） */
  title?: string;
  msgs: TalkMsg[];
  sent: number;
  received: number;
  failed: number;
  sending: boolean;
  lastAt?: number;
}

/** 从已加载轮次收集收发记录；turnOffset 是第一轮在全量里的序号 */
export function collectSessionMsgs(turns: readonly Turn[], turnOffset = 0): TalkMsg[] {
  const out: TalkMsg[] = [];
  const byMsgId = new Map<string, TalkMsg>();
  turns.forEach((turn, i) => {
    const abs = turnOffset + i;
    const at = turn.startedAt > 0 ? turn.startedAt : undefined;
    if (turn.userText) {
      splitSessionMsgs(turn.userText).forEach((seg, j) => {
        out.push({
          key: `in:${abs}:${j}`,
          dir: 'in',
          peer: seg.sessionId,
          ...(seg.machine ? { machine: seg.machine } : {}),
          ...(seg.title ? { title: seg.title } : {}),
          text: seg.body,
          ...(at ? { at } : {}),
          turn: abs,
        });
      });
      for (const f of parseSessionMsgFailures(turn.userText)) {
        const m = byMsgId.get(f.msgId);
        if (m) {
          m.status = 'failed';
          m.error = f.reason;
        }
      }
    }
    const active = isTurnActive(turn);
    for (const s of turn.steps) {
      if (s.kind !== 'tool') continue;
      const name = canonicalCosyeeToolName(s.name);
      const start = name === 'mcp__cosyee__AgentStart';
      const append = name === 'mcp__cosyee__AgentAppend';
      if (!start && !append) continue;
      const input = (s.input && typeof s.input === 'object' ? s.input : {}) as Record<string, unknown>;
      let peer = append && typeof input.session_id === 'string' ? input.session_id.trim() : '';
      if (start && input.mode !== 'independent') continue;
      if (append && (!peer || peer.startsWith('dlg_'))) continue;
      const body = start ? input.prompt : input.message;
      const machine = typeof input.machine === 'string' ? input.machine.trim() : '';
      const m: TalkMsg = {
        key: s.id,
        dir: 'out',
        peer,
        ...(machine ? { machine } : {}),
        text: typeof body === 'string' ? body : '',
        mode: input.mode === 'queue' ? 'queue' : 'steer',
        status: 'sending',
        toolUseId: s.id,
        ...(at ? { at } : {}),
        turn: abs,
      };
      if (s.result) {
        const rt = toolContentToText(s.result.content);
        if (s.result.isError) {
          m.status = 'failed';
          if (rt.trim()) m.error = rt.trim();
        } else {
          m.status = 'sent';
          // 独立会话的 ID 由启动回执分配。
          if (start) peer = parseSessionSendNewId(rt) ?? '';
          m.peer = peer;
          const id = parseSessionSendMsgId(rt);
          if (id) {
            m.msgId = id;
            byMsgId.set(id, m);
          }
        }
      } else if (!active && !s.streaming) {
        m.status = 'failed';
        m.error = '没有拿到发送结果（所在轮已中断）';
      }
      out.push(m);
    }
  });
  return out;
}

/**
 * 合并服务端汇总：所在轮早于 turnOffset 的用汇总；已加载的用实时数据，时间取汇总里的精确值（按 tool_use id / 收到的内容对上）。
 * 汇总里的失败（送达失败通知可能落在后面才加载到的轮里）也叠加上。
 */
export function mergeSessionMsgs(local: readonly TalkMsg[], summary: SessionActivity | null | undefined, turnOffset: number): TalkMsg[] {
  const all = summary?.sessionMsgs;
  if (!all || all.length === 0) return local as TalkMsg[];
  const older: TalkMsg[] = [];
  const outById = new Map<string, ActivitySessionMsg>();
  const inByKey = new Map<string, ActivitySessionMsg[]>();
  all.forEach((m, i) => {
    if (m.turn < turnOffset) {
      older.push({ ...m, key: m.toolUseId ?? `in:${m.turn}:s${i}` });
      return;
    }
    if (m.dir === 'out' && m.toolUseId) outById.set(m.toolUseId, m);
    else if (m.dir === 'in') {
      const k = `${m.peer}\0${m.text}`;
      const list = inByKey.get(k);
      if (list) list.push(m);
      else inByKey.set(k, [m]);
    }
  });
  const merged = local.map((m) => {
    const s = m.dir === 'out' && m.toolUseId ? outById.get(m.toolUseId) : m.dir === 'in' ? inByKey.get(`${m.peer}\0${m.text}`)?.shift() : undefined;
    if (!s) return m;
    const next: TalkMsg = { ...m };
    if (s.at) next.at = s.at;
    if (m.dir === 'out' && m.status === 'sent' && s.status === 'failed') {
      next.status = 'failed';
      if (s.error) next.error = s.error;
    }
    return next;
  });
  return older.length > 0 ? [...older, ...merged] : merged;
}

/** 按对方会话分组；组按最近一条消息的先后排列（最近往来的在最下面，挨着输入框） */
export function groupTalkThreads(msgs: readonly TalkMsg[]): TalkThread[] {
  const map = new Map<string, TalkThread>();
  let order = 0;
  const seq = new Map<string, number>();
  for (const m of msgs) {
    // 新建会话的发送在结果返回前还没有对方 id，先不单独成组（面板避免出现空标题行）
    if (!m.peer) continue;
    let t = map.get(m.peer);
    if (!t) {
      t = { peer: m.peer, msgs: [], sent: 0, received: 0, failed: 0, sending: false };
      map.set(m.peer, t);
    }
    t.msgs.push(m);
    if (m.machine) t.machine = m.machine;
    if (m.title) t.title = m.title;
    if (m.dir === 'out') {
      t.sent++;
      if (m.status === 'failed') t.failed++;
      if (m.status === 'sending') t.sending = true;
    } else t.received++;
    if (m.at && (!t.lastAt || m.at > t.lastAt)) t.lastAt = m.at;
    seq.set(m.peer, order++);
  }
  return [...map.values()].sort((a, b) => seq.get(a.peer)! - seq.get(b.peer)!);
}
