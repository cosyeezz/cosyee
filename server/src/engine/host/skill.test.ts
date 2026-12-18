import { mkdir, mkdtemp, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionStore } from '../../claude/decisionStore.js';
import type { DelegateCtx } from '../../delegate/jobs.js';
import type { CosyeeToolCall, CosyeeToolResult, ResourceRequest } from '../contract.js';
import { defaultCosyeeTools } from '../resources/catalog.js';
import { createResourceResolver } from '../resources/index.js';
import { createDecisionHost } from './decisions.js';
import { createSkillHandler } from './skill.js';
import { createHostToolHandlers } from './toolHandlers.js';
import { createToolRouter } from './tools.js';

const SID = '11111111-2222-4333-8444-555555555555';
const REJECTED = { content: [{ type: 'text', text: '技能不存在或未启用' }], isError: true };
const call = (
  name: string, args: Record<string, unknown> = {}, overrides: Partial<CosyeeToolCall> = {},
): CosyeeToolCall => ({ sessionId: SID, toolUseId: 'tu-1', name, args, ...overrides });
const textOf = (res: CosyeeToolResult) => res.content[0]?.type === 'text' ? res.content[0].text : '';

let root: string;
let configDir: string;
let pluginDir: string;
let cwd: string;
let request: ResourceRequest;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'engine-host-skill-'));
  configDir = path.join(root, 'account');
  pluginDir = path.join(root, 'plugin');
  cwd = path.join(root, 'my project');
  await Promise.all([configDir, pluginDir, cwd].map(dir => mkdir(dir)));
  request = { type: 'pi', accountId: 'test', cwd, kind: 'chat', unattended: false, ephemeral: false };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

const resolver = () => createResourceResolver({ configDir, pluginDir });

async function skill(dir: string, name: string, body = 'content') {
  const target = path.join(dir, 'skills', name);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, 'SKILL.md'), body);
  return target;
}

describe('Skill 处理器', () => {
  it('返回正文格式：剥离 frontmatter、替换 CLAUDE_SKILL_DIR、目录用正斜杠、不附加 args', async () => {
    const dir = await skill(configDir, 'review',
      '---\ndescription: "Code review"\n---\n用 ${CLAUDE_SKILL_DIR}/scripts/check.mjs 检查。');
    const requestFor = vi.fn((sessionId: string) => ({ ...request, sessionId }));
    const router = createToolRouter({
      Skill: createSkillHandler({ resolver: resolver(), requestFor }),
    });

    const result = await router(call('Skill', { skill: 'review', args: '--ignored 额外参数' }));
    const local = dir.replaceAll('\\', '/');
    expect(result).toEqual({
      content: [{
        type: 'text',
        text: `Base directory for this skill: ${local}\n\n用 ${local}/scripts/check.mjs 检查。`,
      }],
    });
    expect(textOf(result)).not.toContain('description');
    expect(textOf(result)).not.toContain('---');
    expect(textOf(result)).not.toContain('--ignored');
    expect(local).not.toContain('\\');
    expect(requestFor).toHaveBeenCalledWith(SID);
  });

  it('resolver 返回 Windows 路径时反转斜杠，且不再次替换正文里的 CLAUDE_SKILL_DIR', async () => {
    const calls: unknown[][] = [];
    const router = createToolRouter({
      Skill: createSkillHandler({
        resolver: {
          async skillContent(r, id, source) {
            calls.push([r, id, source]);
            return { dir: 'C:\\skills\\demo', body: '保留 ${CLAUDE_SKILL_DIR} 原样' };
          },
        },
        requestFor: () => request,
      }),
    });

    const result = await router(call('Skill', { skill: 'demo' }));
    expect(textOf(result)).toBe('Base directory for this skill: C:/skills/demo\n\n保留 ${CLAUDE_SKILL_DIR} 原样');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe('demo');
    expect(calls[0][2]).toBe('model');
  });

  it('skill 为空、不存在、off、manual、pack 时拒绝，由 router 转成 isError', async () => {
    await skill(configDir, 'review', 'body');
    await skill(configDir, 'disabled', 'body');
    await skill(configDir, 'manual', 'body');
    await skill(pluginDir, 'offices', 'parent');
    const pack = path.join(pluginDir, 'packs', 'offices', 'xlsx');
    await mkdir(pack, { recursive: true });
    await writeFile(path.join(pack, 'SKILL.md'), 'pack');
    const router = createToolRouter({
      Skill: createSkillHandler({ resolver: resolver(), requestFor: () => request }),
    });

    for (const args of [{}, { skill: '' }, { skill: '   ' }, { skill: 42 }, { skill: 'missing' }]) {
      expect(await router(call('Skill', args))).toEqual(REJECTED);
    }
    request.policy = { skills: { disabled: 'off' } };
    expect(await router(call('Skill', { skill: 'disabled' }))).toEqual(REJECTED);
    request.policy = { skills: { manual: 'user-invocable-only' } };
    expect(await router(call('Skill', { skill: 'manual' }))).toEqual(REJECTED);
    request.policy = { skills: { 'cosyee:offices': 'on' } };
    expect(await router(call('Skill', { skill: 'offices:xlsx' }))).toEqual(REJECTED);
    expect(await router(call('Skill', { skill: 'cosyee:offices' }))).not.toEqual(REJECTED);
  });

  it('沙箱会话使用映射后的目录，项目外软链接不能绕过限制', async () => {
    const projectDir = await skill(path.join(cwd, '.claude'), 'project', '目录 ${CLAUDE_SKILL_DIR}');
    const outsideDir = await skill(path.join(root, 'outside'), 'linked', 'secret');
    const link = path.join(cwd, '.claude', 'skills', 'linked');
    await symlink(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const toGuest = (host: string) => '/shared/' + path.relative(root, host).replaceAll('\\', '/');
      const vm: ResourceRequest = { ...request, type: 'codex', paths: { toGuest, toHost: () => null } };
      const router = createToolRouter({
        Skill: createSkillHandler({
          resolver: resolver(),
          requestFor: (sessionId) => ({ ...vm, sessionId }),
        }),
      });

      const local = toGuest(projectDir);
      const ok = await router(call('Skill', { skill: 'project' }));
      expect(ok).toEqual({
        content: [{ type: 'text', text: `Base directory for this skill: ${local}\n\n目录 ${local}` }],
      });
      expect(textOf(ok)).not.toContain(root.replaceAll('\\', '/'));
      expect(await router(call('Skill', { skill: 'linked' }))).toEqual(REJECTED);
    } finally {
      if (process.platform === 'win32') await rmdir(link);
      else await unlink(link);
    }
  });

  it('经 createToolRouter 合并宿主处理器与纪要处理器后跑通', async () => {
    await skill(configDir, 'review', '---\ndescription: Review\n---\n正文');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'engine-host-skill-decisions-'));
    try {
      const store = new DecisionStore(dir);
      const decisions = createDecisionHost({ store });
      const requestFor = vi.fn(async (sessionId: string) => ({ ...request, sessionId }));
      const router = createToolRouter({
        ...createHostToolHandlers({
          jobsFor: () => undefined,
          ctxFor: () => ({}) as DelegateCtx,
          skill: { resolver: resolver(), requestFor },
        }),
        ...decisions.handlers,
      });

      const local = path.join(configDir, 'skills', 'review').replaceAll('\\', '/');
      expect(await router(call('Skill', { skill: 'review' }))).toEqual({
        content: [{ type: 'text', text: `Base directory for this skill: ${local}\n\n正文` }],
      });
      expect(requestFor).toHaveBeenCalledWith(SID);
      expect(textOf(await router(call('record_decision', { text: '采用方案 A' }))))
        .toBe('已记录 1 条。接着写回复，不必提及记录。');
      expect(await router(call('Skill', { skill: 'missing' }))).toEqual(REJECTED);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('非 Claude 目录都包含 Skill 并在注入后注册，Claude 目录不出现 cosyee 的 Skill', () => {
    for (const type of ['codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli', 'unknown']) {
      const req: ResourceRequest = { ...request, type };
      expect(defaultCosyeeTools(req).map(t => t.name), type).toContain('Skill');
      const handlers = createHostToolHandlers({
        jobsFor: () => undefined,
        ctxFor: () => ({}) as DelegateCtx,
        skill: { resolver: resolver(), requestFor: () => req },
      });
      expect(typeof handlers.Skill, type).toBe('function');
    }
    const claude: ResourceRequest = { ...request, type: 'claude' };
    expect(defaultCosyeeTools(claude).map(t => t.name)).not.toContain('Skill');
    const plain = createHostToolHandlers({ jobsFor: () => undefined, ctxFor: () => ({}) as DelegateCtx });
    expect(plain.Skill).toBeUndefined();
  });
});
