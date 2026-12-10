// 离线地名表读取模块：加载 server/src/address/assets/places.json.gz（GeoNames 数据）并缓存。
// 不在模块顶部做任何 IO；首次查询时按需解压，并发请求共用同一个加载 Promise。
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import type { AddressPlaceList, AddressRegion } from '@cosyee/shared';

export type { AddressPlaceList, AddressRegion };

/** 美国无州级销售税的五个州（Alaska, Delaware, Montana, New Hampshire, Oregon） */
const US_TAX_FREE_STATES = new Set(['AK', 'DE', 'MT', 'NH', 'OR']);

const MAX_CITIES = 200;

/** places.json.gz 里的原始城市元组：[admin1Code, name, population, cjkAliases] */
type RawCityTuple = [string, string, number, string[]];

interface RawCountryPlaces {
  regions: Record<string, string>;
  cities: RawCityTuple[];
}

interface RawPlacesFile {
  source: string;
  license: string;
  generatedAt: string;
  countries: Record<string, RawCountryPlaces>;
}

interface ParsedCountry {
  regions: AddressRegion[];
  /** 小写 code 或小写 name → 原始 admin1 code */
  regionLookup: Map<string, string>;
  /** 原始 admin1 code → 按人口降序的城市名列表（已截断到 MAX_CITIES） */
  citiesByCode: Map<string, string[]>;
}

export class PlaceIndex {
  private loadPromise: Promise<Map<string, ParsedCountry>> | null = null;

  constructor(private readonly assetPath: () => string) {}

  async hasCountry(iso2: string): Promise<boolean> {
    const key = iso2.trim().toLowerCase();
    if (!key) return false;
    const data = await this.load();
    return data.has(key);
  }

  async regions(iso2: string): Promise<AddressRegion[]> {
    const key = iso2.trim().toLowerCase();
    if (!key) return [];
    const data = await this.load();
    return data.get(key)?.regions ?? [];
  }

  async cities(iso2: string, region: string): Promise<string[]> {
    const key = iso2.trim().toLowerCase();
    const reg = region.trim().toLowerCase();
    if (!key || !reg) return [];
    const data = await this.load();
    const country = data.get(key);
    if (!country) return [];
    const code = country.regionLookup.get(reg);
    if (!code) return [];
    return country.citiesByCode.get(code) ?? [];
  }

  private load(): Promise<Map<string, ParsedCountry>> {
    if (!this.loadPromise) {
      this.loadPromise = this.readAndParse().catch((err) => {
        this.loadPromise = null;
        throw err;
      });
    }
    return this.loadPromise;
  }

  private async readAndParse(): Promise<Map<string, ParsedCountry>> {
    const file = this.assetPath();
    if (!file) throw new Error('地名数据文件路径为空');
    let gz: Buffer;
    try {
      gz = await fs.readFile(file);
    } catch (err) {
      throw new Error(`读取地名数据文件失败 (${file}): ${err instanceof Error ? err.message : String(err)}`);
    }
    let parsed: RawPlacesFile;
    try {
      const json = zlib.gunzipSync(gz).toString('utf8');
      parsed = JSON.parse(json) as RawPlacesFile;
    } catch (err) {
      throw new Error(`解压或解析地名数据失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.countries || typeof parsed.countries !== 'object') {
      throw new Error('地名数据格式无效：缺少 countries 字段');
    }

    const index = new Map<string, ParsedCountry>();
    for (const [rawIso2, entry] of Object.entries(parsed.countries)) {
      const iso2 = rawIso2.toLowerCase();
      const regionLookup = new Map<string, string>();
      const regions: AddressRegion[] = [];
      const rawRegions = entry?.regions ?? {};
      for (const [code, name] of Object.entries(rawRegions)) {
        const item: AddressRegion =
          iso2 === 'us' && US_TAX_FREE_STATES.has(code.toUpperCase())
            ? { code, name, taxFree: true }
            : { code, name };
        regions.push(item);
        regionLookup.set(code.toLowerCase(), code);
        regionLookup.set(name.toLowerCase(), code);
      }
      regions.sort((a, b) => a.name.localeCompare(b.name, 'en'));

      const citiesByCode = new Map<string, string[]>();
      const rawCities = Array.isArray(entry?.cities) ? entry.cities : [];
      // 原始数据已按人口降序排，但为防测试数据未排序，按人口降序排一次
      const sorted = [...rawCities].sort((a, b) => (Number(b[2]) || 0) - (Number(a[2]) || 0));
      for (const tuple of sorted) {
        const code = tuple[0];
        const name = tuple[1];
        if (!code || !name) continue;
        let list = citiesByCode.get(code);
        if (!list) {
          list = [];
          citiesByCode.set(code, list);
        }
        if (list.length < MAX_CITIES) {
          list.push(name);
        }
      }

      index.set(iso2, { regions, regionLookup, citiesByCode });
    }
    return index;
  }
}
