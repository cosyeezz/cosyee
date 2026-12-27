import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  isR3EntryFile,
  isR3ForbiddenTarget,
  isTestOrFixtureFile,
  R1_ALLOWED_COMMON,
  R4_ENGINE_NAMES,
  R5_FACTS,
  R5_SESSION_ENGINES_OWNERS,
  R5_STATE_SESSION_FIELDS,
  R6_PROD_ENTRIES,
  type R5FactId,
  type R5StateSessionFieldSpec,
} from './rules.ts';

export type RefKind = 'value' | 'type';

export interface R1Hit {
  from: string;
  to: string;
  kind: RefKind;
  line: number;
}

export interface R2Hit {
  file: string;
  line: number;
  snippet: string;
}

export interface R3Hit {
  from: string;
  to: string;
  kind: RefKind;
  line: number;
}

export interface R4Hit {
  file: string;
  line: number;
  engine: string;
  snippet: string;
}

export interface R5Hit {
  fact: R5FactId;
  file: string;
  line: number;
  snippet: string;
  /** 命中的具体字段/类别标识（供测试与诊断核对） */
  field?: string;
}

export interface R5ShadowInterfaceHit {
  file: string;
  line: number;
  interfaceName: string;
  properties: string[];
}

export interface ArchitectureScanResult {
  r1: R1Hit[];
  r2: R2Hit[];
  r3: R3Hit[];
  r4: R4Hit[];
  r5: R5Hit[];
  r5ShadowInterfaces: R5ShadowInterfaceHit[];
  r6: string[];
  /** 仅当传入 collectR5WithAllowedOwnersFor 时填充，供测试核对负责模块自身写入 */
  r5WithAllowedOwners?: R5Hit[];
  timingsMs: {
    program: number;
    scan: number;
    total: number;
  };
}

interface ParsedRef {
  spec: string;
  kind: RefKind | 'url';
  line: number;
  /** 若为具名导入，记录导入的符号名列表（空表示整模块/默认/动态导入） */
  importedNames?: string[];
}

const SESSION_KIND_LITERALS = new Set(['chat', 'delegate', 'automation', 'oneshot']);
const ENGINE_NAME_SET = new Set<string>(R4_ENGINE_NAMES);
const R5_QUEUE_WRITE_METHODS = new Set(['write', 'upsert', 'remove', 'delete']);
const R5_COLLECTION_MUTATORS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'set',
  'delete',
  'clear',
  'add',
]);
const FILE_WRITE_CALLS = new Set([
  'writeFileSync',
  'writeFile',
  'writeJsonAtomicSync',
  'appendFileSync',
  'appendFile',
]);
const SQL_SESSIONS_WRITE_RE = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+sessions\b/i;
const SQL_INPUTS_WRITE_RE = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+inputs\b/i;

interface TrackedField {
  path: string;
  ownerType: 'PersistedState' | 'AccountsState' | 'FeatureSettings' | 'PlacementState' | 'AccountRecord';
  property: string;
  fact: R5FactId;
  allowedWriters: ReadonlySet<string>;
}

const ACCOUNT_PLACEMENT_ALLOWED = new Set(
  R5_FACTS.find(f => f.id === 'account-placement')?.allowedWriters ?? [],
);
const SESSION_ENGINES_ALLOWED = new Set(R5_SESSION_ENGINES_OWNERS);

const TRACKED_FIELDS: readonly TrackedField[] = [
  ...R5_STATE_SESSION_FIELDS.map((f: R5StateSessionFieldSpec) => ({
    path: f.path,
    ownerType: f.ownerType,
    property: f.property,
    fact: f.fact,
    allowedWriters: new Set(f.allowedWriters),
  })),
  {
    path: 'AccountRecord.place',
    ownerType: 'AccountRecord',
    property: 'place',
    fact: 'account-placement',
    allowedWriters: ACCOUNT_PLACEMENT_ALLOWED,
  },
  {
    path: 'FeatureSettings.placement',
    ownerType: 'FeatureSettings',
    property: 'placement',
    fact: 'account-placement',
    allowedWriters: ACCOUNT_PLACEMENT_ALLOWED,
  },
  {
    path: 'FeatureSettings.placement.saved',
    ownerType: 'PlacementState',
    property: 'saved',
    fact: 'account-placement',
    allowedWriters: ACCOUNT_PLACEMENT_ALLOWED,
  },
  {
    path: 'FeatureSettings.placement.active',
    ownerType: 'PlacementState',
    property: 'active',
    fact: 'account-placement',
    allowedWriters: ACCOUNT_PLACEMENT_ALLOWED,
  },
];

const TRACKED_BY_OWNER = new Map<string, Map<string, TrackedField>>();
const TRACKED_PROP_NAMES = new Set<string>();
for (const f of TRACKED_FIELDS) {
  let m = TRACKED_BY_OWNER.get(f.ownerType);
  if (!m) {
    m = new Map();
    TRACKED_BY_OWNER.set(f.ownerType, m);
  }
  m.set(f.property, f);
  TRACKED_PROP_NAMES.add(f.property);
}

/** R5 类型检查预筛词表：文件文本出现任一受追踪字段名或路径函数名即进入类型检查，不跳过任何依赖边 */
const R5_PREFILTER_WORDS = [
  ...R5_STATE_SESSION_FIELDS.map(f => f.property),
  'place',
  'placement',
  'PlacementState',
  'defaultSessionEnginesFile',
];
const R5_PREFILTER_RE = new RegExp(`\\b(?:${[...new Set(R5_PREFILTER_WORDS)].join('|')})\\b`);

function toRepoRel(repoRoot: string, absPath: string): string {
  return path.relative(repoRoot, absPath).replaceAll('\\', '/');
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.tmp' || ent.name === 'tmp') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith('.d.ts')) out.push(path.resolve(full));
  }
  return out;
}

function createResolver() {
  const existsCache = new Map<string, boolean>();
  const isFile = (p: string): boolean => {
    let hit = existsCache.get(p);
    if (hit === undefined) {
      try {
        hit = fs.statSync(p).isFile();
      } catch {
        hit = false;
      }
      existsCache.set(p, hit);
    }
    return hit;
  };

  return function resolveRelative(fromFile: string, spec: string): string | null {
    if (!spec.startsWith('.')) return null;
    const base = path.resolve(path.dirname(fromFile), spec);
    const candidates: string[] = [];
    if (/\.(ts|tsx|js|mjs|cjs)$/.test(base)) {
      candidates.push(base.replace(/\.(js|mjs|cjs)$/, '.ts'));
      candidates.push(base.replace(/\.js$/, '.tsx'));
      candidates.push(base);
    }
    candidates.push(`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx'));
    for (const c of candidates) {
      if (isFile(c)) return path.resolve(c);
    }
    return null;
  };
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isTypeOnlyImport(st: ts.ImportDeclaration): boolean {
  const c = st.importClause;
  if (!c) return false;
  if (c.isTypeOnly) return true;
  if (!c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0) {
    return c.namedBindings.elements.every(el => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExport(st: ts.ExportDeclaration): boolean {
  if (st.isTypeOnly) return true;
  if (st.exportClause && ts.isNamedExports(st.exportClause) && st.exportClause.elements.length > 0) {
    return st.exportClause.elements.every(el => el.isTypeOnly);
  }
  return false;
}

function extractRefs(sf: ts.SourceFile): ParsedRef[] {
  const refs: ParsedRef[] = [];
  function visit(n: ts.Node) {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      let importedNames: string[] | undefined;
      const c = n.importClause;
      if (c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings)) {
        importedNames = c.namedBindings.elements.map(el => (el.propertyName ?? el.name).text);
      }
      refs.push({
        spec: n.moduleSpecifier.text,
        kind: isTypeOnlyImport(n) ? 'type' : 'value',
        line: lineOf(sf, n),
        ...(importedNames ? { importedNames } : {}),
      });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      refs.push({ spec: n.moduleSpecifier.text, kind: isTypeOnlyExport(n) ? 'type' : 'value', line: lineOf(sf, n) });
    } else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      refs.push({ spec: n.arguments[0].text, kind: 'value', line: lineOf(sf, n) });
    } else if (
      ts.isImportTypeNode(n) &&
      ts.isLiteralTypeNode(n.argument) &&
      ts.isStringLiteral(n.argument.literal)
    ) {
      refs.push({ spec: n.argument.literal.text, kind: 'type', line: lineOf(sf, n) });
    } else if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'URL' &&
      n.arguments?.[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      refs.push({ spec: n.arguments[0].text, kind: 'url', line: lineOf(sf, n) });
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
  return refs;
}

function parseSourceFile(file: string): ts.SourceFile {
  const text = fs.readFileSync(file, 'utf8');
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function isEqualityOp(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken
  );
}

function isAssignmentOp(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken
  );
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else break;
  }
  return cur;
}

function scanR4InFile(sf: ts.SourceFile, repoRel: string, out: R4Hit[]) {
  const adapterMatch = repoRel.match(/^server\/src\/engine\/adapters\/([^/]+)\//);
  const selfAdapter = adapterMatch ? adapterMatch[1] : null;

  function visit(n: ts.Node) {
    if (ts.isBinaryExpression(n) && isEqualityOp(n.operatorToken.kind)) {
      const lit = ts.isStringLiteral(n.right)
        ? n.right.text
        : ts.isStringLiteral(n.left)
          ? n.left.text
          : null;
      if (lit && ENGINE_NAME_SET.has(lit) && lit !== selfAdapter) {
        out.push({ file: repoRel, line: lineOf(sf, n), engine: lit, snippet: n.getText(sf).slice(0, 80) });
      }
    } else if (ts.isCaseClause(n) && ts.isStringLiteral(n.expression)) {
      const lit = n.expression.text;
      if (ENGINE_NAME_SET.has(lit) && lit !== selfAdapter) {
        out.push({ file: repoRel, line: lineOf(sf, n), engine: lit, snippet: `case '${lit}':` });
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
}

// ============================================================================
// R2: 按 SessionKind 分支（使用声明类型，不受控制流收窄影响）
// ============================================================================

function isSessionKindType(checker: ts.TypeChecker, raw: ts.Type): boolean {
  const check = (t: ts.Type): boolean => {
    if (t.aliasSymbol?.name === 'SessionKind') return true;
    if (t.isUnion()) {
      let hasChat = false;
      let hasDelegate = false;
      let hasAutomation = false;
      let hasOneshot = false;
      for (const m of t.types) {
        if (m.aliasSymbol?.name === 'SessionKind') return true;
        if (m.isStringLiteral()) {
          if (m.value === 'chat') hasChat = true;
          else if (m.value === 'delegate') hasDelegate = true;
          else if (m.value === 'automation') hasAutomation = true;
          else if (m.value === 'oneshot') hasOneshot = true;
        }
      }
      if (hasChat && hasDelegate && hasAutomation && hasOneshot) return true;
    }
    return false;
  };
  if (check(raw)) return true;
  if (raw.flags & (ts.TypeFlags.Union | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) {
    return check(checker.getNonNullableType(raw));
  }
  return false;
}

/** 取属性或变量的声明类型（绕过控制流收窄），复合表达式再退回位置类型 */
function isSessionKindExpr(
  checker: ts.TypeChecker,
  rawExpr: ts.Expression,
  symCache?: Map<ts.Symbol, boolean>,
): boolean {
  const expr = unwrapExpr(rawExpr);
  if (
    ts.isStringLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isNumericLiteral(expr)
  ) {
    return false;
  }

  if (ts.isPropertyAccessExpression(expr) || ts.isIdentifier(expr)) {
    const sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr);
    if (sym) {
      if (symCache?.has(sym)) return symCache.get(sym)!;
      const decl = sym.valueDeclaration ?? sym.declarations?.[0];
      if (decl) {
        const res = isSessionKindType(checker, checker.getTypeOfSymbolAtLocation(sym, decl));
        symCache?.set(sym, res);
        return res;
      }
    }
  } else if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    if (isSessionKindExpr(checker, expr.left, symCache)) return true;
  }

  return isSessionKindType(checker, checker.getTypeAtLocation(expr));
}

function isSetLikeType(checker: ts.TypeChecker, raw: ts.Type): boolean {
  const t = checker.getNonNullableType(raw);
  const name = t.symbol?.name ?? t.aliasSymbol?.name;
  if (name === 'Set' || name === 'ReadonlySet' || name === 'WeakSet') return true;
  if (t.isUnion()) return t.types.some(m => isSetLikeType(checker, m));
  return false;
}

export function scanR2InSourceFile(
  sf: ts.SourceFile,
  repoRel: string,
  checker: ts.TypeChecker,
  out: R2Hit[],
): void {
  const symCache = new Map<ts.Symbol, boolean>();
  function visit(n: ts.Node) {
    if (ts.isBinaryExpression(n) && isEqualityOp(n.operatorToken.kind)) {
      const checkPair = (expr: ts.Expression, lit: ts.Expression) => {
        if (ts.isStringLiteral(lit) && SESSION_KIND_LITERALS.has(lit.text) && isSessionKindExpr(checker, expr, symCache)) {
          out.push({ file: repoRel, line: lineOf(sf, n), snippet: n.getText(sf).slice(0, 80) });
        }
      };
      checkPair(n.left, n.right);
      checkPair(n.right, n.left);
    } else if (ts.isSwitchStatement(n)) {
      if (isSessionKindExpr(checker, n.expression, symCache)) {
        out.push({ file: repoRel, line: lineOf(sf, n), snippet: `switch (${n.expression.getText(sf)})` });
      }
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const arg0 = n.arguments[0];
      if (arg0 && (method === 'includes' || method === 'has') && isSessionKindExpr(checker, arg0, symCache)) {
        if (method === 'includes') {
          out.push({ file: repoRel, line: lineOf(sf, n), snippet: n.getText(sf).slice(0, 80) });
        } else if (isSetLikeType(checker, checker.getTypeAtLocation(n.expression.expression))) {
          out.push({ file: repoRel, line: lineOf(sf, n), snippet: n.getText(sf).slice(0, 80) });
        }
      }
    } else if (ts.isElementAccessExpression(n) && n.argumentExpression) {
      if (isSessionKindExpr(checker, n.argumentExpression, symCache)) {
        out.push({ file: repoRel, line: lineOf(sf, n), snippet: n.getText(sf).slice(0, 80) });
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
}

// ============================================================================
// R5: 同一事实写入口（基于类型检查器解析属性符号、别名、QueueStore 类型与 SQL/文件写）
// ============================================================================

function extractStaticTemplateOrString(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map(s => '${...}' + s.literal.text).join('');
  }
  return null;
}

/** 从属性声明节点向上定位其所属的追踪接口（PersistedState / AccountsState / FeatureSettings） */
function resolveTrackedFieldFromDecl(decl: ts.Declaration, propName: string): TrackedField | null {
  if (!ts.isPropertySignature(decl) && !ts.isPropertyDeclaration(decl)) return null;
  const parent = decl.parent;

  if (ts.isInterfaceDeclaration(parent)) {
    const owner = parent.name.text;
    const hit = TRACKED_BY_OWNER.get(owner)?.get(propName);
    if (hit) return hit;
  }

  // PersistedState.accounts 是内联 TypeLiteralNode：{ list, active, sessions }
  if (ts.isTypeLiteralNode(parent)) {
    const gp = parent.parent;
    if (
      ts.isPropertySignature(gp) &&
      ts.isIdentifier(gp.name) &&
      gp.name.text === 'accounts' &&
      ts.isInterfaceDeclaration(gp.parent) &&
      gp.parent.name.text === 'PersistedState'
    ) {
      return TRACKED_BY_OWNER.get('AccountsState')?.get(propName) ?? null;
    }
  }
  return null;
}

const PERSISTED_STATE_SESSION_PROPS = new Set(
  R5_STATE_SESSION_FIELDS.filter(f => f.ownerType === 'PersistedState').map(f => f.property),
);

function isStringMapTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName) && typeNode.typeName.text === 'Record') {
    return true;
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    return typeNode.members.some(m => ts.isIndexSignatureDeclaration(m));
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.some(t => isStringMapTypeNode(t));
  }
  return false;
}

/**
 * 独立接口守卫：检测 `server/src` 中是否有人另起接口/字面量类型别名声明了 `PersistedState`
 * 的按会话字典字段（`Record<...>` 或索引签名），避免用独立接口名绕过 R5；应改为 `Pick<PersistedState, ...>`。
 */
export function scanR5ShadowInterfacesInSourceFile(
  sf: ts.SourceFile,
  repoRel: string,
  out: R5ShadowInterfaceHit[],
): void {
  const checkMembers = (name: string, members: ts.NodeArray<ts.TypeElement>, node: ts.Node) => {
    if (name === 'PersistedState') return;
    const props: string[] = [];
    for (const m of members) {
      if (
        ts.isPropertySignature(m) &&
        ts.isIdentifier(m.name) &&
        PERSISTED_STATE_SESSION_PROPS.has(m.name.text) &&
        isStringMapTypeNode(m.type)
      ) {
        props.push(m.name.text);
      }
    }
    if (props.length > 0) {
      out.push({ file: repoRel, line: lineOf(sf, node), interfaceName: name, properties: props });
    }
  };

  const visit = (n: ts.Node) => {
    if (ts.isInterfaceDeclaration(n)) {
      checkMembers(n.name.text, n.members, n);
    } else if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) {
      checkMembers(n.name.text, n.type.members, n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

function resolveTrackedFieldFromSymbol(sym: ts.Symbol | undefined, propName: string): TrackedField | null {
  if (!sym) return null;
  const decls = sym.declarations ?? (sym.valueDeclaration ? [sym.valueDeclaration] : []);
  for (const decl of decls) {
    const hit = resolveTrackedFieldFromDecl(decl, propName);
    if (hit) return hit;
  }
  return null;
}

/** 优先取符号声明类型（避免触发整段函数控制流分析），复合表达式再退回 getTypeAtLocation */
function getFastExprType(checker: ts.TypeChecker, rawExpr: ts.Expression): ts.Type {
  const expr = unwrapExpr(rawExpr);
  if (ts.isPropertyAccessExpression(expr)) {
    const sym = checker.getSymbolAtLocation(expr.name);
    const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
    if (sym && decl) return checker.getTypeOfSymbolAtLocation(sym, decl);
  } else if (ts.isIdentifier(expr)) {
    const sym = checker.getSymbolAtLocation(expr);
    const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
    if (sym && decl) return checker.getTypeOfSymbolAtLocation(sym, decl);
  }
  return checker.getTypeAtLocation(expr);
}

/**
 * 按属性符号声明归属解析类型上的受追踪字段（不看类型名，天然覆盖 Pick / Omit / Partial / 交叉 / 别名等派生类型）。
 */
function resolveTrackedFieldOnType(
  checker: ts.TypeChecker,
  rawType: ts.Type,
  propName: string,
): TrackedField | null {
  if (!TRACKED_PROP_NAMES.has(propName)) return null;
  const t =
    rawType.flags & (ts.TypeFlags.Union | ts.TypeFlags.Undefined | ts.TypeFlags.Null)
      ? checker.getNonNullableType(rawType)
      : rawType;
  if (!(t.flags & ts.TypeFlags.Object)) return null;
  const propSym = checker.getPropertyOfType(t, propName);
  return resolveTrackedFieldFromSymbol(propSym, propName);
}

function extractStringLiteralUnion(checker: ts.TypeChecker, expr: ts.Expression): string[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  const t = checker.getNonNullableType(checker.getTypeAtLocation(expr));
  if (t.isStringLiteral()) return [t.value];
  if (t.isUnion()) {
    const out: string[] = [];
    for (const m of t.types) {
      if (m.isStringLiteral()) out.push(m.value);
    }
    return out;
  }
  return [];
}

function isQueueStoreType(checker: ts.TypeChecker, rawType: ts.Type): boolean {
  const t = checker.getNonNullableType(rawType);
  const name = t.symbol?.name ?? t.aliasSymbol?.name;
  if (name === 'QueueStore') return true;
  if (t.isUnion()) return t.types.some(m => isQueueStoreType(checker, m));
  return false;
}

/** 判定单个函数体（含同文件或跨文件导入函数）直接修改了哪些形参下标（只追一层，结果按函数节点缓存） */
function getMutatedParamIndices(
  fn: ts.FunctionLikeDeclaration,
  checker: ts.TypeChecker,
  cache: WeakMap<ts.Node, Set<number>>,
): Set<number> {
  const cached = cache.get(fn);
  if (cached) return cached;

  const mutated = new Set<number>();
  cache.set(fn, mutated);
  if (!fn.body) return mutated;

  const paramIndexBySym = new Map<ts.Symbol, number>();
  fn.parameters.forEach((p, idx) => {
    if (ts.isIdentifier(p.name)) {
      const s = checker.getSymbolAtLocation(p.name);
      if (s) paramIndexBySym.set(s, idx);
    }
  });
  if (paramIndexBySym.size === 0) return mutated;

  const rootParamIndex = (e: ts.Expression): number | null => {
    let cur = unwrapExpr(e);
    while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = unwrapExpr(cur.expression);
    }
    if (ts.isIdentifier(cur)) {
      const s = checker.getSymbolAtLocation(cur);
      if (s && paramIndexBySym.has(s)) return paramIndexBySym.get(s)!;
    }
    return null;
  };

  const walk = (n: ts.Node) => {
    if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) {
      const idx = rootParamIndex(n.left);
      if (idx !== null) mutated.add(idx);
    } else if (ts.isDeleteExpression(n)) {
      const idx = rootParamIndex(n.expression);
      if (idx !== null) mutated.add(idx);
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const m = n.expression.name.text;
      if (R5_COLLECTION_MUTATORS.has(m)) {
        const idx = rootParamIndex(n.expression.expression);
        if (idx !== null) mutated.add(idx);
      } else if (
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === 'Object' &&
        m === 'assign' &&
        n.arguments.length >= 2
      ) {
        const idx = rootParamIndex(n.arguments[0]!);
        if (idx !== null) mutated.add(idx);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(fn.body);
  return mutated;
}

/** 解析调用目标（含跨文件 import 别名）对应的函数声明（只解一层） */
function resolveCalleeFunctionDecl(
  calleeExpr: ts.Expression,
  checker: ts.TypeChecker,
): ts.FunctionLikeDeclaration | null {
  const expr = unwrapExpr(calleeExpr);
  const targetNode = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
  let sym = checker.getSymbolAtLocation(targetNode);
  if (!sym) return null;
  if (sym.flags & ts.SymbolFlags.Alias) {
    sym = checker.getAliasedSymbol(sym);
  }
  const decls = sym.declarations ?? (sym.valueDeclaration ? [sym.valueDeclaration] : []);
  for (const d of decls) {
    if (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) {
      if (d.body) return d;
    } else if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer) {
      const init = unwrapExpr(d.initializer);
      if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) {
        return init;
      }
    }
  }
  return null;
}

function hasFileWriteCall(sf: ts.SourceFile): boolean {
  let found = false;
  const check = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : null;
      if (name && FILE_WRITE_CALLS.has(name)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, check);
  };
  check(sf);
  return found;
}

/** 仅当收尾 SQL 的所有引用都能核实为非绑定补丁时才忽略；未知参数仍按整行写入处理。 */
function isTurnMetadataPatch(node: ts.Node, checker: ts.TypeChecker): boolean {
  const decl = node.parent;
  if (!ts.isPropertyAccessExpression(decl) || decl.name.text !== 'replace' || !ts.isCallExpression(decl.parent)) return false;
  const sql = decl.parent.parent;
  if (!ts.isVariableDeclaration(sql) || !ts.isIdentifier(sql.name)) return false;
  const symbol = checker.getSymbolAtLocation(sql.name);
  if (!symbol || !(ts.isVariableDeclarationList(sql.parent) && sql.parent.flags & ts.NodeFlags.Const)) return false;
  const safeKeys = new Set(['requests', 'lastActiveAt', 'lastContext']);
  let uses = 0;
  let safe = true;
  const visit = (n: ts.Node) => {
    if (!safe) return;
    if (ts.isIdentifier(n) && n !== sql.name && n.text === symbol.name && checker.getSymbolAtLocation(n) === symbol) {
      uses++;
      const call = n.parent;
      const method = call.parent;
      const run = method.parent;
      const arg = ts.isCallExpression(call) && ts.isPropertyAccessExpression(method) && method.name.text === 'run' && ts.isCallExpression(run) && run.arguments[0];
      const patch = arg && ts.isIdentifier(arg) && checker.getSymbolAtLocation(arg)?.valueDeclaration;
      const init = patch && ts.isVariableDeclaration(patch) && ts.isVariableDeclarationList(patch.parent)
        && (patch.parent.flags & ts.NodeFlags.Const) !== 0 && patch.initializer;
      const obj = init && ts.isCallExpression(init) && init.expression.getText() === 'JSON.stringify' && init.arguments[0];
      safe = !!obj && ts.isObjectLiteralExpression(obj) && obj.properties.every(p =>
        ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && safeKeys.has(p.name.text));
    }
    ts.forEachChild(n, visit);
  };
  visit(node.getSourceFile());
  return uses > 0 && safe;
}

function writesSessionBinding(text: string, node: ts.Node, checker?: ts.TypeChecker): boolean {
  if (!SQL_SESSIONS_WRITE_RE.test(text)) return false;
  const sql = text.trim().replace(/\s+/g, ' ');
  // 委派库的双列表与引擎库的三列表同名，不按文件路径放行。
  if (/^INSERT OR REPLACE INTO sessions ?(?:\(owner, ?stamp\) )?VALUES ?\(\?, ?\?\);?$/i.test(sql)) return false;
  if (/^UPDATE sessions SET (?:version ?= ?\?(?:, )?)?(?:data ?= ?json_set\(data, ?'\$\.lastActiveAt', ?json\(\?\)\))? WHERE [^;]+;?$/i.test(sql)) return false;
  if (checker && /^INSERT INTO sessions ?\(id,data,version\) SELECT id,json_patch\(data,\?\),version FROM sessions WHERE \$\{\.\.\.\} ON CONFLICT\(id\) DO UPDATE SET data=excluded\.data$/i.test(sql)) {
    return !isTurnMetadataPatch(node, checker);
  }
  return true;
}

function checkR5StaticStringNode(
  n: ts.Node,
  fileHasWriteCall: boolean,
  recordFact: (fact: R5FactId, node: ts.Node, snippet: string, field?: string, fieldAllowed?: ReadonlySet<string>) => void,
  checker?: ts.TypeChecker,
): boolean {
  const text = extractStaticTemplateOrString(n);
  if (text === null) return false;
  if (/\baccounts\b/i.test(text) && /\b(?:UPDATE accounts SET (?:(?!\bWHERE\b)[^;])*?\bplace\s*=|(?:INSERT(?: OR \w+)?|REPLACE) INTO accounts\s*\([^)]*\bplace\b)/i.test(text.replace(/\s+/g, ' '))) {
    recordFact('account-placement', n, text.trim(), 'sql:accounts.place');
  }
  if (writesSessionBinding(text, n, checker)) {
    recordFact('session-binding', n, text.trim(), 'sql:sessions');
  }
  if (SQL_INPUTS_WRITE_RE.test(text)) {
    recordFact('message-queue', n, text.trim(), 'sql:inputs');
  }
  if (fileHasWriteCall && text.includes('session-engines.json')) {
    recordFact('session-binding', n, text.trim(), 'file:session-engines.json', SESSION_ENGINES_ALLOWED);
  }
  return ts.isTemplateExpression(n);
}

export interface ScanR5Options {
  /** 为 true 时不过滤 allowedWriters（供单测与复核核对每个写入点是否均被识别） */
  includeAllowedOwners?: boolean;
  /** 为 false 时跳过 QueueStore 类型检查（由调用方按依赖图确认文件不可能持有 QueueStore） */
  mayUseQueueStore?: boolean;
  /** 跨文件共享的「函数 -> 修改形参下标」缓存 */
  mutatingFnCache?: WeakMap<ts.Node, Set<number>>;
}

export function scanR5InSourceFile(
  sf: ts.SourceFile,
  repoRel: string,
  checker: ts.TypeChecker,
  out: R5Hit[],
  options?: ScanR5Options,
): void {
  const includeAllowed = options?.includeAllowedOwners === true;
  const mayUseQueueStore = options?.mayUseQueueStore !== false;
  const mutatingFnCache = options?.mutatingFnCache ?? new WeakMap<ts.Node, Set<number>>();
  const allowedByFact = new Map<R5FactId, ReadonlySet<string>>(
    R5_FACTS.map(f => [f.id, new Set(f.allowedWriters)]),
  );
  const seenKey = new Set<string>();

  const recordFact = (fact: R5FactId, node: ts.Node, snippet: string, field?: string, fieldAllowed?: ReadonlySet<string>) => {
    if (!includeAllowed) {
      if (fieldAllowed ? fieldAllowed.has(repoRel) : allowedByFact.get(fact)?.has(repoRel)) return;
    }
    const line = lineOf(sf, node);
    const dedup = `${fact}:${field ?? ''}:${line}`;
    if (seenKey.has(dedup)) return;
    seenKey.add(dedup);
    out.push({ fact, file: repoRel, line, snippet: snippet.slice(0, 100), ...(field ? { field } : {}) });
  };

  const isQueueStoreImpl = repoRel === 'server/src/claude/queueStore.ts';
  const fileHasWriteCall = hasFileWriteCall(sf);

  // 局部别名映射：symbol -> 所指向的追踪字段列表（支持 const map = (s.x ??= {}), 解构, for..of 等）
  const aliasMap = new Map<ts.Symbol, TrackedField[]>();
  const queueStoreSymCache = new Map<ts.Symbol, boolean>();

  const isCachedQueueStore = (rawExpr: ts.Expression): boolean => {
    const expr = unwrapExpr(rawExpr);
    let sym: ts.Symbol | undefined;
    if (ts.isIdentifier(expr)) sym = checker.getSymbolAtLocation(expr);
    else if (ts.isPropertyAccessExpression(expr)) sym = checker.getSymbolAtLocation(expr.name);
    if (sym) {
      if (queueStoreSymCache.has(sym)) return queueStoreSymCache.get(sym)!;
      const decl = sym.valueDeclaration ?? sym.declarations?.[0];
      const t = decl ? checker.getTypeOfSymbolAtLocation(sym, decl) : checker.getTypeAtLocation(expr);
      const res = isQueueStoreType(checker, t);
      queueStoreSymCache.set(sym, res);
      return res;
    }
    return isQueueStoreType(checker, checker.getTypeAtLocation(expr));
  };

  function resolveTrackedFields(rawExpr: ts.Expression, inWriteContext = false): TrackedField[] {
    const expr = unwrapExpr(rawExpr);

    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      if (sym && aliasMap.has(sym)) return aliasMap.get(sym)!;
      return [];
    }

    if (ts.isPropertyAccessExpression(expr)) {
      const propName = expr.name.text;
      if (TRACKED_PROP_NAMES.has(propName)) {
        const sym = checker.getSymbolAtLocation(expr.name);
        const direct = resolveTrackedFieldFromSymbol(sym, propName);
        if (direct) return [direct];

        // 通过接收者类型按属性符号查找声明（覆盖 Pick / 交叉 / 联合 / 别名类型）
        const viaObj = resolveTrackedFieldOnType(checker, getFastExprType(checker, expr.expression), propName);
        if (viaObj) return [viaObj];
      }

      // 嵌套访问向上追溯接收者；
      // FeatureSettings.placement 的子属性仅显式追踪 PlacementState.saved / active，不把 problem 算作位置写入
      return resolveTrackedFields(expr.expression, inWriteContext).filter(
        f => f.path !== 'FeatureSettings.placement',
      );
    }

    if (ts.isElementAccessExpression(expr)) {
      // 情形 1：先递归检查接收者本身是否已是受追踪字段（如 s.sessionConfigs[id]、(s.unknownSessionConfigs ??= {})[sid]、map[id]）
      const inner = resolveTrackedFields(expr.expression, inWriteContext);
      if (inner.length > 0) return inner;
      // 情形 2：对受追踪状态对象（含 Pick 派生类型）做括号属性访问，如 s['sessionConfigs']、s[key]、tp['sessionProfiles']
      const arg = expr.argumentExpression;
      if (arg && !ts.isNumericLiteral(arg)) {
        const litText = ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) ? arg.text : null;
        let candidateKeys: string[] = [];
        if (litText !== null) {
          if (TRACKED_PROP_NAMES.has(litText)) candidateKeys = [litText];
        } else if (inWriteContext) {
          candidateKeys = extractStringLiteralUnion(checker, arg).filter(k => TRACKED_PROP_NAMES.has(k));
        }
        if (candidateKeys.length > 0) {
          const objType = getFastExprType(checker, expr.expression);
          const hits: TrackedField[] = [];
          for (const k of candidateKeys) {
            const f = resolveTrackedFieldOnType(checker, objType, k);
            if (f) hits.push(f);
          }
          if (hits.length > 0) return hits;
        }
      }
      return [];
    }

    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return resolveTrackedFields(expr.left, inWriteContext);
    }

    return [];
  }

  // 第一遍：注册变量别名、解构与 for..of 别名（按源码顺序一次扫描即可覆盖绝大多数局部链式别名）
  function registerAliases(n: ts.Node) {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name)) {
        const fields = resolveTrackedFields(n.initializer);
        if (fields.length > 0) {
          const sym = checker.getSymbolAtLocation(n.name);
          if (sym) aliasMap.set(sym, fields);
        }
      } else if (ts.isObjectBindingPattern(n.name)) {
        const hasCandidate = n.name.elements.some(el => {
          const pName = el.propertyName
            ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : null
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          return pName !== null && TRACKED_PROP_NAMES.has(pName);
        });
        if (!hasCandidate) {
          ts.forEachChild(n, registerAliases);
          return;
        }
        const initType = getFastExprType(checker, n.initializer);
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const propName = el.propertyName
            ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : null
            : el.name.text;
          const f = propName ? resolveTrackedFieldOnType(checker, initType, propName) : null;
          if (f) {
            const sym = checker.getSymbolAtLocation(el.name);
            if (sym) aliasMap.set(sym, [f]);
          }
        }
      }
    } else if (
      ts.isForOfStatement(n) &&
      ts.isVariableDeclarationList(n.initializer) &&
      n.initializer.declarations.length === 1
    ) {
      const decl = n.initializer.declarations[0]!;
      if (ts.isIdentifier(decl.name)) {
        const iter = unwrapExpr(n.expression);
        if (ts.isArrayLiteralExpression(iter)) {
          const collected = new Map<string, TrackedField>();
          for (const el of iter.elements) {
            for (const f of resolveTrackedFields(el)) collected.set(f.path, f);
          }
          if (collected.size > 0) {
            const sym = checker.getSymbolAtLocation(decl.name);
            if (sym) aliasMap.set(sym, [...collected.values()]);
          }
        }
      }
    }
    ts.forEachChild(n, registerAliases);
  }
  registerAliases(sf);

  const resolveLocalObjLit = (rawSrc: ts.Expression): ts.ObjectLiteralExpression | null => {
    const e = unwrapExpr(rawSrc);
    if (ts.isObjectLiteralExpression(e)) return e;
    if (ts.isIdentifier(e)) {
      const sym = checker.getSymbolAtLocation(e);
      const decl = sym?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && decl.getSourceFile() === sf) {
        const init = unwrapExpr(decl.initializer);
        if (ts.isObjectLiteralExpression(init)) return init;
      }
    }
    return null;
  };

  /** 仅从对象字面量（直接或追溯同文件 const/let 初始化器）提取显式写出的受追踪属性名，跳过 SpreadAssignment */
  const collectExplicitTrackedPropNames = (objLit: ts.ObjectLiteralExpression): string[] => {
    const names: string[] = [];
    for (const prop of objLit.properties) {
      if (ts.isSpreadAssignment(prop)) continue;
      const pName =
        (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ? prop.name.text
          : null;
      if (pName && TRACKED_PROP_NAMES.has(pName)) names.push(pName);
    }
    return names;
  };

  const recordExplicitFieldsForTarget = (
    targetExpr: ts.Expression,
    rawSrc: ts.Expression,
    reportNode: ts.Node,
    allowTypeFallback: boolean,
  ) => {
    const objLit = resolveLocalObjLit(rawSrc);
    if (objLit) {
      const propNames = collectExplicitTrackedPropNames(objLit);
      if (propNames.length === 0) return;
      const targetType = getFastExprType(checker, targetExpr);
      for (const pName of propNames) {
        const f = resolveTrackedFieldOnType(checker, targetType, pName);
        if (f) recordFact(f.fact, reportNode, reportNode.getText(sf), f.path, f.allowedWriters);
      }
      return;
    }

    if (allowTypeFallback) {
      // 非对象字面量补丁（如函数参数 patch: { forks: ... }）：若源与目标同类型（如整份展开），不逐个枚举
      const targetType = checker.getNonNullableType(getFastExprType(checker, targetExpr));
      const srcType = checker.getNonNullableType(checker.getTypeAtLocation(unwrapExpr(rawSrc)));
      if (srcType === targetType) return;
      for (const prop of srcType.getProperties()) {
        if (!TRACKED_PROP_NAMES.has(prop.name)) continue;
        const f = resolveTrackedFieldOnType(checker, targetType, prop.name);
        if (f) recordFact(f.fact, reportNode, reportNode.getText(sf), f.path, f.allowedWriters);
      }
    }
  };

  const isSessionEnginesPathHelper = (ident: ts.Identifier): boolean => {
    const p = ident.parent;
    if (
      ts.isImportSpecifier(p) ||
      ts.isExportSpecifier(p) ||
      (ts.isFunctionDeclaration(p) && p.name === ident)
    ) {
      return false;
    }
    let sym = checker.getSymbolAtLocation(ident);
    if (!sym) return false;
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const decls = sym.declarations ?? (sym.valueDeclaration ? [sym.valueDeclaration] : []);
    return decls.some(d => d.getSourceFile().fileName.replaceAll('\\', '/').endsWith('/session/store.ts'));
  };

  // 只排除反序列化构造的新状态和落盘副本自己的字段，浅拷贝共享的字典仍是活状态。
  function isDetachedBinding(target: ts.Expression, field: TrackedField): boolean {
    if (field.fact !== 'session-binding') return false;
    let root = unwrapExpr(target);
    while (!ts.isIdentifier(root)) {
      if (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unwrapExpr(root.expression);
      else if (ts.isBinaryExpression(root) && root.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) root = unwrapExpr(root.left);
      else return false;
    }
    const rootSymbol = checker.getSymbolAtLocation(root);
    const decl = rootSymbol?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isVariableDeclarationList(decl.parent)
      || !(decl.parent.flags & ts.NodeFlags.Const)) return false;
    const init = unwrapExpr(decl.initializer);
    const block = decl.parent.parent.parent;
    if (!ts.isBlock(block)) return false;
    const fn = block.parent;
    if (ts.isFunctionDeclaration(fn) && fn.name?.text === 'sanitize' && ts.isCallExpression(init)
      && ts.isIdentifier(init.expression) && init.expression.text === 'emptyState' && init.arguments.length === 0) {
      const last = block.statements.at(-1);
      return !!last && ts.isReturnStatement(last) && !!last.expression && checker.getSymbolAtLocation(last.expression) === rootSymbol;
    }
    if (!ts.isObjectLiteralExpression(init) || !block.statements.some(st => ts.isVariableStatement(st) && st.declarationList.declarations.some(d => {
      const call = d.initializer;
      const disk = call && ts.isCallExpression(call) && call.arguments[0];
      return call && ts.isCallExpression(call) && call.expression.getText(sf) === 'JSON.stringify'
        && disk && ts.isCallExpression(disk) && disk.expression.getText(sf) === 'stateForDisk' && disk.arguments[0]
        && checker.getSymbolAtLocation(disk.arguments[0]) === rootSymbol;
    }))) return false;
    if (ts.isDeleteExpression(target.parent) && ts.isPropertyAccessExpression(target) && target.expression === root) return true;
    return init.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText(sf) === field.property && ts.isObjectLiteralExpression(p.initializer));
  }

  // 第二遍：扫描全部写入点
  function visit(n: ts.Node) {
    // 1. SQL 写 sessions / inputs 表 & 任意文件写入 session-engines.json
    if (checkR5StaticStringNode(n, fileHasWriteCall, recordFact, checker)) return;

    // 1b. 非属主文件引用 session/store.ts 导出的路径函数 defaultSessionEnginesFile
    if (ts.isIdentifier(n) && n.text === 'defaultSessionEnginesFile' && isSessionEnginesPathHelper(n)) {
      recordFact('session-binding', n, n.parent.getText(sf), 'file:session-engines.json', SESSION_ENGINES_ALLOWED);
    }

    // 2. 赋值语句（= / ??= / ||= / &&= / += / -=）
    if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) {
      const fields = resolveTrackedFields(n.left, true);
      for (const f of fields) {
        if (isDetachedBinding(n.left, f)) continue;
        recordFact(f.fact, n, n.getText(sf), f.path, f.allowedWriters);
      }
      // 根状态或 Pick 派生状态整体替换（如 `this.data = { ...this.data, sessionConfigs: {...} }` / `tp = { ...tp, sessionProfiles: {} }`）
      if (fields.length === 0 && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        recordExplicitFieldsForTarget(n.left, n.right, n, false);
      }
    }

    // 3. delete 语句
    if (ts.isDeleteExpression(n)) {
      const fields = resolveTrackedFields(n.expression, true);
      for (const f of fields) {
        if (isDetachedBinding(n.expression, f)) continue;
        recordFact(f.fact, n, n.getText(sf), f.path, f.allowedWriters);
      }
    }

    // 4. 方法与函数调用：Object.assign / 数组与 Map 变更 / 同文件或跨文件变更辅助函数 / QueueStore
    if (ts.isCallExpression(n)) {
      // 4a. Object.assign(target, ...sources)
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === 'Object' &&
        n.expression.name.text === 'assign' &&
        n.arguments.length >= 2
      ) {
        const target = n.arguments[0]!;
        const directFields = resolveTrackedFields(target);
        for (const f of directFields) {
          recordFact(f.fact, n, n.getText(sf), f.path, f.allowedWriters);
        }
        // Object.assign(state, { sessionConfigs: ... }) 或 Object.assign(tp, { sessionProfiles: {} })
        if (directFields.length === 0) {
          for (const src of n.arguments.slice(1)) {
            recordExplicitFieldsForTarget(target, src, n, true);
          }
        }
      }

      // 4b. 数组 / Map / Set 变更方法（push/splice/set/delete/clear/add 等）
      if (ts.isPropertyAccessExpression(n.expression)) {
        const method = n.expression.name.text;
        if (R5_COLLECTION_MUTATORS.has(method)) {
          const fields = resolveTrackedFields(n.expression.expression, true);
          for (const f of fields) {
            recordFact(f.fact, n, n.getText(sf), f.path, f.allowedWriters);
          }
        }
        // 4c. QueueStore 写方法（按类型检查器识别接收者为 QueueStore，不依赖变量名）
        if (mayUseQueueStore && R5_QUEUE_WRITE_METHODS.has(method) && isCachedQueueStore(n.expression.expression)) {
          recordFact('message-queue', n, n.getText(sf), `QueueStore.${method}`);
        }
        if (isQueueStoreImpl && method === 'writeFileSync') {
          recordFact('message-queue', n, n.getText(sf), 'QueueStore.writeFileSync');
        }
      } else if (isQueueStoreImpl && ts.isIdentifier(n.expression) && n.expression.text === 'writeJsonAtomicSync') {
        recordFact('message-queue', n, n.getText(sf), 'QueueStore.writeJsonAtomicSync');
      }

      // 4d. 同文件或跨文件（一层）会修改入参的辅助函数调用（如 setMessageOrigin(store.state.handoffOrigins, ...)）
      if (n.arguments.length > 0) {
        let trackedArgs: Array<{ idx: number; fields: TrackedField[] }> | null = null;
        for (let idx = 0; idx < n.arguments.length; idx++) {
          const fields = resolveTrackedFields(n.arguments[idx]!);
          if (fields.length > 0) {
            if (!trackedArgs) trackedArgs = [];
            trackedArgs.push({ idx, fields });
          }
        }
        if (trackedArgs) {
          const fnDecl = resolveCalleeFunctionDecl(n.expression, checker);
          if (fnDecl) {
            const mutatedParams = getMutatedParamIndices(fnDecl, checker, mutatingFnCache);
            for (const { idx, fields } of trackedArgs) {
              if (!mutatedParams.has(idx)) continue;
              for (const f of fields) {
                recordFact(f.fact, n, n.getText(sf), f.path, f.allowedWriters);
              }
            }
          }
        }
      }
    }

    ts.forEachChild(n, visit);
  }
  visit(sf);
}

export function scanR5AstOnlyInSourceFile(sf: ts.SourceFile, repoRel: string, out: R5Hit[]): void {
  const allowedByFact = new Map<R5FactId, ReadonlySet<string>>(
    R5_FACTS.map(f => [f.id, new Set(f.allowedWriters)]),
  );
  const seenKey = new Set<string>();
  const recordFact = (fact: R5FactId, node: ts.Node, snippet: string, field?: string, fieldAllowed?: ReadonlySet<string>) => {
    if (fieldAllowed ? fieldAllowed.has(repoRel) : allowedByFact.get(fact)?.has(repoRel)) return;
    const line = lineOf(sf, node);
    const dedup = `${fact}:${field ?? ''}:${line}`;
    if (seenKey.has(dedup)) return;
    seenKey.add(dedup);
    out.push({ fact, file: repoRel, line, snippet: snippet.slice(0, 100), ...(field ? { field } : {}) });
  };
  const fileHasWriteCall = hasFileWriteCall(sf);
  const visit = (n: ts.Node) => {
    if (checkR5StaticStringNode(n, fileHasWriteCall, recordFact)) return;
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// ============================================================================
// 主入口：只为需要类型检查的文件构建一次最小 Program
// ============================================================================

export interface ScanArchitectureOptions {
  /** 可选：对指定文件额外以 includeAllowedOwners: true 扫一遍 R5（复用同一个 Program，供测试核对负责模块写入） */
  collectR5WithAllowedOwnersFor?: readonly string[];
}

export function scanArchitecture(repoRoot: string, options?: ScanArchitectureOptions): ArchitectureScanResult {
  const tStart = Date.now();
  const resolveRelative = createResolver();

  const serverProdFiles = walkTsFiles(path.join(repoRoot, 'server/src')).filter(
    f => !isTestOrFixtureFile(toRepoRel(repoRoot, f)),
  );
  const webProdFiles = walkTsFiles(path.join(repoRoot, 'web/src')).filter(
    f => !isTestOrFixtureFile(toRepoRel(repoRoot, f)),
  );
  const sharedProdFiles = walkTsFiles(path.join(repoRoot, 'shared/src')).filter(
    f => !isTestOrFixtureFile(toRepoRel(repoRoot, f)),
  );

  const sfCache = new Map<string, ts.SourceFile>();
  const refsCache = new Map<string, ParsedRef[]>();
  const getSourceAndRefs = (abs: string): { sf: ts.SourceFile; refs: ParsedRef[] } => {
    const key = path.resolve(abs);
    let sf = sfCache.get(key);
    if (!sf) {
      sf = parseSourceFile(key);
      sfCache.set(key, sf);
    }
    let refs = refsCache.get(key);
    if (!refs) {
      refs = extractRefs(sf);
      refsCache.set(key, refs);
    }
    return { sf, refs };
  };

  // 先做纯 AST 扫描（R1 / R3 / R4 / R6），同时收集 R2 与 R5 需要类型检查的精确文件集合
  const r1: R1Hit[] = [];
  const r2: R2Hit[] = [];
  const r3: R3Hit[] = [];
  const r4: R4Hit[] = [];
  const r5: R5Hit[] = [];
  const r5ShadowInterfaces: R5ShadowInterfaceHit[] = [];

  const r2TargetFiles: string[] = [];
  const importersByTarget = new Map<string, Set<string>>();

  for (const abs of serverProdFiles) {
    const repoRel = toRepoRel(repoRoot, abs);
    const { sf, refs } = getSourceAndRefs(abs);
    const inAdaptersOrRuntime =
      repoRel.startsWith('server/src/engine/adapters/') || repoRel.startsWith('server/src/engine/runtime/');
    if (inAdaptersOrRuntime) r2TargetFiles.push(abs);

    for (const ref of refs) {
      if (ref.kind === 'url' || !ref.spec.startsWith('.')) continue;
      const resolved = resolveRelative(abs, ref.spec);
      if (!resolved) continue;
      let set = importersByTarget.get(resolved);
      if (!set) {
        set = new Set();
        importersByTarget.set(resolved, set);
      }
      set.add(abs);

      const targetRel = toRepoRel(repoRoot, resolved);
      if (inAdaptersOrRuntime) {
        if (targetRel.startsWith('server/src/') && !targetRel.startsWith('server/src/engine/') && !(targetRel in R1_ALLOWED_COMMON)) {
          r1.push({ from: repoRel, to: targetRel, kind: ref.kind, line: ref.line });
        }
      }
      if (isR3EntryFile(repoRel) && isR3ForbiddenTarget(targetRel)) {
        r3.push({ from: repoRel, to: targetRel, kind: ref.kind, line: ref.line });
      }
    }

    scanR4InFile(sf, repoRel, r4);
    scanR5ShadowInterfacesInSourceFile(sf, repoRel, r5ShadowInterfaces);
  }

  for (const abs of [...webProdFiles, ...sharedProdFiles]) {
    const repoRel = toRepoRel(repoRoot, abs);
    const { sf } = getSourceAndRefs(abs);
    scanR4InFile(sf, repoRel, r4);
  }

  // R6: 从真实入口按值引用、类型引用和 new URL() 计算可达文件
  const seen = new Set<string>();
  const stack = R6_PROD_ENTRIES.map(e => path.resolve(repoRoot, e));
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur) || !/\.(ts|tsx)$/.test(cur) || !fs.existsSync(cur)) continue;
    seen.add(cur);
    const { refs } = getSourceAndRefs(cur);
    for (const ref of refs) {
      if (!ref.spec.startsWith('.')) continue;
      const resolved = resolveRelative(cur, ref.spec);
      if (resolved && !seen.has(resolved)) stack.push(resolved);
    }
  }
  const r6 = serverProdFiles
    .filter(f => !seen.has(f))
    .map(f => toRepoRel(repoRoot, f))
    .sort();

  // 计算可能持有 QueueStore 的文件闭包（只对这些文件检查 QueueStore 写方法）
  const queueStoreSeed = path.resolve(repoRoot, 'server/src/claude/queueStore.ts');
  const queueStoreSet = new Set<string>();
  const qQueue = [queueStoreSeed];
  while (qQueue.length > 0) {
    const cur = qQueue.pop()!;
    if (queueStoreSet.has(cur)) continue;
    queueStoreSet.add(cur);
    const importers = importersByTarget.get(cur);
    if (importers) {
      for (const imp of importers) {
        if (!queueStoreSet.has(imp)) qQueue.push(imp);
      }
    }
  }

  // R5 类型检查预筛：文件文本出现任一受追踪字段名/路径函数名，或位于 QueueStore 闭包内，均进入类型检查；其余走纯 AST 检查
  const r5TypeCheckSet = new Set<string>();
  for (const abs of serverProdFiles) {
    const { sf } = getSourceAndRefs(abs);
    if (queueStoreSet.has(abs) || R5_PREFILTER_RE.test(sf.text)) {
      r5TypeCheckSet.add(abs);
    } else {
      scanR5AstOnlyInSourceFile(sf, toRepoRel(repoRoot, abs), r5);
    }
  }

  // 只为 R2 + R5 类型检查目标构建一次共享 Program
  const tProgramStart = Date.now();
  const programRoots = [...new Set([...r2TargetFiles, ...r5TypeCheckSet])];
  const tsconfigPath = path.join(repoRoot, 'server/tsconfig.json');
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(tsconfigPath));
  const program = ts.createProgram(programRoots, parsed.options);
  const checker = program.getTypeChecker();
  const tProgramDone = Date.now();

  const r2Set = new Set(r2TargetFiles);
  const mutatingFnCache = new WeakMap<ts.Node, Set<number>>();
  const collectAllowedSet = options?.collectR5WithAllowedOwnersFor
    ? new Set(options.collectR5WithAllowedOwnersFor.map(p => p.replaceAll('\\', '/')))
    : null;
  const r5WithAllowedOwners: R5Hit[] | undefined = collectAllowedSet ? [] : undefined;

  for (const abs of programRoots) {
    const sf = program.getSourceFile(abs);
    if (!sf) continue;
    const repoRel = toRepoRel(repoRoot, abs);
    if (r2Set.has(abs)) scanR2InSourceFile(sf, repoRel, checker, r2);
    if (r5TypeCheckSet.has(abs)) {
      scanR5InSourceFile(sf, repoRel, checker, r5, {
        mayUseQueueStore: queueStoreSet.has(abs),
        mutatingFnCache,
      });
      if (collectAllowedSet?.has(repoRel) && r5WithAllowedOwners) {
        scanR5InSourceFile(sf, repoRel, checker, r5WithAllowedOwners, {
          includeAllowedOwners: true,
          mayUseQueueStore: queueStoreSet.has(abs),
          mutatingFnCache,
        });
      }
    }
  }

  const tEnd = Date.now();

  return {
    r1,
    r2,
    r3,
    r4,
    r5,
    r5ShadowInterfaces,
    r6,
    ...(r5WithAllowedOwners ? { r5WithAllowedOwners } : {}),
    timingsMs: {
      program: tProgramDone - tProgramStart,
      scan: (tProgramStart - tStart) + (tEnd - tProgramDone),
      total: tEnd - tStart,
    },
  };
}
