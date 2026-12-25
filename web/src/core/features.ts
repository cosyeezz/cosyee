import { useCallback, useEffect, useRef, useState } from 'react';
import type { EnginePlacement, FeatureId, FeatureSettings, FeatureState, FeatureUpdate } from '@cosyee/shared';

export type { EnginePlacement, FeatureId, FeatureSettings, FeatureState, FeatureUpdate };

export const FEATURE_IDS = ['usageV2', 'observability'] as const satisfies readonly FeatureId[];

const isPlacement = (value: unknown): value is EnginePlacement => value === 'direct' || value === 'wsl2';

/** 格式不对按服务端不支持处理，不拿半份数据显示设置。 */
function parse(data: unknown): FeatureSettings | null {
  const source = data as { features?: Partial<Record<FeatureId, Partial<FeatureState>>>; placement?: Partial<FeatureSettings['placement']> } | null;
  const place = source?.placement;
  if (!isPlacement(place?.saved) || !isPlacement(place.active)) return null;
  const features = {} as FeatureSettings['features'];
  for (const id of FEATURE_IDS) {
    const item = source?.features?.[id];
    if (typeof item?.saved !== 'boolean' || typeof item.active !== 'boolean' || typeof item.locked !== 'boolean') return null;
    features[id] = { saved: item.saved, active: item.active, locked: item.locked };
  }
  const { saved, active, problem } = place;
  return { features, placement: { saved, active, ...(typeof problem === 'string' && problem && { problem }) } };
}

async function failure(response: Response) {
  const error = (await response.json().catch(() => null))?.error;
  const message = typeof error === 'string' ? error : error?.message;
  return new Error(typeof message === 'string' && message ? message : `请求失败（HTTP ${response.status}）`);
}

/** 旧服务端没有这个接口，返回 null 表示整节隐藏。 */
export async function loadFeatures(signal?: AbortSignal): Promise<FeatureSettings | null> {
  const response = await fetch('/api/features', { signal, cache: 'no-store' });
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response);
  return parse(await response.json().catch(() => null));
}

export async function saveFeature(update: FeatureUpdate): Promise<FeatureSettings> {
  const response = await fetch('/api/features', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(update),
  });
  if (!response.ok) throw await failure(response);
  const settings = parse(await response.json().catch(() => null));
  if (!settings) throw new Error('服务返回的内容无法识别，请刷新后核对');
  return settings;
}

/** 一次只改一项：某个开关，或运行位置 */
export type SettingKey = FeatureId | 'placement';

export interface FeatureError {
  /** 没有 id 表示读取失败 */
  id?: SettingKey;
  message: string;
}

export interface FeatureControl {
  settings: FeatureSettings | null;
  error?: FeatureError;
  /** 正在保存的那一项 */
  busy?: SettingKey;
  save: (update: FeatureUpdate) => void;
  reload: () => void;
}

const text = (error: unknown) => error instanceof Error && error.message ? error.message : '请求失败';

/** 当前进程是否在虚拟机里运行账号；没读到时按本机处理 */
export function useVmMode(): boolean {
  return useFeatures(true).settings?.placement.active === 'wsl2';
}

export function useFeatures(ready: boolean): FeatureControl {
  const [settings, setSettings] = useState<FeatureSettings | null>(null);
  const [error, setError] = useState<FeatureError>();
  const [busy, setBusy] = useState<SettingKey>();
  const [attempt, setAttempt] = useState(0);
  const saving = useRef(false);
  const alive = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    loadFeatures(controller.signal).then(
      (next) => { if (!controller.signal.aborted) { setSettings(next); setError(undefined); } },
      (reason) => { if (!controller.signal.aborted) setError({ message: text(reason) }); },
    );
    return () => controller.abort();
  }, [ready, attempt]);

  const save = useCallback((update: FeatureUpdate) => {
    if (saving.current) return;
    const id = 'placement' in update ? 'placement' : update.id;
    saving.current = true;
    setBusy(id);
    setError(undefined);
    saveFeature(update).then(
      (next) => { if (alive.current) setSettings(next); },
      (reason) => { if (alive.current) setError({ id, message: text(reason) }); },
    ).finally(() => {
      saving.current = false;
      if (alive.current) setBusy(undefined);
    });
  }, []);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  return { settings, error, busy, save, reload };
}
