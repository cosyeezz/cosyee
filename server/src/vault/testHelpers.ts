// 测试辅助：扩展版内存 FakeGitHub（支持仓库删除、公开仓库、回退、目录列表、提交信息记录、SHA 冲突注入）
import { createHash } from 'node:crypto';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export interface FakeGitHubCommit {
  repo: string;
  path: string;
  message: string;
  sha: string;
  size: number;
}

export class FakeVaultGitHub {
  login = 'alice';
  avatarUrl = 'https://avatars.githubusercontent.com/u/1?v=4';
  avatarBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  repos = new Map<string, { private: boolean; files: Map<string, { sha: string; content: Buffer }> }>();
  commits: FakeGitHubCommit[] = [];
  /** 记录每次 GET /repos/:owner/:repo/contents/:path 的文件路径，用于验证只拉 SHA 变化的文件 */
  getContentsCalls: string[] = [];
  failNextPutsWithConflict: Array<{ repo: string; path: string; injectRemote?: Buffer }> = [];
  /** 可选：下次 GET 返回失败状态码 */
  failAllRequestsStatus: number | null = null;

  /** 记录 DELETE 调用 */
  deletes: Array<{ repo: string; path: string; message: string }> = [];

  private shaSeq = 0;

  /** 模拟 GitHub 目录列表：只返回直接子项，子目录的 sha 为其内容的树哈希 */
  listDir(
    files: Map<string, { sha: string; content: Buffer }>,
    dirPath: string,
  ): Array<{ name: string; path: string; type: string; sha: string }> {
    const prefix = dirPath ? `${dirPath}/` : '';
    const out = new Map<string, { name: string; path: string; type: string; sha: string }>();
    const dirParts = new Map<string, string[]>();
    for (const [p, f] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) {
        out.set(rest, { name: rest, path: p, type: 'file', sha: f.sha });
      } else {
        const name = rest.slice(0, slash);
        const parts = dirParts.get(name) ?? [];
        parts.push(`${rest.slice(slash + 1)}:${f.sha}`);
        dirParts.set(name, parts);
      }
    }
    for (const [name, parts] of dirParts) {
      const sha = `tree-${createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 12)}`;
      out.set(name, { name, path: `${prefix}${name}`, type: 'dir', sha });
    }
    return [...out.values()];
  }

  nextSha(): string {
    return `sha-${++this.shaSeq}`;
  }

  addRepo(fullName: string, isPrivate = true): void {
    this.repos.set(fullName, { private: isPrivate, files: new Map() });
  }

  deleteRepo(fullName: string): void {
    this.repos.delete(fullName);
  }

  setFile(fullName: string, filePath: string, content: Buffer | string): string {
    const repo = this.repos.get(fullName);
    if (!repo) throw new Error(`repo not found: ${fullName}`);
    const sha = this.nextSha();
    repo.files.set(filePath, {
      sha,
      content: Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8'),
    });
    return sha;
  }

  deleteFile(fullName: string, filePath: string): void {
    this.repos.get(fullName)?.files.delete(filePath);
  }

  getFile(fullName: string, filePath: string): { sha: string; content: Buffer } | undefined {
    return this.repos.get(fullName)?.files.get(filePath);
  }

  fetch: typeof globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr === this.avatarUrl) {
      return new Response(this.avatarBytes, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }

    if (this.failAllRequestsStatus !== null) {
      return jsonResponse({ message: 'forced error' }, this.failAllRequestsStatus);
    }

    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/user') {
      return jsonResponse({ login: this.login, avatar_url: this.avatarUrl });
    }

    if (method === 'POST' && url.pathname === '/user/repos') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; private?: boolean; auto_init?: boolean };
      const fullName = `${this.login}/${body.name}`;
      this.addRepo(fullName, body.private === true);
      if (body.auto_init) {
        this.setFile(fullName, 'README.md', `# ${body.name}\n`);
      }
      return jsonResponse({ full_name: fullName, private: body.private === true, default_branch: 'main' }, 201);
    }

    const repoMatch = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (method === 'GET' && repoMatch) {
      const fullName = repoMatch[1]!;
      const repo = this.repos.get(fullName);
      if (!repo) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse({ full_name: fullName, private: repo.private, default_branch: 'main' });
    }

    // 根目录列表 GET /repos/:owner/:repo/contents
    const rootListMatch = /^\/repos\/([^/]+\/[^/]+)\/contents$/.exec(url.pathname);
    if (method === 'GET' && rootListMatch) {
      const fullName = rootListMatch[1]!;
      const repo = this.repos.get(fullName);
      if (!repo || repo.files.size === 0) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse(this.listDir(repo.files, ''));
    }

    const contentMatch = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
    if (contentMatch) {
      const fullName = contentMatch[1]!;
      const filePath = contentMatch[2]!.split('/').map(decodeURIComponent).join('/');
      const repo = this.repos.get(fullName);
      if (!repo) return jsonResponse({ message: 'Not Found' }, 404);

      if (method === 'GET') {
        this.getContentsCalls.push(filePath);
        const f = repo.files.get(filePath);
        if (!f) {
          const dir = this.listDir(repo.files, filePath);
          if (dir.length > 0) return jsonResponse(dir);
          return jsonResponse({ message: 'Not Found' }, 404);
        }
        return jsonResponse({
          type: 'file',
          sha: f.sha,
          encoding: 'base64',
          content: f.content.toString('base64'),
        });
      }

      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; sha?: string; message?: string };
        const idx = this.failNextPutsWithConflict.findIndex((c) => c.repo === fullName && c.path === filePath);
        if (idx >= 0) {
          const item = this.failNextPutsWithConflict.splice(idx, 1)[0]!;
          if (item.injectRemote) this.setFile(fullName, filePath, item.injectRemote);
          return jsonResponse({ message: 'sha does not match' }, 409);
        }
        const cur = repo.files.get(filePath);
        if (cur && body.sha !== cur.sha) {
          return jsonResponse({ message: 'sha does not match' }, 409);
        }
        const buf = Buffer.from(body.content, 'base64');
        const newSha = this.setFile(fullName, filePath, buf);
        this.commits.push({
          repo: fullName,
          path: filePath,
          message: body.message ?? '',
          sha: newSha,
          size: buf.byteLength,
        });
        return jsonResponse({ content: { sha: newSha } }, cur ? 200 : 201);
      }

      if (method === 'DELETE') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { sha?: string; message?: string };
        const cur = repo.files.get(filePath);
        if (!cur) return jsonResponse({ message: 'Not Found' }, 404);
        if (body.sha !== cur.sha) return jsonResponse({ message: 'sha does not match' }, 409);
        repo.files.delete(filePath);
        this.deletes.push({ repo: fullName, path: filePath, message: body.message ?? '' });
        return jsonResponse({ commit: { sha: this.nextSha() } });
      }
    }

    return jsonResponse({ message: `Unexpected ${method} ${url.pathname}` }, 404);
  };
}
