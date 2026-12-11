// 保险箱对话框调试页（?dev=vault&theme=dark|light&s=ok|fail）：纯内存 mock，不依赖后端，用于亮色/暗色/窄屏截图验收。
// s=ok：类型表 + 6 个分片全部正常；s=fail：部分分片失败且已满 24 小时（红色）。
import { useEffect } from 'react';
import type { VaultFileStatus, VaultStatus } from '@cosyee/shared';
import { VaultDialog } from '../ui/vault/VaultDialog';

const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function shards(n: number, extra: (i: number) => Partial<VaultFileStatus> = () => ({})): VaultFileStatus[] {
  return Array.from({ length: n }, (_, i) => ({
    file: `items-${String(i * 2).padStart(2, '0')}`,
    dirty: false,
    lastOkAt: ago(90_000 + i * 1000),
    ...extra(i),
  }));
}

const STATUSES: Record<string, VaultStatus> = {
  ok: {
    state: 'enabled',
    gh: { login: 'octocat', hasAvatar: false },
    repo: 'octocat/cosyee-vault',
    syncing: false,
    lastSyncAt: ago(90_000),
    alert: false,
    files: [{ file: 'types', dirty: false, lastOkAt: ago(90_000) }, ...shards(6)],
  },
  fail: {
    state: 'enabled',
    gh: { login: 'octocat', hasAvatar: false },
    repo: 'octocat/cosyee-vault',
    syncing: false,
    lastSyncAt: ago(26 * 3_600_000),
    lastError: 'GitHub 返回 401：gh 登录已失效',
    failingSince: ago(26 * 3_600_000),
    alert: true,
    files: [
      { file: 'types', dirty: true, lastOkAt: ago(26 * 3_600_000), lastError: 'GitHub 返回 401：gh 登录已失效', failSince: ago(26 * 3_600_000) },
      ...shards(6, (i) =>
        i < 2 ? { dirty: true, lastError: 'GitHub 返回 401：gh 登录已失效', failSince: ago(26 * 3_600_000) } : {},
      ),
    ],
  },
};

export default function VaultDev() {
  const params = new URLSearchParams(location.search);
  const theme = params.get('theme') === 'light' ? 'light' : 'dark';
  const status = STATUSES[params.get('s') ?? 'ok'] ?? STATUSES.ok;
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);
  return <VaultDialog status={status} onClose={() => {}} />;
}
