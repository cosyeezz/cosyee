import { describe, expect, it, vi } from 'vitest';
import { ASSISTANT_MIN, AutoTitle, MATERIAL_MAX, MAX_ATTEMPTS, type TitleTarget, eventText, titleMaterial } from './claude/autotitle.js';

type Json = Record<string, any>;

function setup(opts: { has?: boolean | null; first?: string } = {}) {
  let has: boolean | null = opts.has === undefined ? false : opts.has;
  const onTitled = vi.fn();
  const at = new AutoTitle({
    hasTitle: async () => has,
    firstPrompt: async () => opts.first,
    onTitled,
  });
  const reqs: Json[] = [];
  let reply: () => Promise<Json> = async () => ({ title: '登录页样式' });
  const r: TitleTarget & { alive: boolean } = {
    sessionId: 's1',
    alive: true,
    request: (subtype, extra = {}) => {
      reqs.push({ subtype, ...extra });
      return reply();
    },
  };
  return {
    at, r, reqs, onTitled,
    setHas: (v: boolean | null) => { has = v; },
    setReply: (f: () => Promise<Json>) => { reply = f; },
  };
}

const user = (text: string) => ({ type: 'cosyee_user', text, at: 0 });
const asst = (text: string, parent: string | null = null) => ({
  type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text }] },
});

describe('eventText', () => {
  it('取用户消息与主线程 assistant 正文，忽略思考 / 子代理 / 其它事件', () => {
    expect(eventText(user('你好'))).toBe('你好');
    expect(eventText(asst('答复'))).toBe('答复');
    expect(eventText(asst('子代理', 'toolu_1'))).toBeNull();
    expect(eventText({ type: 'stream_event' })).toBeNull();
    expect(eventText(null)).toBeNull();
    // 续轮 / 压缩 / 宿主代发等系统消息不进素材
    expect(eventText({ type: 'cosyee_user', text: '/compact', origin: 'compact-request' })).toBeNull();
    expect(eventText({ type: 'cosyee_user', text: '【自动重试】上一次请求因额度用尽中断', source: 'system' })).toBeNull();
  });
});

describe('titleMaterial', () => {
  it('图片 / 视频引用换成占位并标为信息量不够；其余引用留文件名', () => {
    expect(titleMaterial('@"/Users/a/.cosyee/pastes/paste-1-ab.png" 啥意思')).toEqual({ text: '[图片] 啥意思', weak: true });
    expect(titleMaterial('@"/Users/a/.cosyee/pastes/paste-1-ab.png"')).toEqual({ text: '[图片]', weak: true });
    expect(titleMaterial('@"/a/1.png" @"/a/2.JPG" 修复子代理顶部被遮挡的问题').weak).toBe(true);
    expect(titleMaterial('看下 @"/a/rec.mov" 第二段').text).toBe('看下 [视频] 第二段');
    expect(titleMaterial('根据 @"/w/docs/交接文档.md" 整理开发前验证规划')).toEqual({ text: '根据 交接文档.md 整理开发前验证规划', weak: false });
    expect(titleMaterial('看看 @/Users/a/src/login.ts 的登录逻辑有没有问题').text).toBe('看看 login.ts 的登录逻辑有没有问题');
    expect(titleMaterial('发邮件给 a@b.com 说明一下延期原因').text).toBe('发邮件给 a@b.com 说明一下延期原因');
  });

  it('斜杠命令只留参数；没有参数为空', () => {
    expect(titleMaterial('/cosyee:ship 本地所有改动都提交并推送')).toEqual({ text: '本地所有改动都提交并推送', weak: false });
    expect(titleMaterial('/android-mirror 看看手机连接了吗').text).toBe('看看手机连接了吗');
    expect(titleMaterial('/cosyee:evolve')).toEqual({ text: '', weak: true });
    expect(titleMaterial('/Users/a/Downloads/报表.xlsx 看看为啥开票失败').text).toBe('/Users/a/Downloads/报表.xlsx 看看为啥开票失败');
  });

  it('正文太短标为信息量不够', () => {
    expect(titleMaterial('修bug').weak).toBe(true);
    expect(titleMaterial('登录页按钮样式错位，帮忙修一下').weak).toBe(false);
  });
});

describe('AutoTitle', () => {
  it('没有标题：用本轮对话作素材请求 generate_session_title(persist)', async () => {
    const t = setup();
    t.at.collect('s1', user('改下样式'));
    t.at.collect('s1', asst('好的，已修改 login.css'));
    await t.at.ensure(t.r, 'C:\\w');
    expect(t.reqs).toEqual([
      { subtype: 'generate_session_title', description: '改下样式\n\n好的，已修改 login.css', persist: true },
    ]);
    expect(t.onTitled).toHaveBeenCalledWith('s1', 'C:\\w');
    // 成功后不再请求
    await t.at.ensure(t.r, 'C:\\w');
    expect(t.reqs).toHaveLength(1);
  });

  it('已有标题：不请求，之后也不再检查', async () => {
    const t = setup({ has: true });
    t.at.collect('s1', user('hi'));
    await t.at.ensure(t.r, 'c');
    t.setHas(false);
    await t.at.ensure(t.r, 'c');
    expect(t.reqs).toHaveLength(0);
  });

  it('读不到会话文件：本轮跳过，下轮再看', async () => {
    const t = setup({ has: null });
    t.at.collect('s1', user('hi'));
    await t.at.ensure(t.r, 'c');
    expect(t.reqs).toHaveLength(0);
    t.setHas(false);
    await t.at.ensure(t.r, 'c');
    expect(t.reqs).toHaveLength(1);
  });

  it('素材为空时用首条用户消息兜底；都没有则不请求', async () => {
    const t = setup({ first: '旧会话的第一句' });
    await t.at.ensure(t.r, 'c');
    expect(t.reqs[0]!.description).toBe('旧会话的第一句');
    const t2 = setup();
    await t2.at.ensure(t2.r, 'c');
    expect(t2.reqs).toHaveLength(0);
  });

  it('模型回空 / 请求失败会重试，最多 MAX_ATTEMPTS 次', async () => {
    const t = setup();
    t.at.collect('s1', user('hi'));
    let n = 0;
    t.setReply(async () => {
      if (n++ % 2) throw new Error('timeout');
      return { title: null };
    });
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await t.at.ensure(t.r, 'c');
    expect(t.reqs).toHaveLength(MAX_ATTEMPTS);
    expect(t.onTitled).not.toHaveBeenCalled();
  });

  it('同一会话同时只有一个请求在途；进程已退出不请求', async () => {
    const t = setup();
    t.at.collect('s1', user('hi'));
    let release!: (v: Json) => void;
    t.setReply(() => new Promise((res) => { release = res; }));
    const p = t.at.ensure(t.r, 'c');
    await new Promise((r) => setTimeout(r, 0));
    await t.at.ensure(t.r, 'c');
    expect(t.reqs).toHaveLength(1);
    release({ title: 'x' });
    await p;

    const t2 = setup();
    t2.at.collect('s1', user('hi'));
    t2.r.alive = false;
    await t2.at.ensure(t2.r, 'c');
    expect(t2.reqs).toHaveLength(0);
  });

  it('observe：用户消息之后的第一个本轮事件立即触发，不等本轮结束；会话文件未落盘也照样生成', async () => {
    const t = setup({ has: null });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    t.at.observe(t.r, 'c', user('登录页按钮样式错位，帮忙修一下'));
    await tick();
    expect(t.reqs).toHaveLength(0); // CLI 还没接收这条消息
    t.at.observe(t.r, 'c', { type: 'system', subtype: 'init' });
    await tick();
    expect(t.reqs).toEqual([{ subtype: 'generate_session_title', description: '登录页按钮样式错位，帮忙修一下', persist: true }]);
    expect(t.onTitled).toHaveBeenCalledTimes(1);
    // 已生成：后续消息不再触发
    t.at.observe(t.r, 'c', user('再改一下'));
    t.at.observe(t.r, 'c', { type: 'stream_event' });
    await tick();
    expect(t.reqs).toHaveLength(1);
  });

  it('observe：source 为 system 的消息不进素材、不触发生成；重启后首条为 system 重试消息时 ensure 素材只有正文', async () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));
    // 后端重启后状态清空，第一条看到的就是宿主代发的 system 重试消息
    const t = setup();
    t.at.observe(t.r, 'c', {
      type: 'cosyee_user',
      text: '【自动重试】上一次请求因额度用尽中断，现在继续完成之前的任务，不要重复已完成的步骤。',
      at: 0,
      source: 'system',
    });
    t.at.observe(t.r, 'c', { type: 'system', subtype: 'init' });
    t.at.observe(t.r, 'c', {
      type: 'cosyee_user',
      text: '服务已重启，从中断处继续。',
      at: 0,
      source: 'system',
    });
    t.at.observe(t.r, 'c', { type: 'stream_event' });
    await tick();
    expect(t.reqs).toHaveLength(0);
    t.at.observe(t.r, 'c', asst('已定位到登录页按钮错位的原因'));
    await t.at.ensure(t.r, 'c');
    expect(t.reqs).toHaveLength(1);
    expect(t.reqs[0]!.description).toBe('已定位到登录页按钮错位的原因');
  });

  it('observe：非本轮开始事件不触发；已有标题则不请求', async () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const t = setup();
    t.at.observe(t.r, 'c', user('登录页按钮样式错位，帮忙修一下'));
    t.at.observe(t.r, 'c', { type: 'system', subtype: 'status' });
    await tick();
    expect(t.reqs).toHaveLength(0);
    t.at.observe(t.r, 'c', asst('答'));
    await tick();
    expect(t.reqs).toHaveLength(1);

    const t2 = setup({ has: true });
    t2.at.observe(t2.r, 'c', user('hi'));
    t2.at.observe(t2.r, 'c', asst('答'));
    await tick();
    expect(t2.reqs).toHaveLength(0);
  });

  it('observe：带图片的消息不立即生成，等 assistant 正文攒够 ASSISTANT_MIN 字', async () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const t = setup({ has: null });
    t.at.observe(t.r, 'c', user('@"/a/.cosyee/pastes/paste-1-ab.png" 啥意思'));
    t.at.observe(t.r, 'c', { type: 'system', subtype: 'init' });
    t.at.observe(t.r, 'c', asst('我先看一下图片。'));
    await tick();
    expect(t.reqs).toHaveLength(0);
    const reply = '截图是 Tailscale 管理后台的 ACL 报错：' + '规则里引用了不存在的 tag:server。'.repeat(12);
    t.at.observe(t.r, 'c', asst(reply));
    await tick();
    expect(t.reqs).toHaveLength(1);
    expect(reply.length).toBeGreaterThanOrEqual(ASSISTANT_MIN);
    expect(t.reqs[0]!.description).toBe(`[图片] 啥意思\n\n我先看一下图片。\n\n${reply}`);
  });

  it('等待中本轮先结束：按已有素材兜底生成', async () => {
    const t = setup();
    t.at.observe(t.r, 'c', user('@"/a/1.png"'));
    t.at.observe(t.r, 'c', asst('这是 Mac 端设置页，侧栏开关溢出了。'));
    await t.at.ensure(t.r, 'c'); // 回合结束
    expect(t.reqs[0]!.description).toBe('[图片]\n\n这是 Mac 端设置页，侧栏开关溢出了。');
  });

  it('只发 skill 不带参数：等 assistant 回复；带参数只用参数', async () => {
    const t = setup();
    t.at.collect('s1', user('/interaction-motion 优化一下账号模块的展开动效'));
    t.at.collect('s1', asst('好的'));
    await t.at.ensure(t.r, 'c');
    expect(t.reqs[0]!.description).toBe('优化一下账号模块的展开动效\n\n好的');

    const tick = () => new Promise((r) => setTimeout(r, 0));
    const t2 = setup();
    t2.at.observe(t2.r, 'c', user('/cosyee:evolve'));
    t2.at.observe(t2.r, 'c', { type: 'system', subtype: 'init' });
    await tick();
    expect(t2.reqs).toHaveLength(0);

    const t3 = setup({ first: '/review 看下账号切换的改动' });
    await t3.at.ensure(t3.r, 'c');
    expect(t3.reqs[0]!.description).toBe('看下账号切换的改动');
  });

  it('素材截断到 MATERIAL_MAX', async () => {
    const t = setup();
    t.at.collect('s1', user('a'.repeat(MATERIAL_MAX - 10)));
    t.at.collect('s1', asst('b'.repeat(100)));
    t.at.collect('s1', asst('c'.repeat(100)));
    await t.at.ensure(t.r, 'c');
    const d = t.reqs[0]!.description as string;
    expect(d.length).toBe(MATERIAL_MAX);
    expect(d).not.toContain('c');
  });
});
