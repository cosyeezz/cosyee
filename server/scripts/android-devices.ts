// 安卓模拟器真机机型表（server/src/android/devices.json）的维护脚本。
//   npx tsx server/scripts/android-devices.ts check            校验机型表，有问题退出码 1
//   npx tsx server/scripts/android-devices.ts update [--dry] [--since 2023] [--pages 1] [--max 40]
//     从 GSMArena 各品牌机型列表（新到旧，每页约 50 款）补新机型，写回 devices.json
// update 只收 BRANDS 里列出的主流系列、已上市、--since 年份（默认去年）以后发布的机型；已在表里的（按 source 链接、id 或型号名）跳过。
// 首次建表用 --since 2023 --pages 4 --max 400，季度任务用默认参数。
// 季度定时任务 .github/workflows/android-devices.yml 跑 update，有新增就开 PR。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDevices, type DeviceEntry, type DeviceTable } from '../src/android/devices.ts';

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/android/devices.json');
const SITE = 'https://www.gsmarena.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36';

interface BrandRule {
  /** GSMArena 品牌列表页（按发布时间新到旧，第一页约 50 款） */
  list: string;
  /** 列表页上的型号名（不带品牌前缀，如「18 Pro」「Redmi K100」）归到哪个品牌、收哪些系列；按顺序匹配，第一个命中的生效 */
  series: { brand: string; re: RegExp; kind?: DeviceEntry['kind'] }[];
}

const BRANDS: BrandRule[] = [
  { list: 'google-phones-107.php', series: [{ brand: 'Google', re: /^Pixel (\d+a?|\d+ Pro( XL| Fold)?|Fold|Tablet)\b/i }] },
  {
    list: 'xiaomi-phones-80.php',
    series: [
      { brand: 'Redmi', re: /^Redmi (K\d+|Turbo \d+|Note \d+( Pro\+?)?|\d+C?|Pad( \d+)?( Pro)?)\b/i },
      { brand: 'POCO', re: /^Poco (F\d+|X\d+)\b/i },
      { brand: '小米', re: /^(\d+( Pro| Ultra| Pro Max)?|Civi \d+|Mix (Fold|Flip) ?\d*|Pad \d+( Pro| Max| Ultra)?)\b/i },
    ],
  },
  { list: 'huawei-phones-58.php', series: [{ brand: '华为', re: /^(Mate \d+|Mate X\d*|Mate XTs?|Pura \d+|nova \d+|nova Flip|Pocket \d|MatePad)\b/i }] },
  { list: 'honor-phones-121.php', series: [{ brand: '荣耀', re: /^(Magic\d+|Magic V\d*|Magic V Flip ?\d*|\d{3}|GT|Pad \d+|MagicPad)\b/i }] },
  { list: 'oppo-phones-82.php', series: [{ brand: 'OPPO', re: /^(Find X\d+|Find N\d+|Reno ?\d+|Pad)\b/i }] },
  { list: 'oneplus-phones-95.php', series: [{ brand: '一加', re: /^(\d+|Ace \d+|Pad)\b/i }] },
  { list: 'realme-phones-118.php', series: [{ brand: 'realme', re: /^(GT ?\d+|GT Neo ?\d+|\d+ Pro\+?)\b/i }] },
  { list: 'vivo-phones-98.php', series: [{ brand: 'iQOO', re: /^iQOO (\d+|Neo ?\d+|Z\d+)\b/i }, { brand: 'vivo', re: /^(X\d+|X Fold ?\d*|S\d+|Pad ?\d*)\b/i }] },
  { list: 'samsung-phones-9.php', series: [{ brand: '三星', re: /^Galaxy (S\d+|Z (Fold|Flip) ?\d+|A5\d|Tab S\d+)\b/i }] },
  { list: 'zte-phones-62.php', series: [{ brand: '红魔', re: /^nubia Red Magic \d+/i }, { brand: '努比亚', re: /^nubia Z\d+/i }] },
  { list: 'meizu-phones-74.php', series: [{ brand: '魅族', re: /^\d+\b/ }] },
  { list: 'lenovo-phones-73.php', series: [{ brand: '联想', re: /^(Legion (Tab|Y700|Y900)|Idea Tab Pro|Yoga Tab Plus|Xiaoxin Pad)/i, kind: 'tablet' }] },
  { list: 'motorola-phones-4.php', series: [{ brand: '摩托罗拉', re: /^(Edge \d+|Razr \d+)\b/i }] },
];

const SKIP = /\b(Watch|Band|Buds|Kids|Lite|Go|Play)\b/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * GSMArena 对机房 IP（GitHub Actions）和本机直连都可能长时间返回 429；
 * 被限流时改走 r.jina.ai 取同一页的原始 HTML，正则解析逻辑不用改。
 */
async function get(url: string): Promise<string> {
  let last = '';
  for (let i = 0; i < 3; i++) {
    const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en' } });
    if (res.ok) return res.text();
    last = `${url} 返回 ${res.status}`;
    if (res.status !== 429 && res.status < 500) break;
    if (res.status === 429) {
      const viaJina = await fetch(`https://r.jina.ai/${url}`, { headers: { 'x-return-format': 'html' } });
      if (viaJina.ok) return viaJina.text();
      last += `（r.jina.ai 返回 ${viaJina.status}）`;
    }
    await sleep(15_000 * (i + 1));
  }
  throw new Error(`${last}，多次重试仍失败`);
}

/** 取参数页某一格的文字（去掉标签，<br> 换成换行） */
function spec(html: string, key: string): string {
  const m = new RegExp(`data-spec="${key}"[^>]*>([\\s\\S]*?)</(?:td|h1|span|div)>`).exec(html);
  return (m?.[1] ?? '')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim();
}

function screenFrom(size: string, res: string, label: string) {
  const inches = Number(/([\d.]+) inches/.exec(size)?.[1]);
  const r = /(\d+) x (\d+) pixels/.exec(res);
  if (!inches || !r) return null;
  const a = Number(r[1]);
  const b = Number(r[2]);
  const ppi = Number(/~?(\d+) ppi/.exec(res)?.[1]) || Math.round(Math.hypot(a, b) / inches);
  return { label, inches, width: a, height: b, ppi };
}

function kindOf(model: string): DeviceEntry['kind'] {
  if (/\b(Pad|Tab|Tablet|MatePad|MagicPad)\b/i.test(model)) return 'tablet';
  // 只按型号名判断：有些直板机背面带小副屏，参数页也写「Secondary display」
  if (/\b(Fold\d*|Flip\d*|Razr|Mate X\w*|Magic V\w*|Find N\w*|Pocket)\b/i.test(model)) return 'foldable';
  return 'phone';
}

function slug(brand: string, model: string): string {
  const b = { 小米: 'xiaomi', 华为: 'huawei', 荣耀: 'honor', 一加: 'oneplus', 三星: 'samsung', 魅族: 'meizu', 努比亚: 'nubia', 红魔: 'redmagic', 摩托罗拉: 'motorola', 联想: 'lenovo' }[brand] ?? brand;
  const m = model.replace(/^(Xiaomi|Huawei|Honor|Oppo|OnePlus|Realme|vivo|Samsung Galaxy|Google|ZTE nubia|Meizu|Motorola)\s+/i, '');
  return `${b}_${m}`.toLowerCase().replace(/\+/g, '_plus').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** 解析一款机型的参数页；不是已上市机型、缺屏幕参数或折叠屏找不到外屏时返回 null */
export function parseSpecPage(html: string, brand: string, url: string, kindHint?: DeviceEntry['kind']): DeviceEntry | null {
  const model = spec(html, 'modelname').replace(/ 5G$/, '').replace(/^Xiaomi (Redmi|Poco) /i, '$1 ').replace(/^vivo iQOO /, 'iQOO ').replace(/^(ZTE|Samsung|Google) /, '');
  const status = spec(html, 'status');
  if (!/^Available/.test(status)) return null;
  const year = Number(/(\d{4})/.exec(spec(html, 'year'))?.[1]);
  const kind = kindHint ?? kindOf(model);
  const main = screenFrom(spec(html, 'displaysize'), spec(html, 'displayresolution'), kind === 'foldable' ? '内屏' : '主屏');
  if (!main || !year) return null;
  const screens = [main];
  if (kind === 'phone' && main.width > main.height) [main.width, main.height] = [main.height, main.width];
  if (kind === 'tablet' && main.width < main.height) [main.width, main.height] = [main.height, main.width];
  if (kind === 'foldable') {
    // 外屏写在「Cover display:」后面，如「6.5 inches, 1080 x 2520 pixels, 422 ppi」
    const other = spec(html, 'displayother');
    const m = /(?:Cover|Secondary|Outer|External) display:[\s\S]*?([\d.]+ inches)[^\n]*?(\d+ x \d+ pixels[^\n]*)/i.exec(other);
    const outer = m ? screenFrom(m[1]!, m[2]!, '外屏') : null;
    if (!outer) return null;
    screens.push(outer);
  }
  return { id: slug(brand, model), brand, model, year, kind, screens, source: url };
}

function seriesFor(rule: BrandRule, name: string) {
  return rule.series.find((s) => s.re.test(name)) ?? null;
}

interface UpdateOpts {
  dry: boolean;
  since: number;
  pages: number;
  /** 每次最多新增多少款，防止页面结构变了一次灌进一堆脏数据 */
  max: number;
}

function listPage(list: string, page: number): string {
  if (page === 1) return SITE + list;
  const m = /^(.+)-(\d+)\.php$/.exec(list)!;
  return `${SITE}${m[1]}-f-${m[2]}-0-p${page}.php`;
}

async function update(o: UpdateOpts) {
  const table = JSON.parse(fs.readFileSync(FILE, 'utf8')) as DeviceTable;
  const known = new Set(table.devices.flatMap((d) => [d.source, d.model.toLowerCase(), d.id]));
  const added: DeviceEntry[] = [];
  for (const b of BRANDS) {
    let list = '';
    try {
      for (let page = 1; page <= o.pages; page++) {
        list += await get(listPage(b.list, page));
        await sleep(3000);
      }
    } catch (e) {
      console.warn(`! ${b.list}：${(e as Error).message}`);
    }
    const links = [...list.matchAll(/<a href="([a-z0-9_]+-\d+\.php)">(?:(?!<\/a>).)*?<span>(.*?)<\/span>/gs)].map((m) => ({
      url: SITE + m[1],
      name: m[2]!.replace(/<br>/g, ' ').replace(/\s+/g, ' ').trim(),
    }));
    for (const l of links) {
      if (added.length >= o.max) break;
      if (known.has(l.url) || SKIP.test(l.name)) continue;
      const hit = seriesFor(b, l.name);
      if (!hit) continue;
      let d: DeviceEntry | null;
      try {
        d = parseSpecPage(await get(l.url), hit.brand, l.url, hit.kind);
      } catch (e) {
        console.warn(`! ${l.url}：${(e as Error).message}`);
        continue;
      } finally {
        await sleep(3000);
      }
      if (!d || d.year < o.since || known.has(d.model.toLowerCase()) || known.has(d.id)) continue;
      const bad = validateDevices({ updated: table.updated, devices: [d] });
      if (bad.length) {
        console.warn(`! 跳过 ${d.model}：${bad.join('；')}`);
        continue;
      }
      known.add(d.id);
      known.add(d.model.toLowerCase());
      added.push(d);
      console.log(`+ ${d.brand} ${d.model}（${d.kind}，${d.screens.map((s) => `${s.label} ${s.inches}″ ${s.width}×${s.height}`).join(' / ')}）`);
    }
  }
  if (added.length === 0) {
    console.log('没有新机型');
    return;
  }
  const next: DeviceTable = { updated: new Date().toISOString().slice(0, 10), devices: [...table.devices, ...added] };
  const errs = validateDevices(next);
  if (errs.length) {
    console.error(`新数据校验没过，未写入：\n${errs.join('\n')}`);
    process.exit(1);
  }
  if (!o.dry) fs.writeFileSync(FILE, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`${o.dry ? '（演练，未写入）' : ''}新增 ${added.length} 款`);
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const [cmd, ...rest] = isMain ? process.argv.slice(2) : [];
if (!isMain) {
  // 被测试或其他脚本导入时不跑命令
} else if (cmd === 'check') {
  const errs = validateDevices(JSON.parse(fs.readFileSync(FILE, 'utf8')) as DeviceTable);
  if (errs.length) {
    console.error(errs.join('\n'));
    process.exit(1);
  }
  console.log('机型表校验通过');
} else if (cmd === 'update') {
  const arg = (name: string, def: number) => {
    const i = rest.indexOf(name);
    return i >= 0 ? Number(rest[i + 1]) : def;
  };
  await update({
    dry: rest.includes('--dry'),
    since: arg('--since', new Date().getFullYear() - 1),
    pages: arg('--pages', 1),
    max: arg('--max', 40),
  });
} else {
  console.error('用法：android-devices.ts check | update [--dry] [--since 年份] [--pages N] [--max N]');
  process.exit(2);
}
