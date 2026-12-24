// 18 个演示场景。每个场景 = 起始状态 + 一串步骤；场景 0 把主线各段串起来。
import { DOCS, FIXED, LEDGER, MAIN, MAIN_BLOCKS, MAIN_EDGES, MAIN_MODULES, base, newMain, person } from './data';
import {
  addItem, block, caption, chain, end, front, item, join, log, member, notice, open, push, talk, task, user,
  type DemoAction, type DemoState, type DemoStep, type Op, type WaitFor,
} from './engine';

export interface Scene { id: string; title: string; start: () => DemoState; steps: DemoStep[] }

/* ───────── 写脚本用的小工具 ───────── */

/** 过一会自动发生 */
const then = (wait: number, text: string, ...ops: Op[]): DemoStep => ({ wait, run: chain(caption(text), ...ops) });
/** 等用户操作；on 按操作内容决定后续 */
const until = (type: WaitFor, on: (a: DemoAction, s: DemoState) => Op, sample?: DemoAction): DemoStep =>
  ({ wait: 0, until: type, sample, run: (s, a) => (a ? on(a, s)(s) : s) });
const from = (...ops: Op[]) => () => chain(...ops)(base());

const main = (p: Parameters<typeof item>[1]) => item(MAIN, p);
const stage = (id: number, st: 'intent' | 'plan' | 'frame' | 'build' | 'test' | 'merge' | 'deliver') => task(id, (t) => ({ ...t, stage: st }));
const ended = (id: number, m: string, doing: string) => member(id, m, { status: 'ended', doing });

/* ───────── 主线任务的阶段（只改数据，不往对话里写） ───────── */

const ASK = '退货单列表加一个批量导出，数量大的时候不要卡住页面';

const atPlan: Op = chain(
  main({ state: 'running', meta: '正在出方案' }), stage(MAIN, 'plan'), member(MAIN, 'ana', { status: 'working', doing: '派了 2 个子代理核对现有代码' }),
  log(MAIN, '10:04', '意图已确认'), log(MAIN, '10:05', '派 2 个子代理查退货列表和权限'),
);
const atFrame: Op = chain(
  main({ meta: '正在搭框架' }), stage(MAIN, 'frame'), ended(MAIN, 'ana', '方案已定，拆成 3 块'),
  join(MAIN, person('arc', '架构师', 'architect', 'A', '正在写接口和骨架')),
  task(MAIN, (t) => ({ ...t, blocks: MAIN_BLOCKS.map((b) => ({ ...b })), modules: MAIN_MODULES, edges: MAIN_EDGES })),
  log(MAIN, '10:12', '方案通过，拆成 3 块'),
);
const atBuild: Op = chain(
  main({ meta: '开发中 0/3' }), stage(MAIN, 'build'),
  member(MAIN, 'arc', { status: 'waiting', doing: '框架已完成，等待修改请求' }),
  join(
    MAIN,
    person('dev1', '开发 1', 'developer', 'B', '正在写导出队列', { blockId: 'center' }),
    person('dev2', '开发 2', 'developer', 'B', '正在写导出按钮', { blockId: 'entry' }),
  ),
  block(MAIN, 'center', { state: 'building', owner: 'dev1' }), block(MAIN, 'entry', { state: 'building', owner: 'dev2' }),
  log(MAIN, '10:24', '框架写好并能编译，2 块同时开始'),
);
const atRevised: Op = task(MAIN, (t) => ({
  ...t,
  revisions: [{ version: 2, what: '导出请求增加“范围”：勾选的，或当前筛选的全部', why: '原接口只能传勾选的单号，做不了“导出全部”', affects: ['退货列表入口', '导出中心'], meaningChanged: true, see: '架构文档“导出请求”一节' }],
}));
const atEntryMerged: Op = chain(block(MAIN, 'entry', { state: 'merged' }), ended(MAIN, 'dev2', '导出入口已合入'), main({ meta: '开发中 1/3' }));
const atAllMerged: Op = chain(
  block(MAIN, 'center', { state: 'merged' }), block(MAIN, 'entry', { state: 'merged' }), block(MAIN, 'perm', { state: 'merged', owner: 'dev3' }),
  ended(MAIN, 'dev1', '导出中心已合入'), ended(MAIN, 'dev2', '导出入口已合入'),
  join(MAIN, person('dev3', '开发 3', 'developer', 'B', '导出权限已合入', { status: 'ended', blockId: 'perm' })),
  main({ meta: '3 块全部合入，统一测试' }), stage(MAIN, 'test'),
);

const begun = chain(user(ASK), push({ kind: 'match', text: ASK, confidence: 92, seconds: 8, workspaceId: 'shop-admin', settled: '新建任务 · shop-admin' }), addItem(newMain()));
const agreed = chain(begun, push({ kind: 'intent', itemId: MAIN, goal: '', effects: [], seconds: 20, settled: '已确认，开始做' }), atPlan);
const building = chain(agreed, atFrame, atBuild, notice('info', '框架已搭好，2 块同时开发', MAIN));

/* ───────── 各段步骤 ───────── */

const askNew: DemoStep[] = [
  then(600, '你说了一件新的事', user(ASK)),
  then(1100, '没有相关任务，工作空间有把握：倒计时到就新建', push({ kind: 'match', text: ASK, confidence: 92, seconds: 8, workspaceId: 'shop-admin' })),
  until('match', (a) => (a.type === 'match' && a.op === 'pick' && a.itemId != null
    ? chain(front('好，接着这个任务做。', a.itemId, '你选的'), caption('你改派给了已有任务，不再新建'), end)
    : chain(addItem(newMain()), front('已新建，先让分析员弄清楚要做成什么样。', MAIN, 'shop-admin · 新建'), caption('新建任务，交给分析员')))),
];

const intent: DemoStep[] = [
  then(1500, '只确认方向和效果，不讲怎么改；不理它，到时自动开始', push({
    kind: 'intent', itemId: MAIN, seconds: 20,
    goal: '退货列表可以一次导出多张退货单，在后台生成，不用守着页面等。',
    effects: ['列表上方多一个“导出”按钮', '新增“导出中心”，能看进度和下载', '没有导出权限的人看不到按钮'],
  })),
  until('intent', (a) => (a.type === 'intent' && a.op === 'correct'
    ? chain(front('明白，按你说的调整方向，继续出方案。'), atPlan, caption('方向改了，直接进入方案，不再确认第二遍'))
    : chain(atPlan, notice('info', '正在查现有代码、出方案', MAIN), caption('派子代理查清事实，尽量不中途问你')))),
];

const decide: DemoStep[] = [
  then(1800, '要改历史数据，必须你来定：没有倒计时', main({ state: 'attention', meta: '等你决定' }), push({
    kind: 'decide', itemId: MAIN, question: '旧退货单缺少“退款渠道”，导出时这一列会是空的。要补上吗？',
    options: [
      { id: 'blank', label: '不补，旧单留空', effect: '不动历史数据，旧单这一列为空' },
      { id: 'fill', label: '补上 12 万条旧单', effect: '会改线上历史数据，改完不能自动还原', danger: true },
      { id: 'drop', label: '不导出这一列', effect: '新单旧单都没有退款渠道' },
    ],
  })),
  until('decide', (a) => {
    const choice = a.type === 'decide' ? a.optionId : '';
    const said = choice === 'fill' ? '补数据会作为单独一步，执行前先备份。' : choice === 'drop' ? '导出文件里不放退款渠道。' : '旧单留空，不动历史数据。';
    return chain(main({ state: 'running', meta: '正在出方案' }), front(`记下了：${said}`), log(MAIN, '10:10', `用户决定：${said}`), caption('决定已存下来，后面所有成员都按它做'));
  }),
];

const frame: DemoStep[] = [
  then(1600, '多块任务先由架构师写接口和骨架', atFrame, notice('info', '方案已定，拆成 3 块，架构师正在搭框架', MAIN)),
];

const build: DemoStep[] = [
  then(1800, '框架写好后，不互相依赖的 2 块同时开发', atBuild, notice('info', '框架已搭好，2 块同时开发', MAIN), open(MAIN, 'progress')),
  then(2200, '“导出权限”要用到导出中心，所以排在后面', member(MAIN, 'dev1', { doing: '导出队列写完，正在写进度显示' }), member(MAIN, 'dev2', { doing: '正在写范围选择' })),
];

const blocked: DemoStep[] = [
  then(1800, '开发 2 发现接口不够用；接口只有架构师能改，所以停下上报', open(MAIN, 'progress'),
    block(MAIN, 'entry', { state: 'blocked' }), member(MAIN, 'dev2', { status: 'waiting', doing: '接口传不了“筛选的全部”，等架构师' }), log(MAIN, '10:38', '开发 2 上报：导出请求缺少范围')),
  then(2400, '架构师改接口，并追加一条修订', open(MAIN, 'arch'), member(MAIN, 'arc', { status: 'working', doing: '正在给导出请求加“范围”' })),
  then(2600, '修订记录只追加，写清改了什么、为什么、影响谁', atRevised, member(MAIN, 'arc', { status: 'waiting', doing: '第 2 版已发布，等待修改请求' }), log(MAIN, '10:45', '架构第 2 版')),
  then(2600, '程序把修订原文发给所有开发，各自判断要不要重读', open(MAIN, 'members'),
    member(MAIN, 'dev1', { doing: '看过修订：影响导出队列，正在重读架构文档' }),
    member(MAIN, 'dev2', { status: 'working', doing: '看过修订：正是要的，继续写范围选择' }),
    block(MAIN, 'entry', { state: 'building' }), notice('ok', '架构更新到第 2 版，已通知 2 位开发', MAIN)),
];

const chat: DemoStep[] = [
  then(2000, '同一任务里的开发可以直接互相问', open(MAIN, 'members'), talk(MAIN, 'dev2', 'dev1', '点导出之后，我跳到导出中心，还是留在列表？', '10:52')),
  then(2000, '名单只列本任务的成员，看不到别的任务', talk(MAIN, 'dev1', 'dev2', '留在列表就行，我会弹一条提示，点提示再进导出中心。', '10:53')),
  then(1800, '问清楚后各自继续', talk(MAIN, 'dev2', 'dev1', '好，我只负责发请求。', '10:53'), member(MAIN, 'dev2', { doing: '导出入口收尾，正在自测' })),
];

const returnOnce: DemoStep[] = [
  then(2000, '导出中心单独测试，测试员和开发不是同一个会话', open(MAIN, 'progress'),
    join(MAIN, person('test', '测试员', 'tester', 'B', '正在测导出中心')), block(MAIN, 'center', { state: 'testing' }), member(MAIN, 'dev1', { status: 'waiting', doing: '等测试结果' })),
  then(2400, '测试没过，带着现象退回给原来的开发', block(MAIN, 'center', { state: 'returned', returns: 1 }),
    member(MAIN, 'dev1', { status: 'working', doing: '修复：导出到一半刷新页面，进度丢失' }), member(MAIN, 'test', { status: 'waiting', doing: '等开发 1 修好再测' }), log(MAIN, '11:06', '导出中心测试退回：刷新后进度丢失')),
];
const retest: DemoStep = then(2200, '改完重新测', block(MAIN, 'center', { state: 'testing' }), member(MAIN, 'dev1', { status: 'waiting', doing: '等测试结果' }), member(MAIN, 'test', { status: 'working', doing: '重测导出中心' }));
const passed: DemoStep = then(2000, '测试通过，排队合入', block(MAIN, 'center', { state: 'queued' }), member(MAIN, 'test', { status: 'waiting', doing: '导出中心已通过' }), log(MAIN, '11:20', '导出中心测试通过'));
const returnMany: DemoStep[] = [
  ...returnOnce, retest,
  then(2000, '第 2 次还是没过', block(MAIN, 'center', { state: 'returned', returns: 2 }), member(MAIN, 'dev1', { status: 'working', doing: '修复：两个人同时导出会串文件' })),
  retest,
  then(2200, '满 3 次，程序换更强的模型接手，不再反复试', block(MAIN, 'center', { state: 'returned', returns: 3 }),
    member(MAIN, 'dev1', { status: 'working', tier: 'A', doing: '已换到 A 档，重新梳理导出队列' }), notice('warn', '导出中心 3 次没通过，已换 A 档模型接手', MAIN), log(MAIN, '11:15', '满 3 次，开发 1 换到 A 档')),
  retest, passed,
];

const finish: DemoStep[] = [
  then(1800, '前面合入后，“导出权限”自动开始', block(MAIN, 'center', { state: 'merged' }), ended(MAIN, 'dev1', '导出中心已合入'), atEntryMerged,
    main({ meta: '开发中 2/3' }), join(MAIN, person('dev3', '开发 3', 'developer', 'B', '正在写权限判断', { blockId: 'perm' })), block(MAIN, 'perm', { state: 'building', owner: 'dev3' })),
  then(2200, '3 块都合入任务分支，统一测试一遍', atAllMerged, member(MAIN, 'test', { status: 'working', doing: '跑全部测试，走一遍完整导出' }), log(MAIN, '11:48', '3 块全部合入')),
];

const showDeliver: DemoStep = then(2000, '测完了，由你决定怎么收尾', open('none'),
  stage(MAIN, 'deliver'), main({ state: 'attention', meta: '等你决定怎么交付' }), ended(MAIN, 'test', '全部通过'),
  push({
    kind: 'deliver', itemId: MAIN, summary: '退货列表可以批量导出了：在后台生成，导出中心能看进度和下载。',
    unverified: ['超过 5 万张退货单的导出没有实测'],
    choices: ['导出文件保留 7 天，之后自动清理', '文件格式用 xlsx，不提供 csv'],
    alsoPushed: [`#${FIXED} 设置页溢出修复（已合并，未推送）`],
  }));
const deliver: DemoStep[] = [
  showDeliver,
  until('deliver', (a) => (a.type === 'deliver' && a.op === 'merge-push'
    ? chain(notice('ok', '已推送到远程，其他任务会在安全点同步主干'), caption('推到远程后，才通知其他进行中的任务'))
    : chain(notice('ok', '已合并到本机主干'), caption('只合并不推送：不打扰其他任务')))),
];

const syncMain: DemoStep[] = [
  until('deliver', (a) => (a.type === 'deliver' && a.op === 'merge-push'
    ? chain(notice('info', '主干有更新，已通知 1 个进行中的任务', LEDGER), caption('推到远程后，通知其他进行中的任务'))
    : chain(caption('只合并没有推送，不触发同步。重来选“合并并提交”可以看同步过程'), end))),
  then(2000, '开发 2 停在安全点：等手上的操作和它的子代理都结束', open(LEDGER, 'progress'),
    block(LEDGER, 'view', { state: 'paused' }), member(LEDGER, 'dev2', { status: 'waiting', doing: '子代理已结束，停下等同步' }), item(LEDGER, { meta: '正在同步主干' })),
  then(2400, '有冲突才派合并代理；没有冲突直接继续', open(LEDGER, 'members'),
    join(LEDGER, person('mrg', '合并员', 'merger', 'B', '处理 web/shared/table.css 的冲突')), log(LEDGER, '12:02', '同步主干：1 个文件冲突')),
  then(2600, '两边的改动都要保留，处理完跑一遍测试', member(LEDGER, 'mrg', { doing: '冲突已处理，正在跑测试' })),
  then(2400, '告诉开发改了什么，再接着做', ended(LEDGER, 'mrg', '已处理完'),
    talk(LEDGER, 'mrg', 'dev2', '主干已合进来。table.css 两边都改了：你的周视图列宽和主干的窄屏修复都保留了。', '12:06'),
    block(LEDGER, 'view', { state: 'building' }), member(LEDGER, 'dev2', { status: 'working', doing: '看过合并说明，继续写周视图' }), item(LEDGER, { meta: '开发中 1/2' }),
    notice('ok', '主干已同步，1 处冲突已处理', LEDGER)),
];

const stuck: DemoStep[] = [
  then(1500, '开发 2 很久没有动静', open(LEDGER, 'members'), member(LEDGER, 'dev2', { status: 'stuck', doing: '12 分钟没有输出' }), item(LEDGER, { meta: '有会话卡住，正在恢复' })),
  then(2200, '先唤醒原来的会话，第 1 次', member(LEDGER, 'dev2', { doing: '第 1 次唤醒，没有反应' }), log(LEDGER, '12:20', '唤醒开发 2，第 1 次')),
  then(2200, '第 2 次还是没有反应', member(LEDGER, 'dev2', { doing: '第 2 次唤醒，没有反应' }), log(LEDGER, '12:23', '唤醒开发 2，第 2 次')),
  then(2400, '换新会话接手，从存下来的进度继续，代码都在', ended(LEDGER, 'dev2', '已由开发 3 接手'),
    join(LEDGER, person('dev3', '开发 3', 'developer', 'B', '读完进度和改动，接着写周视图', { blockId: 'view' })), block(LEDGER, 'view', { owner: 'dev3' }),
    item(LEDGER, { meta: '开发中 1/2' }), log(LEDGER, '12:24', '新会话接手“周视图”'), notice('ok', '卡住的会话已换新，不用你处理', LEDGER)),
];

const noModel: DemoStep[] = [
  then(1500, '分析和架构要用 A 档模型，现在全都不可用', main({ meta: '等 A 档模型恢复' }), member(MAIN, 'ana', { status: 'waiting', doing: '额度用完，等待恢复' }), notice('warn', 'A 档模型暂时都不可用，先等着，其他任务不受影响', MAIN)),
  then(2800, '等了 30 分钟还没恢复，才来问你', main({ state: 'attention', meta: '等你决定' }), push({
    kind: 'decide', itemId: MAIN, question: 'A 档模型已经等了 30 分钟，还没恢复。怎么办？',
    options: [
      { id: 'wait', label: '继续等', effect: '预计 1 小时 20 分后恢复，到时自动继续' },
      { id: 'lower', label: '先用 B 档做', effect: '现在就能继续，方案质量可能差一些' },
    ],
  })),
  until('decide', (a) => (a.type === 'decide' && a.optionId === 'lower'
    ? chain(main({ state: 'running', meta: '正在出方案' }), member(MAIN, 'ana', { status: 'working', tier: 'B', doing: '用 B 档继续出方案' }), front('好，只有这个任务临时用 B 档。'), caption('只降这一个任务，其他任务仍用 A 档'))
    : chain(main({ state: 'running', meta: '等 A 档模型恢复' }), front('好，恢复后自动继续，不再打扰你。'), caption('恢复后自动继续')))),
];

/* ───────── 场景表 ───────── */

const NEW_WS: DemoAction = { type: 'send', text: '更新日志加一个订阅按钮', target: { kind: 'new', workspaceId: 'docs-site' } };
const subscribe = (ws: string, title: string) => addItem({ id: 22, title, machine: '本机', project: ws, state: 'running', meta: '正在理解需求' });

export const SCENES: Scene[] = [
  {
    id: 'full', title: '完整走一遍', start: from(caption('从一句话到交付')),
    steps: [...askNew, ...intent, ...decide, ...frame, ...build, ...blocked, ...chat, ...returnOnce, retest, passed, ...finish, ...deliver],
  },
  {
    id: 'hello', title: '问候直接答', start: from(caption('简单的话前台直接回，不建任务')),
    steps: [
      then(600, '你打了个招呼', user('早，现在有什么在跑？')),
      then(1100, '前台自己就能答，不匹配、不建任务', front('早。有 1 件在进行：账本按周汇总，做完了一半。另外安装说明在等你回一句。')),
    ],
  },
  {
    id: 'reply', title: '回复已有任务', start: from(caption('在任务列表点回复，或在“发给谁”里选任务')),
    steps: [
      then(800, '点任务右边的回复，输入框会对准它。也可以点“替我操作”', open('list')),
      until('send', (a) => (a.type === 'send' && a.target.kind === 'task'
        ? chain(open('none'), item(a.target.itemId, { state: 'running', meta: '收到回复，继续做' }), caption('直接送达，不经过匹配'))
        : chain(caption('这次没有选任务，所以没有直达'), end)), { type: 'send', text: '要，一并写上', target: { kind: 'task', itemId: DOCS } }),
    ],
  },
  {
    id: 'new', title: '新建任务选工作空间', start: from(caption('在“发给谁”里选新建任务和工作空间')),
    steps: [
      then(300, '左下角“发给谁”选一个工作空间，写一句话发送。也可以点“替我操作”', front('要新开一件事的话，在“发给谁”里选工作空间。')),
      until('send', (a, s) => {
        if (a.type !== 'send' || a.target.kind !== 'new') return chain(caption('这次没有选新建'), end);
        const id = a.target.workspaceId;
        const ws = s.workspaces.find((w) => w.id === id)?.name ?? id;
        return chain(subscribe(ws, a.text.slice(0, 18)), front('已新建。', 22, `${ws} · 新建`), caption('你已经选好了，不经过匹配'));
      }, NEW_WS),
    ],
  },
  {
    id: 'match', title: '有把握的匹配', start: from(caption('直接发送，由程序判断交给谁')),
    steps: [
      then(600, '直接说，不选目标', user('账本那个，每周从周日开始算')),
      then(1100, '把握 95%，倒计时 5 秒；可以暂停、重选、立即确定', push({ kind: 'match', text: '账本那个，每周从周日开始算', confidence: 95, seconds: 5, itemId: LEDGER, workspaceId: 'shop-admin' })),
      until('match', (a) => {
        if (a.type === 'match' && a.op === 'pick') {
          return a.itemId == null
            ? chain(subscribe('shop-admin', '每周从周日开始算'), front('已新建。', 22, 'shop-admin · 新建'), caption('你改成了新建'))
            : chain(front('好，改派给它。', a.itemId, '你选的'), caption('你改派给了另一个任务'));
        }
        return chain(front('已转给它。', LEDGER, '接着做'), log(LEDGER, '10:01', '用户补充：每周从周日开始算'), caption('补充要求直接送到对应任务'));
      }),
    ],
  },
  {
    id: 'choose', title: '拿不准列候选', start: from(caption('拿不准就不猜，让你点一下')),
    steps: [
      then(600, '这句话对得上好几个任务', user('那个页面在手机上还是有点挤')),
      then(1100, '前两名差不多，不倒计时，直接列出来', push({ kind: 'choose', question: '你说的是哪一件？', candidates: [{ id: FIXED, title: '设置页溢出修复' }, { id: LEDGER, title: '账本按周汇总' }] })),
      until('pick', (a) => (a.type === 'pick' && a.itemId != null
        ? chain(item(a.itemId, { state: 'running', meta: '收到补充，继续做' }), caption('点一下就送达'))
        : chain(subscribe('shop-admin', '手机页面太挤'), front('先当成新的一件事。', 22, 'shop-admin · 新建'), caption('都不是，就新建')))),
    ],
  },
  { id: 'create', title: '没匹配到，新建', start: from(caption('没有相关任务时，自动新建')), steps: askNew },
  { id: 'intent', title: '意图确认', start: from(begun, caption('动手前先对一下方向')), steps: intent },
  { id: 'decide', title: '必须你决定', start: from(agreed, caption('只有五类事会停下来问你')), steps: decide },
  { id: 'build', title: '多块并行开发', start: from(agreed, atFrame, notice('info', '方案已定，拆成 3 块，架构师正在搭框架', MAIN), caption('架构师正在写接口和骨架')), steps: build },
  { id: 'blocked', title: '框架不够用时', start: from(building, caption('2 块正在同时开发')), steps: blocked },
  { id: 'chat', title: '开发之间沟通', start: from(building, atRevised, caption('2 块正在同时开发')), steps: chat },
  { id: 'returned', title: '测试退回', start: from(building, atRevised, atEntryMerged, caption('导出中心写完了，准备测试')), steps: returnMany },
  {
    id: 'sync', title: '主干同步与冲突',
    start: () => caption('选“合并并提交”，看其他任务怎么同步')(
      showDeliver.run(chain(building, atRevised, atAllMerged, join(MAIN, person('test', '测试员', 'tester', 'B', '全部通过')))(base())),
    ),
    steps: syncMain,
  },
  { id: 'stuck', title: '会话卡死恢复', start: from(user('账本那个进展怎么样'), front('做完了一半，正在写周视图。', LEDGER, '进行中'), caption('账本任务正在开发')), steps: stuck },
  { id: 'nomodel', title: '模型不可用', start: from(agreed, caption('分析员正在出方案')), steps: noModel },
  {
    id: 'deliver', title: '交付', start: from(building, atRevised, atAllMerged, join(MAIN, person('test', '测试员', 'tester', 'B', '正在跑全部测试')), caption('正在做最后一遍测试')),
    steps: deliver,
  },
  {
    id: 'workspaces', title: '工作空间管理', start: from(front('工作空间的描述和别名，决定直接发送时能不能对上项目。'), caption('改名称、描述、别名，或停用')),
    steps: [
      then(700, '改描述、别名，或停用一个试试。也可以点“替我操作”', open('workspaces')),
      until('workspace', () => caption('已保存，下一次匹配就生效'), { type: 'workspace', id: 'old-shop', patch: { disabled: false } }),
    ],
  },
];
