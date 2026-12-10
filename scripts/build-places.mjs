#!/usr/bin/env node
// 从 GeoNames 离线构建「测试地址」地名表：server/src/address/assets/places.json.gz
// 零第三方依赖，仅使用 Node 内置模块。
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const ADDRESS_PY = path.join(REPO, 'server', 'src', 'toolkit', 'assets', 'scripts', 'address.py');
const OUT_FILE = path.join(REPO, 'server', 'src', 'address', 'assets', 'places.json.gz');

const GEONAMES_BASE = 'https://download.geonames.org/export/dump/';
const ADMIN1_URL = `${GEONAMES_BASE}admin1CodesASCII.txt`;
const CITIES_URL = `${GEONAMES_BASE}cities1000.zip`;

const MIN_POPULATION = 10_000;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

/** 从 address.py 的 COUNTRIES 列表提取所有 ISO2（小写） */
function loadCountryIso2s() {
  const src = fs.readFileSync(ADDRESS_PY, 'utf8');
  const m = src.match(/COUNTRIES\s*=\s*\[([\s\S]*?)\n\]/);
  if (!m) throw new Error(`未在 ${ADDRESS_PY} 找到 COUNTRIES 列表`);
  const set = new Set();
  for (const line of m[1].split(/\r?\n/)) {
    const match = line.match(/^\s*\(\s*"([a-zA-Z]{2})"/);
    if (match) set.add(match[1].toLowerCase());
  }
  if (!set.size) throw new Error('未能从 COUNTRIES 解析出任何国家代码');
  return set;
}

/** 下载文件到本地（支持重定向） */
function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'cosyee-build-places/1.0' } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) return reject(new Error(`重定向过多: ${url}`));
          const next = new URL(res.headers.location, url).toString();
          return resolve(download(next, dest, redirects - 1));
        }
        if (status !== 200) {
          res.resume();
          return reject(new Error(`下载失败 ${url}: HTTP ${status}`));
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
        res.on('error', reject);
      },
    );
    req.on('error', reject);
  });
}

/** 轻量级零依赖 ZIP 读取器（仅支持 stored=0 和 deflate=8），按文件名提取 Buffer */
function extractFromZip(zipBuf, targetName) {
  // 从末尾向前查找 End of Central Directory (PK\x05\x06)
  let eocd = -1;
  const minOff = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOff; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('无效 ZIP 文件：找不到 EOCD');
  const cdCount = zipBuf.readUInt16LE(eocd + 10);
  let cdOff = zipBuf.readUInt32LE(eocd + 16);

  for (let i = 0; i < cdCount; i++) {
    if (zipBuf.readUInt32LE(cdOff) !== 0x02014b50) throw new Error('无效 ZIP Central Directory');
    const method = zipBuf.readUInt16LE(cdOff + 10);
    const compSize = zipBuf.readUInt32LE(cdOff + 20);
    const nameLen = zipBuf.readUInt16LE(cdOff + 28);
    const extraLen = zipBuf.readUInt16LE(cdOff + 30);
    const commentLen = zipBuf.readUInt16LE(cdOff + 32);
    const localOff = zipBuf.readUInt32LE(cdOff + 42);
    const name = zipBuf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
    cdOff += 46 + nameLen + extraLen + commentLen;

    if (name !== targetName) continue;
    if (zipBuf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('无效 ZIP Local File Header');
    const lNameLen = zipBuf.readUInt16LE(localOff + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    if (method === 0) return Buffer.from(compData);
    if (method === 8) return zlib.inflateRawSync(compData);
    throw new Error(`不支持的 ZIP 压缩方式: ${method}`);
  }
  throw new Error(`ZIP 中未找到 ${targetName}`);
}

function extractCjkAliases(altRaw) {
  if (!altRaw) return [];
  const out = [];
  const seen = new Set();
  for (const part of altRaw.split(',')) {
    const s = part.trim();
    if (!s || seen.has(s) || !CJK_RE.test(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 4) break;
  }
  return out;
}

async function main() {
  const allowed = loadCountryIso2s();
  console.log(`已读取 ${allowed.size} 个国家代码`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-places-'));
  try {
    const admin1Path = path.join(tmpDir, 'admin1CodesASCII.txt');
    const citiesZipPath = path.join(tmpDir, 'cities1000.zip');

    console.log(`下载 ${ADMIN1_URL} ...`);
    await download(ADMIN1_URL, admin1Path);
    console.log(`下载 ${CITIES_URL} ...`);
    await download(CITIES_URL, citiesZipPath);

    /** @type {Record<string, { regions: Record<string, string>, cities: Array<[string, string, number, string[]]> }>} */
    const countries = {};
    for (const iso2 of allowed) {
      countries[iso2] = { regions: {}, cities: [] };
    }

    // 解析 admin1CodesASCII.txt: CC.code\tname\tascii\tid
    const admin1Text = fs.readFileSync(admin1Path, 'utf8');
    for (const line of admin1Text.split(/\r?\n/)) {
      if (!line) continue;
      const cols = line.split('\t');
      if (cols.length < 2) continue;
      const dot = cols[0].indexOf('.');
      if (dot <= 0) continue;
      const iso2 = cols[0].slice(0, dot).toLowerCase();
      const code = cols[0].slice(dot + 1).trim();
      const name = cols[1].trim();
      if (!allowed.has(iso2) || !code || !name) continue;
      countries[iso2].regions[code] = name;
    }

    // 解压并解析 cities1000.txt
    console.log('解压并解析 cities1000.txt ...');
    const zipBuf = fs.readFileSync(citiesZipPath);
    const citiesText = extractFromZip(zipBuf, 'cities1000.txt').toString('utf8');

    // 按 (iso2, admin1, lowerName) 去重，保留人口更大的记录
    /** @type {Map<string, Map<string, [string, string, number, string[]]>>} */
    const dedup = new Map();
    for (const iso2 of allowed) dedup.set(iso2, new Map());

    for (const line of citiesText.split(/\r?\n/)) {
      if (!line) continue;
      const cols = line.split('\t');
      if (cols.length < 15) continue;
      const featureClass = cols[6];
      if (featureClass !== 'P' && featureClass !== 'A') continue;
      const iso2 = (cols[8] || '').toLowerCase();
      if (!allowed.has(iso2)) continue;
      const pop = Number(cols[14]);
      if (!Number.isFinite(pop) || pop < MIN_POPULATION) continue;
      const name = (cols[1] || '').trim();
      if (!name) continue;
      const admin1 = (cols[10] || '').trim();
      const aliases = extractCjkAliases(cols[3] || '');

      const byCountry = dedup.get(iso2);
      const key = `${admin1}\0${name.toLowerCase()}`;
      const prev = byCountry.get(key);
      if (!prev || pop > prev[2]) {
        byCountry.set(key, [admin1, name, pop, aliases]);
      } else if (prev[3].length < 4 && aliases.length > 0) {
        const merged = [...prev[3]];
        for (const a of aliases) {
          if (!merged.includes(a)) merged.push(a);
          if (merged.length >= 4) break;
        }
        prev[3] = merged;
      }
    }

    let totalCities = 0;
    let totalRegions = 0;
    for (const iso2 of allowed) {
      const list = Array.from(dedup.get(iso2).values());
      list.sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]));
      countries[iso2].cities = list;
      totalCities += list.length;
      totalRegions += Object.keys(countries[iso2].regions).length;
    }

    const payload = {
      source: GEONAMES_BASE,
      license: 'CC-BY-4.0 (GeoNames)',
      generatedAt: new Date().toISOString().slice(0, 10),
      countries,
    };

    const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const gzBuf = zlib.gzipSync(jsonBuf, { level: 9 });

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, gzBuf);

    console.log(
      `完成: ${OUT_FILE}\n` +
        `国家数: ${allowed.size}, 州/省数: ${totalRegions}, 城市数: ${totalCities}\n` +
        `原始 JSON: ${(jsonBuf.length / 1024).toFixed(1)} KB, gzip(9): ${(gzBuf.length / 1024).toFixed(1)} KB (${gzBuf.length} bytes)`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
