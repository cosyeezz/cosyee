// 数据密钥本机存储：Windows 使用 PowerShell DPAPI（CurrentUser），其他平台使用 0600 权限文件
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { VAULT_KEY_BYTES } from './crypto.js';

export interface VaultKeystore {
  /** 读取已保存的数据密钥；文件不存在返回 null，文件损坏或 DPAPI 解密失败则抛错 */
  load(): Promise<Buffer | null>;
  /** 持久化保存数据密钥（原子写入） */
  save(key: Buffer): Promise<void>;
  /** 检查密钥文件是否存在（不解密） */
  exists(): boolean;
}

export interface DpapiRunner {
  protect(plain: Buffer): Promise<Buffer>;
  unprotect(protectedBuf: Buffer): Promise<Buffer>;
}

const DPAPI_TIMEOUT_MS = 15_000;

const PS_PROTECT_SCRIPT = [
  'Add-Type -AssemblyName System.Security',
  '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$p = [Security.Cryptography.ProtectedData]::Protect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($p))',
].join('; ');

const PS_UNPROTECT_SCRIPT = [
  'Add-Type -AssemblyName System.Security',
  '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$u = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($u))',
].join('; ');

function runPowerShellBase64(script: string, inputBuf: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('Windows DPAPI 调用超时'));
    }, DPAPI_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`启动 PowerShell 执行 DPAPI 失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        reject(new Error(`Windows DPAPI 执行失败（退出码 ${code}）${stderr ? `：${stderr.slice(0, 200)}` : ''}`));
        return;
      }
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      if (!stdout) {
        reject(new Error('Windows DPAPI 返回空结果'));
        return;
      }
      resolve(Buffer.from(stdout, 'base64'));
    });

    child.stdin.on('error', () => {
      // 子进程提前退出时忽略 EPIPE，交给 close 处理
    });
    child.stdin.end(inputBuf.toString('base64'), 'utf8');
  });
}

/** 默认的 Windows DPAPI 实现（经 PowerShell ProtectedData，stdin 传 Base64） */
export const defaultDpapiRunner: DpapiRunner = {
  protect: (plain) => runPowerShellBase64(PS_PROTECT_SCRIPT, plain),
  unprotect: (protectedBuf) => runPowerShellBase64(PS_UNPROTECT_SCRIPT, protectedBuf),
};

let atomicSeq = 0;

async function writeBytesAtomic(file: string, content: Buffer): Promise<void> {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(dir, 0o700).catch(() => {});
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.${++atomicSeq}.tmp`;
  await fs.promises.writeFile(tmp, content, { mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(tmp, 0o600).catch(() => {});
  }
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (e) {
      if (i >= 5) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 30 * (i + 1)));
    }
  }
}

export interface FileKeystoreOptions {
  /** 平台覆盖（测试用） */
  platform?: NodeJS.Platform;
  /** DPAPI 执行器覆盖（测试用） */
  dpapi?: DpapiRunner;
}

/** 基于本机文件的密钥库：Windows 存 key.dpapi，其他平台存 0600 权限的 key */
export class FileVaultKeystore implements VaultKeystore {
  private readonly platform: NodeJS.Platform;
  private readonly dpapi: DpapiRunner;

  constructor(
    private readonly dir: string,
    opts: FileKeystoreOptions = {},
  ) {
    this.platform = opts.platform ?? process.platform;
    this.dpapi = opts.dpapi ?? defaultDpapiRunner;
  }

  get filePath(): string {
    return path.join(this.dir, this.platform === 'win32' ? 'key.dpapi' : 'key');
  }

  exists(): boolean {
    return fs.existsSync(this.filePath);
  }

  async load(): Promise<Buffer | null> {
    if (!fs.existsSync(this.filePath)) return null;
    const raw = await fs.promises.readFile(this.filePath);
    if (this.platform === 'win32') {
      const plain = await this.dpapi.unprotect(raw);
      if (plain.length !== VAULT_KEY_BYTES) {
        throw new Error(`DPAPI 解密得到的密钥长度异常（${plain.length} 字节）`);
      }
      return plain;
    }
    const text = raw.toString('utf8').trim();
    const key = Buffer.from(text, 'base64');
    if (key.length !== VAULT_KEY_BYTES) {
      throw new Error(`本机密钥文件格式损坏（长度 ${key.length} 字节）`);
    }
    return key;
  }

  async save(key: Buffer): Promise<void> {
    if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
      throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
    }
    if (this.platform === 'win32') {
      const protectedBytes = await this.dpapi.protect(key);
      await writeBytesAtomic(this.filePath, protectedBytes);
      return;
    }
    await writeBytesAtomic(this.filePath, Buffer.from(key.toString('base64') + '\n', 'utf8'));
  }
}

/** 内存密钥库（供单元测试与多实例集成测试使用） */
export class MemoryVaultKeystore implements VaultKeystore {
  private key: Buffer | null;

  constructor(initialKey?: Buffer | null) {
    this.key = initialKey ? Buffer.from(initialKey) : null;
  }

  exists(): boolean {
    return this.key !== null;
  }

  async load(): Promise<Buffer | null> {
    return this.key ? Buffer.from(this.key) : null;
  }

  async save(key: Buffer): Promise<void> {
    if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
      throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
    }
    this.key = Buffer.from(key);
  }
}
