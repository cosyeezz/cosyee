// 工具参数 JSON Schema 表格：支持嵌套对象缩进、必填标识、枚举/默认值提示，并可切换原始 JSON。
import { useMemo, useState } from 'react';

interface SchemaRow {
  key: string;
  name: string;
  depth: number;
  type: string;
  required: boolean;
  description: string;
}

function formatSchemaType(node: Record<string, unknown>): string {
  const t = node.type;
  if (Array.isArray(t)) return t.join(' | ');
  if (t === 'array') {
    const items = node.items as Record<string, unknown> | undefined;
    if (items && typeof items === 'object') {
      const inner = formatSchemaType(items);
      return inner ? `${inner}[]` : 'array';
    }
    return 'array';
  }
  if (typeof t === 'string') return t;
  if (Array.isArray(node.enum)) return 'enum';
  if (Array.isArray(node.oneOf)) return 'oneOf';
  if (Array.isArray(node.anyOf)) return 'anyOf';
  return 'any';
}

function buildDescription(node: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof node.description === 'string' && node.description.trim()) {
    parts.push(node.description.trim());
  }
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const vals = node.enum.map((v) => JSON.stringify(v)).join(' / ');
    parts.push(`可选：${vals}`);
  }
  if (node.default !== undefined) {
    parts.push(`默认：${JSON.stringify(node.default)}`);
  }
  return parts.join(' · ');
}

function flattenProperties(
  node: Record<string, unknown>,
  depth = 0,
  prefix = '',
  out: SchemaRow[] = [],
): SchemaRow[] {
  const props = node.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return out;
  const reqSet = new Set(Array.isArray(node.required) ? node.required.filter((x): x is string => typeof x === 'string') : []);

  for (const [name, rawVal] of Object.entries(props as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const prop = rawVal as Record<string, unknown>;
    const key = prefix ? `${prefix}.${name}` : name;
    out.push({
      key,
      name,
      depth,
      type: formatSchemaType(prop),
      required: reqSet.has(name),
      description: buildDescription(prop),
    });

    // 嵌套对象属性递归展开（最多 4 层，避免极端 schema 过深）
    if (depth < 4) {
      if (prop.properties && typeof prop.properties === 'object') {
        flattenProperties(prop, depth + 1, key, out);
      } else if (prop.type === 'array' && prop.items && typeof prop.items === 'object') {
        const items = prop.items as Record<string, unknown>;
        if (items.properties && typeof items.properties === 'object') {
          flattenProperties(items, depth + 1, `${key}[]`, out);
        }
      }
    }
  }
  return out;
}

export interface SchemaTableProps {
  schema: Record<string, unknown> | null;
  rawSchema: string | null;
}

export function SchemaTable({ schema, rawSchema }: SchemaTableProps) {
  const [showRaw, setShowRaw] = useState(false);

  const rows = useMemo(() => (schema ? flattenProperties(schema) : []), [schema]);
  const prettyJson = useMemo(() => {
    if (schema) {
      try {
        return JSON.stringify(schema, null, 2);
      } catch {
        // fall through
      }
    }
    return rawSchema ?? '';
  }, [schema, rawSchema]);

  if (!schema && !rawSchema) return null;

  return (
    <div className="cz-ep__schema">
      <div className="cz-ep__schema-head">
        <span className="cz-ep__schema-title">
          参数定义
          {rows.length > 0 && <span className="cz-ep__muted">（{rows.length}）</span>}
        </span>
        <button
          type="button"
          className="cz-fp__btn cz-ep__schema-toggle"
          aria-pressed={showRaw}
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? '参数表' : '原始 JSON'}
        </button>
      </div>

      {showRaw || !schema ? (
        <pre className="cz-ep__json" tabIndex={0}>
          {prettyJson}
        </pre>
      ) : rows.length === 0 ? (
        <div className="cz-ep__empty-inline">该工具无需输入参数</div>
      ) : (
        <div className="cz-ep__table-wrap">
          <table className="cz-ep__table">
            <thead>
              <tr>
                <th>参数名</th>
                <th>类型</th>
                <th>必填</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="cz-ep__col-name">
                    <span
                      className="cz-ep__param-name"
                      style={r.depth > 0 ? { paddingLeft: `${r.depth * 14}px` } : undefined}
                    >
                      {r.depth > 0 && <span className="cz-ep__param-tree" aria-hidden="true">└</span>}
                      <code>{r.name}</code>
                    </span>
                  </td>
                  <td className="cz-ep__col-type">
                    <span className="cz-ep__type-pill">{r.type}</span>
                  </td>
                  <td className="cz-ep__col-req">
                    {r.required ? (
                      <span className="cz-ep__req-yes">必填</span>
                    ) : (
                      <span className="cz-ep__req-no">选填</span>
                    )}
                  </td>
                  <td className="cz-ep__col-desc">{r.description || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
