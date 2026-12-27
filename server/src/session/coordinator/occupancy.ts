type Occupant = 'turn' | 'compact' | 'native-compact' | 'quota-compact' | 'handoff' | 'switch-account' | 'drain' | 'replace' | 'purge' | 'exclusive' | 'unknown';
export type Held = Exclude<Occupant, 'exclusive'> | { exclusive: string };
export type Request = 'send' | 'stop' | 'retry' | 'compact' | 'handoff' | 'switch-account' | 'configure' | 'delete';
type Decision = { action: 'allow' | 'wait' | 'join' } | { action: 'reject'; error: string };
export type Options = { exclusiveOperation?: boolean; sameTarget?: boolean; run?: boolean; quota?: boolean };
const allow = { action: 'allow' } as const;
const wait = { action: 'wait' } as const;
const join = { action: 'join' } as const;
const reject = (error: string) => ({ action: 'reject', error } as const);
const quotaBusy = reject('会话正在执行中，无法压缩');
const manual = (decision: Decision) => (opts: Options) => opts.quota ? quotaBusy : decision;
const busy = reject('会话正在执行中，无法重试');
const pending = reject('会话仍有待处理任务、排队消息或未确认投递，无法永久删除');
const quota = reject('会话正在压缩并切回原账号');
const handing = reject('会话正在交接');
const restart = reject('会话正在等待重启');
const compacting = reject('已有压缩进行中');
const unresolved = reject('有投递或绑定尚未确认');
const purging = reject('会话正在永久删除');
const exclusive = (name: string) => reject(`会话正在${name}`);
// 单改配置立即生效；回退、分支、恢复回退仍受独占准入限制。
const onlyExclusive = (decision: Decision) => (opts: Options) => opts.exclusiveOperation ? decision : allow;

// 只判外部请求。停止包含等待期取消；发送等待指入信箱暂扣，不阻塞受理。
// 删除按 preparePurge；交接按 handoffTransition / waitForHandoff；配置按入口收口步骤 1。
const rules = {
  // 插话能力由信箱和 Compaction.tidy 判断，不能在受理前等整轮结束。
  // retry.compact 另受 executeQuotaCompact 的空闲限制；run 另受 checkAccountSwitch 限制。
  turn: { send: allow, stop: allow, retry: busy, compact: manual(allow), handoff: wait,
    'switch-account': (opts: Options) => opts.run ? reject('会话正在执行中，无法直接执行') : wait, configure: allow, delete: pending },
  // 引擎轮内自压缩只有进度，不占宿主压缩流程；换号和重试按所在整轮判断。
  'native-compact': { send: allow, stop: allow, retry: allow, compact: manual(compacting), handoff: wait,
    'switch-account': allow, configure: onlyExclusive(compacting), delete: pending },
  // sendInternal 比 Compaction.start 的合并严格；换号沿用 switchConflict。
  compact: { send: wait, stop: allow, retry: busy, compact: manual(compacting), handoff: wait,
    'switch-account': reject('请先处理当前压缩请求，再切换账号'), configure: onlyExclusive(compacting), delete: pending },
  'quota-compact': { send: wait, stop: allow, retry: busy, compact: manual(reject('正在额度压缩，暂时无法手动压缩')),
    handoff: wait, 'switch-account': quota, configure: quota, delete: pending },
  handoff: { send: wait, stop: allow, retry: busy, compact: manual(reject('会话正在交接，暂时无法压缩')),
    handoff: join, 'switch-account': handing, configure: onlyExclusive(handing), delete: pending },
  // 普通换号从 validating 起允许用户选配置，失败由 notePicked 还原；借号走 quota-compact。
  'switch-account': { send: wait, stop: allow, retry: reject('会话正在切换账号'), compact: manual(reject('会话正在换号，暂时无法压缩')),
    handoff: wait, 'switch-account': (opts: Options) => opts.sameTarget ? join : reject('该会话正在切换账号'),
    configure: onlyExclusive(reject('会话正在切换账号')), delete: pending },
  // 独立排空按 sessionHold 取严，不让 performAccountSwitch 复用别人的 drainSession。
  drain: { send: wait, stop: allow, retry: reject('服务正在关闭'), compact: manual(reject('会话正在排空，暂时无法压缩')),
    handoff: wait, 'switch-account': restart, configure: onlyExclusive(restart), delete: pending },
  // sendInternal / executeRetry 没单独挡更换进程，按 awaitRunnerExit 和 sessionHold 等退出。
  replace: { send: wait, stop: allow, retry: wait, compact: manual(wait), handoff: wait,
    'switch-account': reject('会话正在更换进程，暂时无法切换账号'), configure: onlyExclusive(wait), delete: pending },
  purge: { send: purging, stop: allow, retry: purging, compact: purging, handoff: purging,
    'switch-account': purging, configure: purging, delete: purging },
  // 发送先受理再等，拒绝会丢掉定时和跨机消息。
  // 独占期间不允许启动第二个独占操作。
  exclusive: { send: wait, stop: allow, retry: exclusive, compact: exclusive, handoff: exclusive,
    'switch-account': exclusive, configure: (name: string, opts: Options) => opts.exclusiveOperation ? exclusive(name) : allow, delete: pending },
  // 仅人工未决，不含正常等回执。dualHandoffConflict 比 switchConflict 的运行中豁免严格；
  // 压缩与独占操作按信箱绑定保护取严。
  unknown: { send: wait, stop: allow, retry: reject('上一条消息可能没有送达，请选择重新发送或放弃'), compact: unresolved,
    handoff: reject('上次投递尚未确认，暂时无法交接'), 'switch-account': reject('上次投递尚未确认，暂时无法切换账号'),
    configure: onlyExclusive(unresolved), delete: pending },
} satisfies Record<Occupant, Record<Request, Decision | ((name: string, opts: Options) => Decision) | ((opts: Options) => Decision)>>;

const rank = { allow: 0, wait: 1, join: 2, reject: 3 };

/** facts 按拒绝文案优先级排列，同级保留第一项。 */
export function decide(facts: Held[], request: Request, opts?: Options): Decision {
  let result: Decision = allow;
  for (const fact of facts) {
    const next = occupancy(fact, request, opts);
    if (next.action === 'reject') return next;
    if (rank[next.action] > rank[result.action]) result = next;
  }
  return result;
}

export function occupancy(held: Held, request: Request, opts: Options = {}): Decision {
  if (typeof held === 'object') {
    const rule = rules.exclusive[request];
    return typeof rule === 'function' ? rule(held.exclusive, opts) : rule;
  }
  const rule = rules[held][request];
  return typeof rule === 'function' ? rule(opts) : rule;
}
