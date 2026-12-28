import crypto from 'node:crypto';
import path from 'node:path';
import { patchConfig } from './configHttpFixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { settingsFixture, SID, until, type EngineName, type SettingsHost } from './settingsFixture.js';

// 会话级 PATCH 只允许经协调器提交工具策略。
// 需要重启进程的字段若放行，重启中途会被主会话当成退出而关闭，所以在入口整体拒绝。
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

const CONFIG: Record<EngineName, SessionConfig> = {
  claude: { model: 'sonnet', effort: 'low' },
  codex: { model: 'sonnet', effort: 'low' },
  pi: { model: 'test/sonnet', effort: 'low' },
  agy: { model: 'gemini-4-hydrogen', effort: 'low' },
};

async function running(engine: EngineName) {
  const f = settingsFixture(engine, CONFIG[engine]);
  cleanups.push(() => f.dispose());
  let h: SettingsHost = f.boot();
  const say = async (text: string, isNew = false) => {
    h.manager['sendInternal'](SID, h.cwd, text, CONFIG[engine], { ...(isNew && { isNew }), msgId: crypto.randomUUID(), mode: 'later' });
    await until(() => f.readTrace().some(t => String(t.user ?? '').includes(text)) && h.manager['runners'].get(SID)?.status === 'idle',
      `${text} 没有完成 ${JSON.stringify(h.errors)}`);
  };
  await say('启动', true);
  return { f, say, host: () => h,
    starts: () => f.readTrace().filter(t => t.start).length,
    saved: () => structuredClone(h.dual.local.store.get(SID)!),
    async reboot() { await h.close(); h = f.boot(); },
  };
}

describe('会话级 PATCH 的资源入口', () => {
  it('冷会话工具配置传入项目目录，省略时使用登记目录', async () => {
    const t = await running('claude');
    await t.reboot();
    const { manager, cwd } = t.host();
    manager['cwdOf'].delete(SID);
    const apply = vi.spyOn(manager, 'applyToolProfile');
    const project = path.dirname(cwd);
    for (const dir of [project, undefined]) {
      const res = await patchConfig(manager, SID, { tools: { tools: {} } }, dir ? `?cwd=${encodeURIComponent(dir)}` : '');
      expect(res.status).toBe(200);
      expect(apply.mock.calls.at(-1)?.[3]).toBe(dir ?? cwd);
    }
  }, 30_000);

  const rejected: Array<[string, Record<string, unknown>]> = [
    ['skills on', { resources: { skills: { 'demo-skill': 'on' } } }],
    ['skills user-invocable-only', { resources: { skills: { 'demo-skill': 'user-invocable-only' } } }],
    ['skills off', { resources: { skills: { 'demo-skill': 'off' } } }],
    ['mcp remove', { resources: { mcp: { remove: ['demo'] } } }],
    ['systemPrompt', { systemPrompt: '换一套系统提示词' }],
    ['model 加 skills', { model: 'opus', resources: { skills: { 'demo-skill': 'off' } } }],
  ];
  it.each(rejected)('%s：返回 422，不写库、不重启，会话和重启后都能继续', async (_name, body) => {
    const t = await running('claude');
    const before = t.saved();
    const starts = t.starts();
    const runner = t.host().manager['runners'].get(SID)!;

    const res = await t.host().patchSession(body);
    // 误关闭发生在返回之后的异步处理里，等够再看。
    await new Promise(done => setTimeout(done, 300));
    const after = t.saved();
    expect({ status: res.status, message: res.body.error?.message, alive: runner.alive, same: t.host().manager['runners'].get(SID) === runner,
      starts: t.starts(), resources: after.resources, systemPrompt: after.systemPrompt, model: after.model })
      .toEqual({ status: 422, message: 'systemPrompt' in body ? '会话运行中不支持修改系统提示词' : '请通过应用修改技能或 MCP 配置', alive: true, same: true,
        starts, resources: before.resources, systemPrompt: before.systemPrompt, model: before.model });

    await t.say('拒绝后继续');
    expect(lastModel(t)).toBe('sonnet');
    await t.reboot();
    expect(t.saved().resources).toEqual(before.resources);
    await t.say('重启后继续');
    expect(lastModel(t)).toBe('sonnet');
  }, 30_000);

  it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s：只改 resources.tools.disable 照常成功，会话能继续', async engine => {
    const t = await running(engine);
    const runner = t.host().manager['runners'].get(SID)!;
    const res = await t.host().patchSession({ tools: { tools: { [TOOL]: false } } });
    await new Promise(done => setTimeout(done, 300));
    expect({ status: res.status, error: res.body.fields?.tools?.error, alive: runner.alive, same: t.host().manager['runners'].get(SID) === runner })
      .toEqual({ status: 200, error: undefined, alive: true, same: true });
    expect(t.saved().resources?.tools?.disable).toContain(TOOL);
    await t.say('停用后继续');
    await t.reboot();
    await t.say('重启后继续');
  }, 30_000);

  // 主会话重新启用工具不重启进程：工具要等下次重建进程才真正可用，这里只守住“不报错、不误关、开关状态正确”。
  it.each(['claude', 'codex', 'pi', 'agy'] as const)('%s：resources.tools.disable 先关再开都成功，不重启、不误关，重启后仍是开启', async engine => {
    const t = await running(engine);
    const runner = t.host().manager['runners'].get(SID)!;
    const starts = t.starts();
    const toggle = async (disable: string[]) => {
      const res = await t.host().patchSession({ tools: { tools: { [TOOL]: !disable.includes(TOOL) } } });
      await new Promise(done => setTimeout(done, 300));
      return { status: res.status, error: res.body.fields?.tools?.error, alive: runner.alive,
        same: t.host().manager['runners'].get(SID) === runner, starts: t.starts(),
        off: t.saved().resources?.tools?.disable?.includes(TOOL) ?? false };
    };
    const kept = { status: 200, error: undefined, alive: true, same: true, starts };
    expect(await toggle([TOOL])).toEqual({ ...kept, off: true });
    await t.say('停用后继续');
    expect(await toggle([])).toEqual({ ...kept, off: false });
    await t.say('重新启用后继续');
    await t.reboot();
    expect(t.saved().resources?.tools?.disable ?? []).not.toContain(TOOL);
    await t.say('重启后继续');
  }, 30_000);
});

const TOOL = 'mcp__cosyee__session_send';
const lastModel = (t: Awaited<ReturnType<typeof running>>) => t.f.readTrace().filter(x => x.user).at(-1)?.model;
