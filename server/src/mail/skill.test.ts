import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureMailPlugin, MAIL_FULL_SKILL, MAIL_SKILL_NAME } from './skill.js';

const execFileAsync = promisify(execFile);

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mail-skill-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('cosyee:mail 内置技能', () => {
  it('生成 SKILL.md、sh 包装脚本与零依赖 CLI，无残留占位符且符合品牌约束', () => {
    expect(MAIL_SKILL_NAME).toBe('mail');
    expect(MAIL_FULL_SKILL).toBe('cosyee:mail');

    const pluginDir = path.join(tmpDir, 'plugin');
    ensureMailPlugin({
      pluginDir,
      platform: 'win32',
      nodePath: process.execPath,
      isElectron: false,
      agentApiFile: null,
    });

    const mdPath = path.join(pluginDir, 'skills', 'mail', 'SKILL.md');
    const wrapperPath = path.join(pluginDir, 'bin', 'cosyee-mail');
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-mail.mjs');

    expect(fs.existsSync(mdPath)).toBe(true);
    expect(fs.existsSync(wrapperPath)).toBe(true);
    expect(fs.existsSync(cliPath)).toBe(true);

    const md = fs.readFileSync(mdPath, 'utf8');
    expect(md).toMatch(/^---\nname: mail\ndescription: /);
    expect(md).not.toContain('{{');
    expect(md).toContain(`node "${wrapperPath.replace(/\\/g, '/')}.mjs"`);

    // 剥离机器标识后不应含品牌名或模型厂商名
    const stripped = md
      .replace(/cosyee:[a-z0-9-]+/gi, '')
      .replace(/cosyee-[a-z0-9-]+/gi, '')
      .replace(/COSYEE_[A-Z0-9_]+/g, '')
      .replace(/claude-plugin/g, '');
    expect(stripped).not.toMatch(/cosyee|anthropic|claude|openai/i);
  });

  it('CLI accounts / list / read 命令可对接本地 agent 接口，无 text 时回退 HTML 并截断', async () => {
    const pluginDir = path.join(tmpDir, 'plugin');
    ensureMailPlugin({
      pluginDir,
      platform: process.platform,
      nodePath: process.execPath,
      isElectron: false,
      agentApiFile: null,
    });
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-mail.mjs');

    const longBody = 'A'.repeat(20_500);
    const server = http.createServer((req, res) => {
      if (req.headers['x-cosyee-agent-token'] !== 'tok-1') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      const u = new URL(req.url!, 'http://127.0.0.1');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (u.pathname === '/api/mail/agent/accounts') {
        res.end(JSON.stringify([{ id: 'acc1', label: '工作', email: 'me@gmail.com', host: 'imap.gmail.com', port: 993 }]));
      } else if (u.pathname === '/api/mail/agent/list') {
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'acc1:1:10',
                accountId: 'acc1',
                subject: '测试主题',
                from: { name: '张三', address: 'z@example.com' },
                date: Date.UTC(2026, 0, 1, 8, 0),
                seen: false,
                flagged: false,
                size: 120,
                hasAttachments: true,
              },
            ],
            total: 1,
            hasMore: false,
            unread: { acc1: 1 },
            errors: [],
          }),
        );
      } else if (u.pathname === '/api/mail/agent/read') {
        res.end(
          JSON.stringify({
            id: u.searchParams.get('id'),
            accountId: 'acc1',
            subject: '测试主题',
            from: { name: '张三', address: 'z@example.com' },
            to: [{ name: '我', address: 'me@gmail.com' }],
            cc: [],
            date: Date.UTC(2026, 0, 1, 8, 0),
            seen: true,
            html: `<p>HTML正文</p><p>${longBody}</p>`,
            text: '',
            attachments: [{ filename: 'bill.pdf', size: 1024, contentType: 'application/pdf' }],
          }),
        );
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const env = {
      ...process.env,
      COSYEE_API_URL: `http://127.0.0.1:${port}`,
      COSYEE_AGENT_TOKEN: 'tok-1',
    };

    try {
      const { stdout: outAccounts } = await execFileAsync(process.execPath, [cliPath, 'accounts'], { env, encoding: 'utf8' });
      expect(outAccounts).toContain('me@gmail.com');
      expect(outAccounts).toContain('acc1');

      const { stdout: outList } = await execFileAsync(process.execPath, [cliPath, 'list'], { env, encoding: 'utf8' });
      expect(outList).toContain('[未读]');
      expect(outList).toContain('测试主题');
      expect(outList).toContain('acc1:1:10');

      const { stdout: outRead } = await execFileAsync(process.execPath, [cliPath, 'read', 'acc1:1:10'], { env, encoding: 'utf8' });
      expect(outRead).toContain('HTML正文');
      expect(outRead).toContain('bill.pdf');
      expect(outRead).toContain('正文已截断');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
