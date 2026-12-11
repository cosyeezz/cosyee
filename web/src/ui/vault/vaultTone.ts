// 保险箱状态的文字与语气：账户菜单行、对话框标题共用（不放进对话框分块，菜单不用等它加载）
import type { VaultFileStatus, VaultStatus } from '@cosyee/shared';
import type { StatusDotTone } from '../kit';

export function relTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '尚未同步';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 状态的一句话 + 语气；菜单行和对话框标题共用 */
export function vaultTone(s: VaultStatus): { tone: StatusDotTone; label: string; short: string } {
  switch (s.state) {
    case 'gh_missing':
      return { tone: 'muted', label: '需要安装 GitHub CLI', short: '未安装 gh' };
    case 'gh_logged_out':
      return { tone: 'muted', label: 'GitHub CLI 未登录', short: 'gh 未登录' };
    case 'disabled':
      return { tone: 'muted', label: '未开启', short: '未开启' };
    case 'awaiting_key':
      return { tone: 'warn', label: '等待其他设备授权', short: '等待授权' };
    case 'error':
      return { tone: 'danger', label: '无法读取密钥', short: '出错' };
    case 'enabled':
      if (s.syncing) return { tone: 'accent', label: '正在同步…', short: '同步中' };
      if (s.alert) return { tone: 'danger', label: '同步已连续失败超过 24 小时', short: '同步失败' };
      if (s.lastError) return { tone: 'warn', label: '同步出错，稍后自动重试', short: '同步出错' };
      return { tone: 'ok', label: `已同步 · ${relTime(s.lastSyncAt)}`, short: '已同步' };
  }
}

const DAY_MS = 86_400_000;

export interface FileSummaryRow {
  key: string;
  label: string;
  tone: StatusDotTone;
  meta: string;
  title?: string;
}

/** 同步状态汇总：类型表单独一行，条目分片（items-NN）合成「N 个分片」一行，不逐个列出 */
export function summarizeVaultFiles(files: readonly VaultFileStatus[], now: number): FileSummaryRow[] {
  const toneOf = (f: VaultFileStatus): StatusDotTone =>
    f.lastError ? (f.failSince && now - new Date(f.failSince).getTime() >= DAY_MS ? 'danger' : 'warn') : f.dirty ? 'accent' : 'ok';
  const rank: Record<StatusDotTone, number> = { danger: 4, warn: 3, accent: 2, ok: 1, muted: 0 };
  const rows: FileSummaryRow[] = [];
  const types = files.find((f) => f.file === 'types');
  if (types) {
    rows.push({
      key: 'types',
      label: '类型表',
      tone: toneOf(types),
      meta: types.lastError ? types.lastError : types.dirty ? '待上传' : relTime(types.lastOkAt, now),
      title: types.lastError,
    });
  }
  const shards = files.filter((f) => f.file !== 'types');
  if (shards.length > 0) {
    const failed = shards.filter((f) => f.lastError);
    const dirty = shards.filter((f) => !f.lastError && f.dirty);
    const tone = shards.map(toneOf).reduce<StatusDotTone>((a, b) => (rank[b] > rank[a] ? b : a), 'ok');
    let meta: string;
    if (failed.length > 0) meta = `${failed.length} 个失败：${failed[0].lastError}`;
    else if (dirty.length > 0) meta = `${dirty.length} 个待上传`;
    else {
      // 取最早的一次成功时间：表示所有分片至少在这之后都同步过
      const oks = shards.map((f) => f.lastOkAt).filter((x): x is string => !!x).sort();
      meta = relTime(oks[0], now);
    }
    rows.push({ key: 'items', label: `条目 · ${shards.length} 个分片`, tone, meta, title: failed.map((f) => `${f.file}：${f.lastError}`).join('\n') || undefined });
  }
  return rows;
}
