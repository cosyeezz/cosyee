// 音色开通状态探测缓存：按 keyHint 分桶存入 localStorage，换 Key 自动失效。
// 只缓存确定的开通结果（ok / denied / not-found）；临时错误（key / quota / other）与旧后端无音频响应不缓存。
import { useCallback, useEffect, useState } from 'react';
import type { SpeechTestResult } from '@cosyee/shared';

export type VoiceProbeEngine = 'edge' | 'tts3' | 'tts2';
export type VoiceProbeStatus = 'ok' | 'denied' | 'not-found';
export type VoiceProbeMap = Record<string, VoiceProbeStatus>;

export interface ProbeClassification {
  status?: VoiceProbeStatus;
  outdated?: boolean;
  stopBatch?: boolean;
  error?: string;
}

const STORAGE_KEY = 'cosyee.speech.voiceProbe.v1';
const EDGE_BUCKET = '__edge__';

type StorageShape = Record<string, VoiceProbeMap>;

const listeners = new Set<() => void>();

export const probeKey = (engine: VoiceProbeEngine, id: string): string => `${engine}:${id}`;

function readStore(): StorageShape {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as StorageShape;
  } catch {
    return {};
  }
}

function writeStore(store: StorageShape): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 隐私模式或配额满时忽略持久化失败
  }
}

function readBucket(keyHint: string): VoiceProbeMap {
  const store = readStore();
  const out: VoiceProbeMap = {};
  const edgeBucket = store[EDGE_BUCKET];
  if (edgeBucket && typeof edgeBucket === 'object' && !Array.isArray(edgeBucket)) {
    Object.assign(out, edgeBucket);
  }
  if (keyHint) {
    const bucket = store[keyHint];
    if (bucket && typeof bucket === 'object' && !Array.isArray(bucket)) {
      Object.assign(out, bucket);
    }
  }
  return out;
}

function notifyAll(): void {
  for (const fn of listeners) fn();
}

export function classifyProbeResult(res: SpeechTestResult): ProbeClassification {
  if (res.ok) {
    // 旧打包版后端带参数调用 /api/speech/test 时返回 ok:true 但无 audio，视为探测未完成
    if (!res.audio) {
      return { outdated: true, stopBatch: true, error: '后端未更新，暂无法探测音色' };
    }
    return { status: 'ok' };
  }
  switch (res.code) {
    case 'denied':
      return { status: 'denied', error: res.error || '该音色未开通' };
    case 'not-found':
      return { status: 'not-found', error: res.error || '音色不存在' };
    case 'key':
      return { stopBatch: true, error: res.error || 'API Key 无效或未配置' };
    case 'quota':
      return { stopBatch: true, error: res.error || '云端额度已用尽' };
    default:
      return { error: res.error || '试听失败' };
  }
}

export function useVoiceProbe(keyHint: string) {
  const [map, setMap] = useState<VoiceProbeMap>(() => readBucket(keyHint));

  useEffect(() => {
    setMap(readBucket(keyHint));
    const sync = () => setMap(readBucket(keyHint));
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, [keyHint]);

  const set = useCallback((engine: VoiceProbeEngine, id: string, status: VoiceProbeStatus) => {
    const bucketKey = engine === 'edge' ? EDGE_BUCKET : keyHint;
    if (!bucketKey) return;
    const k = probeKey(engine, id);
    const store = readStore();
    const bucket = { ...(store[bucketKey] ?? {}), [k]: status };
    store[bucketKey] = bucket;
    writeStore(store);
    notifyAll();
  }, [keyHint]);

  const recordResult = useCallback((engine: VoiceProbeEngine, id: string, res: SpeechTestResult): ProbeClassification => {
    const info = classifyProbeResult(res);
    if (info.status) set(engine, id, info.status);
    return info;
  }, [set]);

  return { map, set, recordResult };
}
