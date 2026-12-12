import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBuiltinSkill } from '@cosyee/shared';
import { estimateTokens } from '../evolve/budget.js';
import { createHandler, type HttpDeps } from '../http.js';
import { SKETCH_FULL_SKILL, ensureSketchPlugin, sketchCliSource, sketchSkillMarkdown } from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const mkTmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sketch-skill-test-'));
  dirs.push(d);
  return d;
};

describe('内置 cosyee:sketch', () => {
  it('全名与默认开启', () => {
    expect(SKETCH_FULL_SKILL).toBe('cosyee:sketch');
    expect(isBuiltinSkill(SKETCH_FULL_SKILL)).toBe(true);
  });

  it('渲染 SKILL.md、CLI 与包装脚本，内容没变不重写', () => {
    const pluginDir = mkTmp();
    const opts = { pluginDir, platform: 'win32' as const, nodePath: 'C:/node.exe', isElectron: false, agentApiFile: 'C:/h/agent-api.json' };
    ensureSketchPlugin(opts);
    const md = fs.readFileSync(path.join(pluginDir, 'skills', 'sketch', 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: sketch\ndescription: /);
    expect(md).not.toContain('{{');
    expect(md).toContain('/bin/cosyee-sketch.mjs"');
    const wrapper = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-sketch'), 'utf8');
    expect(wrapper).toContain("exec 'C:/node.exe'");
    expect(wrapper).toContain("export COSYEE_AGENT_API_FILE='C:/h/agent-api.json'");
    const cli = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-sketch.mjs'), 'utf8');
    expect(cli).toContain('/skills/ui-design/scripts/ui.mjs');
    const file = path.join(pluginDir, 'skills', 'sketch', 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    ensureSketchPlugin(opts);
    expect(fs.statSync(file).mtimeMs).toBe(1000);
  });

  it('正文不超过 2000 token', () => {
    expect(estimateTokens(sketchSkillMarkdown())).toBeLessThanOrEqual(2000);
  });

  it('CLI 源码语法正确', () => {
    // new Function 不认 import 语句，去掉后只做语法检查
    expect(() => new Function(sketchCliSource('/x/ui.mjs').replace(/^import .*$/gm, '').replace(/^#!.*$/m, ''))).not.toThrow();
  });

  it('/api/sketch/check 与 /api/sketch/svg：agent 令牌可调，结果带问题列表', async () => {
    const AGENT = 'agent-secret';
    let port = 0;
    const handler = createHandler({ port: () => port, version: '0.0.0', webDist: null, agentToken: AGENT, authToken: 'desk' } as unknown as HttpDeps);
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    const post = (p: string, body: unknown, tok = AGENT) =>
      fetch(`http://127.0.0.1:${port}${p}`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': tok, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    try {
      const ok = await (await post('/api/sketch/check', { src: 'sketch layout\nbox a 甲' })).json();
      expect(ok.issues).toEqual([]);
      expect(ok.size[0]).toBeGreaterThan(0);
      const bad = await (await post('/api/sketch/check', { src: 'box a 甲' })).json();
      expect(bad.issues[0]).toMatch(/首行/);
      const svg = await (await post('/api/sketch/svg', { src: 'sketch layout\nbox a 甲' })).json();
      expect(svg.svg).toMatch(/^<svg /);
      expect((await post('/api/sketch/check', {})).status).toBe(400);
      expect((await post('/api/sketch/check', { src: 'x' }, 'wrong')).status).toBe(403);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
