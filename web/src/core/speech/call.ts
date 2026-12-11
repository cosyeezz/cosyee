// 全双工通话模式：像两个人打电话一样和会话对话。
//   - 麦克风与 VAD 全程运行，任何阶段都不丢帧；识别在途时继续收音并排队识别。
//   - 状态拆分为两维：agent（idle / working / speaking）与 user（silent / talking / recognizing）。
//   - 朗读中用户开口不立即停播，待流式识别出现非噪音文字（或整段识别有效）再打断（barge-in）；朗读期间 VAD 启用严格开始判定抗回声。
//   - 执行中用户说话 = 打断：页面按「立即发送」处理（中断当前这一轮，马上执行这句话）；简短停止指令则只中断执行并停播。
//   - 边做边说：每完成一个文本块即加入朗读队列，去重不重复念，整轮无文本时念兜底，权限确认时提醒。
//   - 全应用单例，与 React 无关；页面（MainApp）通过 syncSession 把当前会话状态同步进来。
import { DEFAULT_SPEECH_END_SILENCE_MS, type Turn } from '@cosyee/shared';
import { api } from '../api';
import { ensureSpeech } from './ensure';
import * as player from './player';
import { downsampleToInt16, effectiveRate, micSupport, openMic, Pcm16kChunker, TARGET_RATE, type Mic } from './recorder';
import * as streamPlayer from './streamPlayer';
import * as sttStream from './sttStream';
import type { SttStreamSession } from './sttStream';
import { Vad } from './vad';
import { acquireWakeLock } from './wakeLock';

export type CallPhase = 'off' | 'connecting' | 'active';
export type AgentState = 'idle' | 'working' | 'speaking';
export type UserState = 'silent' | 'talking' | 'recognizing';

export interface CallState {
  phase: CallPhase;
  agent: AgentState;
  user: UserState;
  /** connecting 时的说明（如「正在下载识别模型」）和下载进度 */
  note?: string;
  pct?: number | null;
  /** 最近一次识别出、已发送（或触发中断）的话 */
  heard?: string;
  /** 说话中流式识别的实时文字 */
  partial?: string;
  /** 最近一次的错误（不中断通话） */
  error?: string;
}

export interface CallDeps {
  /** 发送一条消息；返回 false 表示现在发不了（没有工作空间等） */
  send(text: string): boolean;
  /** 中断当前执行（与 CallBar「停止执行」相同） */
  interrupt(): void;
  /** 当前会话是否正在执行 */
  running(): boolean;
  /** 可选：读取当前会话最近对话上下文（用于提升流式语音识别准确率） */
  sttContext?: () => string[];
}

export interface SessionSnapshot {
  sessionId: string | null;
  /** 历史仍在加载中：不做基线也不播报 */
  loading: boolean;
  /** 会话是否正在执行（status === 'running' || 'starting'） */
  running: boolean;
  /** 当前会话可见轮次（shownTurns） */
  turns: readonly Turn[];
  /** 最后一轮的 answer 是否仍在流式生成中 */
  answerStreaming: boolean;
  /** 待用户在屏幕上确认的请求列表（view.prompts） */
  prompts: readonly { id: string }[];
}

const STOP_CMD_RE =
  /^(?:停|停下|停一下|停一停|先停|先停下|先停一下|停止|停止执行|等一下|等等|等一等|暂停|别做了|别弄了|别干了|不要做了|不对停下|stop)$/i;

/** 是否为简短的停止指令（允许前后标点及内部逗号/空格） */
export function isStopCommand(text: string): boolean {
  const norm = text
    .trim()
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '')
    .replace(/[，,、\s]+/g, '');
  return STOP_CMD_RE.test(norm);
}

const FILLER_ONLY_RE = /^[嗯恩啊阿哦噢喔呃额唔哼嘿哈呀哎诶欸咦唉嘛呢吧]+$/;
const SINGLE_HAN_ALLOW = new Set(['好', '对', '行', '是', '不', '要', '可', '没', '停']);
const EN_FILLER_SET = new Set(['uh', 'um', 'umm', 'hmm', 'hm', 'ah', 'oh', 'eh', 'the', 'a', 'i', 'you', 'yeah']);
const HALLUCINATION_PHRASES = [
  '谢谢观看',
  '感谢观看',
  '谢谢大家',
  '谢谢收看',
  '请不吝点赞',
  '点赞订阅',
  '字幕由',
  '字幕提供',
  'thankyouforwatching',
  'thanksforwatching',
];

/** 判定识别文本是否为无意义噪音（语气词 / 非白名单单字 / 英文填充词 / 常见幻听句） */
export function isNoiseText(text: string): boolean {
  if (isStopCommand(text)) return false;
  const norm = text
    .trim()
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '')
    .replace(/[，,、\s]+/g, '')
    .toLowerCase();
  if (!norm) return true;
  if (FILLER_ONLY_RE.test(norm)) return true;
  if (/^\p{Script=Han}$/u.test(norm) && !SINGLE_HAN_ALLOW.has(norm)) return true;
  if (/^[a-z]+$/.test(norm) && EN_FILLER_SET.has(norm)) return true;
  if (norm.length <= 20 && HALLUCINATION_PHRASES.some((p) => norm.includes(p))) return true;
  return false;
}

const isTurnActive = (t: Pick<Turn, 'status'>): boolean =>
  t.status === 'understanding' || t.status === 'running';

const IDLE_STATE: CallState = { phase: 'off', agent: 'idle', user: 'silent' };

let state: CallState = IDLE_STATE;
const listeners = new Set<() => void>();
let mic: Mic | null = null;
let vad: Vad | null = null;
let deps: CallDeps | null = null;
let gen = 0;
let releaseWake: (() => void) | null = null;
let offPlayer: (() => void) | null = null;
let offStreamPlayer: (() => void) | null = null;
let visBound = false;
let reopening = false;
let ackCtx: AudioContext | null = null;

// 状态追踪
let sessionRunning = false;
let currentUtteranceBargeIn = false;
interface PendingDelivery {
  ready: boolean;
  text: string;
  bargeIn: boolean;
  stt?: ActiveStt;
}
interface RecQueueItem {
  chunks: Float32Array[];
  rate: number;
  bargeIn: boolean;
  fallbackText?: string;
  delivery: PendingDelivery;
}
let recQueue: RecQueueItem[] = [];
let deliveryQueue: PendingDelivery[] = [];
let endingCarryFrames: Float32Array[] = [];
let recDraining = false;
let recPending = 0;

// 流式识别状态（每句话一个会话，避免 8 秒无音频断连）
interface ActiveStt {
  session: SttStreamSession;
  chunker: Pcm16kChunker;
  bargeIn: boolean;
  bargeInFired: boolean;
  rate: number;
  text: string;
  lastDefinite: boolean;
  ending: boolean;
  flushed: boolean;
  done: boolean;
  finalTimer: ReturnType<typeof setTimeout> | null;
  endCapTimer: ReturnType<typeof setTimeout> | null;
  fallbackChunks: Float32Array[];
  delivery: PendingDelivery | null;
}
let activeStt: ActiveStt | null = null;
let sttDisabledForCall = false;
let endSilenceMs = DEFAULT_SPEECH_END_SILENCE_MS;

// 边做边说与会话基线追踪
interface PlayerDelivery {
  kind: 'player';
  key: string;
  turnKey?: string;
  text: string;
  gen: number;
}

interface StreamDelivery {
  kind: 'stream';
  key: string;
  turnKey: string;
  gen: number;
  sentLen: number;
  text: string;
  ended: boolean;
  started: boolean;
  hadAudio: boolean;
}

type DeliveryItem = PlayerDelivery | StreamDelivery;

let trackedSessionId: string | null = null;
let sessionBaselined = false;
let wasRunning = false;
let lastSnapshot: SessionSnapshot | null = null;
let speechGen = 0;
let streamBlockSeq = 0;
let playbackQueue: DeliveryItem[] = [];
let activeDelivery: DeliveryItem | null = null;
const spokenBlocks = new Set<string>();
const spokenInTurn = new Set<string>();
const baselinedDoneTurns = new Set<string>();
const fallbackChecked = new Set<string>();
const fallenBackBlocks = new Set<string>();
const suppressedStreamTurns = new Map<string, string>();
const fallenBackStreamTurns = new Map<string, string>();
const warnedStreamReasons = new Set<string>();
let streamingBlock: StreamDelivery | null = null;
let callSectionId: string | null = null;
let streamDisabledForCall = false;

/** 计算文本内容的稳定哈希，替代易漂移的 steps 下标 ord */
function hashText(text: string): string {
  const s = text.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}_${h2.toString(16)}`;
}

function textBlockKey(turnKey: string, text: string): string {
  return `${turnKey}:h:${hashText(text)}`;
}

function set(next: CallState) {
  state = next;
  listeners.forEach((fn) => fn());
}
const patch = (p: Partial<CallState>) => set({ ...state, ...p });

export const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
export const getState = (): CallState => state;
export const inCall = (): boolean => state.phase !== 'off';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function deriveAgent(): AgentState {
  const ps = player.getState();
  if (
    (ps.phase !== 'idle' && ps.owner === 'call') ||
    streamPlayer.isBusy() ||
    activeDelivery !== null ||
    playbackQueue.length > 0
  ) {
    return 'speaking';
  }
  return sessionRunning ? 'working' : 'idle';
}

function deriveUser(): UserState {
  if (vad?.active) return 'talking';
  if (recPending > 0 || deliveryQueue.length > 0 || (activeStt && activeStt.ending && !activeStt.done)) return 'recognizing';
  return 'silent';
}

function syncDerived(): void {
  if (state.phase !== 'active') return;
  const agent = deriveAgent();
  const user = deriveUser();
  if (agent !== state.agent || user !== state.user) {
    patch({ agent, user });
  }
}

/** 识别并发出后播放一段极短很轻的提示音（~80ms），告知用户「听到了」 */
function playAckTone(): void {
  try {
    if (typeof window === 'undefined') return;
    const Ctx: typeof AudioContext | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!ackCtx || ackCtx.state === 'closed') ackCtx = new Ctx();
    if (ackCtx.state === 'suspended') void ackCtx.resume().catch(() => {});
    const now = ackCtx.currentTime;
    const osc = ackCtx.createOscillator();
    const gain = ackCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(740, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.075);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
    osc.connect(gain);
    gain.connect(ackCtx.destination);
    osc.start(now);
    osc.stop(now + 0.085);
  } catch {
    /* 测试环境或浏览器不支持时忽略 */
  }
}

function markSnapshotTurnsSpoken(snap: SessionSnapshot | null): void {
  if (!snap?.sessionId) return;
  const sid = snap.sessionId;
  for (const turn of snap.turns) {
    const turnKey = `${sid}:${turn.id}`;
    for (const s of turn.steps) {
      if (s.kind === 'text' && s.text.trim()) {
        spokenBlocks.add(textBlockKey(turnKey, s.text));
      }
    }
    if (turn.answer.trim()) {
      spokenBlocks.add(textBlockKey(turnKey, turn.answer));
      if (isTurnActive(turn)) {
        suppressedStreamTurns.set(turnKey, turn.answer);
      }
    }
    spokenInTurn.add(turnKey);
  }
}

function cancelActiveStream(markSpoken: boolean): void {
  if (streamingBlock) {
    if (markSpoken) {
      spokenBlocks.add(streamingBlock.key);
      if (streamingBlock.text.trim()) {
        spokenBlocks.add(textBlockKey(streamingBlock.turnKey, streamingBlock.text));
        suppressedStreamTurns.set(streamingBlock.turnKey, streamingBlock.text);
      }
    }
    streamingBlock = null;
  }
  if (activeDelivery?.kind === 'stream') {
    activeDelivery = null;
  }
  streamPlayer.cancel();
}

function clearCallPlaybackQueue(markSpoken: boolean): void {
  speechGen++;
  playbackQueue = [];
  activeDelivery = null;
  cancelActiveStream(markSpoken);
  if (markSpoken) markSnapshotTurnsSpoken(lastSnapshot);
}

function stopAllPlayback(markStreamingSpoken = true): void {
  clearCallPlaybackQueue(markStreamingSpoken);
  player.stop();
}

function startStreamDelivery(block: StreamDelivery): boolean {
  if (block.gen !== speechGen) return false;
  if (streamDisabledForCall || !streamPlayer.isSupported() || fallenBackBlocks.has(block.key)) {
    if (streamingBlock === block) streamingBlock = null;
    if (block.ended && block.text.trim() && !block.hadAudio && block.gen === speechGen) {
      playbackQueue.unshift({
        kind: 'player',
        key: textBlockKey(block.turnKey, block.text),
        turnKey: block.turnKey,
        text: block.text,
        gen: block.gen,
      });
    }
    return false;
  }
  if (player.isBusy()) player.stop();
  const started = streamPlayer.startTurn(block.key, {
    ...(callSectionId ? { sectionId: callSectionId } : {}),
    onFallback: (reason, message) => handleStreamFallback(block, reason, message),
    onError: (reason, message) => handleStreamError(block, reason, message),
  });
  if (!started) {
    fallenBackBlocks.add(block.key);
    if (streamingBlock === block) streamingBlock = null;
    if (!block.ended && block.text.trim()) {
      fallenBackStreamTurns.set(block.turnKey, block.text);
    }
    if (block.ended && block.text.trim() && !block.hadAudio && block.gen === speechGen) {
      playbackQueue.unshift({
        kind: 'player',
        key: textBlockKey(block.turnKey, block.text),
        turnKey: block.turnKey,
        text: block.text,
        gen: block.gen,
      });
    }
    return false;
  }
  block.started = true;
  activeDelivery = block;
  if (block.text.length > block.sentLen) {
    const delta = block.text.slice(block.sentLen);
    block.sentLen = block.text.length;
    streamPlayer.appendText(block.key, delta);
  }
  if (block.ended) {
    streamPlayer.endTurn(block.key);
  }
  if (!streamPlayer.isBusy() && activeDelivery === block) {
    activeDelivery = null;
  }
  return true;
}

/** 统一串行交付队列：两种引擎的交付依次出声，绝不重叠 */
function pumpDeliveryQueue(): void {
  while (!activeDelivery && playbackQueue.length > 0) {
    const next = playbackQueue.shift()!;
    if (next.gen !== speechGen) continue;
    if (next.kind === 'player') {
      if (!next.text.trim()) continue;
      if (streamPlayer.isBusy()) streamPlayer.cancel();
      activeDelivery = next;
      player.enqueue(next.key, next.text, 'call');
      if (!player.isBusy() && activeDelivery === next) {
        activeDelivery = null;
        continue;
      }
      return;
    }
    if (startStreamDelivery(next) && activeDelivery) {
      return;
    }
  }
}

function enqueuePlayerDelivery(key: string, text: string, turnKey?: string): void {
  if (!text.trim()) return;
  playbackQueue.push({
    kind: 'player',
    key,
    ...(turnKey ? { turnKey } : {}),
    text,
    gen: speechGen,
  });
  pumpDeliveryQueue();
}

function enqueueStreamDelivery(turnKey: string, initialText: string): StreamDelivery {
  const key = `${turnKey}:stream:${++streamBlockSeq}`;
  // 流式一开始就把 answerKey 记入已念
  spokenBlocks.add(key);
  spokenInTurn.add(turnKey);
  const block: StreamDelivery = {
    kind: 'stream',
    key,
    turnKey,
    gen: speechGen,
    sentLen: 0,
    text: initialText,
    ended: false,
    started: false,
    hadAudio: false,
  };
  streamingBlock = block;
  playbackQueue.push(block);
  pumpDeliveryQueue();
  return block;
}

function handleStreamFallback(block: StreamDelivery, reason: string, message: string): void {
  fallenBackBlocks.add(block.key);
  if (reason === 'provider-local' || reason === 'no-key') {
    streamDisabledForCall = true;
  }
  if (!warnedStreamReasons.has(reason)) {
    warnedStreamReasons.add(reason);
    if (reason !== 'provider-local') {
      console.warn(`[call] 流式朗读不可用，已回退按句合成（${message}）`);
      if (state.phase === 'active') {
        patch({ error: `流式朗读不可用，已回退本机合成（${message}）`, agent: deriveAgent() });
      }
    }
  }
  if (streamingBlock === block) {
    streamingBlock = null;
  }
  if (activeDelivery === block) {
    activeDelivery = null;
  }
  if (block.gen !== speechGen) {
    syncDerived();
    return;
  }
  // 已经收到过音频的交付断线后不再整段重读
  if (block.hadAudio) {
    if (block.text.trim()) {
      suppressedStreamTurns.set(block.turnKey, block.text);
      spokenBlocks.add(textBlockKey(block.turnKey, block.text));
    }
    pumpDeliveryQueue();
    syncDerived();
    return;
  }
  if (!block.ended && block.text.trim()) {
    fallenBackStreamTurns.set(block.turnKey, block.text);
  }
  // 若该块已结束流式输出且尚未出声，入统一队列队首走原按句接口避免漏念且不与下一条重叠
  if (block.ended && block.text.trim()) {
    const hashKey = textBlockKey(block.turnKey, block.text);
    spokenBlocks.add(block.key);
    spokenBlocks.add(hashKey);
    spokenInTurn.add(block.turnKey);
    playbackQueue.unshift({
      kind: 'player',
      key: hashKey,
      turnKey: block.turnKey,
      text: block.text,
      gen: block.gen,
    });
  }
  pumpDeliveryQueue();
  syncDerived();
}

function handleStreamError(block: StreamDelivery, reason: string, message: string): void {
  if (block.hadAudio && block.text.trim()) {
    suppressedStreamTurns.set(block.turnKey, block.text);
    spokenBlocks.add(textBlockKey(block.turnKey, block.text));
  }
  if (streamingBlock === block) {
    streamingBlock = null;
  }
  if (activeDelivery === block) {
    activeDelivery = null;
  }
  if (!warnedStreamReasons.has(reason)) {
    warnedStreamReasons.add(reason);
    console.warn(`[call] 流式朗读异常（${message}）`);
    if (state.phase === 'active') {
      patch({ error: `流式朗读失败：${message}`, agent: deriveAgent() });
    }
  }
  pumpDeliveryQueue();
  syncDerived();
}

function deliverRecognizedText(rawText: string, bargeIn: boolean): void {
  const t = rawText.trim();
  if (!t || isNoiseText(t)) {
    if (!activeStt && state.partial !== undefined) {
      patch({ partial: undefined });
    }
    return;
  }
  const working = sessionRunning || !!deps?.running();
  const clearPartial = activeStt ? {} : { partial: undefined };
  if (isStopCommand(t) && (working || bargeIn)) {
    stopAllPlayback(true);
    if (working) deps?.interrupt();
    playAckTone();
    patch({ heard: t, ...clearPartial, error: undefined, agent: deriveAgent() });
  } else {
    stopAllPlayback(true);
    if (!deps?.send(t)) {
      patch({ ...clearPartial, error: '现在发不了消息（请先打开一个工作空间）' });
    } else {
      playAckTone();
      sessionRunning = true;
      patch({ heard: t, ...clearPartial, error: undefined, agent: deriveAgent() });
    }
  }
}

function clearSttTimers(st: ActiveStt): void {
  if (st.finalTimer) {
    clearTimeout(st.finalTimer);
    st.finalTimer = null;
  }
  if (st.endCapTimer) {
    clearTimeout(st.endCapTimer);
    st.endCapTimer = null;
  }
}

function flushDeliveries(my: number): void {
  if (my !== gen) return;
  while (deliveryQueue.length > 0 && deliveryQueue[0]!.ready) {
    const item = deliveryQueue.shift()!;
    if (item.text) {
      deliverRecognizedText(item.text, item.bargeIn);
    }
  }
  syncDerived();
}

function clearActiveStt(cancelSession: boolean, includeEnding = true): void {
  const st = activeStt;
  activeStt = null;
  if (st) {
    st.done = true;
    clearSttTimers(st);
    if (cancelSession) {
      st.session.cancel();
    }
  }
  if (includeEnding) {
    const pending = deliveryQueue.splice(0);
    for (const slot of pending) {
      if (slot.stt && !slot.stt.done) {
        slot.stt.done = true;
        clearSttTimers(slot.stt);
        if (cancelSession) {
          slot.stt.session.cancel();
        }
      }
    }
    endingCarryFrames = [];
  }
}

function fallbackActiveStt(st: ActiveStt, my: number, reason: string): void {
  if (st.done || my !== gen) return;
  if (activeStt === st) activeStt = null;
  st.done = true;
  clearSttTimers(st);
  if (reason === 'provider-local' || reason === 'no-key' || reason === 'quota-asr') {
    sttDisabledForCall = true;
  }
  if (!activeStt && state.partial !== undefined) {
    patch({ partial: undefined });
  }
  if (st.ending) {
    // 超时或结束阶段异常：走整段 HTTP 兜底（/api/stt），兜底也失败才用 partial
    let slot = st.delivery;
    if (!slot) {
      slot = { ready: false, text: '', bargeIn: st.bargeIn, stt: st };
      st.delivery = slot;
      deliveryQueue.push(slot);
    }
    recQueue.push({
      chunks: st.fallbackChunks,
      rate: st.rate,
      bargeIn: st.bargeIn,
      fallbackText: st.text.trim(),
      delivery: slot,
    });
    recPending++;
    syncDerived();
    void drainRecognition(my);
  } else {
    // 仍在说话中：交给本地 VAD 5 秒静音判停后走 api.stt
    syncDerived();
  }
}

function finalizeActiveStt(st: ActiveStt, my: number, resetVad: boolean): void {
  if (st.done || st.ending || my !== gen) return;
  st.ending = true;
  if (activeStt === st) activeStt = null;
  const slot: PendingDelivery = { ready: false, text: '', bargeIn: st.bargeIn, stt: st };
  st.delivery = slot;
  deliveryQueue.push(slot);

  const rest = st.chunker.flush();
  if (rest && rest.length > 0) {
    st.session.sendPcm(rest);
  }
  if (resetVad) {
    vad?.reset();
    currentUtteranceBargeIn = false;
  }
  const audioSecs = sttStream.chunksDurationSeconds(st.fallbackChunks, st.rate);
  // 收到 end 后若迟迟未收到 flushed，设总上限兜底；真正等待 final 的定时器在 onFlushed 后启动
  st.endCapTimer = setTimeout(() => {
    st.endCapTimer = null;
    if (st.done || my !== gen) return;
    st.session.cancel();
    fallbackActiveStt(st, my, 'end-cap-timeout');
  }, sttStream.computeSttEndCapMs(audioSecs));
  st.session.end();
  syncDerived();
}

function startActiveStt(initialFrames: Float32Array[], rate: number, bargeIn: boolean, my: number): void {
  // 新一句开始时不 cancel 尚在等 final 的旧会话，仅清理异常残留的未结束会话
  if (activeStt && !activeStt.ending) {
    clearActiveStt(true, false);
  } else {
    activeStt = null;
  }
  const carry = endingCarryFrames.length > 0 ? endingCarryFrames.splice(0) : [];
  const seedFrames = carry.length > 0 ? [...carry, ...initialFrames] : [...initialFrames];

  const chunker = new Pcm16kChunker(rate);
  let stRef: ActiveStt | null = null;
  const sttContext = deps?.sttContext?.();
  const session = sttStream.startSession(
    {
      onPartial: (text, definiteText) => {
        if (!stRef || stRef.done || my !== gen) return;
        if (text !== stRef.text) {
          stRef.text = text;
          // 宽限期内收到新的未定稿文本，取消定稿等待，继续累计
          if (text.length > definiteText.length) {
            stRef.lastDefinite = false;
          }
          if (activeStt === stRef) {
            patch({ partial: text || undefined });
          }
          if (stRef.bargeIn && !stRef.bargeInFired && !isNoiseText(text)) {
            stRef.bargeInFired = true;
            stopAllPlayback(true);
            syncDerived();
          }
        }
      },
      onDefinite: (text) => {
        if (!stRef || stRef.done || my !== gen) return;
        stRef.text = text;
        stRef.lastDefinite = true;
        if (activeStt === stRef) {
          patch({ partial: text || undefined });
        }
        if (stRef.bargeIn && !stRef.bargeInFired && !isNoiseText(text)) {
          stRef.bargeInFired = true;
          stopAllPlayback(true);
          syncDerived();
        }
        if (!stRef.ending && activeStt === stRef && vad && vad.active && vad.quietDurationMs >= endSilenceMs) {
          finalizeActiveStt(stRef, my, true);
        }
      },
      onFlushed: () => {
        if (!stRef || stRef.done || my !== gen) return;
        stRef.flushed = true;
        if (stRef.endCapTimer) {
          clearTimeout(stRef.endCapTimer);
          stRef.endCapTimer = null;
        }
        if (!stRef.finalTimer) {
          const audioSecs = sttStream.chunksDurationSeconds(stRef.fallbackChunks, stRef.rate);
          stRef.finalTimer = setTimeout(() => {
            if (!stRef) return;
            stRef.finalTimer = null;
            if (stRef.done || my !== gen) return;
            stRef.session.cancel();
            fallbackActiveStt(stRef, my, 'final-timeout');
          }, sttStream.computeSttFinalWaitMs(audioSecs));
        }
      },
      onFinal: (text) => {
        if (!stRef || stRef.done || my !== gen) return;
        if (activeStt === stRef) activeStt = null;
        stRef.done = true;
        clearSttTimers(stRef);
        const finalText = (text || stRef.text).trim();
        if (!activeStt && state.partial !== undefined) patch({ partial: undefined });
        if (stRef.delivery) {
          stRef.delivery.text = finalText;
          stRef.delivery.ready = true;
          flushDeliveries(my);
        } else {
          deliverRecognizedText(finalText, stRef.bargeIn);
          syncDerived();
        }
      },
      onFallback: (reason) => {
        if (!stRef) return;
        fallbackActiveStt(stRef, my, reason);
      },
      onError: (reason) => {
        if (!stRef) return;
        fallbackActiveStt(stRef, my, reason);
      },
    },
    {
      rate: TARGET_RATE,
      ...(sttContext && sttContext.length > 0 ? { context: sttContext } : {}),
    },
  );
  if (!session) return;

  const st: ActiveStt = {
    session,
    chunker,
    bargeIn,
    bargeInFired: false,
    rate,
    text: '',
    lastDefinite: false,
    ending: false,
    flushed: false,
    done: false,
    finalTimer: null,
    endCapTimer: null,
    fallbackChunks: seedFrames,
    delivery: null,
  };
  stRef = st;
  activeStt = st;

  for (const frame of seedFrames) {
    for (const chunk of chunker.push(frame)) {
      session.sendPcm(chunk);
    }
  }
}

function onFrame(f: Float32Array): void {
  if (state.phase !== 'active' || !vad) return;
  const wasActive = vad.active;
  const prevQuietMs = vad.quietDurationMs;
  // 只要播放器在发声（通话朗读、流式朗读或手动朗读），都启用严格判定抗扬声器回声
  const strict = player.isBusy() || streamPlayer.isBusy();
  const utt = vad.push(f, { strict });

  if (!wasActive && vad.active) {
    // 刚越过开始阈值：记录 bargeIn，延后到识别出有效文字时再停播
    currentUtteranceBargeIn = strict;
    if (!sttDisabledForCall && sttStream.isSupported()) {
      startActiveStt(vad.getBuffer(), mic?.rate ?? TARGET_RATE, currentUtteranceBargeIn, gen);
    }
    syncDerived();
    return;
  }

  if (wasActive && vad.active) {
    if (activeStt && !activeStt.ending && !activeStt.done) {
      activeStt.fallbackChunks.push(f);
      for (const chunk of activeStt.chunker.push(f)) {
        activeStt.session.sendPcm(chunk);
      }
      // 宽限期内用户重新开口：继续同一会话并累计文本
      if (prevQuietMs > 0 && vad.quietDurationMs === 0) {
        activeStt.lastDefinite = false;
      }
      // 断句规则：最近分句已 definite 且本地连续静音 ≥ endSilenceMs
      if (activeStt.lastDefinite && vad.quietDurationMs >= endSilenceMs) {
        finalizeActiveStt(activeStt, gen, true);
      }
    } else if (deliveryQueue.some((d) => d.stt && !d.stt.done)) {
      // ending 期间新帧不丢：继续缓存，作为下一段的起始音频
      endingCarryFrames.push(f);
    }
    return;
  }

  if (wasActive && !vad.active && !utt) {
    // 太短，当作噪声丢弃
    if (activeStt && !activeStt.ending) {
      clearActiveStt(true, false);
      if (state.partial !== undefined) patch({ partial: undefined });
    }
    currentUtteranceBargeIn = false;
    syncDerived();
    return;
  }

  if (utt) {
    const bargeIn = currentUtteranceBargeIn;
    currentUtteranceBargeIn = false;
    if (activeStt && !activeStt.ending && !activeStt.done) {
      // 达到 VAD 5 秒静音或 maxMs 上限：结束当前流式会话
      activeStt.fallbackChunks.push(f);
      for (const chunk of activeStt.chunker.push(f)) {
        activeStt.session.sendPcm(chunk);
      }
      finalizeActiveStt(activeStt, gen, false);
    } else {
      const carry = endingCarryFrames.length > 0 ? endingCarryFrames.splice(0) : [];
      const chunks = carry.length > 0 ? [...carry, ...utt] : utt;
      const slot: PendingDelivery = { ready: false, text: '', bargeIn };
      deliveryQueue.push(slot);
      recQueue.push({ chunks, rate: mic?.rate ?? TARGET_RATE, bargeIn, delivery: slot });
      recPending++;
      syncDerived();
      void drainRecognition(gen);
    }
  }
}

async function drainRecognition(my: number): Promise<void> {
  if (recDraining) return;
  recDraining = true;
  try {
    while (my === gen && recQueue.length > 0) {
      const item = recQueue.shift()!;
      let resolvedText = '';
      try {
        const outRate = effectiveRate(item.rate, TARGET_RATE);
        const { text } = await api.stt(downsampleToInt16(item.chunks, item.rate, TARGET_RATE), outRate);
        if (my !== gen) return;
        resolvedText = text.trim() || (item.fallbackText ?? '');
      } catch (e) {
        if (my !== gen) return;
        if (item.fallbackText) {
          resolvedText = item.fallbackText;
        } else {
          patch({ error: `识别失败：${errMsg(e)}` });
        }
      } finally {
        if (my === gen) {
          recPending = Math.max(0, recPending - 1);
          item.delivery.text = resolvedText;
          item.delivery.ready = true;
          flushDeliveries(my);
        }
      }
    }
  } finally {
    if (my === gen) recDraining = false;
  }
}

async function reopenMic(my: number): Promise<void> {
  if (reopening || my !== gen || state.phase !== 'active') return;
  reopening = true;
  try {
    mic?.close();
    mic = null;
    const m = await openMic(onFrame, () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void reopenMic(my);
      }
    });
    if (my !== gen) {
      m.close();
      return;
    }
    mic = m;
    if (!vad || vad.rate !== m.rate) vad = new Vad({ rate: m.rate });
    else vad.reset();
  } catch (e) {
    if (my === gen) patch({ error: `麦克风恢复失败：${errMsg(e)}` });
  } finally {
    reopening = false;
  }
}

function onVisibilityChange(): void {
  if (state.phase !== 'active') return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (mic) {
    mic.resume();
    if (!mic.alive()) void reopenMic(gen);
  } else {
    void reopenMic(gen);
  }
}

function resetTracking(): void {
  trackedSessionId = null;
  sessionBaselined = false;
  wasRunning = false;
  lastSnapshot = null;
  speechGen++;
  playbackQueue = [];
  activeDelivery = null;
  spokenBlocks.clear();
  spokenInTurn.clear();
  baselinedDoneTurns.clear();
  fallbackChecked.clear();
  fallenBackBlocks.clear();
  suppressedStreamTurns.clear();
  fallenBackStreamTurns.clear();
  streamingBlock = null;
}

function baselineSession(snap: SessionSnapshot): void {
  const sid = snap.sessionId!;
  const lastIdx = snap.turns.length - 1;
  for (let i = 0; i < snap.turns.length; i++) {
    const turn = snap.turns[i]!;
    const turnKey = `${sid}:${turn.id}`;
    const isLast = i === lastIdx;
    for (const s of turn.steps) {
      if (s.kind === 'text' && s.text.trim()) {
        spokenBlocks.add(textBlockKey(turnKey, s.text));
      }
    }
    const answerStreaming = isLast && isTurnActive(turn) && snap.answerStreaming;
    if (!answerStreaming && turn.answer.trim()) {
      spokenBlocks.add(textBlockKey(turnKey, turn.answer));
    }
    if (!isTurnActive(turn)) {
      baselinedDoneTurns.add(turnKey);
      fallbackChecked.add(turnKey);
    }
  }
  for (const p of snap.prompts) {
    spokenBlocks.add(`${sid}:prompt:${p.id}`);
  }
}

/** 同步当前会话状态：边做边说、切会话重置基线、兜底播报、权限确认提醒、更新 agent 状态 */
export function syncSession(snap: SessionSnapshot): void {
  if (state.phase !== 'active') return;

  // 切换会话：清空朗读队列，待新会话加载完重新建立基线
  if (snap.sessionId !== trackedSessionId) {
    trackedSessionId = snap.sessionId;
    sessionBaselined = false;
    wasRunning = false;
    lastSnapshot = null;
    clearCallPlaybackQueue(false);
    if (player.getState().owner === 'call' || player.isBusy()) player.stop();
    sessionRunning = snap.running;
    syncDerived();
    if (!snap.sessionId || snap.loading) return;
  }

  if (!snap.sessionId || snap.loading) return;

  if (!sessionBaselined) {
    sessionBaselined = true;
    lastSnapshot = snap;
    baselineSession(snap);
    wasRunning = snap.running;
    sessionRunning = snap.running;
    syncDerived();
    return;
  }

  lastSnapshot = snap;
  const sid = snap.sessionId;
  sessionRunning = snap.running;

  // 1. 权限 / 提问确认提醒：同一批新出现的 prompt 只念一次
  const newPrompts = snap.prompts.filter((p) => !spokenBlocks.has(`${sid}:prompt:${p.id}`));
  if (newPrompts.length > 0) {
    for (const p of newPrompts) spokenBlocks.add(`${sid}:prompt:${p.id}`);
    enqueuePlayerDelivery(`${sid}:prompt:${newPrompts[0]!.id}`, '需要你在屏幕上确认一下');
  }

  // 2. 边做边说：流式回答优先走豆包双向流式通道（边生成边朗读），不可用或回退时走原按句 enqueue
  //    所有交付进入统一串行队列，保证任何时刻只有一个引擎出声
  const lastIdx = snap.turns.length - 1;
  for (let i = 0; i < snap.turns.length; i++) {
    const turn = snap.turns[i]!;
    const turnKey = `${sid}:${turn.id}`;
    if (baselinedDoneTurns.has(turnKey)) continue;
    const isLast = i === lastIdx;

    if (turn.status === 'interrupted') {
      for (const s of turn.steps) {
        if (s.kind === 'text' && s.text.trim()) spokenBlocks.add(textBlockKey(turnKey, s.text));
      }
      if (turn.answer.trim()) spokenBlocks.add(textBlockKey(turnKey, turn.answer));
      if (streamingBlock && streamingBlock.turnKey === turnKey) {
        if (activeDelivery === streamingBlock) {
          streamPlayer.cancel();
          activeDelivery = null;
        }
        streamingBlock = null;
        pumpDeliveryQueue();
      }
      continue;
    }

    const supPrefix = suppressedStreamTurns.get(turnKey);
    if (supPrefix !== undefined && (!turn.answer.trim() || !turn.answer.startsWith(supPrefix))) {
      suppressedStreamTurns.delete(turnKey);
    }
    const fbPrefix = fallenBackStreamTurns.get(turnKey);
    if (fbPrefix !== undefined && (!turn.answer.trim() || !turn.answer.startsWith(fbPrefix))) {
      fallenBackStreamTurns.delete(turnKey);
    }

    for (const s of turn.steps) {
      if (s.kind === 'text' && s.text.trim()) {
        const hashKey = textBlockKey(turnKey, s.text);
        if (
          streamingBlock &&
          streamingBlock.turnKey === turnKey &&
          !streamingBlock.ended &&
          streamingBlock.text.length > 0 &&
          s.text.startsWith(streamingBlock.text)
        ) {
          streamingBlock.text = s.text;
          streamingBlock.ended = true;
          if (streamingBlock.started) {
            if (s.text.length > streamingBlock.sentLen) {
              streamPlayer.appendText(streamingBlock.key, s.text.slice(streamingBlock.sentLen));
            }
            streamingBlock.sentLen = s.text.length;
            streamPlayer.endTurn(streamingBlock.key);
          }
          spokenBlocks.add(streamingBlock.key);
          spokenBlocks.add(hashKey);
          spokenInTurn.add(turnKey);
          streamingBlock = null;
        } else if (!spokenBlocks.has(hashKey)) {
          spokenBlocks.add(hashKey);
          spokenInTurn.add(turnKey);
          if (isLast) {
            enqueuePlayerDelivery(hashKey, s.text, turnKey);
          }
        }
      }
    }

    const streaming = isLast && isTurnActive(turn) && snap.answerStreaming;
    const suppressed = suppressedStreamTurns.has(turnKey);
    const fallenBack = fallenBackStreamTurns.has(turnKey);
    const canStream = !streamDisabledForCall && streamPlayer.isSupported() && !suppressed && !fallenBack;

    if (streaming) {
      if (!suppressed && turn.answer.length > 0 && canStream) {
        if (!streamingBlock || streamingBlock.turnKey !== turnKey) {
          enqueueStreamDelivery(turnKey, turn.answer);
        } else if (!streamingBlock.ended && turn.answer.length > streamingBlock.text.length) {
          streamingBlock.text = turn.answer;
          if (streamingBlock.started && turn.answer.length > streamingBlock.sentLen) {
            const delta = turn.answer.slice(streamingBlock.sentLen);
            streamingBlock.sentLen = turn.answer.length;
            streamPlayer.appendText(streamingBlock.key, delta);
          }
        }
      }
    } else if (streamingBlock && streamingBlock.turnKey === turnKey) {
      if (!streamingBlock.ended) {
        if (turn.answer.length > streamingBlock.text.length) {
          streamingBlock.text = turn.answer;
        }
        streamingBlock.ended = true;
        if (streamingBlock.started) {
          if (streamingBlock.text.length > streamingBlock.sentLen) {
            streamPlayer.appendText(streamingBlock.key, streamingBlock.text.slice(streamingBlock.sentLen));
            streamingBlock.sentLen = streamingBlock.text.length;
          }
          streamPlayer.endTurn(streamingBlock.key);
        }
      }
      spokenBlocks.add(streamingBlock.key);
      if (streamingBlock.text.trim()) {
        spokenBlocks.add(textBlockKey(turnKey, streamingBlock.text));
      }
      spokenInTurn.add(turnKey);
      streamingBlock = null;
    } else if (turn.answer.trim()) {
      const hashKey = textBlockKey(turnKey, turn.answer);
      if (isLast && !suppressed && !spokenBlocks.has(hashKey)) {
        fallenBackStreamTurns.delete(turnKey);
        spokenBlocks.add(hashKey);
        spokenInTurn.add(turnKey);
        enqueuePlayerDelivery(hashKey, turn.answer, turnKey);
      } else {
        spokenBlocks.add(hashKey);
      }
    }
  }

  // 若轮次已停止而仍有未闭合的流式块（例如回答最终为空），收尾结束
  if (!snap.running && streamingBlock && !streamingBlock.ended) {
    streamingBlock.ended = true;
    if (streamingBlock.started) {
      streamPlayer.endTurn(streamingBlock.key);
    }
    if (streamingBlock.text.trim()) {
      spokenBlocks.add(textBlockKey(streamingBlock.turnKey, streamingBlock.text));
    }
    streamingBlock = null;
  }

  // 3. 整轮结束兜底：如果这一轮一个字都没念过（且不是被用户中断），念兜底提示
  if (!snap.running) {
    const last = snap.turns[lastIdx];
    if (last && !isTurnActive(last)) {
      const turnKey = `${sid}:${last.id}`;
      if (!fallbackChecked.has(turnKey)) {
        fallbackChecked.add(turnKey);
        if (!spokenInTurn.has(turnKey) && last.status !== 'interrupted') {
          const fb = last.status === 'error' ? '执行出错了，请看屏幕。' : '执行完了。';
          enqueuePlayerDelivery(`${turnKey}:fallback`, fb, turnKey);
        }
      }
    }
  }

  wasRunning = snap.running;
  syncDerived();
}

/** 外部通过文字发送消息时调用：立刻停止朗读并清空队列 */
export function onUserTextSent(): void {
  stopAllPlayback(true);
  syncDerived();
}

/** 开始通话：必须在点击事件里同步调用（解锁朗读用的 audio 元素、申请麦克风） */
export async function start(d: CallDeps): Promise<void> {
  if (inCall()) return;
  const sup = micSupport();
  if (!sup.ok) {
    set({ ...IDLE_STATE, error: sup.reason });
    return;
  }
  player.unlock();
  streamPlayer.unlock();
  deps = d;
  resetTracking();
  warnedStreamReasons.clear();
  streamDisabledForCall = false;
  sttDisabledForCall = false;
  endSilenceMs = DEFAULT_SPEECH_END_SILENCE_MS;
  clearActiveStt(true);
  callSectionId = `call-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  recQueue = [];
  recDraining = false;
  recPending = 0;
  currentUtteranceBargeIn = false;
  reopening = false;
  const my = ++gen;
  releaseWake = acquireWakeLock();
  set({ phase: 'connecting', agent: 'idle', user: 'silent' });
  try {
    const m = await openMic(onFrame, () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void reopenMic(my);
      }
    });
    if (my !== gen) { m.close(); return; }
    mic = m;
    vad = new Vad({ rate: m.rate });
    const pct = (kind: 'tts' | 'stt') => (p: number | null) => {
      if (my === gen) patch({ pct: p, note: kind === 'tts' ? '下载朗读模型' : '下载识别模型' });
    };
    await ensureSpeech('stt', pct('stt'));
    await ensureSpeech('tts', pct('tts'));
    if (my !== gen) return;
    try {
      const settings = await api.speechSettings?.();
      if (my !== gen) return;
      if (settings && typeof settings.endSilenceMs === 'number' && Number.isFinite(settings.endSilenceMs)) {
        endSilenceMs = Math.max(500, Math.min(5000, settings.endSilenceMs));
      }
    } catch {
      /* 读取失败保留默认值 */
    }

    player.setBeforePlay?.(() => {
      if (streamPlayer.isBusy()) streamPlayer.cancel();
    });
    offPlayer = player.subscribe(() => {
      if (my !== gen) return;
      const ps = player.getState();
      if (ps.owner === 'manual' && ps.phase !== 'idle') {
        if (streamPlayer.isBusy() || activeDelivery || playbackQueue.length > 0) {
          clearCallPlaybackQueue(false);
        }
      } else if (activeDelivery?.kind === 'player' && !player.isBusy()) {
        activeDelivery = null;
        pumpDeliveryQueue();
      }
      if (ps.owner === 'call' && ps.error && ps.error !== state.error) {
        patch({ error: ps.error, agent: deriveAgent() });
      } else {
        syncDerived();
      }
    });
    offStreamPlayer = streamPlayer.subscribe(() => {
      if (my !== gen) return;
      const ss = streamPlayer.getState?.();
      if (activeDelivery?.kind === 'stream' && activeDelivery.started) {
        if (ss?.playing && ss.turnId === activeDelivery.key) {
          activeDelivery.hadAudio = true;
        }
        if (!streamPlayer.isBusy()) {
          const finished = activeDelivery;
          activeDelivery = null;
          if (finished.hadAudio && !finished.ended && finished.text.trim()) {
            suppressedStreamTurns.set(finished.turnKey, finished.text);
            spokenBlocks.add(textBlockKey(finished.turnKey, finished.text));
            if (streamingBlock === finished) streamingBlock = null;
          }
          pumpDeliveryQueue();
        }
      }
      syncDerived();
    });
    if (!visBound && typeof document !== 'undefined') {
      visBound = true;
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    sessionRunning = d.running();
    set({
      phase: 'active',
      agent: deriveAgent(),
      user: 'silent',
    });
  } catch (e) {
    if (my !== gen) return;
    hangup();
    set({ ...IDLE_STATE, error: `无法开始通话：${errMsg(e)}` });
  }
}

export function hangup(): void {
  gen++;
  if (visBound && typeof document !== 'undefined') {
    visBound = false;
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }
  player.setBeforePlay?.(null);
  offPlayer?.();
  offPlayer = null;
  offStreamPlayer?.();
  offStreamPlayer = null;
  releaseWake?.();
  releaseWake = null;
  mic?.close();
  mic = null;
  vad = null;
  deps = null;
  recQueue = [];
  recDraining = false;
  recPending = 0;
  currentUtteranceBargeIn = false;
  reopening = false;
  sessionRunning = false;
  callSectionId = null;
  streamDisabledForCall = false;
  sttDisabledForCall = false;
  endSilenceMs = DEFAULT_SPEECH_END_SILENCE_MS;
  clearActiveStt(true);
  warnedStreamReasons.clear();
  resetTracking();
  if (ackCtx) {
    void ackCtx.close().catch(() => {});
    ackCtx = null;
  }
  streamPlayer.dispose();
  if (player.getState().owner === 'call') player.stop();
  set(IDLE_STATE);
}

/** 手动点「打断」按钮：停播并清空朗读队列 */
export function skipSpeaking(): void {
  if (state.phase !== 'active') return;
  stopAllPlayback(true);
  syncDerived();
}
