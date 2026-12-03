// 语音设置页独立试听播放器：不与主朗读队列互相耦合，同时只播放一条试听音频。
import type { SpeechTestOptions, SpeechTestResult } from '@cosyee/shared';
import { api } from '../api';

export type PreviewPhase = 'idle' | 'loading' | 'playing';

export interface PreviewState {
  key: string | null;
  phase: PreviewPhase;
}

export type PreviewVoiceOptions = SpeechTestOptions & { key: string };

/** 生成一段极短的静音 WAV（8kHz 单声道 16 位）的 data URI，用来在用户手势里解锁 audio 元素 */
function silentWav(): string {
  const samples = 80;
  const buf = new Uint8Array(44 + samples * 2);
  const dv = new DataView(buf.buffer);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i);
  };
  tag(0, 'RIFF'); dv.setUint32(4, 36 + samples * 2, true); tag(8, 'WAVE');
  tag(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, 8000, true); dv.setUint32(28, 16000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  tag(36, 'data'); dv.setUint32(40, samples * 2, true);
  let bin = '';
  for (const b of buf) bin += String.fromCharCode(b);
  return 'data:audio/wav;base64,' + btoa(bin);
}

const SILENT = silentWav();

let state: PreviewState = { key: null, phase: 'idle' };
const listeners = new Set<(state: PreviewState) => void>();
let audio: HTMLAudioElement | null = null;
let gen = 0;

function setState(next: PreviewState): void {
  state = next;
  for (const fn of listeners) fn(state);
}

function ensureAudio(): HTMLAudioElement {
  if (!audio) audio = new Audio();
  return audio;
}

export function subscribePreview(
  fn: (state: { key: string | null; phase: 'idle' | 'loading' | 'playing' }) => void,
): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function stopPreview(): void {
  gen++;
  if (audio) {
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
  }
  if (state.phase !== 'idle' || state.key !== null) {
    setState({ key: null, phase: 'idle' });
  }
}

export async function previewVoice(opts: SpeechTestOptions & { key: string }): Promise<SpeechTestResult> {
  stopPreview();
  const my = ++gen;
  const { key, ...testOpts } = opts;

  // 必须在用户点击手势里同步创建并播一段静音，解锁移动端/WebView 的音频元素
  const el = ensureAudio();
  el.onended = null;
  el.onerror = null;
  el.src = SILENT;
  void Promise.resolve(el.play()).catch(() => {});

  setState({ key, phase: 'loading' });

  let res: SpeechTestResult;
  try {
    res = await api.speechTest(testOpts);
  } catch (e) {
    if (my === gen) setState({ key: null, phase: 'idle' });
    return {
      ok: false,
      provider: 'doubao',
      ...(testOpts.engine ? { engine: testOpts.engine } : {}),
      code: 'other',
      error: e instanceof Error ? e.message : String(e),
    };
  }

  if (my !== gen) return res;
  if (!res.ok || !res.audio) {
    setState({ key: null, phase: 'idle' });
    return res;
  }

  const finish = () => {
    if (my !== gen) return;
    el.onended = null;
    el.onerror = null;
    setState({ key: null, phase: 'idle' });
  };
  el.onended = finish;
  el.onerror = finish;
  el.src = res.audio;
  setState({ key, phase: 'playing' });
  void Promise.resolve(el.play()).catch(finish);

  return res;
}
