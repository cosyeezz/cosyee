import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { PlaceIndex } from './places.js';
import { AddressError, AddressService } from './service.js';

const tmpDirs: string[] = [];
/** 真实脚本文件：generate 会检查它存在，但测试里 runner 被替换，不会真的执行 Python */
const SCRIPT = path.join(process.cwd(), 'src', 'toolkit', 'assets', 'scripts', 'address.py');

function makeTempGzip(payload: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-places-test-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'places.json.gz');
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  fs.writeFileSync(file, gz);
  return file;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_DATA = {
  source: 'https://download.geonames.org/export/dump/',
  license: 'CC-BY-4.0 (GeoNames)',
  generatedAt: '2026-12-10',
  countries: {
    us: {
      regions: {
        TX: 'Texas',
        AK: 'Alaska',
        DE: 'Delaware',
        MT: 'Montana',
        NH: 'New Hampshire',
        OR: 'Oregon',
        CA: 'California',
      },
      cities: [
        ['TX', 'Austin', 964254, ['奥斯汀']],
        ['TX', 'Houston', 2325562, ['休斯敦']],
        ['TX', 'Dallas', 1345047, ['达拉斯']],
        ['OR', 'Portland', 652503, ['波特兰']],
        ['CA', 'Los Angeles', 3898747, ['洛杉矶']],
      ],
    },
    gb: {
      regions: {
        ENG: 'England',
        SCT: 'Scotland',
      },
      cities: [
        ['ENG', 'London', 8961989, ['伦敦']],
        ['ENG', 'Cambridge', 145700, ['剑桥']],
      ],
    },
  },
};

describe('PlaceIndex', () => {
  it('lists regions sorted by name and marks US tax-free states', async () => {
    const file = makeTempGzip(SAMPLE_DATA);
    const idx = new PlaceIndex(() => file);

    const usRegions = await idx.regions('US');
    expect(usRegions.map((r) => r.code)).toEqual(['AK', 'CA', 'DE', 'MT', 'NH', 'OR', 'TX']);

    const taxFreeCodes = usRegions.filter((r) => r.taxFree).map((r) => r.code);
    expect(taxFreeCodes).toEqual(['AK', 'DE', 'MT', 'NH', 'OR']);

    const tx = usRegions.find((r) => r.code === 'TX');
    expect(tx).toEqual({ code: 'TX', name: 'Texas' });
    expect('taxFree' in tx!).toBe(false);
  });

  it('queries cities by region code or case-insensitive name, sorted by population descending', async () => {
    const file = makeTempGzip(SAMPLE_DATA);
    const idx = new PlaceIndex(() => file);

    expect(await idx.cities('us', 'TX')).toEqual(['Houston', 'Dallas', 'Austin']);
    expect(await idx.cities('us', 'tx')).toEqual(['Houston', 'Dallas', 'Austin']);
    expect(await idx.cities('us', 'texas')).toEqual(['Houston', 'Dallas', 'Austin']);
    expect(await idx.cities('us', 'TEXAS')).toEqual(['Houston', 'Dallas', 'Austin']);
    expect(await idx.cities('gb', 'England')).toEqual(['London', 'Cambridge']);
  });

  it('returns empty array for unknown region or country', async () => {
    const file = makeTempGzip(SAMPLE_DATA);
    const idx = new PlaceIndex(() => file);

    expect(await idx.cities('us', 'NonExistent')).toEqual([]);
    expect(await idx.cities('zz', 'TX')).toEqual([]);
    expect(await idx.regions('zz')).toEqual([]);
  });

  it('caps cities per region at 200', async () => {
    const manyCities = Array.from({ length: 250 }, (_, i) => ['TX', `City${i}`, 10_000 + i, []]);
    const file = makeTempGzip({
      source: 'test',
      license: 'test',
      generatedAt: '2026-12-10',
      countries: { us: { regions: { TX: 'Texas' }, cities: manyCities } },
    });
    const idx = new PlaceIndex(() => file);

    const list = await idx.cities('us', 'TX');
    expect(list).toHaveLength(200);
    expect(list[0]).toBe('City249');
    expect(list[199]).toBe('City50');
  });

  it('loads and caches once across concurrent requests', async () => {
    const file = makeTempGzip(SAMPLE_DATA);
    let calls = 0;
    const idx = new PlaceIndex(() => {
      calls += 1;
      return file;
    });

    const [r1, r2, c1] = await Promise.all([idx.regions('us'), idx.regions('gb'), idx.cities('us', 'TX')]);
    expect(calls).toBe(1);
    expect(r1.length).toBe(7);
    expect(r2.length).toBe(2);
    expect(c1).toEqual(['Houston', 'Dallas', 'Austin']);
  });

  it('throws on missing or corrupt gzip file', async () => {
    const missing = new PlaceIndex(() => path.join(os.tmpdir(), 'definitely-missing-places-12345.json.gz'));
    await expect(missing.regions('us')).rejects.toThrow();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-places-corrupt-'));
    tmpDirs.push(dir);
    const corruptFile = path.join(dir, 'places.json.gz');
    fs.writeFileSync(corruptFile, Buffer.from('not-gzip-data'));
    const corrupt = new PlaceIndex(() => corruptFile);
    await expect(corrupt.regions('us')).rejects.toThrow();
  });
});

describe('AddressService.places', () => {
  it('handles empty iso2, unknown country (404), and valid cascade query', async () => {
    const file = makeTempGzip(SAMPLE_DATA);
    const svc = new AddressService({
      scriptPath: () => '',
      placesPath: () => file,
    });

    expect(await svc.places({})).toEqual({ regions: [], cities: [] });
    expect(await svc.places({ iso2: '   ' })).toEqual({ regions: [], cities: [] });

    await expect(svc.places({ iso2: 'zz' })).rejects.toMatchObject({
      status: 404,
      message: '没有该国家的地名数据',
    });

    const onlyRegions = await svc.places({ iso2: 'us' });
    expect(onlyRegions.regions.length).toBe(7);
    expect(onlyRegions.cities).toEqual([]);

    const withCities = await svc.places({ iso2: 'us', region: 'Texas' });
    expect(withCities.regions.length).toBe(7);
    expect(withCities.cities).toEqual(['Houston', 'Dallas', 'Austin']);
  });

  it('wraps missing data file error as AddressError(500)', async () => {
    const svc = new AddressService({
      scriptPath: () => '',
      placesPath: () => path.join(os.tmpdir(), 'missing-places-file-9999.json.gz'),
    });

    try {
      await svc.places({ iso2: 'us' });
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(AddressError);
      expect((e as AddressError).status).toBe(500);
    }
  });
});

describe('AddressService.generate 参数', () => {
  it('passes --cache-dir and --places to the python script', async () => {
    const file = makeTempGzip(SAMPLE_DATA);
    const calls: string[][] = [];
    const svc = new AddressService({
      scriptPath: () => SCRIPT,
      placesPath: () => file,
      cacheDir: () => 'C:/cache/address',
      platform: 'win32',
      runner: async (cmd, args) => {
        if (args.includes('--version')) return { code: 0, stdout: 'Python 3.12.0', stderr: '', timedOut: false } as never;
        calls.push([cmd, ...args]);
        return { code: 0, stdout: JSON.stringify({ ok: true, fields: {} }), stderr: '', timedOut: false } as never;
      },
    });

    await svc.generate({ country: 'us', region: 'Texas', city: 'Austin' });

    const ran = calls.at(-1)!;
    expect(ran).toContain('--cache-dir');
    expect(ran[ran.indexOf('--cache-dir') + 1]).toBe('C:/cache/address');
    expect(ran[ran.indexOf('--places') + 1]).toBe(file);
  });

  it('omits --places when the data file is missing', async () => {
    const calls: string[][] = [];
    const svc = new AddressService({
      scriptPath: () => SCRIPT,
      placesPath: () => path.join(os.tmpdir(), 'missing-places-file-8888.json.gz'),
      cacheDir: () => 'C:/cache/address',
      platform: 'win32',
      runner: async (cmd, args) => {
        if (args.includes('--version')) return { code: 0, stdout: 'Python 3.12.0', stderr: '', timedOut: false } as never;
        calls.push([cmd, ...args]);
        return { code: 0, stdout: JSON.stringify({ ok: true, fields: {} }), stderr: '', timedOut: false } as never;
      },
    });

    await svc.generate({ country: 'us' });

    expect(calls.at(-1)).not.toContain('--places');
  });
});
