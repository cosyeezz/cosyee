// 本机机器名（collab self 名，来自 /api/collab/info）：全局只问一次，失败（老版本服务端）时保持 null。
import { useEffect, useState } from 'react';
import { api } from './api';

let cached: string | null = null;
let inflight: Promise<string | null> | null = null;

function loadLocalMachine(): Promise<string | null> {
  if (cached !== null) return Promise.resolve(cached);
  if (!inflight) {
    inflight = api.collabInfo().then(
      (i) => {
        cached = i.machine || null;
        return cached;
      },
      () => {
        inflight = null;
        return null;
      },
    );
  }
  return inflight;
}

/** 机器名等于本机名时显示「本机」（本机委派本机的会话 / 任务） */
export function machineLabel(machine: string, local: string | null): string {
  return local && machine.trim().toLowerCase() === local.trim().toLowerCase() ? '本机' : machine;
}

/** enabled 为 false 时不发请求（只有会话间消息气泡需要） */
export function useLocalMachine(enabled: boolean): string | null {
  const [name, setName] = useState<string | null>(cached);
  useEffect(() => {
    if (!enabled || name !== null) return;
    let alive = true;
    void loadLocalMachine().then((n) => {
      if (alive && n) setName(n);
    });
    return () => {
      alive = false;
    };
  }, [enabled, name]);
  return name;
}
