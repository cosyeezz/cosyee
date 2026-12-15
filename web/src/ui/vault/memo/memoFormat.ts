// 保险箱条目展示用的纯函数：时间、来源、参数行、摘要
import type { VaultItemView, VaultPin, VaultTypeView } from '../../../core/vault/memoTypes';

export const PIN_MAX_COUNT = 12;
export const PIN_MAX_TEXT = 8192;

export function pinKey(id: string): string {
  return `pins.${id}`;
}

export function newPinId(): string {
  return crypto.randomUUID().slice(0, 8);
}

export function pinLabel(pin: Pick<VaultPin, 'label' | 'text' | 'otp'>): string {
  return pin.label.trim() || (pin.otp ? '动态验证码' : pin.text);
}

function parsePinOtp(raw: unknown): NonNullable<VaultPin['otp']> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { sync, period } = raw as { sync?: unknown; period?: unknown };
  if (typeof sync !== 'boolean' || typeof period !== 'number' || !Number.isInteger(period) || period <= 0) return null;
  return { sync, period };
}

export function itemPins(item: VaultItemView): VaultPin[] {
  const pins: VaultPin[] = [];
  for (const [key, value] of Object.entries(item.ui)) {
    if (!key.startsWith('pins.') || key.length === 5 || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const { label, text, at, otp } = value as { label?: unknown; text?: unknown; at?: unknown; otp?: unknown };
    if (typeof label !== 'string' || label.length > 80 || typeof at !== 'number' || !Number.isFinite(at)) continue;
    if (otp !== undefined) {
      const parsed = parsePinOtp(otp);
      if (!parsed) continue;
      pins.push({ id: key.slice(5), label, text: '', at, otp: parsed });
      continue;
    }
    if (typeof text !== 'string' || !text.trim() || text.length > PIN_MAX_TEXT) continue;
    pins.push({ id: key.slice(5), label, text, at });
  }
  return pins.sort((a, b) => a.at - b.at);
}

/** HLC 形如 0001765432100000-0000-<device>，取前 13 位毫秒 */
export function hlcToMs(hlc: string | null | undefined): number {
  if (!hlc) return 0;
  const n = Number(hlc.slice(0, 13));
  return Number.isFinite(n) ? n : 0;
}

export function relativeTime(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const diff = Math.max(0, now - ms);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / min)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`;
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return sameYear ? `${d.getMonth() + 1}月${d.getDate()}日` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export type MemoSource = 'session' | 'manual' | 'photo';

export const SOURCE_LABEL: Record<MemoSource, string> = {
  session: '会话保存',
  manual: '手动录入',
  photo: '拍照整理',
};

export function itemSource(item: VaultItemView): MemoSource | null {
  const s = item.ui?.source;
  return s === 'session' || s === 'manual' || s === 'photo' ? s : null;
}

export function pendingSecrets(item: VaultItemView): string[] {
  const p = item.ui?.pendingSecrets;
  return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
}

/** 正文去掉 Markdown 记号后的第一段文字，用作列表副标题 */
export function noteExcerpt(note: string, max = 60): string {
  const plain = note
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // 代理导入链接很长，摘要里只留协议，免得把一整串参数铺满两行
    .replace(/\b(vless|vmess|ssr?|trojan|hysteria2|hy2|tuic):\/\/\S+/gi, '$1://…')
    .replace(/^[#>\-*+\s]+|[*_`~]/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

export interface ParamRow {
  key: string;
  label: string;
  sensitive: boolean;
  /** 非敏感值的文本；敏感值为 null */
  text: string | null;
  /** 敏感值是否已有内容 */
  has: boolean;
  pending: boolean;
  kind: string;
}

/** 按类型定义的顺序列出条目参数；未知参数排在最后 */
export function paramRows(item: VaultItemView, types: VaultTypeView[]): ParamRow[] {
  const pending = new Set(pendingSecrets(item));
  const rows: ParamRow[] = [];
  const seen = new Set<string>();
  const typeMap = new Map(types.map((t) => [t.key, t]));
  for (const tk of item.types) {
    const def = typeMap.get(tk);
    if (!def) continue;
    for (const p of def.params) {
      const key = `${tk}.${p.key}`;
      seen.add(key);
      const raw = item.params[key];
      const sensitive = !!p.sensitive;
      const has = sensitive ? !!(raw && typeof raw === 'object' && (raw as { has?: boolean }).has) : raw != null && raw !== '';
      if (!has && !pending.has(key) && !sensitive) continue;
      if (sensitive && !has && !pending.has(key)) continue;
      rows.push({
        key,
        label: p.label,
        sensitive,
        text: sensitive ? null : valueText(raw),
        has,
        pending: pending.has(key) && !has,
        kind: p.kind,
      });
    }
  }
  for (const [key, raw] of Object.entries(item.params)) {
    if (seen.has(key)) continue;
    const isSealed = !!(raw && typeof raw === 'object' && 'has' in (raw as object));
    rows.push({
      key,
      label: key.includes('.') ? key.slice(key.indexOf('.') + 1) : key,
      sensitive: isSealed,
      text: isSealed ? null : valueText(raw),
      has: isSealed ? !!(raw as { has?: boolean }).has : true,
      pending: false,
      kind: 'text',
    });
  }
  return rows;
}

function valueText(v: unknown): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(valueText).join('、');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export function isUrlLike(s: string): boolean {
  return /^https?:\/\//i.test(s);
}

export function itemPhoto(item: VaultItemView): { id: string; mime: string; size: number } | null {
  const p = item.ui?.photo as { id?: unknown; mime?: unknown; size?: unknown } | undefined;
  return p && typeof p.id === 'string' ? { id: p.id, mime: String(p.mime ?? ''), size: Number(p.size ?? 0) } : null;
}
