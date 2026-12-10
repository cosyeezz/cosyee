// 工具箱「测试地址」服务：调内置 toolkit 的 address.py（仅标准库 Python），把 JSON 结果交给面板。
// Nominatim 公共实例限速 1 req/s，所以所有请求串行排队；Python 解释器首次探测后缓存。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressCountry, AddressGenerateInput, AddressPlaceList, AddressRecord } from '@cosyee/shared';
import { factoryDir } from '../skillAssets.js';
import { runProcess, type ProcResult } from '../video/proc.js';
import { PlaceIndex } from './places.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function defaultPlacesPath(): string {
  const dir = factoryDir('address');
  return path.join(dir ?? path.join(HERE, 'assets'), 'places.json.gz');
}

export interface AddressServiceOptions {
  /** 渲染后的 script 绝对路径：<数据目录>/claude-plugin/skills/toolkit/scripts/address.py */
  scriptPath: () => string;
  /** 离线地名表 places.json.gz 路径（默认从出厂 assets 目录定位；测试可注入） */
  placesPath?: () => string;
  /** Nominatim 结果本地缓存目录（默认 <数据目录>/cache/address；测试可注入） */
  cacheDir?: () => string;
  /** 测试替换用 */
  runner?: (cmd: string, args: string[], o: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<ProcResult>;
  platform?: NodeJS.Platform;
}

export class AddressError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'AddressError';
  }
}

interface PythonSpec {
  cmd: string;
  args: string[];
}

const RUN_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 8_000;
const COUNTRIES_TTL_MS = 60 * 60_000;

export class AddressService {
  private chain: Promise<unknown> = Promise.resolve();
  private pythonCache: Promise<PythonSpec | null> | null = null;
  private countriesCache: { at: number; items: AddressCountry[] } | null = null;
  private readonly run: NonNullable<AddressServiceOptions['runner']>;
  private readonly platform: NodeJS.Platform;
  private readonly placeIndex: PlaceIndex;

  constructor(private readonly o: AddressServiceOptions) {
    this.run =
      o.runner ??
      ((cmd, args, opt) => runProcess(cmd, args, { timeoutMs: opt.timeoutMs, env: opt.env }));
    this.platform = o.platform ?? process.platform;
    this.placeIndex = new PlaceIndex(o.placesPath ?? defaultPlacesPath);
  }

  /** 生成 1..N 条地址（内部串行，并发调用排队） */
  generate(input: AddressGenerateInput): Promise<AddressRecord[]> {
    const runIt = async () => {
      const country = (input.country || '').trim();
      if (!country) throw new AddressError(400, '缺少国家');
      const count = Math.min(3, Math.max(1, Math.round(Number(input.count) || 1)));
      const python = await this.python();
      if (!python) {
        throw new AddressError(
          500,
          '没有可用的 Python 3',
          '本机需要 Python 3 才能生成测试地址；也可以直接在对话里让模型用 toolkit 的 address 子技能取地址。',
        );
      }
      const script = this.o.scriptPath();
      if (!fs.existsSync(script)) {
        throw new AddressError(500, '地址脚本还没渲染到插件目录', '请在组件面板里更新内置组件，或重启服务后重试。');
      }
      const args = [
        ...python.args,
        '-I',
        script,
        '--json',
        '--country',
        country,
        '--count',
        String(count),
        '--timeout',
        '25',
      ];
      const region = (input.region || '').trim();
      const city = (input.city || '').trim();
      if (region) args.push('--region', region);
      if (city) args.push('--city', city);
      // 联网取到的 Nominatim 结果在本地留一份，同样的查询 30 天内不再联网
      const cacheDir = this.o.cacheDir?.();
      if (cacheDir) args.push('--cache-dir', cacheDir);
      // 只选国家时脚本从离线表自动挑地区 + 城市，需要把随包地名表路径告诉它
      const placesPath = this.o.placesPath ? this.o.placesPath() : defaultPlacesPath();
      if (placesPath && fs.existsSync(placesPath)) args.push('--places', placesPath);
      if (input.phone === false) args.push('--no-phone');
      if (input.email === false) args.push('--no-email');
      if (input.gender) args.push('--gender', input.gender);
      const name = (input.name || '').trim();
      if (name) args.push('--name', name);

      const r = await this.run(python.cmd, args, {
        timeoutMs: RUN_TIMEOUT_MS,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      return this.parseRun(r);
    };
    const next = this.chain.then(runIt, runIt);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** 国家下拉（脚本内置表，不联网；缓存 1 小时） */
  countries(): Promise<AddressCountry[]> {
    const now = Date.now();
    if (this.countriesCache && now - this.countriesCache.at < COUNTRIES_TTL_MS) {
      return Promise.resolve(this.countriesCache.items);
    }
    const runIt = async () => {
      const python = await this.python();
      if (!python) throw new AddressError(500, '没有可用的 Python 3', '本机需要 Python 3 才能列出国家表。');
      const script = this.o.scriptPath();
      if (!fs.existsSync(script)) throw new AddressError(500, '地址脚本还没渲染到插件目录', '请更新内置组件后重试。');
      const r = await this.run(python.cmd, [...python.args, '-I', script, '--list-countries'], {
        timeoutMs: PROBE_TIMEOUT_MS * 2,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (r.code !== 0) throw new AddressError(502, lastLine(r.stderr) || `脚本退出码 ${r.code}`);
      try {
        const items = JSON.parse(r.stdout) as AddressCountry[];
        this.countriesCache = { at: Date.now(), items };
        return items;
      } catch {
        throw new AddressError(502, '国家表解析失败');
      }
    };
    return runIt();
  }

  /** 离线地名表级联查询（州/省 + 城市，不联网，首次读取后内存缓存） */
  async places(input: { iso2?: string; region?: string }): Promise<AddressPlaceList> {
    const iso2 = (input.iso2 || '').trim().toLowerCase();
    if (!iso2) return { regions: [], cities: [] };
    try {
      if (!(await this.placeIndex.hasCountry(iso2))) {
        throw new AddressError(404, '没有该国家的地名数据');
      }
      const regions = await this.placeIndex.regions(iso2);
      const region = (input.region || '').trim();
      const cities = region ? await this.placeIndex.cities(iso2, region) : [];
      return { regions, cities };
    } catch (err) {
      if (err instanceof AddressError) throw err;
      throw new AddressError(500, err instanceof Error ? err.message : '离线地名数据加载失败');
    }
  }

  private parseRun(r: ProcResult): AddressRecord[] {
    if (r.timedOut) throw new AddressError(504, '生成超时（Nominatim 较慢或被限流）', '稍后重试，或换一个小一点的城市。');
    const out = r.stdout.trim();
    if (r.code !== 0) {
      // 脚本失败时 --json 仍会往 stdout 打 {ok:false,...}；没有就退回 stderr
      const fail = safeJson(out);
      if (fail && fail.ok === false) {
        throw new AddressError(400, String(fail.error || '生成失败'), typeof fail.hint === 'string' ? fail.hint : undefined);
      }
      throw new AddressError(502, lastLine(r.stderr) || `脚本退出码 ${r.code}`);
    }
    const data = safeJson(out);
    if (!data) throw new AddressError(502, '脚本输出不是合法 JSON');
    if (data.ok === false) {
      throw new AddressError(400, String(data.error || '生成失败'), typeof data.hint === 'string' ? data.hint : undefined);
    }
    if (Array.isArray((data as { items?: unknown }).items)) return (data as { items: AddressRecord[] }).items;
    return [data as unknown as AddressRecord];
  }

  /** Windows 依次试 py -3 / python3 / python；其它平台试 python3 / python。结果缓存（含失败）。 */
  private python(): Promise<PythonSpec | null> {
    if (!this.pythonCache) this.pythonCache = this.probePython();
    return this.pythonCache;
  }

  private async probePython(): Promise<PythonSpec | null> {
    const specs: PythonSpec[] =
      this.platform === 'win32'
        ? [
            { cmd: 'py', args: ['-3'] },
            { cmd: 'python3', args: [] },
            { cmd: 'python', args: [] },
          ]
        : [
            { cmd: 'python3', args: [] },
            { cmd: 'python', args: [] },
          ];
    for (const spec of specs) {
      try {
        const r = await this.run(spec.cmd, [...spec.args, '--version'], { timeoutMs: PROBE_TIMEOUT_MS });
        if (r.code === 0 && /\bPython 3\./i.test(r.stdout + r.stderr)) return spec;
      } catch {
        // 命令不存在等：试下一个
      }
    }
    return null;
  }
}

function safeJson(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1]!.slice(0, 300) : '';
}
