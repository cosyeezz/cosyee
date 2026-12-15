import { randomUUID } from 'node:crypto';
import type { CosyeeMcpExtraTool } from '../delegate/mcp.js';
import type { Json } from '../transcript.js';
import type { VaultCardStore } from './cards.js';
import type { VaultItemPatch, VaultItemView } from './db.js';
import { isSensitiveParam, type VaultTypeDef } from './types.js';

type Item = Pick<VaultItemView, 'id' | 'title' | 'tags' | 'types' | 'note' | 'params' | 'ui'>;

interface Vault {
  listItems(filter: { q: string; type?: string }): Item[];
  getItem(id: string): Item | null;
  putItem(id: string, patch: VaultItemPatch, opts?: { secrets: Record<string, string> }): Item;
  listTypes(): readonly VaultTypeDef[];
}

interface Deps {
  vault: Vault;
  cards: VaultCardStore;
  sessionId: string;
  currentTurnUserId: () => string | undefined;
  immediate: boolean;
}

type Outcome = { ok: true } | { ok: false; reason: 'expired' | 'cancelled' };
interface Request {
  sessionId: string;
  vault: Vault;
  cards: VaultCardStore;
  itemId: string;
  keys: string[];
  timer: NodeJS.Timeout;
  resolve?: (outcome: Outcome) => void;
}

const requests = new Map<string, Request>();
const results = new Map<string, ({ cardId: string } & ({ ok: true } | { cancelled: true }))[]>();

export function takeImmediateResults(sessionId: string) {
  const batch = results.get(sessionId) ?? [];
  results.delete(sessionId);
  return batch;
}

function finish(cardId: string, outcome: Outcome) {
  const request = requests.get(cardId);
  if (!request) return;
  requests.delete(cardId);
  clearTimeout(request.timer);
  const { sessionId, cards, resolve } = request;
  if (resolve) resolve(outcome);
  else {
    const batch = results.get(sessionId) ?? [];
    batch.push(outcome.ok ? { cardId, ok: true } : { cardId, cancelled: true });
    results.set(sessionId, batch);
  }
  cards.finish(sessionId, cardId, outcome.ok ? 'done' : outcome.reason);
}

export function abortSessionSecretWaiters(sessionId: string) {
  for (const [id, request] of requests) {
    if (request.sessionId === sessionId) finish(id, { ok: false, reason: 'cancelled' });
  }
}

function parameters(definitions: readonly VaultTypeDef[], types: string[]) {
  const fields = new Map<string, boolean>();
  for (const type of definitions) {
    if (!types.includes(type.key)) continue;
    for (const param of type.params) fields.set(type.key + '.' + param.key, isSensitiveParam(param));
  }
  return fields;
}

export async function resolveSecretRequest(cardId: string, values: Record<string, string> | null): Promise<{ ok: boolean }> {
  const request = requests.get(cardId);
  if (!request) return { ok: false };
  if (values === null) {
    finish(cardId, { ok: false, reason: 'cancelled' });
    return { ok: true };
  }
  const { vault, itemId, keys } = request;
  // 等待期间条目类型可能已变。只接受卡片上列出的完整键集，失败可重试。
  try {
    const item = vault.getItem(itemId);
    if (!item || Object.keys(values).length !== keys.length) return { ok: false };
    const fields = parameters(vault.listTypes(), item.types);
    if (!keys.every(k => fields.get(k) && Object.hasOwn(values, k) &&
      typeof values[k] === 'string' && values[k]!.length > 0)) return { ok: false };
    vault.putItem(itemId, {}, { secrets: values });
  } catch {
    // 底层异常可能包含提交内容，禁止回传或记录。
    return { ok: false };
  }
  finish(cardId, { ok: true });
  return { ok: true };
}

const guidance = '绝不在对话里索要密码，需要密码时调用 vault_request_secret。若用户直接发了密码，提醒用户这条消息已经留在会话记录里，不要把密码写进 note 或工具参数。';
const str = { type: 'string' };
const strings = { type: 'array', items: str };
const validStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(k => typeof k === 'string' && k.trim());
const error = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });
const reply = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function summary({ id, title, tags, types, note }: Item) {
  return { id, title, tags, types, excerpt: Array.from(note).slice(0, 160).join('') };
}

export function vaultTools(deps: Deps): CosyeeMcpExtraTool[] {
  const { vault, cards, sessionId, currentTurnUserId, immediate } = deps;
  function tool(name: string, description: string, properties: Json, required: string[],
    run: (args: Json) => Json | Promise<Json>): CosyeeMcpExtraTool {
    return {
      def: {
        name, description: description + guidance,
        inputSchema: { type: 'object', properties, required, additionalProperties: false },
      },
      async call(args) {
        try {
          if (Object.keys(args).some(k => !Object.hasOwn(properties, k))) {
            return error('不允许 secrets、x 或其他未声明字段。敏感值请用 vault_request_secret。');
          }
          if (required.some(k => args[k] === undefined) || Object.keys(args).some(k =>
            properties[k].type === 'string' ? typeof args[k] !== 'string' :
              properties[k].type === 'array' ? !validStrings(args[k]) :
                !args[k] || typeof args[k] !== 'object' || Array.isArray(args[k]))) {
            return error('备忘录参数格式错误。');
          }
          return await run(args);
        } catch {
          return error('隐私（vault）操作失败，请检查隐私状态后重试。');
        }
      },
    };
  }

  function show(item: Item, action: 'saved' | 'updated' | 'found') {
    const { id, ...info } = summary(item);
    cards.add(sessionId, { ...info, itemId: id, kind: 'item', turnUserId: currentTurnUserId(), action });
  }

  return [
    tool('vault_save', '用户说「记一下」「保存到备忘录」时调用。有 id 时更新，标签和类型追加，params 仅接受如 login.username 的非敏感参数。',
      { id: str, title: str, tags: strings, types: strings, note: str, params: { type: 'object' } },
      ['title'], ({ id, title, tags = [], types, note, params = {} }) => {
        if (!title.trim()) return error('标题不能为空。');
        const old = id === undefined ? null : vault.getItem(id);
        if (id !== undefined && !old) return error('条目不存在。');
        const added: string[] = types ?? (old ? [] : ['note']);
        const active = [...new Set([...(old?.types ?? []), ...added])];
        const definitions = vault.listTypes();
        const fields = parameters(definitions, active);
        for (const [key, value] of Object.entries(params)) {
          if (fields.get(key) !== false) return error('拒收敏感或未定义的参数，请用 vault_request_secret 补填敏感值。');
          if (value !== null && typeof value === 'object' && !validStrings(value)) {
            return error('参数不接受嵌套对象。');
          }
        }
        if (added.some(k => !definitions.some(type => type.key === k))) return error('未知条目类型。');
        const prior = old?.ui.pendingSecrets;
        const pending = new Set(validStrings(prior) ? prior : []);
        if (active.includes('login')) {
          const password = old?.params['login.password'] as { has: boolean } | undefined;
          if (password?.has) pending.delete('login.password');
          else pending.add('login.password');
        }
        const pendingSecrets = [...pending];
        const item = vault.putItem(id ?? randomUUID(), {
          f: { title, ...(note === undefined ? {} : { note }) },
          t: Object.fromEntries(added.map(k => [k, true])),
          g: Object.fromEntries((tags as string[]).map(k => [k, true])),
          p: params,
          u: { ...(!old && { source: 'session' }), pendingSecrets },
        });
        show(item, old ? 'updated' : 'saved');
        return reply({ id: item.id, pendingSecrets });
      }),
    tool('vault_search', '用户说「查一下我存的 xx」时搜索备忘录，最多返回 20 条。',
      { q: str, type: str }, ['q'], ({ q, type }) => {
        const items = vault.listItems({ q, type }).slice(0, 20);
        if (items[0]) show(items[0], 'found');
        return reply(items.map(summary));
      }),
    tool('vault_get', '按 id 读取备忘录，敏感参数只返回是否已填写。', { id: str }, ['id'], ({ id }) => {
      const item = vault.getItem(id);
      if (!item) return error('条目不存在。');
      const { title, tags, types, note, params } = item;
      return reply({ title, tags, types, note, params });
    }),
    tool('vault_request_secret', '需要密码等敏感值时，让用户在卡片里填写。keys 为敏感参数键，如 login.password。',
      { id: str, keys: strings }, ['id', 'keys'], ({ id, keys }) => {
        const item = vault.getItem(id);
        if (!item) return error('条目不存在。');
        const fields = parameters(vault.listTypes(), item.types);
        const requested = [...new Set<string>(keys)];
        if (!requested.length || requested.some(k => !fields.get(k))) return error('只能请求该条目的敏感参数键。');
        const { title, tags, types } = item;
        const card = cards.add(sessionId, {
          itemId: id, title, tags, types, turnUserId: currentTurnUserId(),
          kind: 'secret', action: 'updated', keys: requested, state: 'pending',
        });
        const cardId = card.id;
        return new Promise<Json>(resolve => {
          const timer = setTimeout(() => finish(cardId, { ok: false, reason: 'expired' }), 600_000).unref();
          requests.set(cardId, {
            sessionId, vault, cards, itemId: id, keys: requested, timer,
            resolve: immediate ? undefined : outcome => resolve(reply(outcome)),
          });
          if (immediate) resolve(reply({ pending: true, cardId }));
        });
      }),
  ];
}
