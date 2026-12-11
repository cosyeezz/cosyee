import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ScheduleTaskPayload } from '@cosyee/shared';
import { findGitBash, killTree } from '../../exec.js';
import { cosyeeHome } from '../../paths.js';
import type { VaultService } from '../../vault/service.js';
import { outputTail } from '../db.js';
import type { ExecutionResult } from '../judge.js';

type Script = Extract<ScheduleTaskPayload, { kind: 'script' }>;

function redactor(values: string[]) {
  const secrets = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
  const escape = (text: string) => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const pattern = secrets.length ? new RegExp(secrets.map(escape).join('|'), 'g') : undefined;
  const overlap = (secrets[0]?.length ?? 1) - 1;
  let pending = '';
  let output = '';
  return {
    append(text: string, final = false) {
      pending += text;
      const end = final ? pending.length : Math.max(0, pending.length - overlap);
      if (end === 0) return;
      let cursor = 0;
      let masked = '';
      if (pattern) {
        pattern.lastIndex = 0;
        for (let match = pattern.exec(pending); match && match.index < end; match = pattern.exec(pending)) {
          masked += pending.slice(cursor, match.index) + '***';
          cursor = match.index + match[0].length;
        }
      }
      const consumed = Math.max(cursor, end);
      output = outputTail(output + masked + pending.slice(cursor, consumed));
      pending = pending.slice(consumed);
    },
    finish() {
      this.append('', true);
      return output;
    },
  };
}

export async function executeScript(
  spec: Script, vault: Pick<VaultService, 'revealParam'>, signal: AbortSignal,
): Promise<ExecutionResult> {
  const env = { ...process.env, ...spec.env };
  const secrets: string[] = [];
  const win = process.platform === 'win32';
  for (const ref of spec.vaultRefs ?? []) {
    let value: string | null;
    try {
      value = vault.revealParam(ref.itemId, ref.key);
    } catch {
      value = null;
    }
    if (value === null) {
      return { status: 'fail', summary: '无法读取 Vault 引用 ' + ref.itemId + '/' + ref.key + '（环境变量 ' + ref.env + '）' };
    }
    env[ref.env] = value;
    secrets.push(value);
  }

  const bash = spec.shell === 'bash' ? (win ? await findGitBash() : '/bin/bash') : undefined;
  if (spec.shell === 'bash' && !bash) return { status: 'fail', summary: '未找到 Git Bash' };
  const command = bash ?? 'pwsh';
  const args = bash ? ['-lc', spec.command] : ['-NoProfile', '-NonInteractive', '-Command', spec.command];

  const run = (program: string): Promise<ExecutionResult> => {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const output = redactor(secrets);
      const proc = spawn(program, args, {
        cwd: spec.cwd ?? cosyeeHome(), env, detached: !win, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const abort = () => killTree(proc);
      signal.addEventListener('abort', abort, { once: true });
      const streams = [proc.stdout, proc.stderr].map((stream) => {
        const decoder = new StringDecoder('utf8');
        // 各自掩码以覆盖一个流分块时另一个流插入内容的情况。
        const pending = streamMask(secrets, (text) => output.append(text));
        stream.on('data', (chunk: Buffer) => pending(decoder.write(chunk), false));
        return () => pending(decoder.end(), true);
      });
      proc.once('error', reject);
      proc.once('close', (code, exitSignal) => {
        signal.removeEventListener('abort', abort);
        for (const flush of streams) flush();
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const summary = code === null ? '进程被信号终止：' + exitSignal : '退出码 ' + code;
        resolve({ status: code === 0 ? 'ok' : 'fail', summary, output: output.finish(), exitCode: code ?? undefined });
      });
    });
  };

  try {
    return await run(command);
  } catch (error) {
    if (win && !bash && !signal.aborted && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        return await run('powershell.exe');
      } catch {
        signal.throwIfAborted();
        return { status: 'fail', summary: '无法启动 PowerShell，请检查解释器和工作目录' };
      }
    }
    signal.throwIfAborted();
    return { status: 'fail', summary: '无法启动脚本，请检查解释器和工作目录' };
  }
}

function streamMask(secrets: string[], append: (text: string) => void) {
  const values = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  let pending = '';
  return (chunk: string, final: boolean) => {
    pending += chunk;
    let end = pending.length;
    if (!final) {
      for (const secret of values) {
        for (let len = Math.min(secret.length - 1, pending.length); len > pending.length - end; len--) {
          if (pending.endsWith(secret.slice(0, len))) {
            end = pending.length - len;
            break;
          }
        }
      }
    }
    // 在完整输入上匹配，避免尾部恰好也是另一段密文的前缀时切开已完整的密文。
    let masked = '';
    for (let cursor = 0; cursor < end;) {
      let next = end;
      let found: string | undefined;
      for (const secret of values) {
        const at = pending.indexOf(secret, cursor);
        if (at >= 0 && at < next) {
          next = at;
          found = secret;
        }
      }
      masked += pending.slice(cursor, next);
      cursor = next;
      if (found) {
        masked += '***';
        cursor += found.length;
        end = Math.max(end, cursor);
      }
    }
    append(masked);
    pending = pending.slice(end);
  };
}
