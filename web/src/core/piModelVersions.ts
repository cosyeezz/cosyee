import { useLayoutEffect, useState } from 'react';

// 保存模型不改变登录时间。只通知持有目录的视图，不广播模型或凭据。
const changed = 'cosyee:pi-models-changed';
export function notifyPiModelsSaved(id: string) {
  window.dispatchEvent(new CustomEvent(changed, { detail: id }));
}

export function usePiModelVersions() {
  const [versions, setVersions] = useState(() => new Map<string, number>());
  useLayoutEffect(() => {
    let sequence = 0;
    const update = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      const version = ++sequence;
      setVersions(prev => {
        const next = new Map(prev);
        next.delete(id);
        next.set(id, version);
        // 长期开着的窗口不永久保存已移除账号的版本，淘汰时旧键也会失效。
        if (next.size > 128) next.delete(next.keys().next().value!);
        return next;
      });
    };
    window.addEventListener(changed, update);
    return () => window.removeEventListener(changed, update);
  }, []);
  return versions;
}
