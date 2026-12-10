// 测试地址面板真实组件验收页（?dev=address-panel）
// 假数据客户端：?scene=ready|slow|error 切换场景，?theme=dark|light 切换主题。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { AddressCountry, AddressGenerateInput, AddressPlaceList, AddressRecord } from '@cosyee/shared';
import AddressPanel, { type AddressClient } from '../ui/address/AddressPanel';

type Scene = 'ready' | 'result' | 'slow' | 'error';
const SCENES: { id: Scene; name: string }[] = [
  { id: 'ready', name: '正常' },
  { id: 'result', name: '结果' },
  { id: 'slow', name: '慢速' },
  { id: 'error', name: '失败' },
];

const COUNTRIES: AddressCountry[] = [
  { iso2: 'us', name: 'United States', aliases: ['美国'] },
  { iso2: 'cn', name: 'China', aliases: ['中国'] },
  { iso2: 'jp', name: 'Japan', aliases: ['日本'] },
  { iso2: 'de', name: 'Germany', aliases: ['德国'] },
  { iso2: 'br', name: 'Brazil', aliases: ['巴西'] },
  { iso2: 'ae', name: 'United Arab Emirates', aliases: ['阿联酋'] },
];

/** 假地名表：美国覆盖免税州，其余国家只给两三个地区，够验收级联和搜索 */
const PLACES: Record<string, AddressPlaceList> = {
  us: {
    regions: [
      { code: 'AK', name: 'Alaska', taxFree: true },
      { code: 'CA', name: 'California' },
      { code: 'DE', name: 'Delaware', taxFree: true },
      { code: 'MT', name: 'Montana', taxFree: true },
      { code: 'NH', name: 'New Hampshire', taxFree: true },
      { code: 'NY', name: 'New York' },
      { code: 'OR', name: 'Oregon', taxFree: true },
      { code: 'TX', name: 'Texas' },
    ],
    cities: [],
  },
  cn: { regions: [{ code: '11', name: 'Beijing' }, { code: '30', name: 'Guangdong' }, { code: '23', name: 'Shanghai' }], cities: [] },
  jp: { regions: [{ code: '13', name: 'Tokyo' }, { code: '27', name: 'Osaka' }], cities: [] },
  de: { regions: [{ code: 'BY', name: 'Bavaria' }, { code: 'BE', name: 'Berlin' }], cities: [] },
  br: { regions: [{ code: 'SP', name: 'São Paulo' }, { code: 'RJ', name: 'Rio de Janeiro' }], cities: [] },
  ae: { regions: [{ code: 'DU', name: 'Dubai' }, { code: 'AZ', name: 'Abu Dhabi' }], cities: [] },
};

const CITIES: Record<string, string[]> = {
  Texas: ['Houston', 'San Antonio', 'Dallas', 'Austin', 'Fort Worth', 'El Paso'],
  California: ['Los Angeles', 'San Diego', 'San Jose', 'San Francisco', 'Fresno', 'Sacramento'],
  'New York': ['New York City', 'Buffalo', 'Rochester', 'Yonkers', 'Syracuse'],
  Alaska: ['Anchorage', 'Fairbanks', 'Juneau'],
  Delaware: ['Wilmington', 'Dover', 'Newark'],
  Montana: ['Billings', 'Missoula', 'Great Falls'],
  'New Hampshire': ['Manchester', 'Nashua', 'Concord'],
  Oregon: ['Portland', 'Eugene', 'Salem'],
  Guangdong: ['Guangzhou', 'Shenzhen', 'Dongguan', 'Foshan'],
  Beijing: ['Beijing', 'Chaoyang', 'Haidian'],
  Shanghai: ['Shanghai', 'Pudong', 'Xuhui'],
  Tokyo: ['Tokyo', 'Shibuya', 'Shinjuku'],
  Osaka: ['Osaka', 'Sakai', 'Higashiosaka'],
  Bavaria: ['Munich', 'Nuremberg', 'Augsburg'],
};

const SAMPLES: Record<string, Partial<AddressRecord['fields']> & { warnings?: string[] }> = {
  'United States': {
    name: 'Noah White', nameLatin: 'Noah White', gender: 'male',
    address: '1204 W 34th St, Austin, TX 78705', street: 'W 34th St', county: 'Travis County',
    city: 'Austin', state: 'TX', stateFull: 'Texas', postcode: '78705',
    phone: '+1 (512) 555-0134', email: 'noahwhite4821@euploading.com',
  },
  China: {
    name: '吴伟', nameLatin: 'Wei Wu', gender: 'male',
    address: '上海市静安区万航渡路 123 弄 4 号 502 室', street: '万航渡路（忻康里）', county: '静安区',
    city: '上海市', state: '上海', stateFull: '上海市', postcode: '200042',
    phone: '+86 138 0013 8000', email: 'weiwu4821@euploading.com',
  },
  Japan: {
    name: '山本 恵子', nameLatin: 'Keiko Yamamoto', gender: 'female',
    address: '東京都中央区銀座 6-4-1 コーポ銀座 302', street: '銀座 6 丁目', county: '中央区',
    city: '東京都', state: '東京', stateFull: '東京都', postcode: '104-0061',
    phone: '+81 90 1234 5678', email: 'keikoyamamoto4821@euploading.com',
  },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeRecord(input: AddressGenerateInput, i: number): AddressRecord {
  const sample = SAMPLES[input.country] ?? SAMPLES['United States']!;
  const warnings = sample.warnings ?? [];
  const { warnings: _w, ...fields } = sample;
  return {
    ok: true,
    kind: 'residential',
    fields: {
      name: '', nameLatin: '', gender: '',
      address: '', street: '', county: '', city: '', state: '', stateFull: '', postcode: '', phone: '',
      ...fields,
      ...(input.email === false ? {} : {}),
    },
    source: 'https://www.openstreetmap.org/node/123456789',
    coords: { lat: 30.28, lon: -97.74 },
    warnings: [
      ...warnings,
      ...(i > 0 ? [`第 ${i + 1} 条为演示数据，重复姓名忽略`] : []),
      ...(input.phone ? [] : ['已关闭电话']),
    ],
    mailbox: input.email === false ? null : { api: 'https://api.mail.tm', account: 'acc-123', token: 'eyJhbGciOiJIUzI1NiJ9.demo-token-' + i },
  };
}

function makeClient(scene: Scene): AddressClient {
  return {
    countries: async () => { await sleep(120); return COUNTRIES; },
    places: async ({ iso2, region }) => {
      await sleep(60);
      const base = PLACES[iso2] ?? { regions: [], cities: [] };
      return { regions: base.regions, cities: region ? CITIES[region] ?? [] : [] };
    },
    generate: async (input) => {
      // 验收截图会冻结计时器，结果场景必须同步出数据
      if (scene !== 'result') await sleep(scene === 'slow' ? 9000 : 1400);
      if (scene === 'error') throw Object.assign(new Error('没有任何一条通过住宅校验'), { hint: '换个城市，或去掉地区限制。' });
      const n = Math.max(1, Math.min(3, input.count ?? 1));
      return { ok: true as const, items: Array.from({ length: n }, (_, i) => makeRecord(input, i)) };
    },
  };
}

/** 验收页初始化：?scene=ready|result|slow|error 预置结果，?theme 切主题，窗口宽度直接决定面板形态 */
export default function AddressPanelDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.some((s) => s.id === params.get('scene')) ? (params.get('scene') as Scene) : 'ready'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);
  // ?scene=result 自动生成一次，便于直接看结果态（等国家表加载完再点）
  useLayoutEffect(() => {
    if (scene !== 'result') return;
    const t = window.setTimeout(() => {
      const gen = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === '生成');
      gen?.click();
    }, 500);
    return () => window.clearTimeout(t);
  }, [scene]);

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {[...SCENES, { id: 'result' as Scene, name: '结果' }].map((s) => (
        <button key={s.id} type="button" aria-pressed={scene === s.id} onClick={() => setScene(s.id)}>{s.name}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <AddressPanel key={scene} open onClose={() => undefined} client={client} />
    </div>
  );
}
