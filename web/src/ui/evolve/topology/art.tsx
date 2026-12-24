import { useId, type ReactNode } from 'react';
import { BrandIcon, type BrandKind } from '../../icons/BrandIcon';

export const ICONS = {
  terminal: '<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  cube: '<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 10L3 7m9 5 9-5m-9 5v10M7.5 4.5l9 5"/>',
  ns: '<path d="M8 3H5a2 2 0 0 0-2 2v3m0 8v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3m0-8V5a2 2 0 0 0-2-2h-3"/><rect x="8" y="8" width="8" height="8" rx="2"/>',
  reset: '<path d="M3 5v5h5M3.5 10A9 9 0 1 1 5 18"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  play: '<path fill="currentColor" d="M6.8 5.3q0-1.3 1.2-.65l11.4 6.65q1.1.65 0 1.4L8 19.4q-1.2.65-1.2-.7Z"/>',
  stop: '<rect x="5.7" y="5.7" width="12.6" height="12.6" stroke="none" fill="currentColor" rx="2.8"/>',
  moon: '<path d="M20.7 14.1A9 9 0 0 1 9.9 3.3a9 9 0 1 0 10.8 10.8Z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4"/>',
  cable: '<rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/><path d="M6 9v5a4 4 0 0 0 4 4h5m-1-12h7m-3.5-3.5v7"/>',
  wire: '<circle cx="5" cy="6" r="2.4"/><circle cx="19" cy="18" r="2.4"/><path d="M7.5 6h9.7a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h9.5"/>',
  pulse: '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
  globe: '<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M2.5 12h19"/>',
  grip: '<path stroke-width="3" d="M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01"/>',
  more: '<path stroke-width="3" d="M5 12h.01M12 12h.01M19 12h.01"/>',
  pointer: '<path d="m4 3 17 8-7 2.5L11 21 4 3Z"/>',
  close: '<path d="M6 6l12 12M6 18 18 6"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  plus: '<path d="M5 12h14m-7-7v14"/>',
  flask: '<path d="M9 3h6m-5 0v7L4 19a1.5 1.5 0 0 0 1.3 2h13.4a1.5 1.5 0 0 0 1.3-2l-6-9V3M8 14h8"/>',
} as const;

export type ProtoIconName = keyof typeof ICONS;

export function ProtoIcon({ name, className = '' }: { name: ProtoIconName; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={`ic ${name}${className ? ' ' + className : ''}`}
      viewBox="0 0 24 24"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}

export const PLACES = {
  us: { country: '美国', city: '旧金山', code: 'US-SFO-01' },
  jp: { country: '日本', city: '东京', code: 'JP-TYO-01' },
  sg: { country: '新加坡', city: '', code: 'SG-SIN-01' },
} as const;

export type PlaceKey = keyof typeof PLACES;

export function placeKey(country: string | undefined | null): PlaceKey | undefined {
  const value = country?.trim().toUpperCase();
  if (value === 'US') return 'us';
  if (value === 'JP') return 'jp';
  if (value === 'SG') return 'sg';
  return undefined;
}

export function placeName(key: PlaceKey) {
  const p = PLACES[key];
  return p.country + (p.city ? ` · ${p.city}` : '');
}

function rawSvg(viewBox: string, inner: string, className = '') {
  return (
    <svg
      aria-hidden="true"
      className={className || undefined}
      viewBox={viewBox}
      dangerouslySetInnerHTML={{ __html: inner }}
    />
  );
}

const FLAGS = {
  us: `<rect width="30" height="20" fill="#fff"/>${[0, 1, 2, 3, 4, 5, 6].map(i => `<rect y="${i * 3.077}" width="30" height="1.54" fill="#e14854"/>`).join('')}
  <rect width="13" height="10.8" fill="#335499"/>${Array.from({ length: 20 }, (_, i) => `<circle cx="${1.52 + (i % 5) * 2.38}" cy="${1.6 + Math.floor(i / 5) * 2.48}" r=".58" fill="white"/>`).join('')}`,
  jp: '<rect width="30" height="20" fill="white"/><circle cx="15" cy="10" r="6" fill="#e33c50"/>',
  sg: `<rect width="30" height="20" fill="white"/><path fill="#e33c50" d="M0 0h30v10H0Z"/><circle cx="6" cy="5" r="4" fill="#fff"/><circle cx="7.7" cy="5" r="3.7" fill="#e33c50"/>${[0, 1, 2, 3, 4].map(i => `<circle cx="${9 + Math.sin(i * 1.2566) * 2.4}" cy="${5 - Math.cos(i * 1.2566) * 2.4}" r=".74" fill="white"/>`).join('')}`,
} as const;

export function Flag({ place }: { place: PlaceKey }) {
  return rawSvg('0 0 30 20', FLAGS[place], 'flag');
}

/** 宿主机：扁平笔记本，颜色由样式里的主题令牌给 */
export function Computer({ active }: { active: boolean }) {
  return (
    <svg className={`laptop${active ? ' is-live' : ''}`} viewBox="0 0 200 144" aria-hidden="true">
      <rect className="lid" x="12" y="4" width="176" height="116" rx="12" />
      <rect className="screen" x="21" y="13" width="158" height="98" rx="5" />
      <path className="prompt" d="m40 40 13 12-13 12M62 66h22" />
      <path className="text" d="M40 86h70M118 86h28" />
      <circle className="lamp" cx="160" cy="31" r="5" />
      <path className="base" d="M2 122h196v4q0 12-12 12H14q-12 0-12-12Z" />
      <path className="notch" d="M82 122h36q0 6-6 6H88q-6 0-6-6Z" />
    </svg>
  );
}

const BRAND_KINDS: BrandKind[] = ['claude', 'api', 'kiro', 'agy', 'codex', 'codebuddy', 'dsh', 'pi'];

function appKind(words: (string | undefined)[]): 'codex' | 'agy' | BrandKind | undefined {
  const list = words.filter((word): word is string => !!word).map(word => word.toLowerCase());
  if (list.some(word => word === 'codex')) return 'codex';
  if (list.some(word => word === 'agy' || word === 'antigravity')) return 'agy';
  for (const word of list) {
    if ((BRAND_KINDS as string[]).includes(word)) return word as BrandKind;
  }
  return undefined;
}

export function AppLogo({
  icon,
  type,
  groupLabel,
  title,
}: {
  icon?: string;
  type?: string;
  groupLabel?: string;
  title?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const kind = appKind([icon, type, groupLabel]);
  let art: ReactNode;
  if (kind === 'codex' || kind === 'agy') {
    const id = `${kind}${uid}`;
    const inside = kind === 'codex'
      ? `<defs><linearGradient id="${id}" x1=".2" y1="0" x2=".7" y2="1"><stop stop-color="#4de0ff"/><stop offset=".54" stop-color="#1f87ff"/><stop offset="1" stop-color="#1244d2"/></linearGradient></defs><rect x="1" y="1" width="46" height="46" rx="13" fill="url(#${id})"/><g fill="none" stroke="white" stroke-width="2.95" stroke-linecap="round" stroke-linejoin="round"><path d="M14.8 34a8 8 0 0 1-1.3-15.88 11.5 11.5 0 0 1 21.75 2 7.08 7.08 0 0 1-1.65 13.89l-10.8.02"/><path d="m18 21 4 3.7-4 3.8m7.8-.1h4"/></g>`
      : `<defs><linearGradient id="${id}" x1="0" y1=".7" x2="1" y2=".5"><stop stop-color="#3682ff"/><stop offset=".28" stop-color="#4764ff"/><stop offset=".56" stop-color="#9846ea"/><stop offset=".83" stop-color="#ea4995"/><stop offset="1" stop-color="#ff7656"/></linearGradient></defs><rect x="1" y="1" width="46" height="46" rx="13" fill="#101324"/><path d="M6 35c7-4 10-27 18-27 8 0 11 23 18 27-10 3-14-11-18-11S16 38 6 35" fill="url(#${id})"/><path d="M10 34c6-3 9-14 14-14 4 0 8 10 14 14-7-3-10-8-14-8s-7 5-14 8" fill="#99c2ff" opacity=".65"/>`;
    art = rawSvg('0 0 48 48', inside);
  } else if (kind) {
    art = <BrandIcon kind={kind} size={48} />;
  } else {
    art = (
      <svg aria-hidden="true" viewBox="0 0 24 24" className="ic">
        <g dangerouslySetInnerHTML={{ __html: ICONS.globe }} />
      </svg>
    );
  }
  return (
    <span className="app" title={title}>
      {art}
      <i className="led" />
    </span>
  );
}
