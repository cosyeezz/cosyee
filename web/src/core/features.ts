import { useCallback, useEffect, useRef, useState } from 'react';

export const FEATURE_IDS = ['engineV2', 'usageV2', 'observability'] as const;
export type FeatureId = typeof FEATURE_IDS[number];

/** 新引擎运行位置：本机，或 WSL2 虚拟机 */
export type EnginePlacement = 'direct' | 'wsl2';

export interface FeatureState {
  /** 已保存的设置，重启服务后采用 */
  saved: boolean;
  /** 当前进程实际是否启用 */
  active: boolean;
  /** 由环境变量固定，界面不能改 */
  locked: boolean;
  /** 只有新引擎有；旧服务端没有这一项。active 为 null 表示当前没有启用新引擎 */
  placement?: { saved: EnginePlacement; active: EnginePlacement | null; problem?: string };
}
export type FeatureMap = Record<FeatureId, FeatureState>;

const isPlacement = (value: unknown): value is EnginePlacement => value === 'direct' || value === 'wsl2';

/** 格式不对按服务端不支持处理，不拿半份数据显示开关。 */
function parse(data: unknown): FeatureMap | null {
  const source = (data as { features?: Record<string, Partial<FeatureState> | undefined> } | null)?.features;
  if (!source || typeof source !== 'object') return null;
  const result = {} as FeatureMap;
  for (const id of FEATURE_IDS) {
    const item = source[id];
    if (typeof item?.saved !== 'boolean' || typeof item.active !== 'boolean' || typeof item.locked !== 'boolean') return null;
    result[id] = { saved: item.saved, active: item.active, locked: item.locked };
  }
  const placement = source.engineV2?.placement;
  if (placement && isPlacement(placement.saved) && (placement.active === null || isPlacement(placement.active))) {
    result.engineV2.placement = { saved: placement.saved, active: placement.active,
      ...(typeof placement.problem === 'string' && placement.problem && { problem: placement.problem }) };
  }
  return result;
}

async function failure(response: Response) {
  const error = (await response.json().catch(() => null))?.error;
  const message = typeof error === 'string' ? error : error?.message;
  return new Error(typeof message === 'string' && message ? message : `请求失败（HTTP ${response.status}）`);
}

/** 旧服务端没有这个接口，返回 null 表示整节隐藏。 */
export async function loadFeatures(signal?: AbortSignal): Promise<FeatureMap | null> {
  const response = await fetch('/api/features', { signal, cache: 'no-store' });
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response);
  return parse(await response.json().catch(() => null));
}

/** 不传 placement 时服务端保留已保存的位置。 */
export async function saveFeature(id: FeatureId, enabled: boolean, placement?: EnginePlacement): Promise<FeatureMap> {
  const response = await fetch('/api/features', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, enabled, placement }),
  });
  if (!response.ok) throw await failure(response);
  const features = parse(await response.json().catch(() => null));
  if (!features) throw new Error('服务返回的内容无法识别，请刷新后核对');
  return features;
}

export interface FeatureError {
  /** 没有 id 表示读取失败 */
  id?: FeatureId;
  message: string;
}

export interface FeatureControl {
  features: FeatureMap | null;
  error?: FeatureError;
  /** 正在保存的开关 */
  busy?: FeatureId;
  save: (id: FeatureId, enabled: boolean, placement?: EnginePlacement) => void;
  reload: () => void;
}

const text = (error: unknown) => error instanceof Error && error.message ? error.message : '请求失败';

/** 当前进程是否在虚拟机里运行账号；没读到时按本机处理 */
export function useVmMode(): boolean {
  return useFeatures(true).features?.engineV2.placement?.active === 'wsl2';
}

export function useFeatures(ready: boolean): FeatureControl {
  const [features, setFeatures] = useState<FeatureMap | null>(null);
  const [error, setError] = useState<FeatureError>();
  const [busy, setBusy] = useState<FeatureId>();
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
      (next) => { if (!controller.signal.aborted) { setFeatures(next); setError(undefined); } },
      (reason) => { if (!controller.signal.aborted) setError({ message: text(reason) }); },
    );
    return () => controller.abort();
  }, [ready, attempt]);

  const save = useCallback((id: FeatureId, enabled: boolean, placement?: EnginePlacement) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(id);
    setError(undefined);
    saveFeature(id, enabled, placement).then(
      (next) => { if (alive.current) setFeatures(next); },
      (reason) => { if (alive.current) setError({ id, message: text(reason) }); },
    ).finally(() => {
      saving.current = false;
      if (alive.current) setBusy(undefined);
    });
  }, []);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  return { features, error, busy, save, reload };
}
