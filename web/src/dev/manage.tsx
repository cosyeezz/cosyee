// 统一配置页本地预览：?dev=manage&scene=<scene>&theme=<dark|light>&tab=<user|nodes|vm|models|accounts|usage>
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { installManageMocks } from './manage/githubMock';
import type { LoginFlowView } from '@cosyee/shared';
import { ManageDialog } from '../ui/manage/ManageDialog';
import { kindTitle, placeLabel } from '../ui/manage/logic';
import { MANAGE_TABS } from '../ui/manage/shell';
import type { ManageTab } from '../ui/manage/types';
import { createMockManageClient, type MockManageClient, type MockScene } from './manage/mock';

const SCENES: { id: MockScene; label: string }[] = [
  { id: 'default', label: '默认账号页' },
  { id: 'empty', label: '空白环境' },
  { id: 'resume', label: '后台进行中' },
  { id: 'stress', label: '26账号长错误压力' },
  { id: 'list-error', label: '登录列表读取失败' },
  { id: 'relocate-waiting', label: '换位置登录中' },
  { id: 'relocate-duplicate', label: '换位置重复确认' },
  { id: 'quota-75', label: '额度已用 75%（黄）' },
  { id: 'quota-90', label: '额度已用 90%（红）' },
  { id: 'quota-rejected', label: '额度上游拒绝（红）' },
  { id: 'need-vm', label: '需装虚拟机' },
  { id: 'installing', label: '安装虚拟机中' },
  { id: 'install-failed', label: '安装失败' },
  { id: 'restart', label: '需重启电脑' },
  { id: 'preparing', label: '正在准备环境' },
  { id: 'node-down', label: '节点不通' },
  { id: 'waiting', label: '等待浏览器授权' },
  { id: 'login-stopping', label: '正在停止登录' },
  { id: 'waiting-code', label: '设备码与授权码' },
  { id: 'waiting-prompt', label: '交互式选择' },
  { id: 'duplicate', label: '登录遇重复账号' },
  { id: 'done', label: '登录完成' },
  { id: 'done-warning', label: '完成带提醒' },
  { id: 'failed', label: '登录失败' },
];

function readParam(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}

function readScene(): MockScene {
  const raw = readParam('scene');
  if (raw && SCENES.some((s) => s.id === raw)) return raw as MockScene;
  return 'default';
}

function readTab(): ManageTab {
  const raw = readParam('tab');
  return MANAGE_TABS.find((tab) => tab.value === raw)?.value ?? 'accounts';
}

function FakeLoginSurface({ flow, client }: { flow: LoginFlowView; client: MockManageClient }) {
  return (
    <div style={{ padding: 14, display: 'grid', gap: 10 }}>
      <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
        预览模拟授权页 · {kindTitle(flow.kind)} · {placeLabel(flow.route.place)}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button
          type="button"
          className="cz-btn cz-btn-primary cz-btn-sm"
          onClick={() => client.simulateAuthorize(flow.flowId)}
        >
          模拟授权成功
        </button>
        <button
          type="button"
          className="cz-btn cz-btn-secondary cz-btn-sm"
          onClick={() => client.simulateAuthorize(flow.flowId, { duplicate: true })}
        >
          模拟重复账号
        </button>
        <button
          type="button"
          className="cz-btn cz-btn-secondary cz-btn-sm"
          onClick={() => client.simulateAuthorize(flow.flowId, { warning: '登录已完成，但部分旧设置未能自动迁移。' })}
        >
          模拟完成带提醒
        </button>
        <button
          type="button"
          className="cz-btn cz-btn-secondary cz-btn-sm"
          onClick={() => client.simulateAuthorize(flow.flowId, { fail: '授权页连接被关闭，请重试。' })}
        >
          模拟授权失败
        </button>
      </div>
    </div>
  );
}

function detectTheme(): 'dark' | 'light' {
  const param = readParam('theme');
  if (param === 'light' || param === 'dark') return param;
  const attr = document.documentElement.dataset.theme;
  if (attr === 'light' || attr === 'dark') return attr;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export default function ManageDevPage() {
  useLayoutEffect(installManageMocks, []);
  const [scene, setScene] = useState<MockScene>(() => readScene());
  const [seed, setSeed] = useState(0);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => detectTheme());
  const initialTab = useMemo(() => readTab(), []);
  const hideBar = readParam('chrome') === '0';

  useEffect(() => {
    const param = readParam('theme');
    if (param === 'light' || param === 'dark') {
      document.documentElement.dataset.theme = param;
      setTheme(param);
    }
    const root = document.documentElement;
    const syncFromDom = () => {
      const next = root.dataset.theme === 'light' ? 'light' : 'dark';
      setTheme(next);
    };
    const mo = new MutationObserver(syncFromDom);
    mo.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    const mq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)')
      : null;
    const onScheme = () => {
      if (!readParam('theme')) {
        const next = mq?.matches ? 'light' : 'dark';
        root.dataset.theme = next;
        setTheme(next);
      }
    };
    mq?.addEventListener?.('change', onScheme);
    return () => {
      mo.disconnect();
      mq?.removeEventListener?.('change', onScheme);
    };
  }, []);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    setTheme(next);
  };

  const client = useMemo(() => createMockManageClient(scene), [scene, seed]);

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)' }}>
      {!hideBar && (
        <div
          style={{
            position: 'fixed',
            top: 8,
            right: 8,
            zIndex: 2000,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 8px',
            borderRadius: 8,
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            fontSize: 12,
          }}
        >
          <label htmlFor="dev-manage-scene" style={{ color: 'var(--text-dim)' }}>场景</label>
          <select
            id="dev-manage-scene"
            value={scene}
            onChange={(e) => setScene(e.target.value as MockScene)}
            style={{ fontSize: 12, background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 4, padding: '2px 4px' }}
          >
            {SCENES.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
          <button
            type="button"
            className="cz-btn cz-btn-ghost cz-btn-sm"
            onClick={toggleTheme}
          >
            {theme === 'dark' ? '浅色' : '深色'}
          </button>
          <button
            type="button"
            className="cz-btn cz-btn-ghost cz-btn-sm"
            onClick={() => setSeed((n) => n + 1)}
          >
            重置
          </button>
        </div>
      )}

      <ManageDialog
        key={`${scene}-${seed}`}
        client={client}
        initialTab={initialTab}
        initialFlowId={client.initialFlowId}
        loginView={(flow) => <FakeLoginSurface flow={flow} client={client} />}
        onClose={() => {}}
      />
    </div>
  );
}
