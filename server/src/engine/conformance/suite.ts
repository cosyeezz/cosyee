import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENGINE_CONTRACT_VERSION, isLockedTool, type CapabilityDecl, type CapabilityId, type EngineEvent, type EngineEventKind,
  type EngineMessage, type EventCursor, type OpenSession, type ResourcePolicy,
} from '@cosyee/shared';
import type { Engine, EngineSession } from '../contract.js';
import { missingRequiredCapabilities, skipUnsupportedCapability } from './capabilities.js';
import type { ConformanceFixture, ScriptStep } from './fixture.js';

type EventOf<K> = Extract<EngineEvent, { kind: K }>;

function message(text: string, mode?: EngineMessage['mode']): EngineMessage {
  return { messageId: randomUUID(), content: [{ type: 'text', text }], mode };
}

/** 只在需要断言时拉取，保留途中经过的所有帧。一次等待共用一个超时。 */
class Events {
  readonly log: EngineEvent[] = [];
  private readonly abort = new AbortController();
  private readonly iterator: AsyncIterator<EngineEvent>;
  private turnId?: string;

  constructor(session: EngineSession, after?: EventCursor) {
    this.iterator = session.events(after, { signal: this.abort.signal })[Symbol.asyncIterator]();
  }

  async stop() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    await this.iterator.return?.();
  }

  private checkTurn(event: EngineEvent) {
    if (event.kind === 'snapshot') {
      this.turnId = event.data.state.turn?.turnId;
    } else if (event.kind === 'turn.start') {
      expect(event.turnId).toBeTruthy();
      expect(event.turnId).toBe(event.data.turnId);
      this.turnId = event.turnId;
    } else if (event.kind === 'turn.end') {
      expect(event.turnId).toBeTruthy();
      // 续传可能从回合中间开始，完整订阅还会逐条比对续传内容。
      if (this.turnId !== undefined) expect(event.turnId).toBe(this.turnId);
      this.turnId = undefined;
    } else if (this.turnId !== undefined && ['message', 'usage', 'request'].includes(event.kind)) {
      expect(event.turnId, event.kind).toBe(this.turnId);
    }
  }

  async until<K extends EngineEventKind>(kind: K, matches?: (event: EventOf<K>) => boolean): Promise<EventOf<K>> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('等待 ' + kind + ' 超时，最后收到 ' + this.log.at(-1)?.kind));
        this.abort.abort();
      }, 5000);
    });
    try {
      for (;;) {
        const { value: event, done } = await Promise.race([this.iterator.next(), timeout]);
        if (done) throw new Error('收到 ' + kind + ' 前事件流已结束');
        this.checkTurn(event);
        this.log.push(event);
        if (event.kind !== kind) continue;
        const matched = event as EventOf<K>;
        if (!matches || matches(matched)) return matched;
      }
    } finally {
      clearTimeout(timer!);
    }
  }

  all<K extends EngineEventKind>(kind: K) {
    return this.log.filter((e): e is EventOf<K> => e.kind === kind);
  }

  users() {
    return this.all('message').map((e) => e.data as { type?: string; id?: string; mode?: string })
      .filter((frame) => frame?.type === 'cosyee_user');
  }

  /** 读到实例退出再数，避免漏掉第一个 turn.end 之后的重复收尾或多余回合。 */
  async closed(outcomes: string[]) {
    const closed = await this.until('closed');
    const turns = this.log.filter((e) => e.kind === 'turn.start' || e.kind === 'turn.end');
    expect(turns.map((e) => e.kind)).toEqual(outcomes.flatMap(() => ['turn.start', 'turn.end']));
    const starts = this.all('turn.start').map((e) => e.data.turnId);
    expect(new Set(starts).size).toBe(outcomes.length);
    this.all('turn.end').forEach((e, i) => {
      expect(e.turnId).toBe(starts[i]);
      expect(e.data.outcome).toBe(outcomes[i]);
    });
    return closed;
  }
}

export function runEngineConformance(name: string, makeFixture: () => ConformanceFixture | Promise<ConformanceFixture>) {
  describe(name, () => {
    let f: ConformanceFixture;
    let engine: Engine;
    let caps: Set<string>;
    let declarations: Map<string, CapabilityDecl>;
    const streams = new Set<Events>();
    const fixtures = new Set<ConformanceFixture>();
    const disposeFixture = async (fixture: ConformanceFixture) => {
      if (!fixtures.delete(fixture)) return;
      await fixture.dispose();
    };
    const supports = (cap: CapabilityId) => caps.has(cap);
    const locked = (tool: { id: string; name: string }) =>
      isLockedTool(tool.id, f.type) || isLockedTool(tool.name, f.type);
    const skipUnsupported = (ctx: { skip(note?: string): void }, ...ids: string[]) => {
      return skipUnsupportedCapability(ctx, declarations, ...ids);
    };
    const open = (o?: Partial<OpenSession>) => engine.open({ cwd: f.cwd, ...o });
    const events = (s: EngineSession, after?: EventCursor) => {
      const reader = new Events(s, after);
      streams.add(reader);
      return reader;
    };
    async function listen(s: EngineSession) {
      const reader = events(s);
      await reader.until('snapshot');
      expect(reader.log[0].kind).toBe('snapshot');
      return reader;
    }
    async function run(s: EngineSession, text = '开始') {
      const reader = await listen(s);
      expect((await s.send(message(text))).state).toBe('started');
      expect((await reader.until('turn.end')).data.outcome).toBe('ok');
      await reader.stop();
      const request = await f.lastRequest();
      expect(request).toBeTruthy();
      return request!;
    }

    beforeEach(async () => {
      f = await makeFixture();
      fixtures.add(f);
      engine = await f.registry.get(f.type, f.machine);
      const capabilities = (await engine.describe()).capabilities;
      declarations = new Map(capabilities.map((c) => [c.id, c]));
      caps = new Set(capabilities.filter((c) => !c.disabledReason).map((c) => c.id));
    });

    afterEach(async () => {
      try {
        await Promise.all([...streams].map((r) => r.stop()));
      } finally {
        streams.clear();
        await disposeFixture(f);
      }
    });

    // Vitest 在用例内动态 ctx.skip() 时不会执行 afterEach；这里兜底释放每个夹具及其临时目录。
    afterAll(async () => {
      const errors: unknown[] = [];
      for (const fixture of [...fixtures]) {
        try { await disposeFixture(fixture); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw errors[0];
    });

    it('machines/list/get/describe 返回相同的引擎、版本和必备能力，未知类型不回落', async () => {
      const d = await engine.describe();
      expect(await f.registry.machines()).toContain(d.machine);
      expect(d).toMatchObject({
        type: f.type, machine: f.machine ?? f.registry.machine, available: true, contractVersion: ENGINE_CONTRACT_VERSION,
      });
      const listed = (await f.registry.list(f.machine)).find((e) => e.type === f.type);
      expect(listed?.capabilities).toEqual(d.capabilities);
      expect(missingRequiredCapabilities(d.capabilities), '必备能力声明').toEqual([]);
      for (const c of d.capabilities) expect(c.version).toBeGreaterThan(0);
      await expect(f.registry.get(randomUUID(), f.machine)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    });

    it('accounts/open 返回实际默认账号，指定不存在的账号不换号', async () => {
      const accounts = await engine.accounts();
      const ref = accounts.find((a) => a.isDefault && a.state === 'ready')!.ref;
      expect(ref).toMatchObject({ machine: engine.machine, type: f.type });
      expect((await (await open()).info()).account).toEqual(ref);
      const explicit = accounts.find((a) => !a.isDefault && a.state === 'ready')?.ref ?? ref;
      expect((await (await open({ account: explicit })).info()).account).toEqual(explicit);
      await expect(open({ account: { ...ref, accountId: randomUUID() } })).rejects.toMatchObject({
        code: 'ACCOUNT_NOT_FOUND',
      });
    });

    it('已登记但不可用的账号拒绝 open 和 configure，不切换账号', async () => {
      const account = f.unavailableAccount;
      expect((await engine.accounts()).map((a) => a.ref)).toContainEqual(account);
      await expect(open({ account })).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
      const s = await open();
      const before = (await s.info()).account;
      const { fields } = await s.configure({ account });
      expect(fields.account?.error?.code).toBe('ACCOUNT_UNAVAILABLE');
      expect((await s.info()).account).toEqual(before);
    });

    it('models/quota 与账号及可选能力一致，open 拒绝无效模型', async () => {
      const { account } = await (await open()).info();
      const models = await engine.models({ account });
      expect(models.length).toBeGreaterThan(0);
      expect(models.some((m) => m.efforts.length > 0)).toBe(supports('effort'));
      expect((await (await open({ model: models[0].id })).info()).model).toBe(models[0].id);
      await expect(open({ model: randomUUID() })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
      const quota = await engine.quota(account);
      if (supports('quota')) expect(quota?.account).toEqual(account);
      else expect(quota).toBeNull();
    });

    it('tools/skills/mcp 列出实际资源，only 按工具 id 限制模型工具表', async (ctx) => {
      const scope = { cwd: f.cwd };
      if (!supports('tools') && !supports('skills') && !supports('mcp')) {
        (ctx as { skip(note?: string): void }).skip('tools、skills、mcp 均不可用');
        return;
      }
      if (supports('tools')) {
        const tools = await engine.tools(scope);
        const read = tools.find((t) => t.category === 'read' && t.enabled)!;
        expect(read, '需要可用的 read 工具').toBeTruthy();
        const s = await open({ resources: { tools: { only: [read.id] } } });
        const request = await run(s);
        expect(request.tools).toEqual([read.name]);
        for (const t of tools.filter((t) => t.id !== read.id && locked(t))) {
          expect(request.tools).not.toContain(t.name);
        }
        const visible = (await engine.tools({ sessionId: s.sessionId })).filter((t) => t.visible);
        expect(visible.map((t) => t.id)).toEqual([read.id]);
      }
      if (supports('skills')) expect((await engine.skills(scope)).length).toBeGreaterThan(0);
      if (supports('mcp')) expect((await engine.mcp(scope)).length).toBeGreaterThan(0);
    });

    it('ToolPolicy 先 only 再禁用单项和 edit 类别，锁定工具保留、非锁定工具移除', async (ctx) => {
      if (skipUnsupported(ctx, 'tools')) return;
      const tools = (await engine.tools({ cwd: f.cwd })).filter((t) => t.enabled);
      const edit = tools.filter((t) => t.category === 'edit');
      const lockedTools = tools.filter(locked);
      const categories = [...new Set(['edit', ...lockedTools.map((t) => t.category)])];
      const other = tools.find((t) => !locked(t) && t.category !== 'edit' && !categories.includes(t.category))
        ?? tools.find((t) => !locked(t) && t.category !== 'edit')
        ?? tools.find((t) => !locked(t));
      expect(edit.length).toBeGreaterThan(0);
      expect(other, '需要可禁用的非锁定工具').toBeTruthy();
      const targets = [...new Set([...edit, other!, ...lockedTools])];
      const baseline = await run(await open());
      for (const t of targets) expect(baseline.tools).toContain(t.name);
      const s = await open({ resources: { tools: {
        only: tools.map((t) => t.id), disableCategories: categories,
        disable: [...new Set([other!.id, ...lockedTools.map((t) => t.id)])],
      } } });
      const { tools: actual } = await run(s);
      const keep = tools.find((t) => !locked(t) && !targets.includes(t) && !categories.includes(t.category));
      if (keep) expect(actual).toContain(keep.name);
      for (const t of targets) {
        if (locked(t)) expect(actual).toContain(t.name);
        else expect(actual).not.toContain(t.name);
      }
    });

    it('policy/setPolicy 的 Skill 默认值可覆盖，手动模式只在点名时加载，关闭后不加载', async (ctx) => {
      if (skipUnsupported(ctx, 'skills')) return;
      const [skill] = await engine.skills({ cwd: f.cwd });
      await engine.setPolicy({ skills: { [skill.id]: 'on' } });
      expect((await engine.policy()).skills?.[skill.id]).toBe('on');
      expect((await run(await open())).skills).toContain(skill.name);
      const s = await open({ resources: { skills: { [skill.id]: 'user-invocable-only' } } });
      expect((await run(s)).skills).not.toContain(skill.name);
      expect((await run(s, '/' + skill.name)).skills).toContain(skill.name);
      const result = await s.configure({ resources: { skills: { [skill.id]: 'off' } } });
      expect(result.fields.skills?.error).toBeUndefined();
      expect((await run(s, '/' + skill.name)).skills).not.toContain(skill.name);
    });

    it('mcp 移除服务后模型不再看到它的工具', async (ctx) => {
      if (skipUnsupported(ctx, 'mcp')) return;
      const scope = { cwd: f.cwd };
      const server = (await engine.mcp(scope)).find((m) => m.source !== 'cosyee' && m.toolIds.length)!;
      expect(server, '需要带工具的外部 MCP 服务').toBeTruthy();
      const resources = { mcp: { remove: [server.name] } };
      if (!supports('tools')) {
        await run(await open({ resources }));
        return;
      }
      const tools = (await engine.tools(scope)).filter((t) => server.toolIds.includes(t.id));
      expect(tools.length).toBeGreaterThan(0);
      const s = await open({ resources });
      const request = await run(s);
      for (const t of tools) expect(request.tools).not.toContain(t.name);
    });

    it('unattended 从请求中移除 ask 和 plan，保留普通工具', async (ctx) => {
      if (skipUnsupported(ctx, 'tools')) return;
      const tools = await engine.tools({ cwd: f.cwd });
      const normal = await run(await open());
      const unattended = await run(await open({ unattended: true, kind: 'delegate' }));
      for (const category of ['ask', 'plan'] as const) {
        const names = tools.filter((t) => t.category === category).map((t) => t.name);
        expect(names.some((n) => normal.tools.includes(n))).toBe(supports(category));
        for (const name of names) expect(unattended.tools).not.toContain(name);
      }
      expect(unattended.tools.length).toBeGreaterThan(0);
    });

    it('ephemeral 不进列表、不留历史，默认关闭工具、MCP 和 Skill', async () => {
      const s = await open({ ephemeral: true, kind: 'oneshot' });
      const request = await run(s);
      if (supports('tools')) {
        expect(request.tools).toEqual([]);
        const disabled = await open({ ephemeral: true, kind: 'oneshot', resources: { tools: { disable: ['Read'] } } });
        expect((await run(disabled)).tools).toEqual([]);
        await disabled.close();
      }
      if (supports('skills')) expect(request.skills).toEqual([]);
      if (supports('mcp')) {
        expect(await engine.mcp({ cwd: f.cwd, sessionId: s.sessionId })).toEqual([]);
      }
      expect((await s.history()).entries).toEqual([]);
      const listed = async () => (await f.registry.sessions({}, f.machine)).map((i) => i.sessionId);
      expect(await listed()).not.toContain(s.sessionId);
      await s.close();
      expect(await listed()).not.toContain(s.sessionId);
      await expect(f.registry.session(s.sessionId, f.machine)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    });

    it('open/warm/close/session 续接同一会话，保留历史和提示词，remove 后无法查找', async () => {
      const sessionId = randomUUID();
      const systemPrompt = '请只用短句回答';
      const s = await open({ sessionId, systemPrompt });
      await expect(open({ sessionId })).rejects.toMatchObject({ code: 'CONFLICT' });
      await s.warm();
      expect(await f.lastRequest()).toBeNull();
      expect((await run(s, '第一条')).systemPrompt).toContain(systemPrompt);
      await s.close();
      const resumed = await f.registry.session(sessionId, f.machine);
      expect((await resumed.info()).resumable).toBe(true);
      expect((await resumed.history()).entries.length).toBeGreaterThan(0);
      const live = await f.registry.sessions({ live: true }, f.machine);
      expect(live.map((i) => i.sessionId)).not.toContain(sessionId);
      expect((await run(resumed, '第二条')).systemPrompt).toContain(systemPrompt);
      expect((await f.registry.sessions({ type: f.type }, f.machine)).map((i) => i.sessionId)).toContain(sessionId);
      await resumed.remove();
      await expect(f.registry.session(sessionId, f.machine)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
      expect((await f.registry.sessions({}, f.machine)).map((i) => i.sessionId)).not.toContain(sessionId);
    });

    it('history 按轮分页，before 向前续读，since 命中版本，locate 找消息', async () => {
      const s = await open();
      const reader = await listen(s);
      const first = message('第一轮');
      for (const input of [first, message('第二轮')]) {
        await f.script([{ kind: 'text', text: '答复' }]);
        await s.send(input);
        await reader.until('turn.end');
      }
      await s.close();
      const page = await s.history({ turns: 1 });
      expect(page.hasMore).toBe(true);
      expect(page.range?.startLine).toBeGreaterThan(1);
      const older = await s.history({ turns: 1, before: Number(page.range?.startLine), since: page.version });
      expect(older.entries.length).toBeGreaterThan(0);
      expect((await s.history({ since: page.version })).unchanged).toBe(true);
      const all = await s.history({ turns: 'all' });
      expect([...older.entries, ...page.entries]).toEqual(all.entries);
      expect((await s.history({ locate: first.messageId })).entries).toEqual(all.entries);
    });

    it('send 重试幂等，用户帧和 turn.end 各一次，保留 meta、工具详情、usage 与正文', async () => {
      const s = await open();
      const tool = supports('tools')
        ? (await engine.tools({ cwd: f.cwd })).find((t) => t.category === 'read' && t.enabled)
        : undefined;
      const steps: ScriptStep[] = [
        { kind: 'gate', id: 'ready' }, ...(tool ? [{ kind: 'tool' as const, name: tool.name, result: '内容' }] : []),
        { kind: 'text', text: '读完' }, { kind: 'end' },
      ];
      await f.script(steps);
      const reader = await listen(s);
      const input = { ...message('读取'), meta: { ref: 'example' } };
      expect((await s.send(input)).state).toBe('started');
      await reader.until('turn.start');
      expect((await s.send(input)).state).toBe('duplicate');
      await f.release('ready');
      const end = await reader.until('turn.end');
      expect(end.data.text).toBe('读完');
      expect((await s.send(input)).state).toBe('duplicate');
      expect((await f.lastRequest())?.messages.map((m) => m.messageId)).toEqual([input.messageId]);
      await s.close();
      await reader.closed(['ok']);
      expect(reader.users()).toMatchObject([{ id: input.messageId, meta: input.meta }]);
      expect(reader.all('usage').length).toBeGreaterThan(0);
      if (tool) {
        const id = reader.all('message').flatMap((e) => {
          const frame = e.data as { message?: { content?: { type: string; id?: string }[] } };
          return Array.isArray(frame.message?.content) ? frame.message.content : [];
        }).find((block) => block.type === 'tool_use')?.id;
        expect(id).toBeTruthy();
        expect(await s.toolDetail(id!)).not.toBeNull();
      }
      expect((await s.history()).entries).toContainEqual(expect.objectContaining({ meta: input.meta }));
    });

    it('queue 按顺序开下一回合，重复发送不入队，unqueue 撤回后不投递', async () => {
      const s = await open();
      const reader = await listen(s);
      const [first, later, drop] = ['当前', '稍后', '撤回'].map((text) => message(text, 'queue'));
      await f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(first);
      await reader.until('turn.start');
      expect((await s.send(later)).state).toBe('queued');
      expect((await s.send(later)).state).toBe('duplicate');
      expect((await s.send(drop)).state).toBe('queued');
      const queued = await reader.until('queue', (e) => e.data.items.length === 2);
      expect(queued.data.items.map((m) => m.messageId)).toEqual([later.messageId, drop.messageId]);
      expect(await s.unqueue(drop.messageId)).toBe(true);
      expect(await s.unqueue(drop.messageId)).toBe(false);
      await reader.until('queue', (e) => e.data.items.length === 1);
      await f.release('hold');
      await reader.until('turn.end');
      const next = await reader.until('turn.start');
      expect(next.data.messageIds).toEqual([later.messageId]);
      await reader.until('turn.end');
      expect(await s.unqueue(later.messageId)).toBe(false);
      await s.close();
      await reader.closed(['ok', 'ok']);
      expect(reader.users().map((m) => m.id)).toEqual([first.messageId, later.messageId]);
      expect(reader.all('queue').at(-1)?.data.items).toEqual([]);
    });

    it('steer 在同一回合插话，未声明时拒绝且不投递', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'gate', id: 'hold' }]);
      const first = message('开始');
      const next = message('插话', 'steer');
      await s.send(first);
      const start = await reader.until('turn.start');
      if (supports('steer')) {
        const result = await s.send(next);
        expect(result.state).toBe('steered');
        if (result.turnId) expect(result.turnId).toBe(start.data.turnId);
        expect((await s.send(next)).state).toBe('duplicate');
      } else await expect(s.send(next)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      await f.release('hold');
      await reader.until('turn.end');
      await s.close();
      await reader.closed(['ok']);
      const ids = supports('steer') ? [first.messageId, next.messageId] : [first.messageId];
      expect(reader.users().map((m) => m.id)).toEqual(ids);
      expect((await f.lastRequest())?.messages.map((m) => m.messageId)).toEqual(ids);
    });

    it.each(['回合', '压缩'])('%s取消还没收尾就插话，消息只送一次，后续照常', async (kind) => {
      if (!supports('steer') || (kind === '压缩' && !supports('compact'))) return;
      const s = await open();
      const reader = await listen(s);
      const first = message('开始');
      if (kind === '回合') await f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(first);
      await (kind === '回合' ? reader.until('turn.start') : reader.until('turn.end'));
      const compacting = kind === '压缩' ? s.invoke('compact', 'start', {}).catch(() => {}) : undefined;
      if (compacting) await reader.until('compaction');
      const stopping = s.interrupt();
      const early = message('紧接着', 'steer');
      const next = message('再发一条');
      const sent = s.send(early);
      await stopping;
      await sent;
      await s.send(next);
      await compacting;
      const ids = [first.messageId, early.messageId, next.messageId];
      while (reader.users().length < ids.length) await reader.until('message');
      await expect.poll(() => s.state().turn ?? null, { timeout: 5000 }).toBeNull();
      expect(s.state().queue).toEqual([]);
      await s.close();
      await reader.until('closed');
      expect(reader.users().map((m) => m.id)).toEqual(ids);
    });

    it.each(['sendNow', 'now'])('%s 抢发先中断，保留其余排队项', async (mode) => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'gate', id: 'hold' }]);
      const later = message('稍后');
      const urgent = message('立即', mode === 'now' ? 'now' : 'queue');
      await s.send(message('开始'));
      await reader.until('turn.start');
      await s.send(later);
      if (mode === 'sendNow') {
        expect((await s.send(urgent)).state).toBe('queued');
        expect((await s.sendNow(urgent.messageId)).state).toBe('started');
      } else expect((await s.send(urgent)).state).toBe('started');
      for (let i = 0; i < 3; i++) await reader.until('turn.end');
      await s.close();
      await reader.closed(['interrupted', 'ok', 'ok']);
      expect(reader.all('turn.start').slice(1).map((e) => e.data.messageIds)).toEqual([
        [urgent.messageId], [later.messageId],
      ]);
    });

    it('interrupt 只中断命中的 turnId，已结束返回 false，迟到放行不再收尾', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(message('开始'));
      const { turnId } = (await reader.until('turn.start')).data;
      expect(await s.interrupt({ turnId: randomUUID() })).toBe(false);
      expect(await s.interrupt({ turnId })).toBe(true);
      await reader.until('turn.end');
      expect(await s.interrupt({ turnId })).toBe(false);
      await f.release('hold');
      await s.close();
      await reader.closed(['interrupted']);
    });

    it.each(['AUTH_REQUIRED', 'QUOTA_EXCEEDED'])('失败 %s 只收尾一次，保留部分正文和错误码', async (code) => {
      const s = await open();
      const reader = await listen(s);
      const retryAt = code === 'QUOTA_EXCEEDED' ? Date.now() + 60000 : undefined;
      await f.script([{ kind: 'text', text: '部分' }, { kind: 'fail', code, retryAt }]);
      await s.send(message('开始'));
      const end = await reader.until('turn.end');
      expect(end.data).toMatchObject({ text: '部分', error: { code } });
      if (retryAt) expect(end.data.error?.retryAt).toBe(retryAt);
      await s.close();
      await reader.closed(['error']);
    });

    it('崩溃先 turn.end 再 closed(crashed)，只有一次失败', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'crash' }]);
      await s.send(message('开始'));
      const closed = await reader.closed(['error']);
      expect(closed.data.reason).toBe('crashed');
      const [end] = reader.all('turn.end');
      expect(end.data.error?.code).toBeTruthy();
      expect(end.seq).toBeLessThan(closed.seq);
    });

    it('后台结束自发续轮有独立的 turn.start/end，不补造用户帧', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'background', taskId: 'job' }, { kind: 'end' }]);
      await f.script([{ kind: 'text', text: '后台结果' }]);
      await s.send(message('开始'));
      await reader.until('turn.end');
      const next = await reader.until('turn.start');
      expect(next.data).toMatchObject({ startedBy: 'engine', messageIds: [] });
      expect((await reader.until('turn.end')).data.text).toBe('后台结果');
      await s.close();
      await reader.closed(['ok', 'ok']);
      expect(reader.users()).toHaveLength(1);
    });

    it.each(['ask', 'plan'] as const)('%s 声明后可答复，request.closed 后重复答复失效', async (cap) => {
      const s = await open();
      if (!supports(cap)) {
        if (cap === 'plan') await expect(s.invoke('plan', 'set', { on: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
        if (supports('tools')) {
          expect((await engine.tools({ cwd: f.cwd })).some((t) => t.category === cap && t.enabled)).toBe(false);
        }
        return;
      }
      const reader = await listen(s);
      if (cap === 'plan') await s.invoke('plan', 'set', { on: true });
      await f.script([cap === 'ask'
        ? { kind: 'question', questions: [{ question: '选哪个', options: [{ label: '甲' }, { label: '乙' }] }] }
        : { kind: 'plan', plan: '先读文件' }]);
      await s.send(message('开始'));
      const request = (await reader.until('request')).data;
      expect(request.kind).toBe(cap === 'ask' ? 'question' : 'plan');
      const reply = cap === 'ask' ? { kind: 'answer' as const, answers: { 选哪个: '甲' } } : { kind: 'approve' as const };
      expect((await s.reply(request.requestId, reply)).ok).toBe(true);
      expect((await reader.until('request.closed')).data).toMatchObject({
        requestId: request.requestId, reason: 'answered',
      });
      expect(await s.reply(request.requestId, reply)).toMatchObject({ ok: false, reason: 'stale' });
      await reader.until('turn.end');
      await s.close();
      await reader.closed(['ok']);
    });

    it('close 中断未完成的回合，请求被关闭，续接时同一 messageId 不重放', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([supports('ask')
        ? { kind: 'question', questions: [{ question: '继续吗', options: [{ label: '继续' }] }] }
        : { kind: 'gate', id: 'hold' }]);
      const input = message('开始');
      await s.send(input);
      await reader.until('turn.start');
      if (supports('ask')) await reader.until('request');
      await s.close();
      await reader.closed(['interrupted']);
      if (supports('ask')) {
        expect(reader.all('request.closed').map((e) => e.data.requestId)).toEqual(
          reader.all('request').map((e) => e.data.requestId),
        );
      }
      const resumed = await f.registry.session(s.sessionId, f.machine);
      expect((await resumed.send(input)).state).toBe('duplicate');
      expect((await events(resumed).until('snapshot')).data.state.requests).toEqual([]);
    });

    it('三回合经历排队和中断后，同一 epoch 内 seq 连续，带 turnId 的事件都在对应回合内', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'gate', id: 'first' }]);
      await f.script([{ kind: 'gate', id: 'second' }]);
      await f.script([{ kind: 'text', text: '第三轮完成' }]);
      await s.send(message('第一轮'));
      await reader.until('turn.start');
      const queued = message('第二轮', 'queue');
      expect((await s.send(queued)).state).toBe('queued');
      await reader.until('queue', (e) => e.data.items.some((item) => item.messageId === queued.messageId));
      await f.release('first');
      await reader.until('turn.end');
      const second = await reader.until('turn.start');
      expect(second.data.messageIds).toEqual([queued.messageId]);
      expect(await s.interrupt({ turnId: second.turnId })).toBe(true);
      await reader.until('turn.end');
      await s.send(message('第三轮'));
      await reader.until('turn.end');
      await s.close();
      await reader.closed(['ok', 'interrupted', 'ok']);

      const [snapshot, ...ordinary] = reader.log;
      expect(snapshot.seq).toBe(0);
      let active: string | undefined;
      for (const [i, event] of ordinary.entries()) {
        expect(event.kind).not.toBe('snapshot');
        expect(event.epoch).toBe(snapshot.epoch);
        expect(event.seq).toBe(i + 1);
        if (event.kind === 'turn.start') active = event.turnId;
        if (event.turnId !== undefined) expect(event.turnId, event.kind).toBe(active);
        if (event.kind === 'turn.end') active = undefined;
      }
    });

    it('events 断开后从已收 seq 续传，与持续订阅逐项一致', async () => {
      const s = await open();
      const reference = await listen(s);
      const first = await listen(s);
      await f.script([{ kind: 'gate', id: 'hold' }, { kind: 'text', text: '续传' }]);
      await s.send(message('开始'));
      const cursor = await first.until('turn.start');
      await first.stop();
      await f.release('hold');
      await reference.until('turn.end');
      const resumed = events(s, { epoch: cursor.epoch, seq: cursor.seq });
      await resumed.until('turn.end');
      const expected = reference.log.filter((e) => e.seq > cursor.seq);
      expect(resumed.log).toEqual(expected);
      resumed.log.forEach((event, i) => {
        expect(event).toMatchObject({
          sessionId: s.sessionId, v: ENGINE_CONTRACT_VERSION, epoch: cursor.epoch, seq: cursor.seq + i + 1,
        });
      });
    });

    it('snapshot 只读水位，空会话为 0，重复订阅不占用普通事件序号', async () => {
      const s = await open();
      const reader = await listen(s);
      expect(reader.log[0].seq).toBe(0);
      expect((await s.info()).lastSeq).toBe(0);
      await s.send(message('开始'));
      await reader.until('turn.end');
      await s.close();
      const closed = await reader.closed(['ok']);
      expect(reader.log[1].seq).toBe(1);
      const { epoch, lastSeq } = await s.info();
      expect(lastSeq).toBe(closed.seq);
      for (const after of [undefined, { epoch: randomUUID(), seq: 0 }]) {
        const snap = await events(s, after).until('snapshot');
        expect(snap).toMatchObject({ epoch, seq: closed.seq });
      }
      expect((await s.info()).lastSeq).toBe(lastSeq);
    });

    it('无游标、epoch 不符或 seq 超前先发 snapshot，含当前回合消息，之后只发新事件', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'text', text: '快照正文' }, { kind: 'gate', id: 'hold' }]);
      await s.send(message('开始'));
      const start = await reader.until('turn.start');
      await reader.until('message', (e) => JSON.stringify(e.data).includes('快照正文'));
      const stale = events(s, { epoch: randomUUID(), seq: start.seq });
      const future = events(s, { epoch: start.epoch, seq: Number.MAX_SAFE_INTEGER });
      for (const stream of [stale, future]) {
        const snap = await stream.until('snapshot');
        expect(stream.log).toHaveLength(1);
        expect(snap.epoch).toBe(start.epoch);
        expect(snap.data.state.turn?.turnId).toBe(start.data.turnId);
        expect(JSON.stringify(snap.data.turnMessages)).toContain('快照正文');
      }
      await f.release('hold');
      for (const stream of [stale, future]) {
        await stream.until('turn.end');
        expect(stream.log[1].seq).toBe(stream.log[0].seq + 1);
      }
    });

    it('configure 按字段返回 effective/enforced/actual/error，部分失败保留账号，其余配置送到模型', async () => {
      const s = await open();
      const { account } = await s.info();
      const models = await engine.models({ account });
      const model = models.slice().reverse().find((m) => m.efforts.length) ?? models.at(-1)!;
      const tools = supports('tools') ? (await engine.tools({ cwd: f.cwd })).filter((t) => t.enabled) : [];
      const edit = tools.find((t) => t.category === 'edit' && !locked(t))
        ?? tools.find((t) => t.category === 'edit');
      const resources: ResourcePolicy = {};
      if (supports('tools')) {
        expect(edit, '需要可配置的 edit 工具').toBeTruthy();
        resources.tools = { disable: [edit!.id] };
      }
      if (supports('skills')) resources.skills = {};
      if (supports('mcp')) resources.mcp = {};
      const reader = await listen(s);
      await f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(message('第一轮'));
      await reader.until('turn.start');
      const patch = {
        account: { ...account, accountId: randomUUID() }, model: model.id, effort: model.efforts.at(-1) ?? 'high',
        ...(Object.keys(resources).length ? { resources } : {}),
        title: '测试标题', systemPrompt: '使用项目术语',
      };
      const { revision, fields } = await s.configure(patch);
      for (const key of ['account', 'model', 'effort', 'systemPrompt', 'title'] as const) {
        expect(['now', 'next-turn', 'next-start']).toContain(fields[key]?.effective);
      }
      for (const key of ['tools', 'skills', 'mcp'] as const) {
        if (supports(key)) expect(['now', 'next-turn', 'next-start']).toContain(fields[key]?.effective);
      }
      expect(fields.account?.error?.code).toBe('ACCOUNT_NOT_FOUND');
      expect(fields.model?.actual).toBe(model.id);
      if (supports('tools')) expect(fields.tools?.enforced).toBe(true);
      if (supports('effort')) expect(fields.effort?.actual).toBe(patch.effort);
      else expect(fields.effort?.error?.code).toBe('UNSUPPORTED');
      await f.release('hold');
      await reader.until('turn.end');
      const request = await run(s, '第二轮');
      expect(request.model).toBe(model.id);
      expect(request.systemPrompt).toContain(patch.systemPrompt);
      if (supports('tools') && edit) {
        if (locked(edit)) expect(request.tools).toContain(edit.name);
        else expect(request.tools).not.toContain(edit.name);
      }
      if (supports('effort')) expect(request.effort).toBe(patch.effort);
      expect((await s.info()).account).toEqual(account);
      expect((await events(s).until('snapshot')).data.state.settings.revision).toBe(revision);
    });

    it('invoke rewind.apply 与能力声明一致', async () => {
      const s = await open();
      const reader = await listen(s);
      const input = message('回退点');
      await f.script([{ kind: 'text', text: '完成' }]);
      await s.send(input);
      await reader.until('turn.end');
      const apply = s.invoke('rewind', 'apply', { messageId: input.messageId });
      if (supports('rewind')) await apply;
      else await expect(apply).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    });

    it('invoke fork.create 返回可查询的新会话，未声明时拒绝', async () => {
      const s = await open();
      await f.script([{ kind: 'text', text: '完成' }]);
      await run(s);
      const create = s.invoke('fork', 'create', {});
      if (!supports('fork')) {
        await expect(create).rejects.toMatchObject({ code: 'UNSUPPORTED' });
        return;
      }
      const fork = await create;
      expect(fork.sessionId).not.toBe(s.sessionId);
      await f.registry.session(fork.sessionId, f.machine);
    });

    it('invoke compact.start 通过 compaction 报告终态，未声明时拒绝', async () => {
      const s = await open();
      await f.script([{ kind: 'text', text: '完成' }]);
      await run(s);
      const reader = await listen(s);
      const start = s.invoke('compact', 'start', {});
      if (!supports('compact')) {
        await expect(start).rejects.toMatchObject({ code: 'UNSUPPORTED' });
        return;
      }
      await start;
      const result = await reader.until('compaction', (e) => e.data.phase !== 'running');
      expect(result.data.trigger).toBe('manual');
    });

    it('未声明 subagents 时 invoke history 返回 UNSUPPORTED', async (ctx) => {
      if (supports('subagents')) return ctx.skip();
      const s = await open();
      await expect(s.invoke('subagents', 'history', { toolUseId: randomUUID() })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    });

    it('background.stop 与声明一致，停止后不再自发续轮', async () => {
      const s = await open();
      const taskId = randomUUID();
      if (!supports('background')) {
        await expect(s.invoke('background', 'stop', { taskId })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
        return;
      }
      const reader = await listen(s);
      await f.script([{ kind: 'background', taskId }, { kind: 'gate', id: 'hold' }]);
      await s.send(message('开始'));
      await reader.until('background', (e) => e.data.tasks.some((t) => t.taskId === taskId && t.state === 'running'));
      expect(await s.invoke('background', 'stop', { taskId })).toEqual({ ok: true });
      await f.release('hold');
      await reader.until('turn.end');
      await s.close();
      await reader.closed(['ok']);
    });

    it('images 未声明时拒绝图片，声明后请求包含图片', async () => {
      const model = (await engine.models()).find((m) => m.images);
      const s = await open({ model: model?.id });
      const reader = await listen(s);
      const input = message('查看图片');
      input.content.push({
        type: 'image', mediaType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      });
      if (!supports('images')) {
        await expect(s.send(input)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
        return;
      }
      await s.send(input);
      await reader.until('turn.end');
      expect((await f.lastRequest())?.messages[0].content.some((c) => c.type === 'image')).toBe(true);
    });

    it('阻断出口时 open/send 报 EGRESS_BLOCKED，不调用模型', async () => {
      const s = await open();
      const reader = await listen(s);
      await f.setEgress('blocked');
      await reader.until('egress', (e) => e.data.state === 'blocked');
      await expect(open()).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      const input = message('恢复后再发');
      await expect(s.send(input)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      expect(await f.lastRequest()).toBeNull();
      await f.setEgress('ok');
      expect((await s.send(input)).state).toBe('started');
      await reader.until('turn.end');
    });

    async function running() {
      const s = await open();
      const reader = await listen(s);
      await f.script([{ kind: 'gate', id: randomUUID() }]);
      await s.send(message('开始'));
      await reader.until('turn.start');
      return { s, reader };
    }

    it('registry.dispose 后注册中心和旧句柄拒绝调用', async () => {
      const { s } = await running();
      await f.registry.dispose();
      await expect(f.registry.list()).rejects.toThrow();
      await expect(engine.describe()).rejects.toThrow();
      await expect(s.info()).rejects.toThrow();
      await expect(s.send(message('已释放'))).rejects.toThrow();
    });

    it('注销先关闭全部运行会话，旧引擎和会话句柄分别失效', async () => {
      const cold = await open();
      const warm = await open();
      await warm.warm();
      const idle = await listen(warm);
      const active = [await running(), await running()];
      await f.disposeEngine();
      for (const { s, reader } of active) {
        expect((await reader.closed(['interrupted'])).data.reason).toBe('closed');
        await expect(s.info()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
        await expect(s.send(message('已注销'))).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      }
      expect((await idle.closed([])).data.reason).toBe('closed');
      await expect(warm.info()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      await expect(cold.info()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      await expect(engine.describe()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      await expect(open()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      await expect(f.registry.get(f.type, f.machine)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect((await f.registry.list(f.machine)).map((d) => d.type)).not.toContain(f.type);
    });

    it('注销等待 close 完成且重复注销共享 Promise（跳过表示未提供 holdClose，未测注销等待）', async (ctx) => {
      if (!f.holdClose) return ctx.skip();
      const first = await running();
      const { s, reader } = await running();
      const gate = await f.holdClose(s.sessionId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let closing: Promise<void>;
      try {
        closing = f.disposeEngine();
        expect(f.disposeEngine()).toBe(closing);
        await Promise.race([
          gate.entered,
          closing.then(() => { settled = true; }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('等待会话进入 close 超时')), 5000);
          }),
        ]);
        expect(settled).toBe(false);
        await expect(Promise.resolve().then(() => f.registerEngine())).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(f.disposeEngine()).toBe(closing);
        expect(settled).toBe(false);
      } finally {
        clearTimeout(timer);
        await gate.release();
      }
      await closing;
      expect(f.disposeEngine()).toBe(closing);
      await f.registerEngine();
      await first.reader.closed(['interrupted']);
      expect((await reader.closed(['interrupted'])).data.reason).toBe('closed');
      await expect(s.info()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      const fresh = await f.registry.get(f.type, f.machine);
      await run(await fresh.open({ cwd: f.cwd }));
    });

    it('重复注册拒绝，注销后同类型可重新注册，旧句柄不复活', async () => {
      const old = await open();
      await expect(Promise.resolve().then(() => f.registerEngine())).rejects.toMatchObject({ code: 'CONFLICT' });
      const closing = f.disposeEngine();
      expect(f.disposeEngine()).toBe(closing);
      await closing;
      expect(f.disposeEngine()).toBe(closing);
      await f.registerEngine();
      const fresh = await f.registry.get(f.type, f.machine);
      expect((await fresh.describe()).type).toBe(f.type);
      await run(await fresh.open({ cwd: f.cwd }));
      await expect(engine.accounts()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      await expect(old.info()).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    });
  });
}
