// 按设备改 SIM 卡（本机号码 / 运营商）。
//
// 模拟器每次开机都从系统镜像目录的 data/misc/modem_simulator 重新生成 AVD 里那份 SIM 配置，直接改 AVD 目录无效；
// google_apis_playstore 镜像拿不到 root，-phone-number / emu phonenumber 也不生效。
// 做法：给每台设备建一个「影子系统镜像目录」，除 data/ 外全是指向原镜像的链接，data/ 是改过的副本，
// 启动时用 `emulator -avd X -sysdir <影子目录>`。原镜像和其它设备都不受影响。

import fs from 'node:fs';
import path from 'node:path';
import type { AndroidCarrier } from '@cosyee/shared';

export const CARRIERS: AndroidCarrier[] = [
  { mccmnc: '334020', label: 'Telcel（墨西哥）', name: 'Telcel', cc: '52' },
  { mccmnc: '334050', label: 'AT&T（墨西哥）', name: 'AT&T MX', cc: '52' },
  { mccmnc: '334030', label: 'Movistar（墨西哥）', name: 'Movistar', cc: '52' },
  { mccmnc: '310260', label: 'T-Mobile（美国）', name: 'T-Mobile', cc: '1' },
  { mccmnc: '310410', label: 'AT&T（美国）', name: 'AT&T', cc: '1' },
  { mccmnc: '311480', label: 'Verizon（美国）', name: 'Verizon', cc: '1' },
  { mccmnc: '46000', label: '中国移动', name: 'China Mobile', cc: '86' },
  { mccmnc: '46001', label: '中国联通', name: 'China Unicom', cc: '86' },
  { mccmnc: '46011', label: '中国电信', name: 'China Telecom', cc: '86' },
  { mccmnc: '45400', label: 'CSL（中国香港）', name: 'CSL', cc: '852' },
  { mccmnc: '46692', label: '中华电信（中国台湾）', name: 'Chunghwa Telecom', cc: '886' },
  { mccmnc: '44010', label: 'NTT docomo（日本）', name: 'NTT DOCOMO', cc: '81' },
  { mccmnc: '45005', label: 'SK Telecom（韩国）', name: 'SK Telecom', cc: '82' },
  { mccmnc: '52501', label: 'Singtel（新加坡）', name: 'Singtel', cc: '65' },
  { mccmnc: '23415', label: 'Vodafone（英国）', name: 'Vodafone UK', cc: '44' },
  { mccmnc: '26201', label: 'Telekom（德国）', name: 'Telekom.de', cc: '49' },
  { mccmnc: '20801', label: 'Orange（法国）', name: 'Orange F', cc: '33' },
  { mccmnc: '72406', label: 'Vivo（巴西）', name: 'Vivo', cc: '55' },
];

/** 号码规范化：允许 + 与空格、短横线、括号，结果是 4–15 位数字（含国家区号）；不合法返回 null */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim();
  if (!/^\+?[\d\s()-]+$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  return digits.length >= 4 && digits.length <= 15 ? digits : null;
}

/** 两两倒序的 BCD，奇数位补 F */
export function swappedBcd(digits: string): string {
  const d = digits.length % 2 ? `${digits}F` : digits;
  let out = '';
  for (let i = 0; i < d.length; i += 2) out += d[i + 1]! + d[i]!;
  return out;
}

export function unswapBcd(hex: string): string {
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) out += hex[i + 1]! + hex[i]!;
  return out.replace(/F+$/i, '');
}

const MSISDN_RECORD_HEX = 56; // p3="1C" = 28 字节
const ALPHA_HEX = 28; // 前 14 字节是 alpha id

/** EF_MSISDN 一条记录：alpha(14 字节，沿用原值) + 长度(BCD 字节数+1) + 91(国际号码) + BCD，FF 补到 28 字节 */
export function msisdnRecord(digits: string, alpha = '0'.repeat(ALPHA_HEX)): string {
  const bcd = swappedBcd(digits);
  const len = (bcd.length / 2 + 1).toString(16).padStart(2, '0').toUpperCase();
  const body = `${alpha.slice(0, ALPHA_HEX).padEnd(ALPHA_HEX, '0')}${len}91${bcd}`;
  return body.padEnd(MSISDN_RECORD_HEX, 'F').toUpperCase();
}

const MSISDN_RE = /(<EF name="EF_MSISDN"[\s\S]*?<SIMIO cmd="B2"[^>]*>144,0,)([0-9A-Fa-f]+)(<\/SIMIO>)/;
const CIMI_RE = /<CIMI>(\d+)<\/CIMI>/;
const AD_RE = /(<EF name="EF_AD"[\s\S]*?<SIMIO cmd="B0"[^>]*>144,0,)([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})(<\/SIMIO>)/;

/** 从 SIM 配置里读出本机号码（数字）；读不出返回 null */
export function readPhone(xml: string): string | null {
  const rec = MSISDN_RE.exec(xml)?.[2];
  if (!rec || rec.length < ALPHA_HEX + 4) return null;
  const len = Number.parseInt(rec.slice(ALPHA_HEX, ALPHA_HEX + 2), 16);
  if (!len || len === 0xff) return null;
  return unswapBcd(rec.slice(ALPHA_HEX + 4, ALPHA_HEX + 2 + len * 2)) || null;
}

export function readMccMnc(xml: string, mncLen?: number): string | null {
  const imsi = CIMI_RE.exec(xml)?.[1];
  if (!imsi) return null;
  const len = mncLen ?? Number.parseInt(AD_RE.exec(xml)?.[3] ?? '03', 16);
  return imsi.slice(0, 3 + (len === 2 ? 2 : 3));
}

/** 改 SIM 配置：号码写 EF_MSISDN；运营商改 IMSI 的 MCC+MNC，并按 MNC 位数改 EF_AD 第 4 字节 */
export function patchIccProfile(xml: string, o: { phone?: string | null; mccmnc?: string | null }): string {
  let out = xml;
  if (o.phone) {
    const m = MSISDN_RE.exec(out);
    if (!m) throw new Error('SIM 配置里找不到 EF_MSISDN 记录');
    out = out.replace(MSISDN_RE, (_a, pre: string, rec: string, post: string) => `${pre}${msisdnRecord(o.phone!, rec.slice(0, ALPHA_HEX))}${post}`);
  }
  if (o.mccmnc) {
    if (!/^\d{5,6}$/.test(o.mccmnc)) throw new Error('运营商代码应为 5 或 6 位数字');
    if (!CIMI_RE.test(out)) throw new Error('SIM 配置里找不到 IMSI');
    out = out.replace(CIMI_RE, (_a, imsi: string) => `<CIMI>${(o.mccmnc! + imsi.slice(o.mccmnc!.length)).slice(0, 15)}</CIMI>`);
    const mncLen = o.mccmnc.length - 3;
    out = out.replace(AD_RE, (_a, pre: string, head: string, _len: string, post: string) => `${pre}${head}0${mncLen}${post}`);
  }
  return out;
}

const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** numeric_operator.xml 改成只含这一家运营商（设置里显示的运营商名来自这里） */
export function patchNumericOperator(xml: string, carrier: { mccmnc: string; name: string }): string {
  const short = carrier.name.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'CARRIER';
  const item = `<item numeric="${carrier.mccmnc}">${xmlText(carrier.name)}=${short}</item>`;
  if (!/<string-array name="numeric_to_operator">[\s\S]*?<\/string-array>/.test(xml)) throw new Error('运营商表格式不认识');
  return xml.replace(
    /(<string-array name="numeric_to_operator">)[\s\S]*?(<\/string-array>)/,
    (_a, open: string, close: string) => `${open}\n        ${item}\n    ${close}`,
  );
}

export const ICC_REL = path.join('data', 'misc', 'modem_simulator', 'iccprofile_for_sim0.xml');
export const OPERATOR_REL = path.join('data', 'misc', 'modem_simulator', 'etc', 'modem_simulator', 'files', 'numeric_operator.xml');

export interface SimOverride {
  phone: string | null;
  mccmnc: string | null;
}

/** 链接一个文件：先软链，不行（Windows 没开开发者模式）再硬链，都不行就复制 */
function linkFile(src: string, dst: string, platform: NodeJS.Platform): void {
  if (platform !== 'win32') {
    fs.symlinkSync(src, dst);
    return;
  }
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

function linkTree(src: string, dst: string, platform: NodeJS.Platform): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) {
      if (platform === 'win32') linkTree(s, d, platform);
      else fs.symlinkSync(s, d);
    } else linkFile(s, d, platform);
  }
}

/**
 * 重建影子系统镜像目录：data/ 是改过的副本，其余条目链接回原镜像。每次启动前重建，原镜像更新后自动跟上。
 * 返回影子目录路径（作为 -sysdir 参数）。
 */
export function buildShadowSysdir(baseDir: string, shadowDir: string, o: SimOverride, platform: NodeJS.Platform = process.platform): string {
  if (!fs.existsSync(path.join(baseDir, ICC_REL))) throw new Error('系统镜像里没有 SIM 配置模板，无法改号码 / 运营商');
  const staging = `${shadowDir}.new`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    for (const e of fs.readdirSync(baseDir, { withFileTypes: true })) {
      const s = path.join(baseDir, e.name);
      const d = path.join(staging, e.name);
      if (e.name === 'data') fs.cpSync(s, d, { recursive: true, dereference: true });
      else if (e.isDirectory()) {
        if (platform === 'win32') linkTree(s, d, platform);
        else fs.symlinkSync(s, d);
      } else linkFile(s, d, platform);
    }
    const icc = path.join(staging, ICC_REL);
    fs.writeFileSync(icc, patchIccProfile(fs.readFileSync(icc, 'utf8'), o));
    if (o.mccmnc) {
      const opFile = path.join(staging, OPERATOR_REL);
      const carrier = CARRIERS.find((c) => c.mccmnc === o.mccmnc) ?? { mccmnc: o.mccmnc, name: o.mccmnc };
      if (fs.existsSync(opFile)) fs.writeFileSync(opFile, patchNumericOperator(fs.readFileSync(opFile, 'utf8'), carrier));
    }
    fs.rmSync(shadowDir, { recursive: true, force: true });
    fs.renameSync(staging, shadowDir);
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
  return shadowDir;
}

/** 没改过 SIM 的设备：读系统镜像模板里的默认号码 / 运营商 */
export function readTemplateSim(baseDir: string): { phone: string | null; mccmnc: string | null } {
  try {
    const xml = fs.readFileSync(path.join(baseDir, ICC_REL), 'utf8');
    return { phone: readPhone(xml), mccmnc: readMccMnc(xml) };
  } catch {
    return { phone: null, mccmnc: null };
  }
}
