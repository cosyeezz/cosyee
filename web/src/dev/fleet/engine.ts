// 演示引擎：把场景脚本一步步作用到界面数据上。纯函数，不碰真实会话。只供 ?dev=fleet-demo 使用。
import type { HubView } from '../../ui/hub/HubShell';
import type { FlowEntry, HubAction, HubItem, SendTarget, TaskBlock, TaskDetail, TaskMember, TaskTab, Workspace } from '../../ui/hub/types';

export interface DemoState {
  items: HubItem[];
  flow: FlowEntry[];
  workspaces: Workspace[];
  /** 场景栏里的一句说明 */
  caption: string;
  open?: { view: HubView; tab?: TaskTab; seq: number };
  /** 用户选了脚本之外的走向，到此为止 */
  ended?: boolean;
}

export type DemoAction =
  | HubAction
  | { type: 'send'; text: string; target: SendTarget }
  | { type: 'pick'; key: string; itemId: number | null }
  | { type: 'reply'; itemId: number; text: string };
export type WaitFor = 'match' | 'intent' | 'decide' | 'deliver' | 'workspace' | 'send' | 'pick';

export type Op = (s: DemoState) => DemoState;
export interface DemoStep {
  /** 距上一步的毫秒数（1× 速度） */
  wait: number;
  /** 等用户这类操作才继续；不填则到时间自动走 */
  until?: WaitFor;
  /** 「替我操作」时发出的动作；不填按卡片内容取默认 */
  sample?: DemoAction;
  run: (s: DemoState, a?: DemoAction) => DemoState;
}

/* ───────── 改数据的小步 ───────── */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewEntry = DistributiveOmit<FlowEntry, 'key'>;

export const chain = (...ops: Op[]): Op => (s) => ops.reduce((acc, op) => op(acc), s);
export const push = (e: NewEntry): Op => (s) => ({ ...s, flow: [...s.flow, { ...e, key: `f${s.flow.length}` } as FlowEntry] });
export const user = (text: string) => push({ kind: 'user', text });
export const front = (text: string, itemId?: number, how = '直接转给它'): Op => (s) => {
  const it = s.items.find((i) => i.id === itemId);
  return push({ kind: 'front', text, receipts: it && [{ id: it.id, title: it.title, how }] })(s);
};
export const notice = (tone: 'info' | 'ok' | 'warn', text: string, itemId?: number) => push({ kind: 'notice', tone, text, itemId });
export const caption = (text: string): Op => (s) => ({ ...s, caption: text });
export const open = (view: HubView, tab?: TaskTab): Op => (s) => ({ ...s, open: { view, tab, seq: (s.open?.seq ?? 0) + 1 } });
export const end: Op = (s) => ({ ...s, ended: true });

/** 改任务并排到同组最前 */
export const item = (id: number, p: Partial<HubItem>): Op => (s) => {
  const top = Math.max(0, ...s.items.map((i) => i.updatedAt ?? 0)) + 1;
  return { ...s, items: s.items.map((i) => (i.id === id ? { ...i, updatedAt: top, ...p } : i)) };
};
export const addItem = (it: HubItem): Op => (s) => (s.items.some((i) => i.id === it.id) ? s : item(it.id, {})({ ...s, items: [...s.items, it] }));
export const task = (id: number, fn: (t: TaskDetail) => TaskDetail): Op => (s) => ({
  ...s,
  items: s.items.map((i) => (i.id === id && i.task ? { ...i, task: fn(i.task) } : i)),
});
export const block = (id: number, blockId: string, p: Partial<TaskBlock>) =>
  task(id, (t) => ({ ...t, blocks: t.blocks.map((b) => (b.id === blockId ? { ...b, ...p } : b)) }));
export const member = (id: number, memberId: string, p: Partial<TaskMember>) =>
  task(id, (t) => ({ ...t, members: t.members.map((m) => (m.id === memberId ? { ...m, ...p } : m)) }));
export const join = (id: number, ...list: TaskMember[]) =>
  task(id, (t) => ({ ...t, members: [...t.members.filter((m) => !list.some((n) => n.id === m.id)), ...list] }));
export const talk = (id: number, from: string, to: string, text: string, at: string) =>
  task(id, (t) => ({ ...t, messages: [...t.messages, { id: `m${t.messages.length}`, from, to, text, at }] }));
export const log = (id: number, at: string, text: string) => task(id, (t) => ({ ...t, log: [...t.log, { at, text }] }));

/* ───────── 用户操作 ───────── */

const settle = (key: string, settled: string): Op => (s) => ({
  ...s,
  flow: s.flow.map((e) => (e.key === key ? ({ ...e, settled } as FlowEntry) : e)),
});
const nameOf = (s: DemoState, id: number) => {
  const it = s.items.find((i) => i.id === id);
  return it ? `#${it.id} ${it.title}` : `#${id}`;
};

/** 任何时候点卡片都要有反应，不依赖脚本走到哪一步 */
export function reduceAction(s: DemoState, a: DemoAction): DemoState {
  switch (a.type) {
    case 'send': {
      const said = user(a.text)(s);
      if (a.target.kind === 'task') return front('已直接转给这个任务，没有经过匹配。', a.target.itemId)(said);
      if (a.target.kind === 'auto') return front('这是演示页，只回放下面选中的场景。')(said);
      return said;
    }
    case 'reply':
      return chain(user(a.text), front('已直接转给这个任务，没有经过匹配。', a.itemId))(s);
    case 'workspace':
      return { ...s, workspaces: s.workspaces.map((w) => (w.id === a.id ? { ...w, ...a.patch } : w)) };
    case 'pick': {
      const e = s.flow.find((x) => x.key === a.key);
      if (e?.kind !== 'choose') return s;
      const it = s.items.find((i) => i.id === a.itemId);
      return {
        ...s,
        flow: s.flow.map((x) => (x.key === a.key
          ? { kind: 'front', key: a.key, text: it ? '按你选的交给它。' : '都不是，新建一个任务。', receipts: it && [{ id: it.id, title: it.title, how: '你选的' }] }
          : x)),
      };
    }
    default: {
      const e = s.flow.find((x) => x.key === a.key);
      if (!e || e.kind !== a.type || e.settled) return s;
      if (e.kind === 'match' && a.type === 'match') {
        const ws = s.workspaces.find((w) => w.id === e.workspaceId)?.name ?? e.workspaceId;
        const to = a.op === 'pick' ? a.itemId ?? undefined : e.itemId;
        return settle(e.key, to == null ? `新建任务 · ${ws}` : nameOf(s, to))(s);
      }
      if (e.kind === 'intent' && a.type === 'intent') {
        return settle(e.key, a.op === 'confirm' ? '已确认，开始做' : `按你说的改了再做：${a.text ?? ''}`)(s);
      }
      if (e.kind === 'decide' && a.type === 'decide') {
        const o = e.options.find((x) => x.id === a.optionId);
        return o ? settle(e.key, o.label)(s) : s;
      }
      if (e.kind === 'deliver' && a.type === 'deliver') {
        const id = e.itemId;
        switch (a.op) {
          case 'merge':
            return chain(settle(e.key, '已合并到本机主干，没有推送；工作树已销毁'), item(id, { state: 'done', meta: '已合并，未推送' }))(s);
          case 'merge-push': {
            const project = s.items.find((i) => i.id === id)?.project;
            const pushed: Op = (x) => ({
              ...x,
              items: x.items.map((i) => (i.project === project && i.meta === '已合并，未推送' ? { ...i, meta: '已推送到远程' } : i)),
            });
            return chain(settle(e.key, '已合并并推送到远程；工作树已销毁'), pushed, item(id, { state: 'done', meta: '已推送到远程' }))(s);
          }
          case 'revise':
            return chain(
              settle(e.key, `继续修改：${a.text ?? ''}`),
              item(id, { state: 'running', meta: '按你的意见修改' }),
              task(id, (t) => ({ ...t, stage: 'build' })),
              caption('回到开发，改完重新测试、再次交付'),
              end,
            )(s);
          case 'abandon':
            return chain(settle(e.key, '已放弃；工作目录已删除，代码留在分支上'), item(id, { state: 'done', meta: '已放弃，分支保留' }), caption('没有合并，主干不受影响'), end)(s);
        }
      }
      return s;
    }
  }
}

/** 这个动作是不是真的处理了当前等待的卡片 */
export function answers(s: DemoState, until: WaitFor, a: DemoAction): boolean {
  if (a.type !== until) return false;
  if (a.type === 'send' || a.type === 'workspace') return true;
  // 只认最近一张没处理的同类卡片，点旧卡片不推进脚本
  const last = [...s.flow].reverse().find((e) => (a.type === 'pick' ? e.kind === 'choose' : e.kind === a.type && !('settled' in e && e.settled)));
  return last?.key === a.key;
}

/** 「替我操作」：对当前等待的卡片给出默认选择 */
export function autoAction(s: DemoState, step: DemoStep): DemoAction | undefined {
  if (step.sample) return step.sample;
  const kind = step.until === 'pick' ? 'choose' : step.until;
  const e = [...s.flow].reverse().find((x) => x.kind === kind && !('settled' in x && x.settled));
  switch (e?.kind) {
    case 'match': return { type: 'match', key: e.key, op: 'confirm' };
    case 'intent': return { type: 'intent', key: e.key, op: 'confirm' };
    case 'decide': return { type: 'decide', key: e.key, optionId: e.options[0].id };
    case 'deliver': return { type: 'deliver', key: e.key, op: 'merge-push' };
    case 'choose': return { type: 'pick', key: e.key, itemId: e.candidates[0].id };
    default: return undefined;
  }
}

/* ───────── 回放 ───────── */

export interface Playback { state: DemoState; index: number }

export function advance(p: Playback, steps: readonly DemoStep[]): Playback {
  const step = steps[p.index];
  if (!step || step.until || p.state.ended) return p;
  return { state: step.run(p.state), index: p.index + 1 };
}

export function act(p: Playback, steps: readonly DemoStep[], a: DemoAction): Playback {
  const step = steps[p.index];
  const hit = !!step?.until && !p.state.ended && answers(p.state, step.until, a);
  const state = reduceAction(p.state, a);
  if (!hit || state.ended) return { state, index: p.index };
  return { state: step.run(state, a), index: p.index + 1 };
}

export const finished = (p: Playback, steps: readonly DemoStep[]) => !!p.state.ended || p.index >= steps.length;
