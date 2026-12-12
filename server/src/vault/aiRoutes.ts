import type { IncomingMessage, ServerResponse } from 'node:http';
import { VaultAiError, type VaultAi } from './ai.js';

const mb = 1024 * 1024;

async function readJson(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  const tooLarge = () => new VaultAiError('body_too_large', '请求体过大', 413);
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw tooLarge();
    chunks.push(buffer);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new VaultAiError('invalid_json', '请求体不是合法 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new VaultAiError('invalid_json', '请求体必须是对象');
  if (size > mb && !body.image) throw tooLarge();
  return body;
}

export async function handleVaultAiRoute(
  req: IncomingMessage, res: ServerResponse, url: URL,
  deps: { vaultAi: VaultAi; assertSession: (req: IncomingMessage) => void },
): Promise<boolean> {
  const match = /^\/api\/vault\/ai\/(organize|search|organize\/([^/]+)\/commit)$/.exec(url.pathname);
  if (!match || req.method !== 'POST') return false;
  await deps.assertSession(req);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  try {
    const body = await readJson(req, match[1] === 'organize' ? 12 * mb : mb);
    const result = match[2] ? deps.vaultAi.commitDraft(match[2], body)
      : match[1] === 'search' ? await deps.vaultAi.search(body) : await deps.vaultAi.organize(body);
    send(200, result);
  } catch (error) {
    if (!(error instanceof VaultAiError)) throw error;
    send(error.status, { error: error.message, code: error.code });
  }
  return true;
}
