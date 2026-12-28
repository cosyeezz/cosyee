import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { MAIN_ENGINE_IDS, supportsVm } from '@cosyee/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  compareRuleR1,
  compareRuleR2,
  compareRuleR3,
  compareRuleR4,
  compareRuleR5,
  compareRuleR6,
  formatRuleDiff,
  loadExceptions,
  shrinkExceptions,
  sortExceptions,
  type ArchitectureExceptions,
} from './architecture/exceptions.ts';
import { isR3EntryFile, isR3ForbiddenTarget } from './architecture/rules.ts';
import {
  scanArchitecture,
  scanR2InSourceFile,
  scanR4InFile,
  type R4Hit,
  scanR5InSourceFile,
  scanR5ShadowInterfacesInSourceFile,
  type ArchitectureScanResult,
  type R2Hit,
  type R5Hit,
  type R5ShadowInterfaceHit,
} from './architecture/scanner.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const exceptionsPath = path.join(here, 'architecture/exceptions.json');

// 既检查数组/Set、对象键，也检查顺序不同的短路比较；名单随登记表变化。
function duplicateVmLists(source: string): number[] {
  const sf = ts.createSourceFile('vm.ts', source, ts.ScriptTarget.Latest, true);
  const groups = [true, false].map(vm => MAIN_ENGINE_IDS.filter(id => supportsVm(id) === vm).sort().join(','));
  const lines: number[] = [];
  function visit(node: ts.Node) {
    let names: string[] = [];
    if (ts.isArrayLiteralExpression(node)) names = node.elements.filter(ts.isStringLiteral).map(e => e.text);
    if (ts.isObjectLiteralExpression(node)) names = node.properties.flatMap(p =>
      p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : []);
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)) {
      const collect = (n: ts.Node) => {
        if (ts.isStringLiteral(n)) names.push(n.text);
        else if (ts.isBinaryExpression(n) || ts.isParenthesizedExpression(n)) ts.forEachChild(n, collect);
      };
      collect(node);
    }
    if (names.length > 1 && groups.includes(names.sort().join(','))) lines.push(sf.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return lines;
}

it('账号位置、拓扑和浏览器身份不得另列虚拟机或本机引擎', () => {
  const vm = MAIN_ENGINE_IDS.filter(supportsVm).reverse();
  expect(duplicateVmLists(`new Set(${JSON.stringify(vm)})`)).toEqual([1]);
  expect(duplicateVmLists(`const labels = {${vm.map(id => `${id}: 1`)}}`)).toEqual([1]);
  expect(duplicateVmLists(vm.map(id => `type === '${id}'`).join(' || '))).toEqual([1]);
  for (const dir of ['accounts', 'egress', 'browser']) {
    for (const name of fs.readdirSync(path.join(here, dir), { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
      expect(duplicateVmLists(fs.readFileSync(path.join(here, dir, name), 'utf8')), `${dir}/${name}`).toEqual([]);
    }
  }
  const server = fs.readFileSync(path.join(here, 'server.ts'), 'utf8');
  const catalog = server.match(/topologySources\.accounts = async \(\) => \{([\s\S]*?)\n  \};/)?.[1];
  expect(catalog).toContain('accountSnapshots.topologyAccounts()');
  expect(catalog).not.toMatch(/\.list\(|directOnly|unsupported|groupLabel/);
});

/** 在内存中构建微型 TypeScript Program，避免向 server/src 写入任何探针文件 */
function createInMemoryProgram(files: Record<string, string>): {
  program: ts.Program;
  checker: ts.TypeChecker;
} {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    strict: true,
    noLib: true,
  };
  const normFiles = new Map<string, string>();
  // 极简内置类型声明，支撑 Array/Set/Record/Object.assign 的类型检查
  const miniLib = `
    interface Array<T> {
      includes(searchElement: T): boolean;
      push(...items: T[]): number;
      splice(start: number, deleteCount?: number): T[];
    }
    interface ReadonlyArray<T> { includes(searchElement: T): boolean; }
    interface Set<T> { has(value: T): boolean; add(value: T): this; delete(value: T): boolean; }
    interface ReadonlySet<T> { has(value: T): boolean; }
    interface Map<K, V> { set(key: K, value: V): this; delete(key: K): boolean; get(key: K): V | undefined; }
    type Record<K extends keyof any, T> = { [P in K]: T };
    type Pick<T, K extends keyof T> = { [P in K]: T[P] };
    interface ObjectConstructor {
      assign<T extends {}, U>(target: T, source: U): T & U;
      keys(o: object): string[];
    }
    declare var Object: ObjectConstructor;
  `;
  normFiles.set('/__mini_lib__.d.ts', miniLib);
  for (const [k, v] of Object.entries(files)) normFiles.set(k, v);

  const host: ts.CompilerHost = {
    getSourceFile: (fileName, languageVersion) => {
      const content = normFiles.get(fileName);
      if (content === undefined) return undefined;
      return ts.createSourceFile(fileName, content, languageVersion, true);
    },
    writeFile: () => {},
    getDefaultLibFileName: () => '/__mini_lib__.d.ts',
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: f => f,
    getCurrentDirectory: () => '/',
    getNewLine: () => '\n',
    fileExists: f => normFiles.has(f),
    readFile: f => normFiles.get(f),
    directoryExists: () => true,
    getDirectories: () => [],
  };
  const program = ts.createProgram([...normFiles.keys()], options, host);
  return { program, checker: program.getTypeChecker() };
}

describe('架构边界与依赖方向检查', () => {
  let scan!: ArchitectureScanResult;
  let exceptions!: ArchitectureExceptions;

  beforeAll(() => {
    scan = scanArchitecture(repoRoot, {
      collectR5WithAllowedOwnersFor: ['server/src/toolProfiles.ts'],
    });
    exceptions = loadExceptions(exceptionsPath);
    console.info(
      `[architecture] scan timings: program=${scan.timingsMs.program}ms, scan=${scan.timingsMs.scan}ms, total=${scan.timingsMs.total}ms`,
    );
  }, 120_000);

  it('R1: engine/adapters 与 engine/runtime 不得新增对 engine/ 以外 server/src 的引用', () => {
    const diff = compareRuleR1(scan, exceptions);
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
  });

  it('R2: engine/adapters 与 engine/runtime 不得新增按 SessionKind 分支的判断', () => {
    const diff = compareRuleR2(scan, exceptions);
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
  });

  it('会话入口没有独立的引擎写旁路；运行层保留内部能力', () => {
    const source = (file: string) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
    for (const file of ['server/src/http.ts', 'server/src/server.ts', 'server/src/claude/manager.ts',
      'server/src/engine/consumers/routes.ts', 'server/src/collab/executor.ts', 'server/src/collab/sessionMsg.ts',
      'server/src/scheduler/tasks.ts', 'web/src/engine/client.ts']) {
      const text = source(file);
      expect.soft(text, file).not.toMatch(/\.invoke\s*\(|\brunner\s*\.setConfig\s*\(|\bsession\s*\.\s*(?:configure|send)\s*\(|\b(?:runTurn|openSession)\s*\(/);
      expect(text, file).not.toMatch(/\b(?:deliverScheduledTurn|deliverSessionMessage|startPeerTurn|cancelPeerTurn|deliverPeerQueue|executeAgent)\b/);
    }
    for (const file of ['server/src/engine/consumers/routes.ts', 'web/src/engine/client.ts', 'shared/src/engine/api.ts']) {
      expect.soft(source(file), file).not.toMatch(/\binvoke\b|\.rewind\s*\(/);
    }
    expect(source('server/src/engine/contract.ts')).toMatch(/\binvoke\s*[<(]/);
    expect(source('server/src/http.ts')).toContain('deps.manager.rewindSession(');
    expect(source('server/src/claude/manager.ts')).not.toMatch(/case\s+['"]config['"]\s*:/);
    const mailbox = source('server/src/session/mailbox.ts');
    const dispatch = mailbox.slice(mailbox.indexOf('private dispatch('), mailbox.indexOf('private async attemptEngine('));
    expect(dispatch.match(/\.deliver\(/g)).toHaveLength(2);
    expect(mailbox.replace(dispatch, '')).not.toMatch(/\.deliver\(/);
    expect(fs.existsSync(path.join(here, 'scheduler/executors/agent.ts'))).toBe(false);
  });

  it('R3: http/ws/路由入口不得直接引用 session/transcripts.ts 或引擎存储', () => {
    const diff = compareRuleR3(scan, exceptions);
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
  });

  it('R4: 按引擎名字面量判断的次数只许减少、不许增加', () => {
    const diff = compareRuleR4(scan, exceptions);
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
  });

  it('R4L: 直接用引擎名数组或 Set 判断的次数独立缩减', () => {
    const diff = compareRuleR4(scan, exceptions, 'R4L');
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
    const hit = { file: 'web/src/extra.ts', line: 1, engine: 'agy', snippet: "['agy'].includes(id)" };
    expect(shrinkExceptions({ ...scan, r4l: [...scan.r4l, hit] }, exceptions).ok).toBe(false);
    const shrunk = shrinkExceptions({ ...scan, r4l: [] }, exceptions);
    expect(shrunk).toMatchObject({ ok: true, next: { R4: exceptions.R4, R4L: [] } });
  });

  it('R5: 同一事实的写入口只许收口、不许新增', () => {
    const diff = compareRuleR5(scan, exceptions);
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
    expect(
      scan.r5ShadowInterfaces,
      '不得另起独立接口声明 PersistedState 按会话字典字段，应使用 Pick<PersistedState, ...>',
    ).toEqual([]);
  });

  it('R5: includeAllowedOwners 时可识别 toolProfiles.ts 对 sessionProfiles 的全部写入', () => {
    const hits = (scan.r5WithAllowedOwners ?? []).filter(
      h => h.file === 'server/src/toolProfiles.ts' && h.field === 'sessionProfiles',
    );
    expect(hits.length).toBeGreaterThanOrEqual(4);
    const snippets = hits.map(h => h.snippet);
    expect(snippets.some(s => s.includes('delete this.state.sessionProfiles['))).toBe(true);
    expect(snippets.some(s => s.includes('map[sessionId] = profileId'))).toBe(true);
    expect(snippets.some(s => s.includes('delete map['))).toBe(true);
  });

  it('R6: server/src 不得新增从真实生产入口不可达的文件', () => {
    const diff = compareRuleR6(scan, exceptions);
    expect(diff.added.length + diff.stale.length, formatRuleDiff(diff)).toBe(0);
  });

  it('exceptions.json 按规则与文件排序，且各规则原因均非空', () => {
    expect(exceptions).toEqual(sortExceptions(exceptions));
    for (const e of exceptions.R1) expect(e.reason.trim().length, `R1 ${e.from} -> ${e.to}`).toBeGreaterThan(0);
    for (const e of exceptions.R2) expect(e.reason.trim().length, `R2 ${e.file}`).toBeGreaterThan(0);
    for (const e of exceptions.R3) expect(e.reason.trim().length, `R3 ${e.from} -> ${e.to}`).toBeGreaterThan(0);
    for (const e of exceptions.R4) expect(e.reason.trim().length, `R4 ${e.file}`).toBeGreaterThan(0);
    for (const e of exceptions.R4L) expect(e.reason.trim().length, `R4L ${e.file}`).toBeGreaterThan(0);
    for (const e of exceptions.R5) expect(e.reason.trim().length, `R5 ${e.fact} ${e.file}`).toBeGreaterThan(0);
    for (const e of exceptions.R6) expect(e.reason.trim().length, `R6 ${e.file}`).toBeGreaterThan(0);
  });

  it('shrinkExceptions 只许减少条目，遇到新增越界时拒绝更新', () => {
    const extraScan: ArchitectureScanResult = {
      ...scan,
      r6: [...scan.r6, 'server/src/__synthetic_unreachable__.ts'].sort(),
    };
    const rejected = shrinkExceptions(extraScan, exceptions);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.added[0]).toContain('__synthetic_unreachable__.ts');
    }

    const withStale: ArchitectureExceptions = sortExceptions({
      ...exceptions,
      R6: [...exceptions.R6, { file: 'server/src/__synthetic_stale__.ts', reason: 'test' }],
    });
    const shrunk = shrinkExceptions(scan, withStale);
    expect(shrunk.ok).toBe(true);
    if (shrunk.ok) {
      expect(shrunk.changed).toBe(true);
      expect(shrunk.next.R6.some(e => e.file === 'server/src/__synthetic_stale__.ts')).toBe(false);
    }
  });
});

describe('架构扫描器规则夹具自测（内存源码，正例与反例）', () => {
  it('R2: 识别类型收窄后的 SessionKind、includes、Set.has、Record 下标查表，且不误报事件/消息 kind', () => {
    const code = `
      type SessionKind = 'chat' | 'delegate' | 'automation' | 'oneshot';
      interface Spec { kind: SessionKind }
      interface DriverEvent { kind: 'chat' | 'delegate' | 'assistant' | 'exit' }

      export function positive(s: Spec, kind: SessionKind, kindSet: Set<SessionKind>, table: Record<SessionKind, number>) {
        // 1. || 右侧类型已收窄
        const a = s.kind === 'delegate' || s.kind === 'automation';
        // 2. 分支收窄后的属性访问
        if (s.kind === 'oneshot') return 1;
        if (s.kind === 'delegate') return 2;
        // 3. 分支收窄后的形参变量
        if (kind === 'automation') return 3;
        if (kind !== 'delegate') return 4;
        // 4. 数组 includes
        const b = ['delegate', 'automation'].includes(s.kind);
        // 5. Set.has
        const c = kindSet.has(kind);
        // 6. 以 kind 为下标查表
        const d = table[kind];
        return a && b && c ? d : 0;
      }

      export function negative(ev: DriverEvent, evSet: Set<string>, map: Record<string, number>) {
        // 事件/消息的 kind 不是 SessionKind，全部不应误报
        const a = ev.kind === 'chat' || ev.kind === 'delegate';
        const b = ['delegate', 'chat'].includes(ev.kind);
        const c = evSet.has(ev.kind);
        const d = map[ev.kind];
        switch (ev.kind) {
          case 'chat': return 1;
          default: return a && b && c ? d : 0;
        }
      }
    `;
    const { program, checker } = createInMemoryProgram({ '/r2-fixture.ts': code });
    const sf = program.getSourceFile('/r2-fixture.ts')!;
    const hits: R2Hit[] = [];
    scanR2InSourceFile(sf, 'server/src/engine/adapters/fake/fixture.ts', checker, hits);

    // 正例应命中全部 9 处（第 8 行 2 处 + 10/11/13/14/16/18/20 各 1 处）
    expect(hits.map(h => h.line)).toEqual([8, 8, 10, 11, 13, 14, 16, 18, 20]);
    // 反例（24~33 行）零误报
    expect(hits.filter(h => h.line >= 24)).toEqual([]);
  });

  it('R3: 显式存储文件清单命中全部目标，非存储与非入口文件不误报', () => {
    for (const target of [
      'server/src/session/transcripts.ts',
      'server/src/engine/runtime/store.ts',
      'server/src/engine/runtime/storeV2.ts',
      'server/src/engine/runtime/deliveryReceipts.ts',
      'server/src/engine/runtime/operations.ts',
      'server/src/engine/sessionEngines.ts',
    ]) {
      expect(isR3ForbiddenTarget(target), target).toBe(true);
    }
    for (const ok of [
      'server/src/session/store.ts',
      'server/src/engine/contract.ts',
      'server/src/accounts/route.ts',
      'server/src/http.ts',
    ]) {
      expect(isR3ForbiddenTarget(ok), ok).toBe(false);
    }
    expect(isR3EntryFile('server/src/http.ts')).toBe(true);
    expect(isR3EntryFile('server/src/fooRoutes.ts')).toBe(true);
    expect(isR3EntryFile('server/src/accounts/route.ts')).toBe(false);
  });

  function scanEngines(file: string, code: string) {
    const hits: R4Hit[] = [], lists: R4Hit[] = [];
    scanR4InFile(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true), file, hits, lists);
    return { r4: hits.map(h => h.engine), r4l: lists.map(h => h.engine) };
  }

  it('R4: 登记只认精确路径与该文件的引擎名，复制、改大小写和同目录新文件均不继承', () => {
    const driver = 'server/src/engine/adapters/acp/driver.ts';
    const code = "type === 'dsh'; 'pi' !== type; switch(type) { case 'claude': break }";
    expect(scanEngines(driver, code).r4).toEqual(['pi', 'claude']);
    for (const file of [driver.replace('driver', 'Driver'), driver.replace('driver', 'copy'), 'web/src/dev/new.ts']) {
      expect(scanEngines(file, code).r4).toEqual(['dsh', 'pi', 'claude']);
    }
    expect(scanEngines('web/src/dev/ledger.tsx', "id === 'agy'; id === ('pi' as const)").r4).toEqual(['pi']);
    expect(scanEngines('server/src/engine/adapters/acp/session.ts', code).r4).toEqual(['dsh', 'claude']);
    expect(scanEngines('web/src/core/example.ts', "'pi' === 'pi'").r4).toEqual(['pi']);
  });

  it('R4L: 比较改为直接 includes 或 Set.has 仍报，声明和混合列表不计', () => {
    const code = `
      ['pi'].includes(id);
      (new Set(['agy', 'codex'] as const)).has(id);
      const names = ['agy']; const ids = new Set(['pi']);
      ['claude', 'api'].includes(group); names.includes(id); ids.has(id);
    `;
    expect(scanEngines('web/src/core/example.ts', code)).toEqual({ r4: [], r4l: ['pi', 'agy,codex'] });
    expect(scanEngines('web/src/dev/ledger.tsx', code).r4l).toEqual(['pi']);
  });

  it('R4: 开发夹具只允许 App 入口、开发页内部和测试引用，违规不能靠缩表放行', () => {
    const base = os.tmpdir();
    const root = fs.mkdtempSync(path.join(base, 'cosyee-r4-dev-'));
    try {
      const write = (file: string, text: string) => {
        const full = path.join(root, file);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
      };
      write('server/tsconfig.json', '{"compilerOptions":{"noLib":true}}');
      write('web/src/dev/page.tsx', "import './mock';");
      write('web/src/dev/mock.ts', 'export const mock = 1;');
      const glob = "import.meta.glob(['./**/*.tsx', '!./dev/other.tsx']);";
      write('web/src/App.tsx', glob);
      write('web/src/page.test.ts', "import './dev/mock';");
      write('web/src/other.ts', [
        "import './dev/mock';", "import('./dev/page.tsx');", "export * from './dev/mock.js';",
        "require('./sub/../dev/mock');", glob, "import.meta.glob('/src/dev/*.ts');",
        "import.meta.glob(['./**/*.tsx', '!./dev/**']);",
      ].join('\n'));
      write('web/src/ui/deep.ts', [
        "import '@icons/../web/src/dev/mock';", "import('/@fs/F:/x/web/src/dev/mock.ts');",
        'import(`../dev/${name}.tsx?raw`);', "import('../dev/' + name);", "import.meta.glob('../DEV/*');",
        "import.meta.glob('../{dev,core}/*.ts');", "import.meta.glob('../*/page.tsx');", "import.meta.glob('/src/**/*.ts');",
        "new URL('../dev/mock.ts', import.meta.url);", "type M = import('../dev/mock').M;", "import mock = require('../dev/mock');",
        // 以下都到不了开发页。
        "import '@scope/dev-tools';", "import('../device/page');", "import.meta.glob('./portraits/**/*.svg');",
        "import.meta.glob('../*.tsx');", "import.meta.glob('../../../design/designs/*.json');", "const text = './dev/mock';",
      ].join('\n'));
      write('shared/src/other.ts', "import '../../web/src/dev/mock';");
      const result = scanArchitecture(root);
      expect(result.r4DevImports.map(s => s.split(' 不得')[0]).sort()).toEqual([
        '[R4] shared/src/other.ts:1', ...[1, 2, 3, 4, 5, 6, 7].map(i => `[R4] web/src/other.ts:${i}`),
        ...Array.from({ length: 11 }, (_, i) => `[R4] web/src/ui/deep.ts:${i + 1}`),
      ].sort());
      expect(shrinkExceptions(result, loadExceptions(exceptionsPath)).ok).toBe(false);
    } finally {
      const rel = path.relative(base, root);
      if (rel.startsWith('cosyee-r4-dev-') && !path.isAbsolute(rel) && !rel.includes(path.sep)) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  function scanWrites(code: string) {
    const { program, checker } = createInMemoryProgram({ '/writes.ts': code });
    const hits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/writes.ts')!, 'server/src/other.ts', checker, hits);
    return hits.map(h => h.field);
  }

  it('R5: 写 sessions 表的语句一律命中，不按语句内容或调用形状放行', () => {
    for (const sql of [
      'INSERT OR REPLACE INTO sessions VALUES(?,?)',
      'INSERT OR REPLACE INTO sessions VALUES(?,?,?)',
      'UPDATE sessions SET version=? WHERE id=?',
      "UPDATE sessions SET version=?, data=json_set(data,'$.account',json(?)) WHERE id=?",
      'DELETE FROM sessions WHERE id=?',
    ]) {
      const text = JSON.stringify(sql);
      for (const code of [
        `${text};`,
        `this.sql(${text}).run();`,
        `this.sql(${text}.replace(/.*/, next));`,
        `this.sql(${text} + suffix);`,
        `const q = ${text}; const a = q; this.sql(a.replace(pattern, next));`,
      ]) expect(scanWrites(code), code).toEqual(['sql:sessions']);
    }
    expect(scanWrites('this.sql(`UPDATE sessions SET version=? WHERE ${sameBinding}`)')).toEqual(['sql:sessions']);
  });

  it('R5: 收尾补丁始终命中，不根据 stringify 或 run 调用形状放行', () => {
    const sql = 'INSERT INTO sessions (id,data,version) SELECT id,json_patch(data,?),version FROM sessions WHERE ${sameBinding} ON CONFLICT(id) DO UPDATE SET data=excluded.data';
    const patch = (value: string, run = 'db.sql(save).run(data)', replace = "/\\s+/g, ' '") => scanWrites(`
      const save = \`${sql}\`.replace(${replace});
      const data = JSON.stringify(${value});
      ${run};
    `);
    const fields = '{ requests: [], lastActiveAt: 1, lastContext: null }';
    expect(patch(fields)).toEqual(['sql:sessions']);
    expect(patch('{ requests: [], account: next }')).toEqual(['sql:sessions']);
    expect(patch('unknown')).toEqual(['sql:sessions']);
    expect(patch(`${fields}, (k,v) => k ? v : {account:next}`)).toEqual(['sql:sessions']);
    expect(patch(fields, `function exec(q:string) { return {run(p:string) { db.sql(q).run(JSON.stringify({account:next})) }} }
      exec(save).run(data)`)).toEqual(['sql:sessions']);
    expect(patch(fields, undefined, `'json_patch(data,?)', "json_set(data,'$.account',?)"`)).toEqual(['sql:sessions']);
    expect(patch(fields, `db.sql(save).run(data); const obj={save}; db.sql(obj.save).run(JSON.stringify({account:next}))`)).toEqual(['sql:sessions']);
  });

  it('R5: 引号、方括号、两段字面量和冲突更新不隐藏 SQL 写入', () => {
    for (const query of ['UPDATE "sessions" SET data=?', 'DELETE FROM [sessions]', 'UPDATE\nsessions\nSET data=?']) {
      expect(scanWrites(JSON.stringify(query))).toEqual(['sql:sessions']);
    }
    for (const query of [
      'UPDATE "accounts" SET place=?', 'UPDATE accounts SET "place"=?', 'UPDATE [accounts] SET [place]=?',
      'INSERT INTO `accounts` (`id`, `place`) VALUES(?,?)',
      'INSERT INTO accounts(id) VALUES(?) ON CONFLICT(id) DO UPDATE SET place=?',
      'INSERT INTO [accounts](id) VALUES(?) ON CONFLICT(id) DO UPDATE SET label=?, [place]=?',
    ]) expect(scanWrites(JSON.stringify(query)), query).toEqual(['sql:accounts.place']);
    expect(scanWrites('"UPDATE accounts SET label=? WHERE place=?"')).toEqual([]);
    expect(scanWrites('"UPDATE " + "sessions SET data=?"')).toEqual(['sql:sessions']);
    expect(scanWrites('"UPDATE sessions SET " + "data=?"')).toEqual(['sql:sessions']);
    expect(scanWrites('"UPDATE accounts SET " + "place=?"')).toEqual(['sql:accounts.place']);
  });

  it('R5: 账号记录与库表位置写入，非位置列不报', () => {
    expect(scanWrites(`
      interface AccountRecord { place?: string }
      declare const row: AccountRecord;
      row.place = 'vm';
      'UPDATE accounts SET place=? WHERE id=?';
      'INSERT INTO accounts(id,place) VALUES(?,?)';
      'UPDATE accounts SET label=? WHERE id=?';
    `)).toEqual(['AccountRecord.place', 'sql:accounts.place', 'sql:accounts.place']);
  });

  it('R5: 反序列化和落盘副本也登记写入，不能靠函数名判定是否共享', () => {
    expect(scanWrites(`
      interface PersistedState { sessionConfigs: Record<string,string>; forks: Record<string,string>; unknownSessionConfigs?: Record<string,string> }
      declare const live: PersistedState;
      function emptyState(): PersistedState { return { sessionConfigs: {}, forks: {} }; }
      function sanitize() {
        const fresh = emptyState();
        fresh.sessionConfigs.a = 'x';
        live.sessionConfigs.a = 'x';
        return fresh;
      }
      function save() {
        const copy = { ...live, sessionConfigs: { ...live.sessionConfigs } } as PersistedState;
        copy.sessionConfigs.a = 'x';
        delete copy.unknownSessionConfigs;
        copy.forks.a = 'x';
        delete live.unknownSessionConfigs;
        const json = JSON.stringify(stateForDisk(copy));
      }
    `)).toEqual(['sessionConfigs', 'sessionConfigs', 'sessionConfigs', 'unknownSessionConfigs', 'forks', 'unknownSessionConfigs']);
  });

  it('R5: 功能开关不算位置，账号别名和同名局部变量写 place 仍报', () => {
    expect(scanWrites(`
      interface PersistedState { features: { enabled: boolean } }
      interface AccountRecord { place: string }
      declare const s: PersistedState, row: AccountRecord;
      s.features = {enabled:true};
      const features = s.features;
      features.enabled = false;
      function move() {
        let features = row;
        features = row;
        features.place = 'vm';
      }
    `)).toEqual(['AccountRecord.place']);
  });

  it('R5: 新状态发布、接入活字典和浅复制后修改或删除嵌套记录仍报', () => {
    const state = `
      interface PersistedState { sessionConfigs: Record<string,{model:string}> }
      let live: PersistedState;
      function emptyState(): PersistedState { return {sessionConfigs:{}}; }
    `;
    const sanitize = (code: string) => scanWrites(`${state} function sanitize() {
      const s = emptyState();
      ${code};
      return s;
    }`);
    expect(sanitize('live=s;\ns.sessionConfigs.x={model:"x"}')).toEqual(['sessionConfigs']);
    expect(sanitize('s.sessionConfigs=live.sessionConfigs;\ndelete s.sessionConfigs.x')).toEqual(['sessionConfigs', 'sessionConfigs']);
    const flush = (code: string) => scanWrites(`${state} function flush() {
      const s = {...live, sessionConfigs:{...live.sessionConfigs}} as PersistedState;
      ${code};
      const json = JSON.stringify(stateForDisk(s));
    }`);
    expect(flush('s.sessionConfigs.x.model="x"')).toEqual(['sessionConfigs']);
    expect(flush('delete s.sessionConfigs.x.model')).toEqual(['sessionConfigs']);
    // 发布副本整体替换字典，随后又写入该字典，两处都要登记。
    expect(flush('live=s;\ns.sessionConfigs.x={model:"x"}')).toEqual(['sessionConfigs', 'sessionConfigs']);
  });

  it('R5: 真写会话状态不能被当成初始化', () => {
    expect(scanWrites(`
      interface PersistedState { unread: Record<string,boolean> }
      declare const live: PersistedState;
      live.unread.a = true;
    `)).toEqual(['unread']);
  });

  it('R5: 识别括号访问、??=、delete、Object.assign、别名解构、集合变更、SQL REPLACE/INSERT OR、DELETE 与任意文件写 session-engines.json', () => {
    const typesDef = `
      export interface PersistedState {
        sessionConfigs: Record<string, { model: string }>;
        unknownSessionConfigs?: Record<string, { model: string }>;
        forks: Record<string, { src: string }>;
        planOrigins: Record<string, { sessionId: string }>;
        handoffOrigins: Record<string, { sessionId: string }>;
        sendOrigins: Record<string, { sessionId: string }>;
        sessionPeers?: Record<string, { machine: string }>;
        sessionCreatedBy?: Record<string, string>;
        plans: Record<string, { id: string }[]>;
        replies?: Record<string, Record<string, string[]>>;
        inflight: Record<string, { at: number }>;
        accounts: {
          list: unknown[];
          active: string | null;
          sessions: Record<string, string>;
        };
        features?: { observability?: boolean };
      }
      export interface PlacementState {
        saved: string;
        active: string;
        problem?: string;
      }
      export interface FeatureSettings {
        placement: PlacementState;
      }
    `;

    const positiveCode = `
      import type { PersistedState, FeatureSettings } from './types';
      declare const fs: { writeFileSync(p: string, d: string): void };

      export function positive(s: PersistedState, settings: FeatureSettings, key: 'handoffOrigins' | 'sendOrigins', id: string) {
        // 1. 括号访问与联合字面量下标
        s['sessionConfigs'][id] = { model: 'm' };
        s[key][id] = { sessionId: 'a' };
        // 2. ??= 与别名
        (s.unknownSessionConfigs ??= {})[id] = { model: 'u' };
        const peers = (s.sessionPeers ??= {});
        peers[id] = { machine: 'm1' };
        // 3. 解构别名 + delete
        const { accounts } = s;
        delete accounts.sessions[id];
        // 4. Object.assign（直接与宿主对象）
        Object.assign(s.forks, { [id]: { src: 'x' } });
        Object.assign(s, { planOrigins: {} });
        // 5. 数组变更（非属主写入 plans -> session-state 越界）
        s.plans[id].push({ id: 'p1' });
        // 6. 显式位置字段
        settings.placement.saved = 'wsl2';
        // 7. 旧消息表删除和普通插入也计为写入
        const del = 'DELETE FROM inputs WHERE s=?';
        const insert = 'INSERT INTO inputs(s,id,item) VALUES(?,?,?)';
        // 8. SQL REPLACE INTO 与 INSERT OR ...
        const sql1 = 'REPLACE INTO inputs(s,id,item) VALUES(?,?,?)';
        const sql2 = 'INSERT OR IGNORE INTO sessions(id) VALUES(?)';
        // 9. 任意文件写入 session-engines.json
        fs.writeFileSync('session-engines.json', '{}');
        fs.writeFileSync('data/queues/' + id + '.json', '[]');
        fs.writeFileSync(['data', 'queues', id].join('/'), '[]');
        fs.writeFileSync('logs.json', 'queues');
        const sql3 = 'UPDATE OR ABORT main."inputs" SET item=?';
        return [sql1, sql2, sql3];
      }
    `;

    const negativeCode = `
      import type { PersistedState, FeatureSettings } from './types';
      declare const fs: { readFileSync(p: string): string };

      interface Unrelated {
        sessionConfigs: Record<string, number>;
        features: { placement?: string };
      }

      export function negative(s: PersistedState, settings: FeatureSettings, other: Unrelated, id: string) {
        // 1. 同名但非 PersistedState 的类型不应误报
        other.sessionConfigs[id] = 1;
        other.features = { placement: 'direct' };
        // 1b. FeatureSettings.placement.problem 不是运行位置配置，不应误报
        settings.placement.problem = 'wsl unavailable';
        const before = s.features;
        s.features = { ...before, observability: true };
        s.features.observability = false;
        s.features = before;
        // 2. 纯读取 PersistedState 不应误报
        const x = s.sessionConfigs[id];
        const keys = Object.keys(s.plans);
        // 3. 内存映射不是数据库写入
        const inputs = new Map<string, number>();
        inputs.set('a', 1);
        inputs.delete('a');
        // 4. SQL SELECT 不应误报
        const q1 = 'SELECT * FROM inputs WHERE s=?';
        const q2 = 'SELECT * FROM sessions WHERE id=?';
        // 5. 纯读取 session-engines.json（文件无写操作）不应误报
        fs.readFileSync('queues/legacy.json');
        const raw = fs.readFileSync('session-engines.json');
        return [x, keys, q1, q2, raw];
      }
    `;

    const { program, checker } = createInMemoryProgram({
      '/types.ts': typesDef,
      '/r5-positive.ts': positiveCode,
      '/r5-negative.ts': negativeCode,
    });

    const posHits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/r5-positive.ts')!, 'server/src/other.ts', checker, posHits);
    const posFields = new Set(posHits.map(h => `${h.fact}:${h.field}`));
    for (const expected of [
      'session-binding:sessionConfigs',
      'session-binding:handoffOrigins',
      'session-binding:sendOrigins',
      'session-binding:unknownSessionConfigs',
      'session-binding:sessionPeers',
      'session-binding:accounts.sessions',
      'session-binding:forks',
      'session-binding:planOrigins',
      'session-state:plans',
      'account-placement:FeatureSettings.placement.saved',
      'message-queue:sql:inputs',
      'session-binding:sql:sessions',
      'session-binding:file:session-engines.json',
      'message-queue:file:queues/',
    ]) {
      expect(posFields.has(expected), `应命中 ${expected}，实际命中：${[...posFields].join(', ')}`).toBe(true);
    }

    expect(posHits.filter(h => h.field === 'sql:inputs')).toHaveLength(4);
    expect(posHits.filter(h => h.field === 'file:queues/')).toHaveLength(2);

    // 同一文件若作为 plans 的登记负责模块（server/src/server.ts），写 plans 不算越界
    const ownerHits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/r5-positive.ts')!, 'server/src/server.ts', checker, ownerHits);
    expect(ownerHits.some(h => h.fact === 'session-state' && h.field === 'plans')).toBe(false);

    // 反例文件零误报
    const negHits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/r5-negative.ts')!, 'server/src/other.ts', checker, negHits);
    expect(negHits).toEqual([]);
  });

  it('R5: ToolProfileState（Pick 派生）、独立接口守卫、根状态整体替换与 Object.assign 展开、跨文件变更辅助函数', () => {
    const typesDef = `
      export interface PersistedState {
        sessionConfigs: Record<string, { model: string }>;
        forks: Record<string, { src: string }>;
        sessionProfiles: Record<string, string>;
        plans: Record<string, { id: string }[]>;
        accounts: { list: unknown[]; active: string | null; sessions: Record<string, string> };
      }
      export type ToolProfileState = Pick<PersistedState, 'sessionProfiles'>;
    `;
    const crossHelperDef = `
      export function mutateRecord(map: Record<string, { model: string }>, id: string) {
        map[id] = { model: 'x' };
      }
      export function readRecord(map: Record<string, { model: string }>, id: string) {
        return map[id];
      }
    `;
    const caseCode = `
      import type { PersistedState, ToolProfileState } from './types';
      import { mutateRecord, readRecord } from './helper';

      export class Holder {
        data!: PersistedState;
        replaceWhole() {
          // 根状态整体替换：只应计显式写出的 sessionConfigs，不计展开带进来的其余字段
          this.data = { ...this.data, sessionConfigs: {} };
        }
      }

      export function cases(s: PersistedState, tp: ToolProfileState, id: string) {
        // 1. ToolProfileState 参数写入（非属主文件应报 sessionProfiles）
        tp.sessionProfiles[id] = 'p1';
        // 1b. ToolProfileState（Pick 派生类型）整体写入：Object.assign / 解构写入 / 整体替换
        Object.assign(tp, { sessionProfiles: {} });
        const { sessionProfiles } = tp;
        sessionProfiles[id] = 'x';
        tp = { ...tp, sessionProfiles: {} };
        // 2. Object.assign 传入展开构造的局部对象：只应计显式写出的 forks
        const next = { ...s, forks: {} };
        Object.assign(s, next);
        // 3. 跨文件修改入参的辅助函数：应在调用处报 sessionConfigs
        mutateRecord(s.sessionConfigs, id);
        // 4. 反例：跨文件只读辅助函数，不应误报
        return readRecord(s.sessionConfigs, id);
      }
    `;
    const shadowCode = `
      import type { PersistedState } from './types';
      // 正例：另起独立接口声明受追踪的按会话字典字段
      export interface ShadowProfileState {
        sessionProfiles: Record<string, string>;
      }
      // 反例 1：通过 Pick 派生，合法
      export type ValidProfileState = Pick<PersistedState, 'sessionProfiles'>;
      // 反例 2：非字典类型（boolean），不误报
      export interface TwoFaEntry {
        pinned: boolean;
      }
    `;

    const { program, checker } = createInMemoryProgram({
      '/types.ts': typesDef,
      '/helper.ts': crossHelperDef,
      '/case.ts': caseCode,
      '/shadow.ts': shadowCode,
    });

    const hits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/case.ts')!, 'server/src/other.ts', checker, hits);
    // 恰好 7 处：replaceWhole(sessionConfigs)、tp.sessionProfiles、Object.assign(tp)、解构 sessionProfiles、tp 整体替换、Object.assign(forks)、mutateRecord(sessionConfigs)
    expect(hits.map(h => `${h.fact}:${h.field}`)).toEqual([
      'session-binding:sessionConfigs',
      'session-state:sessionProfiles',
      'session-state:sessionProfiles',
      'session-state:sessionProfiles',
      'session-state:sessionProfiles',
      'session-binding:forks',
      'session-binding:sessionConfigs',
    ]);

    const shadowHits: R5ShadowInterfaceHit[] = [];
    scanR5ShadowInterfacesInSourceFile(program.getSourceFile('/shadow.ts')!, 'server/src/shadow.ts', shadowHits);
    expect(shadowHits).toHaveLength(1);
    expect(shadowHits[0]).toMatchObject({
      interfaceName: 'ShadowProfileState',
      properties: ['sessionProfiles'],
    });
  });

  it('R5: 仅导入 workspaces.ts 非 State 符号（如 sanitize）但写了 sessionConfigs 的文件仍须进入类型检查', () => {
    const tmpBase = os.tmpdir();
    const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'cosyee-r5-prefilter-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'server/src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'server/tsconfig.json'),
        JSON.stringify({
          compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true },
          include: ['src'],
        }),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'server/src/workspaces.ts'),
        `export interface PersistedState { sessionConfigs: Record<string, { model: string }>; }\nexport function sanitize(raw: unknown): PersistedState { return raw as PersistedState; }\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, 'server/src/sneaky.ts'),
        `import { sanitize } from './workspaces.js';\nexport function mutate(raw: unknown, id: string) { const s = sanitize(raw); s.sessionConfigs[id] = { model: 'm' }; }\n`,
      );
      const res = scanArchitecture(tmpDir);
      expect(
        res.r5.some(h => h.file === 'server/src/sneaky.ts' && h.fact === 'session-binding' && h.field === 'sessionConfigs'),
        `应命中 server/src/sneaky.ts 的 sessionConfigs 写入，实际：${JSON.stringify(res.r5)}`,
      ).toBe(true);
    } finally {
      const rel = path.relative(tmpBase, tmpDir);
      if (tmpDir.includes('cosyee-') && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('R5: 经 defaultSessionEnginesFile() 取路径在非属主文件计为写入风险，session/store.ts 自身归为属主不误报', () => {
    const sessionStoreCode = `
      declare const fs: { writeFileSync(p: string, d: string): void };
      export function defaultSessionEnginesFile(): string {
        return 'session-engines.json';
      }
      export function unavailableEngineReason(v: string): string { return v; }
      export function saveOwn() {
        fs.writeFileSync(defaultSessionEnginesFile(), '{}');
      }
    `;
    const nonOwnerCode = `
      import { defaultSessionEnginesFile, unavailableEngineReason } from './session/store';
      export function usePath() {
        return defaultSessionEnginesFile();
      }
      export function benign(x: string) {
        return unavailableEngineReason(x);
      }
    `;
    const unrelatedCode = `
      function defaultSessionEnginesFile(): string { return 'other.json'; }
      export function benignLocal() { return defaultSessionEnginesFile(); }
    `;
    const { program, checker } = createInMemoryProgram({
      '/session/store.ts': sessionStoreCode,
      '/non-owner.ts': nonOwnerCode,
      '/unrelated.ts': unrelatedCode,
    });

    // 属主 session/store.ts 自身不报错
    const ownerHits: R5Hit[] = [];
    scanR5InSourceFile(
      program.getSourceFile('/session/store.ts')!,
      'server/src/session/store.ts',
      checker,
      ownerHits,
    );
    expect(ownerHits).toEqual([]);

    // 非属主引用 defaultSessionEnginesFile() 应命中 session-binding
    const nonOwnerHits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/non-owner.ts')!, 'server/src/other.ts', checker, nonOwnerHits);
    expect(nonOwnerHits.map(h => `${h.fact}:${h.field}`)).toEqual(['session-binding:file:session-engines.json']);

    // 同名但非 session/store.ts 导出的本地函数不应误报
    const unrelatedHits: R5Hit[] = [];
    scanR5InSourceFile(program.getSourceFile('/unrelated.ts')!, 'server/src/other.ts', checker, unrelatedHits);
    expect(unrelatedHits).toEqual([]);
  });
});
