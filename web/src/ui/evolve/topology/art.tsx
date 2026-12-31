import { isAccountKind } from '@cosyee/shared';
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

import { extraFlags, extraPlaces } from '../../manage/flags';

export const PLACES = {
  ...extraPlaces,
  us: { country: '美国', city: '旧金山', code: 'US-SFO-01' },
  jp: { country: '日本', city: '东京', code: 'JP-TYO-01' },
  sg: { country: '新加坡', city: '', code: 'SG-SIN-01' },
} as const;

export type PlaceKey = keyof typeof PLACES;

export function placeKey(country: string | undefined | null): PlaceKey | undefined {
  const value = country?.trim().toLowerCase();
  return value && Object.hasOwn(PLACES, value) ? value as PlaceKey : undefined;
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

export function LinuxIcon() {
  return rawSvg(
    '0 0 32 36',
    '<path fill="#1f2937" d="M7 14Q6 0 16 0q10 0 9 14 8 15 3 17-9 7-24 0-4-3 3-17"/><g fill="white"><ellipse cx="12.5" cy="10" rx="3" ry="4"/><ellipse cx="20" cy="10" rx="3" ry="4"/><ellipse cx="16" cy="23" rx="9" ry="11"/></g><g fill="#182438"><circle cx="13" cy="11" r="1.5"/><circle cx="19" cy="11" r="1.5"/></g><path fill="#ffb122" d="m10 14 6-3 6 3-6 4ZM5 25q4 0 9 9-15 5-13-3zM27 25q-4 0-9 9 15 5 13-3z"/>',
  );
}

const FLAGS = {
  ...extraFlags,
  us: `<rect width="30" height="20" fill="#fff"/>${[0, 1, 2, 3, 4, 5, 6].map(i => `<rect y="${i * 3.077}" width="30" height="1.54" fill="#e14854"/>`).join('')}
  <rect width="13" height="10.8" fill="#335499"/>${Array.from({ length: 20 }, (_, i) => `<circle cx="${1.52 + (i % 5) * 2.38}" cy="${1.6 + Math.floor(i / 5) * 2.48}" r=".58" fill="white"/>`).join('')}`,
  jp: '<rect width="30" height="20" fill="white"/><circle cx="15" cy="10" r="6" fill="#e33c50"/>',
  sg: `<rect width="30" height="20" fill="white"/><path fill="#e33c50" d="M0 0h30v10H0Z"/><circle cx="6" cy="5" r="4" fill="#fff"/><circle cx="7.7" cy="5" r="3.7" fill="#e33c50"/>${[0, 1, 2, 3, 4].map(i => `<circle cx="${9 + Math.sin(i * 1.2566) * 2.4}" cy="${5 - Math.cos(i * 1.2566) * 2.4}" r=".74" fill="white"/>`).join('')}`,
} as const;

export function Flag({ place }: { place: PlaceKey }) {
  return rawSvg('0 0 30 20', FLAGS[place], 'flag');
}

const CITY = {
  us: `<circle cx="108" cy="38" r="21" fill="#ffdfaa"/>
  <path fill="#d9e8ff" d="M39 64q16-22 29-12 3-5 8-8 21 10 28 7l20-13 16 2v48H24Z"/>
  <path fill="#b9d4f8" d="M52 70h6V56h5v5h6V51h4v7h4V49h8v8h6v5h9v-9h8l8-4 14 4V84H52Z"/>
  <path fill="#a9d6ff" d="M0 76h140v22H0Z"/>
  <g fill="none" stroke="#ff7866" stroke-width="1.35">
  <path d="M4 74Q35 67 56 36Q79 82 99 14q13 26 32 26"/>
  <path d="M-2 77Q32 70 50 36Q71 86 91 14q12 25 47 32"/>
  ${[22, 28, 34, 40, 46, 59, 65, 71, 77, 83, 89, 104, 111, 118, 125].map((x, i) => `<path d="M${x} ${[67, 63, 58, 53, 47, 43, 49, 52, 51, 46, 37, 23, 31, 36, 39][i]}V${78 - .204 * x}"/>`).join('')}
  </g>
  <path d="M1 78 130 50v5L1 81" fill="#d54c50"/>
  <path d="M1 78 130 50" stroke="#ffad7d" stroke-width="2"/>
  ${[[52, 34, 2, 5], [94, 12, 3.8, 8.6]].map(([x, y, w, dx]) =>
    `<path d="M${x} ${y}v${80 - y}m${dx} 0V${y}" fill="none" stroke="#e95855" stroke-width="${w}"/>
  <path d="M${x - 1} ${y}v${80 - y}m${dx} 0V${y}" fill="none" stroke="#ff9672" stroke-width="${w * .48}"/>
  <path d="${[0, 1, 2, 3].map(i => `M${x} ${y + 4 + i * (dx + 2)}h${dx}`).join('')}" stroke="#e95855" stroke-width="${w * .84}"/>
  <rect x="${x - w}" y="78" width="${2 * w + dx}" height="3" fill="#647fb4"/>`).join('')}
  <path fill="#849ed5" d="M80 95q22-16 29-15l6-9 19-9v38Z"/><path fill="#537bc1" d="M100 97q10-16 25-17l8-7v30Z"/>
  <path d="M37 84h37m-15 4h20m9-4h10" stroke="white" stroke-width="1.5" opacity=".9"/>`,
  jp: `<circle cx="91" cy="32" r="22" fill="#ffb7ab"/>
  <path d="M14 84q36-17 53-49l14-1q19 31 57 36v30H14" fill="#99afea"/>
  <path d="M13 85q41-18 54-50l9 1-17 27 6-3-9 13 14-9 11-12 36 26Z" fill="#c4d6fb"/>
  <path d="M52 55q11-14 15-20h14l14 18-12-5 1 7-8-10-5 9-1-6-6 9 2-10Z" fill="#fcfdff"/>
  <path d="M0 82q21-1 40-11 20-9 39 4 18-20 55-15v40H0" fill="#869bd8"/>
  <path d="M30 90q28-23 72-8 9-6 36-8v30H30" fill="#576eb2"/>
  <path d="M107 23v29" stroke="#774673" stroke-width="2"/><path fill="#cb5b58" d="M98 49h18v40H98z"/>
  ${[45, 55, 65, 75].map((y, i) => `<g transform="translate(107 ${y}) scale(${.77 + .1 * i})"><path d="M-19 4Q-5 2 0-10 6 2 19 4l-3 2h-32" fill="#574162"/><path d="M-15 6h30v3h-30" fill="#ff927c"/><path d="M-6 7h12" stroke="#fff1c4" stroke-width="2.4"/></g>`).join('')}
  <path d="M52 94q8-12 14-9 5-8 16-5 10-8 18 9 8-8 17-9l13-5v20" fill="#ec94b2"/>
  <path fill="#ffbfd4" d="M74 96q4-9 13-7 2-8 15-4 5-13 14-10 5-14 17-10v34Z"/>`,
  sg: `<circle cx="77" cy="39" r="21" fill="#ffdaa1"/>
  <path d="M15 81h22V61h9v5h7v-9h6v18h10V50h10v13h17V53h15V36h7v21h12v28H15Z" fill="#c2dafa"/>
  <circle cx="106" cy="46" r="22" stroke="#93b9dc" fill="none" stroke-width="2"/>
  ${[51, 69, 87].map(x => `<path d="M${x} 80q5-28 3-47h10l-2 47Z" fill="#639dd5"/><path d="M${x + 4} 80l3-47" stroke="#aad7f8" stroke-width="2"/>`).join('')}
  <path fill="#4d82be" d="m39 29 72-6q-4 10-22 11l-41 2Z"/><path fill="#3c998c" d="m43 26 69-6-1 4-72 6Z"/>
  <path d="M14 84h120v15H14Z" fill="#83d2ed"/><path d="M86 89Q72 71 51 71q5 15 18 16M86 89q-3-35 9-33 6 10 1 26 9-16 25-22-1 20-26 29" fill="#f8fcff" stroke="#91b3d9" stroke-width="2"/>`,
} as const;

export function CityArt({ place }: { place: PlaceKey }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const haze = `haze-${place}-${uid}`;
  const fog = `fog-${place}-${uid}`;
  const inner = `<defs>
  <linearGradient id="${haze}" x1="0" y1=".5" x2="1" y2=".15"><stop stop-color="white" stop-opacity="0"/><stop offset=".52" stop-color="#e1ebff" stop-opacity=".6"/><stop offset="1" stop-color="#cee2ff" stop-opacity=".8"/></linearGradient>
  <linearGradient id="${fog}"><stop stop-color="var(--nt-card)"/><stop offset=".42" stop-color="var(--nt-card)" stop-opacity=".2"/><stop offset="1" stop-color="var(--nt-card)" stop-opacity="0"/></linearGradient>
  </defs><path fill="url(#${haze})" d="M0 30C74 35 56-2 130 1v94H0Z"/>
  <path d="M46 27h21m36-12h10m5 0h10M25 43h16" stroke="white" stroke-width="3" stroke-linecap="round"/>
  ${place === 'us' || place === 'jp' || place === 'sg' ? CITY[place] : ''}<path d="M0 0h130v94H0Z" fill="url(#${fog})"/>`;
  return rawSvg('0 0 130 94', inner, 'city');
}

const KEYS = Array.from({ length: 6 }, (_, r) => {
  const list = r === 0 ? Array(14).fill(11.2)
    : r === 1 ? [...Array(13).fill(11), 14]
      : r === 2 ? [15, ...Array(12).fill(10.8), 12.4]
        : r === 3 ? [19, ...Array(11).fill(10.7), 20.3]
          : r === 4 ? [24, ...Array(10).fill(10.8), 25]
            : [11, 11, 12, 14, 53, 14, 11, 10, 10, 11];
  let x = 0;
  return list.map(w => {
    const k = `<rect x="${x}" y="${r * 9}" rx="1.5" width="${w - 1.3}" height="7.4"/>`;
    x += w;
    return k;
  }).join('');
}).join('');

export function Computer({ active }: { active: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const p = `nt${uid}`;
  const inner = `<defs>
 <linearGradient id="${p}alloy" x1="0" y1="0" x2=".9" y2=".5"><stop stop-color="#bdcada"/><stop offset=".41" stop-color="#f5f8ff"/><stop offset="1" stop-color="#b7c2dc"/></linearGradient>
 <linearGradient id="${p}rim"><stop stop-color="#abb8cc"/><stop offset=".035" stop-color="#ebf1ff"/><stop offset=".62" stop-color="#8391b3"/><stop offset=".66" stop-color="#c7d3e9"/><stop offset=".69" stop-color="#7586a8"/><stop offset="1" stop-color="#4f648f"/></linearGradient>
 <linearGradient id="${p}glass" x1="0" y1="1" x2=".75" y2="0"><stop stop-color="#091388"/><stop offset=".43" stop-color="#1e62fd"/><stop offset="1" stop-color="#96eeff"/></linearGradient>
 <linearGradient id="${p}wave" x1=".9" y1="0" x2=".18" y2=".96"><stop stop-color="#b1f4ff"/><stop offset=".33" stop-color="#5bd9ff"/><stop offset=".72" stop-color="#1454fe"/><stop offset="1" stop-color="#1629ba"/></linearGradient>
 <linearGradient id="${p}violet" x1=".1" y1="0" x2=".92" y2="1"><stop stop-color="#c7faff"/><stop offset=".38" stop-color="#9a9bff"/><stop offset=".62" stop-color="#6545fa"/><stop offset="1" stop-color="#290896"/></linearGradient>
 <linearGradient id="${p}curl" x1=".84" y1=".05" x2=".7" y2="1"><stop stop-color="#fde0ff"/><stop offset=".32" stop-color="#df91ff"/><stop offset=".69" stop-color="#8052fb"/><stop offset="1" stop-color="#3734df"/></linearGradient>
 <radialGradient id="${p}ambient"><stop stop-color="var(--nt-ring)" stop-opacity=".5"/><stop offset="1" stop-color="var(--nt-halo)" stop-opacity="0"/></radialGradient>
 <filter id="${p}blur" x="-30%" y="-60%" width="160%" height="250%"><feGaussianBlur stdDeviation="8"/></filter>
 <clipPath id="${p}screen"><rect width="181" height="116" rx="5"/></clipPath>
 </defs>
 <ellipse cx="141" cy="144" rx="166" ry="127" fill="url(#${p}ambient)"/>
 <g fill="none" stroke="var(--nt-ring)">
 <ellipse cx="139" cy="171" rx="151" ry="67" stroke-dasharray="2 6" stroke-width="1.3" opacity=".5"/>
 <ellipse cx="139" cy="171" rx="137" ry="58" opacity=".32"/>
 <ellipse cx="139" cy="171" rx="119" ry="50" fill="var(--nt-halo)" fill-opacity=".33" opacity=".48"/>
 </g>
 <path d="m36 179 67-31 151 31-71 42Z" fill="#233673" opacity=".4" filter="url(#${p}blur)"/>
 <path d="M18 164v6q0 5 9 8l140 39q9 3 17-1l73-37q4-2 4-7v-5Z" fill="url(#${p}rim)"/>
 <path d="M95 129 258 164q7 2-1 6l-75 38q-8 4-16 1L22 170q-8-3-1-7Z" fill="url(#${p}alloy)" stroke="#edf5ff" stroke-width="1.4"/>
 <g transform="matrix(.88 .212 -.68 .324 99 135)">
 <rect width="200" height="94" rx="4" fill="none"/>
 <rect x="10" width="176" height="59" rx="4" fill="#69748c"/>
 <g transform="translate(12 3) scale(1.095 1)" fill="#222d46" stroke="#c5cde6" stroke-width=".4">${KEYS}</g>
 <rect x="59" y="63" width="80" height="31" rx="3.5" stroke="#a2afca" stroke-width="1.3" fill="#cfdaed"/>
 </g>
 <path d="m78 185 33 9-4 2-26-7Z" fill="#7387a9"/>
 <path d="m217 195 10-5m5-2.6 10-5" stroke="#25334d" stroke-width="2.5" stroke-linecap="round"/>
 <path d="m257 165 15-105q1-8-6-10L106 17l-7 5 149 144Z" fill="url(#${p}rim)"/>
 <g transform="matrix(.9 .198 -.117 .887 104 22)">
 <rect x="-5" y="-5" rx="9" width="191" height="127" fill="#162036" stroke="#65738d" stroke-width="1.35"/>
 <g clip-path="url(#${p}screen)">
 <rect width="181" height="116" fill="url(#${p}glass)"/>
 <path d="M-4 106C54 12 72 64 116-5H57C36 15 14 6-5 26" fill="#0641e5" opacity=".45"/>
 <path d="M-5 121C25 25 102 67 137-4H190V120" fill="url(#${p}wave)"/>
 <path d="M0 128C31 31 92 115 184-8V126" fill="url(#${p}violet)"/>
 <path d="M-5 113C37 48 115 107 187 16V124" fill="#1322aa" opacity=".76"/>
 <path d="M14 122C91 74 130 104 186 10V125" fill="url(#${p}curl)"/>
 <path d="M73 118C110 95 149 96 184 49V126" fill="url(#${p}violet)"/>
 <path d="M76-1h29v4q0 2-3 2H79q-3 0-3-3Z" fill="#162036"/>
 <rect x="40" y="104" width="101" height="10" rx="3" fill="white" opacity=".29"/>
 ${['#79ebff', '#e8f5ff', '#7ade72', '#55dbff', '#f78960', '#fafaff', '#d6355e', '#51e3bf', '#a7efff', '#e5ecff', '#f5a543', '#649bf4'].map((c, i) => `<rect x="${43 + 8 * i}" y="105.8" width="6.7" height="6.7" rx="1.8" fill="${c}"/>`).join('')}
 </g></g>
 <circle cx="59" cy="182" r="1.9" fill="${active ? '#4affdb' : '#8392b2'}"/>
 `;
  return rawSvg('0 0 280 247', inner, 'laptop');
}

function appKind(words: (string | undefined)[]): BrandKind | undefined {
  const list = words.filter((word): word is string => !!word).map(word => word.toLowerCase());
  if (list.some(word => word === 'codex')) return 'codex';
  if (list.some(word => word === 'agy' || word === 'antigravity')) return 'agy';
  for (const word of list) {
    if (isAccountKind(word)) return word;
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
        <g dangerouslySetInnerHTML={{ __html: ICONS.cube }} />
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
