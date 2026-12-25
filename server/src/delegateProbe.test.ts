import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DELEGATE_PROBE_FULL_SKILL,
  DELEGATE_PROBE_SKILL_NAME,
  ensureDelegateProbePlugin,
} from './delegateProbe/skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-probe-test-'));
  dirs.push(dir);
  return dir;
}

/** 剥离允许保留的机器标识（COSYEE_*、.cosyee、x-cosyee-*）后再检查是否残留品牌词 */
function stripAllowedMachineIds(text: string): string {
  return text
    .replace(/COSYEE_[A-Z0-9_]+/g, '')
    .replace(/\.cosyee\b/g, '')
    .replace(/x-cosyee-[a-z0-9-]+/gi, '');
}

describe('内置 delegate-probe skill', () => {
  it('导出名称与完整 skill 名正确', () => {
    expect(DELEGATE_PROBE_SKILL_NAME).toBe('delegate-probe');
    expect(DELEGATE_PROBE_FULL_SKILL).toBe('cosyee:delegate-probe');
  });

  it('渲染到临时目录后文件齐全、占位符全部替换且不含禁用词', () => {
    const dir = mkTmp();
    ensureDelegateProbePlugin({ pluginDir: dir, platform: 'win32' });

    const skillDir = path.join(dir, 'skills', 'delegate-probe');
    const expectedFiles = [
      'SKILL.md',
      'scripts/lib.mjs',
      'scripts/probe.mjs',
      'scripts/diff.mjs',
      'scripts/tuning.mjs',
    ];
    for (const rel of expectedFiles) {
      expect(fs.existsSync(path.join(skillDir, ...rel.split('/')))).toBe(true);
    }

    const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: delegate-probe\ndescription: /);
    expect(md).not.toContain('{{');
    expect(md).not.toContain('}}');

    const scriptsPosix = path.join(skillDir, 'scripts').replace(/\\/g, '/');
    expect(md).toContain(`node "${scriptsPosix}/probe.mjs"`);
    expect(md).toContain(`node "${scriptsPosix}/diff.mjs"`);
    expect(md).toContain(`node "${scriptsPosix}/tuning.mjs"`);

    // 不含 Cosyee（大小写不敏感，排除机器标识）
    expect(stripAllowedMachineIds(md)).not.toMatch(/cosyee/i);

    // 幂等：内容没变不重写
    const probeFile = path.join(skillDir, 'scripts', 'probe.mjs');
    const before = fs.statSync(probeFile).mtimeMs;
    ensureDelegateProbePlugin({ pluginDir: dir, platform: 'win32' });
    expect(fs.statSync(probeFile).mtimeMs).toBe(before);
  });

  it('支持追加 evolveFooter', () => {
    const dir = mkTmp();
    ensureDelegateProbePlugin({ pluginDir: dir, platform: 'linux', evolveFooter: '## 复盘\n记录本次改动。' });
    const md = fs.readFileSync(path.join(dir, 'skills', 'delegate-probe', 'SKILL.md'), 'utf8');
    expect(md.trimEnd().endsWith('## 复盘\n记录本次改动。')).toBe(true);
  });
});

describe('delegate-probe lib.mjs 纯函数解析与基线对比', () => {
  async function loadLib() {
    const dir = mkTmp();
    ensureDelegateProbePlugin({ pluginDir: dir });
    const libPath = path.join(dir, 'skills', 'delegate-probe', 'scripts', 'lib.mjs');
    return await import(pathToFileURL(libPath).href);
  }

  it('Google 探测在连接前检查网关，开启时走 CONNECT，关闭时直连', async () => {
    const { googleAgent } = await loadLib();
    const env = { NODE_USE_ENV_PROXY: '1' };
    expect(() => googleAgent(env)).toThrow('网关未就绪');
    expect(() => googleAgent({ ...env, HTTPS_PROXY: 'http://127.0.0.1:1' })).toThrow('网关未就绪');
    expect(googleAgent({})).toBe(false);
    const gateway = http.createServer();
    const seen: string[] = [];
    gateway.on('connect', (req, socket) => {
      seen.push(req.url!);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
    try {
      const port = (gateway.address() as { port: number }).port;
      const agent = googleAgent({ ...env, HTTPS_PROXY: 'http://127.0.0.1:' + port, NO_PROXY: '*' });
      await new Promise<void>(resolve => {
        https.get('https://daily-cloudcode-pa.googleapis.com', { agent }, res => {
          res.resume();
          resolve();
        }).on('error', () => resolve());
      });
      expect(seen).toEqual(['daily-cloudcode-pa.googleapis.com:443']);
    } finally {
      gateway.close();
    }
  });

  it('summarizeClaude 解析 tools / system / 首条消息各段', async () => {
    const lib = await loadLib();
    const res = lib.summarizeClaude({
      model: 'claude-sonnet-4-6',
      system: [{ type: 'text', text: 'sys-part-1' }, { type: 'text', text: 'sys-part-2-longer' }],
      tools: [
        { name: 'Bash', description: 'Run shell command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
        { name: 'Read', description: 'Read file', input_schema: { type: 'object' } },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>ctx</system-reminder>' },
            { type: 'text', text: '<available-deferred-tools>WebFetch</available-deferred-tools>' },
            { type: 'text', text: 'hi' },
          ],
        },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.backend).toBe('claude');
    expect(res.model).toBe('claude-sonnet-4-6');
    expect(res.toolsCount).toBe(2);
    expect(res.tools.map((t: { name: string }) => t.name)).toEqual(['Bash', 'Read']);
    expect(res.systemPromptChars).toBe('sys-part-1'.length + 'sys-part-2-longer'.length);
    expect(res.firstMessageSegments).toHaveLength(3);
    expect(res.firstMessageSegments[0].label).toContain('system-reminder');
    expect(res.firstMessageSegments[1].label).toContain('deferred-tools');
    expect(res.totalChars).toBe(res.toolsTotalChars + res.systemPromptChars + res.firstMessageChars);
  });

  it('summarizeCodex 解析顶层 tools 与 additional_tools namespace', async () => {
    const lib = await loadLib();
    const res = lib.summarizeCodex({
      model: 'gpt-5.4',
      instructions: 'You are Codex.',
      tools: [{ type: 'function', name: 'exec_command', description: 'Run shell', parameters: { type: 'object' } }],
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev instructions' }] },
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            {
              type: 'namespace',
              name: 'mcp',
              tools: [{ type: 'function', name: 'search', description: 'Search docs', parameters: {} }],
            },
          ],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      ],
    });
    expect(res.backend).toBe('codex');
    expect(res.toolsCount).toBe(2);
    expect(res.tools.map((t: { name: string }) => t.name).sort()).toEqual(['exec_command', 'mcp.search']);
    expect(res.systemPromptChars).toBe('You are Codex.'.length + 'dev instructions'.length);
    expect(res.firstMessageChars).toBe(2);
  });

  it('summarizeAgy / summarizeCodebuddy / summarizeKirocli / summarizePi 解析各异构格式', async () => {
    const lib = await loadLib();

    const agy = lib.summarizeAgy({
      model: 'gemini-3-pro',
      request: {
        systemInstruction: { parts: [{ text: 'agy-sys' }] },
        tools: [{ functionDeclarations: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'OBJECT' } }] }],
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      },
    });
    expect(agy.toolsCount).toBe(1);
    expect(agy.tools[0].name).toBe('read_file');
    expect(agy.systemPromptChars).toBe(7);

    const cb = lib.summarizeCodebuddy({
      model: 'glm-4',
      tools: [{ type: 'function', function: { name: 'Bash', description: 'Run bash', parameters: {} } }],
      messages: [
        { role: 'system', content: 'cb-sys' },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(cb.backend).toBe('codebuddy');
    expect(cb.tools[0].name).toBe('Bash');
    expect(cb.systemPromptChars).toBe(6);

    const kiro = lib.summarizeKirocli({
      request: {
        conversationState: {
          history: [{ userInputMessage: { content: 'kiro-system-prompt' } }],
          currentMessage: {
            userInputMessage: {
              modelId: 'claude-sonnet',
              content: 'hi',
              userInputMessageContext: {
                tools: [{ toolSpecification: { name: 'fs_read', description: 'Read', inputSchema: { json: {} } } }],
              },
            },
          },
        },
      },
    });
    expect(kiro.backend).toBe('kirocli');
    expect(kiro.model).toBe('claude-sonnet');
    expect(kiro.tools[0].name).toBe('fs_read');
    expect(kiro.systemPromptChars).toBe('kiro-system-prompt'.length);
    expect(kiro.firstMessageChars).toBe(2);

    const pi = lib.summarizePi({
      model: 'mock-model',
      tools: [{ type: 'function', function: { name: 'read', description: 'Read file', parameters: {} } }],
      messages: [{ role: 'system', content: 'pi-sys' }, { role: 'user', content: 'hi' }],
    });
    expect(pi.backend).toBe('pi');
    expect(pi.tools[0].name).toBe('read');
  });

  it('diffSummaries 正确识别无基线与新增/删除/变化工具', async () => {
    const lib = await loadLib();
    const cur = {
      ok: true,
      backend: 'claude',
      toolsCount: 3,
      toolsTotalChars: 450,
      systemPromptChars: 1200,
      firstMessageChars: 20,
      totalChars: 1670,
      tools: [
        { name: 'Bash', chars: 200, desc: 'Run shell' },
        { name: 'Read', chars: 150, desc: 'Read file v2' },
        { name: 'NewTool', chars: 100, desc: 'Brand new' },
      ],
    };

    const noBase = lib.diffSummaries(null, cur);
    expect(noBase.hasBaseline).toBe(false);
    expect(noBase.addedTools.map((t: { name: string }) => t.name).sort()).toEqual(['Bash', 'NewTool', 'Read']);
    expect(noBase.removedTools).toEqual([]);

    const base = {
      ok: true,
      backend: 'claude',
      toolsCount: 3,
      toolsTotalChars: 420,
      systemPromptChars: 1000,
      firstMessageChars: 20,
      totalChars: 1440,
      tools: [
        { name: 'Bash', chars: 200, desc: 'Run shell' },
        { name: 'Read', chars: 120, desc: 'Read file v1' },
        { name: 'OldNoise', chars: 100, desc: 'Removed' },
      ],
    };

    const d = lib.diffSummaries(base, cur);
    expect(d.hasBaseline).toBe(true);
    expect(d.addedTools.map((t: { name: string }) => t.name)).toEqual(['NewTool']);
    expect(d.removedTools.map((t: { name: string }) => t.name)).toEqual(['OldNoise']);
    expect(d.changedTools).toEqual([{ name: 'Read', beforeChars: 120, afterChars: 150, deltaChars: 30 }]);
    expect(d.unchangedToolsCount).toBe(1);
    expect(d.systemPromptChars).toEqual({ before: 1000, after: 1200, delta: 200 });
    expect(d.totalChars).toEqual({ before: 1440, after: 1670, delta: 230 });
  });

  it('FALLBACK_TUNING_DEFAULTS（含 defaults 与 locked）与服务端 delegateTuningView 完全一致', async () => {
    const { delegateTuningView } = await import('./delegate/tuningView.js');
    const lib = await loadLib();
    const view = delegateTuningView({ extraDenied: {}, allowed: {} }).backends;
    for (const backend of lib.TUNABLE_BACKENDS as Array<keyof typeof view>) {
      const fb = lib.FALLBACK_TUNING_DEFAULTS[backend];
      expect(fb, `${backend} 应有离线回退配置`).toBeDefined();
      expect(fb.kind).toBe(view[backend].kind);
      expect(fb.unit).toBe(view[backend].unit);
      expect(fb.defaults).toEqual(view[backend].defaults);
      expect(fb.locked).toEqual(view[backend].locked);
    }
    const prevUrl = process.env.COSYEE_API_URL;
    const prevTok = process.env.COSYEE_AGENT_TOKEN;
    process.env.COSYEE_API_URL = 'http://127.0.0.1:1';
    process.env.COSYEE_AGENT_TOKEN = 'unreachable-token';
    try {
      const res = await lib.resolveEffectiveTuning('codebuddy');
      expect(res.source).toBe('fallback');
      expect(res.effective).toEqual(view.codebuddy.defaults);
      expect(res.locked).toEqual(view.codebuddy.locked);
    } finally {
      if (prevUrl === undefined) delete process.env.COSYEE_API_URL;
      else process.env.COSYEE_API_URL = prevUrl;
      if (prevTok === undefined) delete process.env.COSYEE_AGENT_TOKEN;
      else process.env.COSYEE_AGENT_TOKEN = prevTok;
    }
  });
});
