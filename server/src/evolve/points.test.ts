import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeObjectDir,
  encodeObjectDir,
  factoryGrowthDir,
  kindOfPoint,
  parsePointDecl,
  PointRegistry,
  pointOfKind,
  readGrowthConfig,
  SYS_POINTS,
  type ValidateCtx,
} from './points.js';

let tmp: string;
let factory: string;
let user: string;
const logs: string[] = [];

const ctx = (extra: Partial<ValidateCtx> = {}): ValidateCtx => ({
  targets: () => ['skill:cosyee:hello', 'agent:research'],
  isTarget: (t) => ['skill:cosyee:hello', 'agent:research'].includes(t),
  workspaceRoot: tmp,
  ...extra,
});

function writePoints(layerDir: string, objectId: string, points: unknown[]): void {
  const d = path.join(layerDir, encodeObjectDir(objectId));
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'points.json'), JSON.stringify({ points }));
}

const goodPoint = (id = 'hello.miss', extra: Record<string, unknown> = {}) => ({
  id,
  trigger: '3 轮未命中',
  fields: [
    { name: 'query', required: true, validator: 'non_empty' },
    { name: 'found', required: false, validator: 'path_exists' },
  ],
  dedupe: ['query'],
  footer: '',
  ...extra,
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-points-'));
  factory = path.join(tmp, 'factory');
  user = path.join(tmp, 'user');
  fs.mkdirSync(factory);
  fs.mkdirSync(user);
  logs.length = 0;
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const registry = () => new PointRegistry({ factoryDir: factory, userDir: user, log: (m) => logs.push(m) });

describe('对象 id ↔ 目录名', () => {
  it('冒号编码成 __ 且可逆', () => {
    for (const id of ['skill:cosyee:hello', 'skill:user:my-skill', 'agent:research', 'delegate:guidance']) {
      const dir = encodeObjectDir(id);
      expect(dir).not.toContain(':');
      expect(decodeObjectDir(dir)).toBe(id);
    }
    expect(encodeObjectDir('skill:cosyee:hello')).toBe('skill__cosyee__hello');
  });

  it('含 __ 或 Windows 非法字符的 id 拒绝编码；非对象目录名解码为 null', () => {
    expect(() => encodeObjectDir('skill:user:a__b')).toThrow();
    expect(() => encodeObjectDir('skill:user:a/b')).toThrow();
    expect(() => encodeObjectDir('skill:user:a*')).toThrow();
    expect(() => encodeObjectDir('')).toThrow();
    expect(decodeObjectDir('config.json')).toBeNull();
    expect(decodeObjectDir('__x')).toBeNull();
  });
});

describe('内置点与出厂声明', () => {
  it('出厂 growth 目录能被找到：hello.miss 声明与默认只纳入 hello', () => {
    const dir = factoryGrowthDir();
    expect(dir).not.toBeNull();
    const reg = new PointRegistry({ factoryDir: dir });
    const miss = reg.get('hello.miss')!;
    expect(miss.owner).toBe('skill:cosyee:hello');
    expect(miss.dedupe).toEqual(['query']);
    expect(miss.fields.map((f) => [f.name, f.required, f.validator])).toEqual([
      ['query', true, 'non_empty'],
      ['walked', false, 'non_empty'],
      ['found', false, 'path_exists'],
    ]);
    expect(miss.footer).toContain('{{W}} miss --query');
    expect(readGrowthConfig({ factoryDir: dir }).included).toEqual(['skill:cosyee:hello']);
  });

  it('全部 sys.* 与 exec_issue 内置；sys.* 不在可上报列表里', () => {
    const reg = new PointRegistry();
    for (const id of Object.keys(SYS_POINTS)) expect(reg.get(id)?.sys).toBe(true);
    for (const id of [
      'sys.slow_call', 'sys.stuck', 'sys.timeout', 'sys.repeat_cmd', 'sys.retry_loop', 'sys.long_context', 'sys.long_job',
      'sys.orphan', 'sys.redelegated', 'sys.out_of_scope', 'sys.job_error', 'sys.memory_backlog', 'sys.invalid_override',
      'sys.empty_job', 'sys.tab_conflict',
    ]) {
      expect(reg.get(id)?.dedupe).toEqual(['title']);
    }
    expect(reg.reportable()).toEqual(['exec_issue']);
  });

  it('kind ↔ 点的映射', () => {
    expect(pointOfKind('slow_call')).toBe('sys.slow_call');
    expect(pointOfKind('kb_miss')).toBe('hello.miss');
    expect(pointOfKind('other')).toBeNull();
    expect(kindOfPoint('sys.job_error')).toBe('job_error');
    expect(kindOfPoint('hello.miss')).toBe('kb_miss');
    expect(kindOfPoint('sys.memory_backlog')).toBe('other');
    expect(kindOfPoint('exec_issue')).toBe('other');
  });
});

describe('声明加载', () => {
  it('用户层同 id 的点覆盖出厂层；两层的其余点都保留', () => {
    writePoints(factory, 'skill:cosyee:hello', [goodPoint('hello.miss'), goodPoint('hello.other')]);
    writePoints(user, 'skill:cosyee:hello', [goodPoint('hello.miss', { trigger: '用户改过' })]);
    const reg = registry();
    expect(reg.get('hello.miss')!.trigger).toBe('用户改过');
    expect(reg.get('hello.other')!.trigger).toBe('3 轮未命中');
    expect(logs).toEqual([]);
  });

  it('声明里出现未知校验器：该点加载失败并记日志，不影响其他点', () => {
    writePoints(factory, 'skill:cosyee:hello', [
      goodPoint('hello.bad', { fields: [{ name: 'q', required: true, validator: 'regex', arg: '.*' }], dedupe: ['q'] }),
      goodPoint('hello.ok'),
    ]);
    const reg = registry();
    expect(reg.get('hello.bad')).toBeUndefined();
    expect(reg.get('hello.ok')).toBeDefined();
    expect(logs.join('\n')).toContain('未知校验器 regex');
    expect(parsePointDecl({ ...goodPoint('a.b'), fields: [{ name: 'x', required: true, validator: 'eval' }], dedupe: ['x'] }, 'o')).toContain('未知校验器');
  });

  it('不合法声明被跳过：sys.* 保留、与内置重名、dedupe 引用未声明字段、坏 JSON', () => {
    writePoints(factory, 'skill:cosyee:hello', [
      goodPoint('sys.hacked'),
      goodPoint('exec.issue_x', { dedupe: ['nope'] }),
      goodPoint('hello.ok'),
    ]);
    const bad = path.join(factory, encodeObjectDir('agent:research'));
    fs.mkdirSync(bad);
    fs.writeFileSync(path.join(bad, 'points.json'), '{ not json');
    const reg = registry();
    expect(reg.get('sys.hacked')).toBeUndefined();
    expect(reg.get('exec.issue_x')).toBeUndefined();
    expect(reg.get('hello.ok')).toBeDefined();
    expect(logs.length).toBeGreaterThanOrEqual(3);
  });
});

describe('纳入名单 config.json', () => {
  it('用户层整体覆盖出厂层；用户层缺失 / 损坏时用出厂层', () => {
    fs.writeFileSync(path.join(factory, 'config.json'), JSON.stringify({ version: 1, included: ['skill:cosyee:hello'] }));
    const log = (m: string) => logs.push(m);
    expect(readGrowthConfig({ factoryDir: factory, userDir: user, log }).included).toEqual(['skill:cosyee:hello']);
    fs.writeFileSync(path.join(user, 'config.json'), JSON.stringify({ version: 1, included: ['skill:cosyee:hello', 'skill:user:x'] }));
    expect(readGrowthConfig({ factoryDir: factory, userDir: user, log }).included).toEqual(['skill:cosyee:hello', 'skill:user:x']);
    fs.writeFileSync(path.join(user, 'config.json'), '{ bad');
    expect(readGrowthConfig({ factoryDir: factory, userDir: user, log }).included).toEqual(['skill:cosyee:hello']);
    expect(logs.length).toBe(1);
    expect(readGrowthConfig({ log }).included).toEqual([]);
  });
});

describe('validate：4 种内置校验器与入口规则', () => {
  const reg = (): PointRegistry => {
    writePoints(factory, 'skill:cosyee:hello', [
      goodPoint('hello.miss'),
      {
        id: 'hello.kinds',
        trigger: 't',
        fields: [
          { name: 'mode', required: true, validator: 'enum', arg: ['a', 'b'] },
          { name: 'note', required: false, validator: 'length', arg: 5 },
        ],
        dedupe: ['mode'],
        footer: '',
      },
    ]);
    return registry();
  };

  it('sys.* 一律拒绝；未知点列出可选项', () => {
    const r = reg();
    const sys = r.validate('sys.slow_call', {}, ctx());
    expect(sys.ok).toBe(false);
    expect(!sys.ok && sys.error).toContain('系统信号');
    const unknown = r.validate('nope.x', {}, ctx());
    expect(!unknown.ok && unknown.error).toMatch(/可选: .*exec_issue.*hello\.miss/);
    expect(r.validate(undefined, {}, ctx()).ok).toBe(false);
  });

  it('必填、未知字段、非字符串', () => {
    const r = reg();
    expect(r.validate('hello.miss', {}, ctx())).toMatchObject({ ok: false });
    expect(r.validate('hello.miss', { query: 'q', zzz: '1' }, ctx())).toMatchObject({ ok: false });
    expect(r.validate('hello.miss', { query: 1 }, ctx())).toMatchObject({ ok: false });
    expect(r.validate('hello.miss', { query: '   ' }, ctx())).toMatchObject({ ok: false });
    expect(r.validate('hello.miss', { query: ' q ' }, ctx())).toMatchObject({ ok: true, fields: { query: 'q' } });
  });

  it('path_exists：相对工作区根目录解析，每行都要存在', () => {
    const r = reg();
    fs.writeFileSync(path.join(tmp, 'a.ts'), '');
    fs.writeFileSync(path.join(tmp, 'b.ts'), '');
    expect(r.validate('hello.miss', { query: 'q', found: 'a.ts\nb.ts' }, ctx()).ok).toBe(true);
    const miss = r.validate('hello.miss', { query: 'q', found: 'a.ts\nnope.ts' }, ctx());
    expect(!miss.ok && miss.error).toContain('路径不存在: nope.ts');
    expect(r.validate('hello.miss', { query: 'q', found: path.join(tmp, 'a.ts') }, ctx()).ok).toBe(true);
    const noRoot = r.validate('hello.miss', { query: 'q', found: 'a.ts' }, ctx({ workspaceRoot: null }));
    expect(noRoot.ok).toBe(false);
  });

  it('enum / length', () => {
    const r = reg();
    expect(r.validate('hello.kinds', { mode: 'a', note: '12345' }, ctx()).ok).toBe(true);
    const bad = r.validate('hello.kinds', { mode: 'c' }, ctx());
    expect(!bad.ok && bad.error).toContain('a / b');
    const long = r.validate('hello.kinds', { mode: 'a', note: '123456' }, ctx());
    expect(!long.ok && long.error).toContain('超过 5 字');
  });

  it('exec_issue：target 必须是已登记对象，填错时列出可选项；what / evidence 非空限长', () => {
    const r = reg();
    const ok = { target: 'agent:research', what: '现象', evidence: '命令与输出' };
    expect(r.validate('exec_issue', ok, ctx()).ok).toBe(true);
    const bad = r.validate('exec_issue', { ...ok, target: 'skill:cosyee:nope' }, ctx());
    expect(!bad.ok && bad.error).toContain('不是已登记对象');
    expect(!bad.ok && bad.error).toContain('skill:cosyee:hello, agent:research');
    expect(r.validate('exec_issue', { ...ok, what: '' }, ctx()).ok).toBe(false);
    expect(r.validate('exec_issue', { ...ok, evidence: undefined }, ctx()).ok).toBe(false);
    expect(r.validate('exec_issue', { ...ok, what: 'x'.repeat(301) }, ctx()).ok).toBe(false);
    expect(r.validate('exec_issue', { ...ok, evidence: 'x'.repeat(2001) }, ctx()).ok).toBe(false);
    expect(r.validate('exec_issue', { ...ok, title: 't' }, ctx()).ok).toBe(false);
  });

  it('dedupeParts：声明字段取值；sys 与未登记的点用标题', () => {
    const r = reg();
    expect(r.dedupeParts('hello.miss', { query: 'Q' }, '标题')).toEqual(['Q']);
    expect(r.dedupeParts('exec_issue', { what: 'W', target: 't' }, '标题')).toEqual(['W']);
    expect(r.dedupeParts('sys.slow_call', undefined, '标题')).toEqual(['标题']);
    expect(r.dedupeParts('unknown.p', { a: '1' }, '标题')).toEqual(['标题']);
  });
});

vi.stubGlobal('console', console);
