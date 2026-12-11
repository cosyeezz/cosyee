import type { Turn } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeakOwner, SpeakState } from './player';

const h = vi.hoisted(() => {
  const playerListeners = new Set<() => void>();
  let pState: SpeakState = { key: null, phase: 'idle' };
  const setPlayer = (next: SpeakState) => {
    pState = next;
    playerListeners.forEach((fn) => fn());
  };

  const streamListeners = new Set<() => void>();
  let streamSupported = false;
  let streamState: { active: boolean; playing: boolean; turnId: string | null } = {
    active: false,
    playing: false,
    turnId: null,
  };
  let lastStreamOpts: {
    sectionId?: string;
    onFallback?: (reason: string, message: string) => void;
    onError?: (reason: string, message: string) => void;
  } | null = null;
  const setStreamState = (next: { active: boolean; playing: boolean; turnId: string | null }) => {
    streamState = next;
    streamListeners.forEach((fn) => fn());
  };
  const setStreamBusy = (busy: boolean) => {
    setStreamState(
      busy
        ? { active: true, playing: streamState.playing, turnId: streamState.turnId ?? 'mock-turn' }
        : { active: false, playing: false, turnId: null },
    );
  };

  return {
    onFrame: null as ((f: Float32Array) => void) | null,
    onEnded: null as (() => void) | null,
    close: vi.fn(),
    resume: vi.fn(),
    alive: vi.fn(() => true),
    stt: vi.fn(async (_pcm: Int16Array, _rate: number) => ({ text: '帮我跑一下测试' })),
    unlock: vi.fn(),
    enqueue: vi.fn((key: string, _text: string, owner: SpeakOwner = 'call') => {
      setPlayer({ key, phase: 'playing', owner });
    }),
    stop: vi.fn(() => {
      if (pState.phase !== 'idle') setPlayer({ key: null, phase: 'idle' });
    }),
    setPlayer,
    getPlayer: () => pState,
    subscribePlayer: (fn: () => void) => {
      playerListeners.add(fn);
      return () => { playerListeners.delete(fn); };
    },
    isBusy: () => pState.phase !== 'idle',

    // streamPlayer mock
    setStreamSupported: (v: boolean) => { streamSupported = v; },
    setStreamBusy,
    setStreamState,
    getStreamState: () => streamState,
    getLastStreamOpts: () => lastStreamOpts,
    streamIsSupported: () => streamSupported,
    streamIsBusy: () => streamState.active,
    streamSubscribe: (fn: () => void) => {
      streamListeners.add(fn);
      return () => { streamListeners.delete(fn); };
    },
    streamUnlock: vi.fn(),
    streamStartTurn: vi.fn((turnId: string, opts?: typeof lastStreamOpts) => {
      if (!streamSupported) return false;
      lastStreamOpts = opts ?? null;
      setStreamState({ active: true, playing: false, turnId });
      return true;
    }),
    streamAppendText: vi.fn(),
    streamEndTurn: vi.fn(),
    streamCancel: vi.fn(() => {
      setStreamBusy(false);
    }),
    streamDispose: vi.fn(() => {
      setStreamBusy(false);
    }),
    setBeforePlay: vi.fn(),

    // sttStream mock
    sttStreamSupported: false,
    sttSessions: [] as Array<{
      callbacks: import('./sttStream').SttStreamCallbacks;
      opts?: import('./sttStream').SttStreamSessionOptions;
      sentPcm: Int16Array[];
      ended: boolean;
      canceled: boolean;
    }>,
    speechSettings: vi.fn(async () => ({ endSilenceMs: 3000 })),
  };
});

vi.mock('./recorder', async (orig) => ({
  ...(await orig<typeof import('./recorder')>()),
  micSupport: () => ({ ok: true }),
  openMic: async (fn: (f: Float32Array) => void, onEnded?: () => void) => {
    h.onFrame = fn;
    h.onEnded = onEnded ?? null;
    return { rate: 16000, alive: h.alive, resume: h.resume, close: h.close };
  },
}));
vi.mock('./ensure', () => ({ ensureSpeech: async () => {} }));
vi.mock('../api', () => ({ api: { stt: h.stt, speechSettings: h.speechSettings } }));
vi.mock('./player', () => ({
  unlock: h.unlock,
  stop: h.stop,
  enqueue: h.enqueue,
  getState: h.getPlayer,
  isBusy: h.isBusy,
  subscribe: h.subscribePlayer,
  setBeforePlay: h.setBeforePlay,
}));
vi.mock('./streamPlayer', () => ({
  isSupported: h.streamIsSupported,
  isBusy: h.streamIsBusy,
  getState: h.getStreamState,
  subscribe: h.streamSubscribe,
  unlock: h.streamUnlock,
  startTurn: h.streamStartTurn,
  appendText: h.streamAppendText,
  endTurn: h.streamEndTurn,
  cancel: h.streamCancel,
  dispose: h.streamDispose,
}));
vi.mock('./sttStream', async (orig) => ({
  ...(await orig<typeof import('./sttStream')>()),
  isSupported: () => h.sttStreamSupported,
  startSession: (
    callbacks: import('./sttStream').SttStreamCallbacks,
    opts?: import('./sttStream').SttStreamSessionOptions,
  ) => {
    if (!h.sttStreamSupported) return null;
    const rec = { callbacks, opts, sentPcm: [] as Int16Array[], ended: false, canceled: false };
    h.sttSessions.push(rec);
    return {
      get active() { return !rec.canceled; },
      sendPcm: (pcm: Int16Array) => { rec.sentPcm.push(pcm); },
      end: () => { rec.ended = true; },
      cancel: () => { rec.canceled = true; },
    };
  },
}));

import * as call from './call';

const frame = (amp: number) => Float32Array.from({ length: 1600 }, (_, i) => amp * Math.sin(i / 3)); // 100ms
const say = (amp = 0.3, speechFrames = 10) => {
  for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
  for (let i = 0; i < speechFrames; i++) h.onFrame!(frame(amp));
  for (let i = 0; i < 51; i++) h.onFrame!(frame(0.002)); // 结尾静音 5.1s，越过 5s 断句
};
const flush = () => new Promise((r) => setTimeout(r, 0));

const mkTurn = (overrides: Partial<Turn> = {}): Turn => ({
  id: 't0',
  userText: 'hi',
  attachments: [],
  status: 'done',
  statusText: '',
  steps: [],
  answer: '',
  subagents: [],
  startedAt: 0,
  ...overrides,
});

describe('全双工通话模式', () => {
  beforeEach(() => {
    h.stt.mockReset().mockResolvedValue({ text: '帮我跑一下测试' });
    h.enqueue.mockClear();
    h.stop.mockClear();
    h.close.mockClear();
    h.setPlayer({ key: null, phase: 'idle' });
    h.setStreamSupported(false);
    h.setStreamBusy(false);
    h.streamUnlock.mockClear();
    h.streamStartTurn.mockClear();
    h.streamAppendText.mockClear();
    h.streamEndTurn.mockClear();
    h.streamCancel.mockClear();
    h.streamDispose.mockClear();
    h.sttStreamSupported = false;
    h.sttSessions.length = 0;
    h.speechSettings.mockReset().mockResolvedValue({ endSilenceMs: 3000 });
  });
  afterEach(() => call.hangup());

  it('基础全双工流程：说话 → 识别 → 发送 → 边做边说 → 挂断', async () => {
    const send = vi.fn(() => true);
    const interrupt = vi.fn();
    await call.start({ send, interrupt, running: () => false });
    expect(call.getState()).toMatchObject({ phase: 'active', agent: 'idle', user: 'silent' });

    // 建立基线
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    say();
    await flush();
    expect(send).toHaveBeenCalledWith('帮我跑一下测试');
    expect(call.getState()).toMatchObject({ phase: 'active', agent: 'working', user: 'silent', heard: '帮我跑一下测试' });

    // 边做边说：流式中不念
    const t0 = mkTurn({ id: 't0', status: 'running', answer: '我先看看' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: true, prompts: [] });
    expect(h.enqueue).not.toHaveBeenCalled();

    // 文本块完成：立即加入朗读队列
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: false, prompts: [] });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(expect.stringMatching(/^s1:t0:h:/), '我先看看', 'call');
    expect(call.getState().agent).toBe('speaking');

    // 第一段播完
    h.setPlayer({ key: null, phase: 'idle' });

    // 之后该块被 flushAnswer 移入 steps，绝不重复念
    const t0Flushed = mkTurn({ id: 't0', status: 'running', steps: [{ kind: 'text', text: '我先看看' }], answer: '修好了' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0Flushed], answerStreaming: false, prompts: [] });
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    expect(h.enqueue).toHaveBeenLastCalledWith(expect.stringMatching(/^s1:t0:h:/), '修好了', 'call');

    // 整轮结束（已念过文本，不再念兜底）
    const t0Done = { ...t0Flushed, status: 'done' as const };
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Done], answerStreaming: false, prompts: [] });
    expect(h.enqueue).toHaveBeenCalledTimes(2);

    call.hangup();
    expect(call.getState().phase).toBe('off');
    expect(h.close).toHaveBeenCalled();
  });

  it('朗读中用户开口打断（barge-in）：开口时不停播，识别出有效文字发送后才停播；中等回声不误打断', async () => {
    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => false });
    h.setPlayer({ key: 's1:t0:text:0', phase: 'playing', owner: 'call' });
    expect(call.getState().agent).toBe('speaking');

    // 低于严格阈值（2×）的中等回声不触发打断
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.025));
    expect(h.stop).not.toHaveBeenCalled();

    // 用户真实开口（高音量持续 ≥250ms）：HTTP 兜底路径开口时不立即停播，识别发送时才停播
    h.stt.mockResolvedValueOnce({ text: '等下，改成用 vitest' });
    for (let i = 0; i < 4; i++) h.onFrame!(frame(0.3));
    expect(h.stop).not.toHaveBeenCalled();
    expect(call.getState().user).toBe('talking');
    for (let i = 0; i < 51; i++) h.onFrame!(frame(0.002)); // 结尾静音 5.1s，越过 5s 断句
    await flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('等下，改成用 vitest');
  });

  it('执行中说话照常识别发送，不丢帧；识别在途时第二句排队识别', async () => {
    let resolveFirst!: (v: { text: string }) => void;
    h.stt
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce({ text: '顺便把类型也检查一下' });

    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => true });
    expect(call.getState().agent).toBe('working');

    say();
    expect(call.getState().user).toBe('recognizing');
    // 第一句还在识别中，继续说第二句不丢帧
    say();
    expect(h.stt).toHaveBeenCalledTimes(1);

    resolveFirst({ text: '先改 vad.ts' });
    await flush(); await flush();
    expect(send).toHaveBeenNthCalledWith(1, '先改 vad.ts');
    expect(send).toHaveBeenNthCalledWith(2, '顺便把类型也检查一下');
    expect(call.getState().user).toBe('silent');
  });

  it('执行中说出简短停止指令 → 触发 interrupt 且停播，不发送文字', async () => {
    const send = vi.fn(() => true);
    const interrupt = vi.fn();
    await call.start({ send, interrupt, running: () => true });

    for (const phrase of ['停', '停下！', '不对，停下。', '等一下...', '别做了']) {
      send.mockClear();
      interrupt.mockClear();
      h.stop.mockClear();
      h.stt.mockResolvedValueOnce({ text: phrase });
      say();
      await flush();
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(h.stop).toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('isStopCommand 不会误杀正常长句', () => {
    expect(call.isStopCommand('停一下')).toBe(true);
    expect(call.isStopCommand('不对，停下！')).toBe(true);
    expect(call.isStopCommand('等一下帮我看看这个报错')).toBe(false);
    expect(call.isStopCommand('暂停一下然后继续改测试')).toBe(false);
  });

  it('文字发送（onUserTextSent）立即停止朗读', async () => {
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    h.setPlayer({ key: 'manual-1', phase: 'playing', owner: 'manual' });
    call.onUserTextSent();
    expect(h.stop).toHaveBeenCalledTimes(1);
  });

  it('切换会话清空朗读队列，不把新会话历史回复念出来', async () => {
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [mkTurn({ id: 't0', answer: '旧会话回答' })], answerStreaming: false, prompts: [] });
    expect(h.enqueue).not.toHaveBeenCalled();

    // 切到 s2，先处于 loading
    h.setPlayer({ key: 's1:t1:text:0', phase: 'playing', owner: 'call' });
    call.syncSession({ sessionId: 's2', loading: true, running: false, turns: [], answerStreaming: false, prompts: [] });
    expect(h.stop).toHaveBeenCalled();

    // s2 历史加载完成：建立基线，不念历史回答
    call.syncSession({
      sessionId: 's2',
      loading: false,
      running: false,
      turns: [mkTurn({ id: 't0', answer: 's2 历史回复' })],
      answerStreaming: false,
      prompts: [],
    });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('整轮无文本时念兜底（成功 / 出错），权限确认念提示一次', async () => {
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    // 权限请求出现
    const t0 = mkTurn({ id: 't0', status: 'running' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: false, prompts: [{ id: 'p1' }] });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: false, prompts: [{ id: 'p1' }] });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith('s1:prompt:p1', '需要你在屏幕上确认一下', 'call');
    h.setPlayer({ key: null, phase: 'idle' });

    // t0 无文本成功结束 → 兜底
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [{ ...t0, status: 'done' }], answerStreaming: false, prompts: [] });
    expect(h.enqueue).toHaveBeenLastCalledWith('s1:t0:fallback', '执行完了。', 'call');
    h.setPlayer({ key: null, phase: 'idle' });

    // t1 无文本出错结束 → 出错兜底
    const t1 = mkTurn({ id: 't1', status: 'error' });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [{ ...t0, status: 'done' }, t1], answerStreaming: false, prompts: [] });
    expect(h.enqueue).toHaveBeenLastCalledWith('s1:t1:fallback', '执行出错了，请看屏幕。', 'call');
  });

  it('手动朗读不会搞乱通话状态，且期间启用严格模式防回声', async () => {
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    h.setPlayer({ key: 'turn-old', phase: 'playing', owner: 'manual' });
    // agent 保持 idle，不误判为 call 正在说
    expect(call.getState().agent).toBe('idle');
    // 手动朗读期间中等回声不触发收音
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.025));
    expect(call.getState().user).toBe('silent');
  });

  it('隐藏本地命令（/compact）结束后 agent 回到 idle，不卡在 working', async () => {
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    const t0 = mkTurn({ id: 't0', status: 'done', answer: 'hi' });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0], answerStreaming: false, prompts: [] });

    // /compact 跑起来，shownTurns 没变
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: false, prompts: [] });
    expect(call.getState().agent).toBe('working');

    // /compact 结束，running 变 false
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0], answerStreaming: false, prompts: [] });
    expect(call.getState().agent).toBe('idle');
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('边生成边朗读：流式增量直推 streamPlayer，完成后 endTurn 且移入 steps 不重复念', async () => {
    h.setStreamSupported(true);
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    // 流式第 1 块增量
    const t0a = mkTurn({ id: 't0', status: 'running', answer: '我先看看' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0a], answerStreaming: true, prompts: [] });
    expect(h.streamStartTurn).toHaveBeenCalledTimes(1);
    const streamKey = h.streamStartTurn.mock.calls[0]![0] as string;
    expect(streamKey).toMatch(/^s1:t0:stream:/);
    expect(h.streamStartTurn).toHaveBeenCalledWith(streamKey, expect.objectContaining({ sectionId: expect.any(String) }));
    expect(h.streamAppendText).toHaveBeenLastCalledWith(streamKey, '我先看看');
    expect(call.getState().agent).toBe('speaking');
    expect(h.enqueue).not.toHaveBeenCalled();

    // 流式第 2 块增量：仅发送新增部分
    const t0b = mkTurn({ id: 't0', status: 'running', answer: '我先看看代码结构。' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0b], answerStreaming: true, prompts: [] });
    expect(h.streamStartTurn).toHaveBeenCalledTimes(1);
    expect(h.streamAppendText).toHaveBeenLastCalledWith(streamKey, '代码结构。');

    // 流式结束：补发尾巴并调用 endTurn，不走 player.enqueue
    const t0c = mkTurn({ id: 't0', status: 'running', answer: '我先看看代码结构。马上好。' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0c], answerStreaming: false, prompts: [] });
    expect(h.streamAppendText).toHaveBeenLastCalledWith(streamKey, '马上好。');
    expect(h.streamEndTurn).toHaveBeenCalledWith(streamKey);
    expect(h.enqueue).not.toHaveBeenCalled();

    // 之后该块被移入 steps：绝不重复念
    const t0Flushed = mkTurn({ id: 't0', status: 'done', steps: [{ kind: 'text', text: '我先看看代码结构。马上好。' }], answer: '' });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Flushed], answerStreaming: false, prompts: [] });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('流式朗读中用户开口 barge-in 等流式识别给出有效 partial 才 cancel，且后续同块快照不再重启流式朗读', async () => {
    h.setStreamSupported(true);
    h.sttStreamSupported = true;
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    const t0 = mkTurn({ id: 't0', status: 'running', answer: '正在讲解原理' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: true, prompts: [] });
    expect(call.getState().agent).toBe('speaking');
    h.streamCancel.mockClear();

    // 用户开口高音量：尚未识别出有效文字前不 cancel
    for (let i = 0; i < 4; i++) h.onFrame!(frame(0.3));
    expect(h.streamCancel).not.toHaveBeenCalled();
    expect(h.sttSessions.length).toBe(1);

    // 流式识别先吐出噪音 partial 不 cancel，吐出有效 partial 后才 cancel
    h.sttSessions[0]!.callbacks.onPartial?.('嗯', '');
    expect(h.streamCancel).not.toHaveBeenCalled();
    h.sttSessions[0]!.callbacks.onPartial?.('等一下换个方案', '');
    expect(h.streamCancel).toHaveBeenCalledTimes(1);

    // 同一个被中断的块继续收到快照不会重开 startTurn
    h.streamStartTurn.mockClear();
    call.syncSession({
      sessionId: 's1',
      loading: false,
      running: true,
      turns: [{ ...t0, answer: '正在讲解原理，还有更多' }],
      answerStreaming: true,
      prompts: [],
    });
    expect(h.streamStartTurn).not.toHaveBeenCalled();
  });

  it('流式朗读失败回退到 player.enqueue，同一原因只提示一次', async () => {
    h.setStreamSupported(true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
      call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

      // 开始流式输出
      const t0 = mkTurn({ id: 't0', status: 'running', answer: '你好世界' });
      call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: true, prompts: [] });
      expect(h.streamStartTurn).toHaveBeenCalledTimes(1);

      // 服务端通知连接失败回退（例如网络异常）
      h.getLastStreamOpts()?.onFallback?.('network', '豆包流式朗读连接失败');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(call.getState().error).toContain('回退本机合成');

      // 该块流式结束时自动走 player.enqueue 补念
      call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [{ ...t0, status: 'done' }], answerStreaming: false, prompts: [] });
      expect(h.enqueue).toHaveBeenCalledWith(expect.stringMatching(/^s1:t0:h:/), '你好世界', 'call');
      h.setPlayer({ key: null, phase: 'idle' });

      // 下一轮遇到相同原因再次回退：不再重复提示
      const t1 = mkTurn({ id: 't1', status: 'running', answer: '第二轮回答' });
      call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [{ ...t0, status: 'done' }, t1], answerStreaming: true, prompts: [] });
      h.getLastStreamOpts()?.onFallback?.('network', '豆包流式朗读连接失败');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('流式识别：definite 且本地静音达 endSilenceMs 才结束发送，说话中实时更新 partial', async () => {
    h.sttStreamSupported = true;
    h.speechSettings.mockResolvedValue({ endSilenceMs: 2000 });
    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => false });

    // 预留 5 帧底噪，随后说 6 帧（600ms）触发 VAD 起音并建流式会话
    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);
    const sess = h.sttSessions[0]!;
    expect(sess.sentPcm.length).toBeGreaterThan(0);

    // 收到 partial：更新 CallState.partial，不发送
    sess.callbacks.onPartial?.('帮我跑', '');
    expect(call.getState().partial).toBe('帮我跑');
    expect(send).not.toHaveBeenCalled();

    // 收到 definite，但静音不足 2000ms（先静 1500ms = 15 帧）：不结束
    sess.callbacks.onDefinite?.('帮我跑一下测试', '帮我跑一下测试');
    for (let i = 0; i < 15; i++) h.onFrame!(frame(0.002));
    expect(sess.ended).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // 再静 500ms（累计 2000ms >= endSilenceMs）：自动 end 并等待 final
    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
    expect(sess.ended).toBe(true);
    expect(call.getState().user).toBe('recognizing');

    // 服务端回 final → 发送全文并清空 partial
    sess.callbacks.onFinal?.('帮我跑一下测试。');
    expect(send).toHaveBeenCalledWith('帮我跑一下测试。');
    expect(call.getState().partial).toBeUndefined();
    expect(call.getState().heard).toBe('帮我跑一下测试。');
  });

  it('流式识别：宽限期内用户重新开口则继续同一会话并累计文本', async () => {
    h.sttStreamSupported = true;
    h.speechSettings.mockResolvedValue({ endSilenceMs: 2000 });
    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => false });

    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);
    const sess = h.sttSessions[0]!;

    // 第一句定稿，静音 1 秒（未满 2 秒）
    sess.callbacks.onDefinite?.('帮我查一下', '帮我查一下');
    for (let i = 0; i < 10; i++) h.onFrame!(frame(0.002));
    expect(sess.ended).toBe(false);

    // 宽限期内用户继续开口：不应新建会话，也不应因之前 definite 提前结束
    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);
    expect(sess.ended).toBe(false);

    // 此时即使静满 2 秒，因为第二句尚未 definite，仍不提前结束
    for (let i = 0; i < 20; i++) h.onFrame!(frame(0.002));
    expect(sess.ended).toBe(false);

    // 第二句定稿后（已静满 2 秒）立刻结束，final 发送累计全文
    sess.callbacks.onDefinite?.('帮我查一下今天的日志', '帮我查一下今天的日志');
    expect(sess.ended).toBe(true);
    sess.callbacks.onFinal?.('帮我查一下今天的日志。');
    expect(send).toHaveBeenCalledWith('帮我查一下今天的日志。');
  });

  it('流式识别 fallback 时回退到本地 VAD 5 秒 + api.stt 整段识别路径', async () => {
    h.sttStreamSupported = true;
    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => false });

    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
    for (let i = 0; i < 8; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);

    // 流式服务返回 fallback
    h.sttSessions[0]!.callbacks.onFallback?.('no-key', '未配置豆包 API Key');

    // 本地 VAD 继续静满 5.1 秒后走 api.stt
    for (let i = 0; i < 51; i++) h.onFrame!(frame(0.002));
    await flush();
    expect(h.stt).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('帮我跑一下测试');

    // 后续下一句话不再建流式会话（因为 reason=no-key）
    for (let i = 0; i < 8; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);
  });

  it('挂断时取消进行中的流式识别会话', async () => {
    h.sttStreamSupported = true;
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });

    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);

    call.hangup();
    expect(h.sttSessions[0]!.canceled).toBe(true);
  });

  it('流式识别：final 定时器从收到 flushed 才开始计时，超时走整段 api.stt 兜底（兜底失败才用 partial）', async () => {
    vi.useFakeTimers();
    try {
      h.sttStreamSupported = true;
      h.speechSettings.mockResolvedValue({ endSilenceMs: 2000 });
      const send = vi.fn(() => true);
      await call.start({ send, interrupt: vi.fn(), running: () => false });

      for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
      for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
      const sess = h.sttSessions[0]!;
      sess.callbacks.onDefinite?.('前半句', '前半句');
      for (let i = 0; i < 20; i++) h.onFrame!(frame(0.002));
      expect(sess.ended).toBe(true);

      // 未收到 flushed 时，过去 15 秒仍不应触发 final 超时（仅受总上限 40s 兜底）
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sess.canceled).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(h.stt).not.toHaveBeenCalled();

      // 收到 flushed 后开始计时（短音频约 13s）
      sess.callbacks.onFlushed?.();
      await vi.advanceTimersByTimeAsync(12_900);
      expect(sess.canceled).toBe(false);
      expect(h.stt).not.toHaveBeenCalled();

      // 到点超时：不再直接发 partial，走整段 /api/stt 兜底
      h.stt.mockResolvedValueOnce({ text: '前半句和后半句完整版' });
      await vi.advanceTimersByTimeAsync(200);
      expect(sess.canceled).toBe(true);
      expect(h.stt).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith('前半句和后半句完整版');

      // 第二次：整段兜底也失败时，才退回提交 partial
      send.mockClear();
      h.stt.mockRejectedValueOnce(new Error('network down'));
      for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
      const sess2 = h.sttSessions[1]!;
      sess2.callbacks.onDefinite?.('兜底失败保留前半句', '兜底失败保留前半句');
      for (let i = 0; i < 20; i++) h.onFrame!(frame(0.002));
      sess2.callbacks.onFlushed?.();
      await vi.advanceTimersByTimeAsync(13_100);
      expect(h.stt).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledWith('兜底失败保留前半句');
    } finally {
      vi.useRealTimers();
    }
  });

  it('流式识别：新一句开始时不 cancel 尚在等 final 的旧会话，ending 期间不丢帧且保证旧句先于新句交付', async () => {
    h.sttStreamSupported = true;
    h.speechSettings.mockResolvedValue({ endSilenceMs: 2000 });
    const send = vi.fn(() => true);
    await call.start({
      send,
      interrupt: vi.fn(),
      running: () => false,
      sttContext: () => ['上一轮回复', '上一轮提问'],
    });

    // 第一句
    for (let i = 0; i < 5; i++) h.onFrame!(frame(0.002));
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(1);
    const sess1 = h.sttSessions[0]!;
    expect(sess1.opts?.context).toEqual(['上一轮回复', '上一轮提问']);
    sess1.callbacks.onDefinite?.('第一句', '第一句');
    for (let i = 0; i < 20; i++) h.onFrame!(frame(0.002));
    expect(sess1.ended).toBe(true);
    expect(sess1.canceled).toBe(false);

    // 第一句尚未收到 final，用户马上开始说第二句（含起音前帧）
    for (let i = 0; i < 6; i++) h.onFrame!(frame(0.3));
    expect(h.sttSessions.length).toBe(2);
    const sess2 = h.sttSessions[1]!;
    expect(sess2.sentPcm.length).toBeGreaterThan(0);
    // 旧会话绝不被 cancel
    expect(sess1.canceled).toBe(false);

    // 第二句先结束并先收到 final：应等待第一句，不能抢先提交
    sess2.callbacks.onDefinite?.('第二句', '第二句');
    for (let i = 0; i < 20; i++) h.onFrame!(frame(0.002));
    expect(sess2.ended).toBe(true);
    sess2.callbacks.onFinal?.('第二句完整版');
    expect(send).not.toHaveBeenCalled();

    // 第一句 final 到达：按顺序先交第一句，再交第二句
    sess1.callbacks.onFinal?.('第一句完整版');
    expect(send).toHaveBeenNthCalledWith(1, '第一句完整版');
    expect(send).toHaveBeenNthCalledWith(2, '第二句完整版');
    expect(call.getState().user).toBe('silent');
  });

  it('两条交付先后到达（一条流式、一条非流式）进入统一队列串行不重叠', async () => {
    h.setStreamSupported(true);
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    // 第一条交付：t0 走流式
    const t0 = mkTurn({ id: 't0', status: 'running', answer: '第一条流式交付' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: true, prompts: [] });
    expect(h.streamStartTurn).toHaveBeenCalledTimes(1);
    const k0 = h.streamStartTurn.mock.calls[0]![0] as string;
    h.setStreamState({ active: true, playing: true, turnId: k0 });

    // t0 文本结束，但音频仍在排空（streamPlayer 仍 busy）
    const t0Done = { ...t0, status: 'done' as const };
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Done], answerStreaming: false, prompts: [] });
    expect(h.streamEndTurn).toHaveBeenCalledWith(k0);

    // 此时第二条交付 t1（非流式）到达：必须排队，不能在 streamPlayer 仍在播时调用 player.enqueue
    const t1Done = mkTurn({ id: 't1', status: 'done', answer: '第二条非流式交付' });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Done, t1Done], answerStreaming: false, prompts: [] });
    expect(h.enqueue).not.toHaveBeenCalled();

    // 等第一条流式音频播完回到 idle：第二条自动出队由 player 播放
    h.setStreamBusy(false);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(expect.stringMatching(/^s1:t1:h:/), '第二条非流式交付', 'call');

    // player 正在播 t1 时，第三条流式交付 t2 到达：同样排队，不能重叠启动 streamPlayer
    const t2 = mkTurn({ id: 't2', status: 'running', answer: '第三条流式' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0Done, t1Done, t2], answerStreaming: true, prompts: [] });
    expect(h.streamStartTurn).toHaveBeenCalledTimes(1);

    // player 播完 t1 后，第三条流式交付才启动并补发已累积文本
    h.setPlayer({ key: null, phase: 'idle' });
    expect(h.streamStartTurn).toHaveBeenCalledTimes(2);
    const k2 = h.streamStartTurn.mock.calls[1]![0] as string;
    expect(h.streamAppendText).toHaveBeenLastCalledWith(k2, '第三条流式');
  });

  it('打断后晚到的旧交付（interrupted 或非最新轮）不再补念', async () => {
    h.setStreamSupported(true);
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    const t0 = mkTurn({ id: 't0', status: 'running', answer: '旧轮正在说' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: true, prompts: [] });
    expect(h.streamStartTurn).toHaveBeenCalledTimes(1);

    // 用户打断发送新消息
    call.onUserTextSent();
    expect(h.streamCancel).toHaveBeenCalled();

    // 1. 旧轮以 interrupted 收尾并带晚到的完整 answer：不念
    const t0Interrupted = mkTurn({ id: 't0', status: 'interrupted', answer: '旧轮晚到的完整答复' });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Interrupted], answerStreaming: false, prompts: [] });
    expect(h.enqueue).not.toHaveBeenCalled();

    // 2. 新轮 t1 已开始，旧轮 t0 晚到非 interrupted 的 answer（非最新轮）：也不念
    const t0Late = mkTurn({ id: 't0', status: 'done', answer: '另一段旧轮晚到答复' });
    const t1 = mkTurn({ id: 't1', status: 'understanding', answer: '' });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0Late, t1], answerStreaming: false, prompts: [] });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('steps 整段替换或前插新步骤后，已念过的块与 answer 不重复念', async () => {
    await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

    // 先念 step A 和 answer B
    const t0 = mkTurn({
      id: 't0',
      status: 'running',
      steps: [{ kind: 'text', text: '过程文字A' }],
      answer: '最终答复B',
    });
    call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: false, prompts: [] });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenLastCalledWith(expect.any(String), '过程文字A', 'call');
    h.setPlayer({ key: null, phase: 'idle' });
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    expect(h.enqueue).toHaveBeenLastCalledWith(expect.any(String), '最终答复B', 'call');
    h.setPlayer({ key: null, phase: 'idle' });

    // steps 被整段替换（例如插话合并/委派补全，前面多了步骤且 ord 全部漂移）：A 和 B 绝不重复念
    const t0Replaced = mkTurn({
      id: 't0',
      status: 'done',
      steps: [
        { kind: 'text', text: '前置合并文字' },
        { kind: 'text', text: '过程文字A' },
      ],
      answer: '最终答复B',
    });
    call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Replaced], answerStreaming: false, prompts: [] });
    // 只会念新出现的「前置合并文字」，不会重念「过程文字A」或「最终答复B」
    expect(h.enqueue).toHaveBeenCalledTimes(3);
    expect(h.enqueue).toHaveBeenLastCalledWith(expect.any(String), '前置合并文字', 'call');
    h.setPlayer({ key: null, phase: 'idle' });
    expect(h.enqueue).toHaveBeenCalledTimes(3);
  });

  it('流式已收到音频后断线/回退不再整段重读；未出声 ws-closed 回退走统一队列不与下一条重叠', async () => {
    h.setStreamSupported(true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await call.start({ send: () => true, interrupt: vi.fn(), running: () => false });
      call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [], answerStreaming: false, prompts: [] });

      // 场景 1：已出声（playing=true）后断线，绝不整段重读
      const t0 = mkTurn({ id: 't0', status: 'running', answer: '已经开始念的回答' });
      call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0], answerStreaming: true, prompts: [] });
      const k0 = h.streamStartTurn.mock.calls[0]![0] as string;
      h.setStreamState({ active: true, playing: true, turnId: k0 });

      // 模拟已出声后断线（streamPlayer 回到 idle）
      h.setStreamBusy(false);
      // 随后文本流结束：不得再把整段丢进 player.enqueue
      const t0Done = { ...t0, status: 'done' as const, answer: '已经开始念的回答，完整版' };
      call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Done], answerStreaming: false, prompts: [] });
      expect(h.enqueue).not.toHaveBeenCalled();

      // 场景 2：未出声就 ws-closed 回退，补念走统一队列，下一条流式交付必须等它播完才启动
      const t1 = mkTurn({ id: 't1', status: 'running', answer: '第一条回退回答' });
      call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0Done, t1], answerStreaming: true, prompts: [] });
      const t1Done = { ...t1, status: 'done' as const };
      call.syncSession({ sessionId: 's1', loading: false, running: false, turns: [t0Done, t1Done], answerStreaming: false, prompts: [] });
      // 首包前 ws-closed 触发 onFallback：入统一队列由 player 补念
      h.setStreamBusy(false);
      h.getLastStreamOpts()?.onFallback?.('ws-closed', '流式朗读连接已断开');
      expect(h.enqueue).toHaveBeenCalledTimes(1);
      expect(h.enqueue).toHaveBeenLastCalledWith(expect.any(String), '第一条回退回答', 'call');

      // 此时 t2 开始流式输出：player 仍在播 t1，t2 必须排队等待，不立刻 startTurn
      const prevStarts = h.streamStartTurn.mock.calls.length;
      const t2 = mkTurn({ id: 't2', status: 'running', answer: '下一条流式回答' });
      call.syncSession({ sessionId: 's1', loading: false, running: true, turns: [t0Done, t1Done, t2], answerStreaming: true, prompts: [] });
      expect(h.streamStartTurn).toHaveBeenCalledTimes(prevStarts);

      // t1 在 player 播完后，t2 才启动流式播放
      h.setPlayer({ key: null, phase: 'idle' });
      expect(h.streamStartTurn).toHaveBeenCalledTimes(prevStarts + 1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('isNoiseText：正确区分语气词/非白名单单字/英文填充词/幻听句与有效内容', () => {
    for (const noise of ['嗯', '啊啊', '。', '的', '谢谢观看', 'Yeah', '  ', '嗯嗯。', 'Thank you for watching!']) {
      expect(call.isNoiseText(noise), `应判为噪音: ${noise}`).toBe(true);
    }
    for (const valid of ['好', '对', '停', '改成用 vitest', '谢谢你帮我改完了这个文件很好']) {
      expect(call.isNoiseText(valid), `不应判为噪音: ${valid}`).toBe(false);
    }
  });

  it('执行中识别出「嗯」：不 send、不 interrupt、不停播', async () => {
    const send = vi.fn(() => true);
    const interrupt = vi.fn();
    await call.start({ send, interrupt, running: () => true });
    h.stt.mockResolvedValueOnce({ text: '嗯' });

    say();
    await flush();

    expect(send).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.streamCancel).not.toHaveBeenCalled();
  });

  it('朗读中高音量噪音帧识别为「啊」：不停播且不 send', async () => {
    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => false });
    h.setPlayer({ key: 's1:t0:text:0', phase: 'playing', owner: 'call' });
    h.stt.mockResolvedValueOnce({ text: '啊' });

    for (let i = 0; i < 4; i++) h.onFrame!(frame(0.3));
    expect(h.stop).not.toHaveBeenCalled();
    for (let i = 0; i < 51; i++) h.onFrame!(frame(0.002));
    await flush();

    expect(h.stop).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('流式识别 barge-in：噪音 partial 不停播，有效 partial 才停播且只停播一次', async () => {
    h.sttStreamSupported = true;
    const send = vi.fn(() => true);
    await call.start({ send, interrupt: vi.fn(), running: () => false });
    h.setPlayer({ key: 's1:t0:text:0', phase: 'playing', owner: 'call' });

    for (let i = 0; i < 4; i++) h.onFrame!(frame(0.3));
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.sttSessions.length).toBe(1);
    const sess = h.sttSessions[0]!;

    sess.callbacks.onPartial?.('嗯', '');
    sess.callbacks.onPartial?.('啊啊', '');
    expect(h.stop).not.toHaveBeenCalled();

    sess.callbacks.onPartial?.('改成用 vitest', '');
    expect(h.stop).toHaveBeenCalledTimes(1);

    // 后续更多 partial / definite 不重复停播
    sess.callbacks.onPartial?.('改成用 vitest 跑', '');
    sess.callbacks.onDefinite?.('改成用 vitest 跑一下', '改成用 vitest 跑一下');
    expect(h.stop).toHaveBeenCalledTimes(1);
  });
});
