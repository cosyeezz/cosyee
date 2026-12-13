// 保险箱备忘录面板调试页（?dev=vault-memo&scene=ready|empty|organize|settings|locked&tab=login|note|otp&theme=dark|light&narrow=1&select=0&tabs=ready|empty|error）
// 纯内存 mock，不依赖后端；locked 场景解锁密码为 1234。
import { useEffect, useMemo, useState } from 'react';
import '../ui/layout/AppShell.css';
import { VaultPanel, type VaultTab } from '../ui/vault/memo/VaultPanel';
import { makeVaultMemoMock } from './vaultMemoMock';
import { buildScenarioData, createMockClient } from './twofa';
import { makeTabsMock } from './tabsMock';

export default function VaultMemoDevPage() {
  const params = new URLSearchParams(location.search);
  const scene = params.get('scene') ?? 'ready';
  const theme = params.get('theme');
  const tab = (params.get('tab') ?? 'login') as VaultTab;
  const forceNarrow = params.get('narrow') === '1';
  const select = params.get('select') !== '0';

  useEffect(() => {
    if (theme) document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
  }, [theme]);

  const client = useMemo(
    () => makeVaultMemoMock(scene === 'empty' ? 'empty' : scene === 'locked' ? 'locked' : 'ready'),
    [scene],
  );
  const twofaClient = useMemo(
    () => createMockClient(buildScenarioData(scene === 'empty' ? 'empty' : 'default').data),
    [scene],
  );
  const tabsClient = useMemo(() => makeTabsMock(params.get('tabs') ?? 'ready'), []);
  const [focus, setFocus] = useState<string | null>(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    if (!select || scene === 'empty') return;
    if (tab === 'otp') {
      setFocus('e-gh');
      return;
    }
    void client
      .listItems({ type: tab })
      .then((items) => setFocus(items.find((it) => !it.types.includes('otp'))?.id ?? null));
  }, [client, scene, tab, select]);

  return (
    <div style={{ minHeight: '100vh', background: 'var(--ambient), var(--bg)', color: 'var(--text)', padding: 16 }}>
      {!open && (
        <button type="button" onClick={() => setOpen(true)}>
          打开保险箱
        </button>
      )}
      <VaultPanel
        open={open}
        onClose={() => setOpen(false)}
        client={client}
        twofaClient={twofaClient}
        initialTab={tab}
        focusItemId={focus}
        initialView={scene === 'organize' ? 'compose' : scene === 'settings' ? 'settings' : 'detail'}
        onOpenSync={() => undefined}
        forceNarrow={forceNarrow}
        disableOutsideClose
        tabsClient={tabsClient}
        devComposeText={scene === 'organize' ? '公司 VPN vpn.corp.example.com\n账号 zhangsan 密码 Abc12345\n工作日 9 点后才能连' : undefined}
      />
    </div>
  );
}
