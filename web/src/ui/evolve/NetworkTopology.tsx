import { useEffect, useState } from 'react';

/** Keep the demo document alive across tab switches, without loading it on panel open. */
export function NetworkTopology({ active }: { active: boolean }) {
  const [html, setHtml] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!active || html) return;
    let disposed = false;
    setFailed(false);
    import('./network-topology.html?raw').then(
      (page) => { if (!disposed) setHtml(page.default); },
      () => { if (!disposed) setFailed(true); },
    );
    return () => { disposed = true; };
  }, [active, html]);

  if (!html) return active ? <div role="status">{failed ? '网络拓扑加载失败，请切换页签重试' : '正在加载网络拓扑…'}</div> : null;
  return (
    <iframe
      title="网络拓扑演示"
      srcDoc={html}
      hidden={!active}
      style={{ flex: '1 1 0', width: '100%', minHeight: 0, border: 0, colorScheme: 'inherit' }}
    />
  );
}
