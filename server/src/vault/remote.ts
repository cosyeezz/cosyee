// 通用加密存储 vault 远端同步（GitHub 私有仓库 cosyee-vault）：
// 按文件串行、SHA 冲突重试 3 次、远端缺失推送、损坏覆盖、kid 不同报错不覆盖、仓库被删重建、900KB 保护。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubClient, ShaConflictError, sanitizeGitHubError } from '../twofa/github.js';
import type { VaultCategoryRegistry } from './categories.js';
import {
  VaultCorruptError,
  VaultKidMismatchError,
  decryptRemoteEnvelope,
  encryptRemoteEnvelope,
  parseRemoteEnvelope,
} from './crypto.js';
import type { VaultDb } from './db.js';
import { canonicalJson, type VaultWireRecord } from './merge.js';

export const VAULT_REPO_NAME = 'cosyee-vault';
export const VAULT_MAX_FILE_BYTES = 900 * 1024;
export const VAULT_MAX_SHA_RETRIES = 3;
const README_FILE_PATH = 'README.md';
const DECRYPT_FILE_PATH = 'decrypt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根目录 README.md 内容（明文，不含任何个人信息） */
export function vaultReadmeContent(): string {
  return `# Cosyee Vault

本仓库由 [Cosyee](https://github.com/cosyeezz/cosyee) 自动维护，用于加密同步通用保险箱（2FA、邮箱账号等）数据。

## 文件说明

- \`2fa.json\`、\`mail.json\` 等：使用 AES-256-GCM 加密的密文文件；数据密钥从不上传至 GitHub。
- \`decrypt.mjs\`：零依赖应急解密脚本（需要 Node.js 18+），仅凭恢复码即可离线解出明文。

## 应急恢复

在本仓库目录下运行：

\`\`\`bash
node decrypt.mjs 2fa.json
\`\`\`

按提示输入首次启用时离线保存的 14 组恢复码即可解密并查看内容（2FA 条目会同时输出 \`otpauth://\` 与当前验证码）。

## 安全提示

- 本仓库**必须始终保持私有（Private）**，切勿设为公开仓库。
- 请妥善离线保管恢复码；恢复码即数据密钥本身。
`;
}

/**
 * 读取应急解密脚本内容：优先读取 cosyee-vault-decrypt.mjs，找不到时退回旧名 cosyee-2fa-decrypt.mjs。
 * 路径探测逻辑沿用 twofa/index.ts。
 */
export function readVaultDecryptScriptContent(): string | null {
  const names = ['cosyee-vault-decrypt.mjs', 'cosyee-2fa-decrypt.mjs'];
  for (const name of names) {
    const candidates = [
      path.join(HERE, name),
      path.resolve(HERE, '../../../scripts', name),
      path.resolve(HERE, '../../scripts', name),
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p, 'utf8');
      } catch {
        // 尝试下一个路径
      }
    }
  }
  return null;
}

function catsEqual(
  a: Record<string, VaultWireRecord[]>,
  b: Record<string, VaultWireRecord[]>,
): boolean {
  const norm = (m: Record<string, VaultWireRecord[]>) => {
    const out: Record<string, VaultWireRecord[]> = {};
    for (const k of Object.keys(m).sort()) {
      out[k] = [...(m[k] ?? [])].sort((x, y) => x.id.localeCompare(y.id));
    }
    return out;
  };
  return canonicalJson(norm(a)) === canonicalJson(norm(b));
}

export interface RemoteSyncResult {
  file: string;
  ok: boolean;
  pushed?: boolean;
  corruptedOverwritten?: boolean;
  repoRecreated?: boolean;
  changedCats: Array<{ cat: string; ids: string[] }>;
  error?: string;
}

export interface VaultRemoteOptions {
  gh: GitHubClient;
  categories: VaultCategoryRegistry;
  now?: () => Date;
  onRemoteChange?: (cat: string, ids: string[]) => void;
  onCorruptRemote?: (file: string, reason: string) => void;
}

export class VaultRemote {
  private readonly gh: GitHubClient;
  private readonly categories: VaultCategoryRegistry;
  private readonly nowFn: () => Date;
  private readonly fileChains = new Map<string, Promise<unknown>>();
  private supportFilesCheckedForRepo: string | null = null;

  constructor(private readonly opts: VaultRemoteOptions) {
    this.gh = opts.gh;
    this.categories = opts.categories;
    this.nowFn = opts.now ?? (() => new Date());
  }

  /** 探测远端 cosyee-vault 是否存在、是否私有、以及是否已有加密数据文件（返回首个读到的 kid） */
  async probeRemote(login: string): Promise<
    | { exists: false }
    | { exists: true; isPublic: true; fullName: string }
    | { exists: true; isPublic: false; fullName: string; hasData: boolean; kid?: string }
  > {
    const fullName = `${login}/${VAULT_REPO_NAME}`;
    const repo = await this.gh.getRepo(fullName);
    if (!repo) return { exists: false };
    if (!repo.private) return { exists: true, isPublic: true, fullName };

    const items = await this.gh.listContents(fullName);
    if (!items || items.length === 0) {
      return { exists: true, isPublic: false, fullName, hasData: false };
    }
    const jsonFiles = items.filter((i) => i.type === 'file' && i.name.endsWith('.json'));
    for (const f of jsonFiles) {
      const rf = await this.gh.getContents(fullName, f.path);
      if (!rf) continue;
      try {
        const env = parseRemoteEnvelope(rf.content);
        return { exists: true, isPublic: false, fullName, hasData: true, kid: env.kid };
      } catch {
        // 继续检查下一个 json 文件
      }
    }
    return { exists: true, isPublic: false, fullName, hasData: false };
  }

  /** 确保私有仓库存在（公开则报错中止，不存在则重建私有仓库） */
  async ensurePrivateRepo(login: string): Promise<{ fullName: string; created: boolean }> {
    const fullName = `${login}/${VAULT_REPO_NAME}`;
    const repo = await this.gh.getRepo(fullName);
    if (repo) {
      if (!repo.private) {
        throw new Error('远端仓库 cosyee-vault 是公开仓库，已中止同步以防泄露');
      }
      return { fullName: repo.fullName || fullName, created: false };
    }
    const created = await this.gh.createPrivateRepo(VAULT_REPO_NAME, 'Cosyee encrypted vault');
    this.supportFilesCheckedForRepo = null;
    return { fullName: created.fullName || fullName, created: true };
  }

  /** 补齐或更新仓库根目录的 README.md 与 decrypt.mjs */
  async ensureSupportFiles(fullName: string): Promise<void> {
    const readmeWanted = Buffer.from(vaultReadmeContent(), 'utf8');
    const curReadme = await this.gh.getContents(fullName, README_FILE_PATH);
    if (!curReadme || !curReadme.content.equals(readmeWanted)) {
      await this.gh.putContents(fullName, README_FILE_PATH, readmeWanted, 'sync README.md', curReadme?.sha);
    }

    const decryptScript = readVaultDecryptScriptContent();
    if (decryptScript) {
      const decryptWanted = Buffer.from(decryptScript, 'utf8');
      const curDecrypt = await this.gh.getContents(fullName, DECRYPT_FILE_PATH);
      if (!curDecrypt || !curDecrypt.content.equals(decryptWanted)) {
        await this.gh.putContents(fullName, DECRYPT_FILE_PATH, decryptWanted, 'sync decrypt.mjs', curDecrypt?.sha);
      }
    }
    this.supportFilesCheckedForRepo = fullName;
  }

  /** 按 file 串行同步单个远端文件 */
  syncFile(db: VaultDb, key: Buffer, login: string, file: string): Promise<RemoteSyncResult> {
    const prev = this.fileChains.get(file) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.syncFileInner(db, key, login, file));
    this.fileChains.set(file, next);
    return next;
  }

  private async syncFileInner(
    db: VaultDb,
    key: Buffer,
    login: string,
    file: string,
  ): Promise<RemoteSyncResult> {
    const filePath = `${file}.json`;
    const catsForFile = this.categories.categoriesForFile(file);
    const changedCats: Array<{ cat: string; ids: string[] }> = [];

    try {
      const { fullName, created: repoRecreated } = await this.ensurePrivateRepo(login);
      if (repoRecreated) {
        db.markAllFilesDirty();
      }
      if (this.supportFilesCheckedForRepo !== fullName) {
        await this.ensureSupportFiles(fullName);
      }

      for (let attempt = 0; attempt <= VAULT_MAX_SHA_RETRIES; attempt++) {
        const remoteFile = await this.gh.getContents(fullName, filePath);
        let remoteCats: Record<string, VaultWireRecord[]> = {};
        let forceOverwrite = false;

        if (remoteFile) {
          try {
            const plain = decryptRemoteEnvelope(key, file, remoteFile.content);
            remoteCats = plain.cats;
          } catch (e) {
            if (e instanceof VaultKidMismatchError) {
              db.markFileSyncError(file, e.message, this.nowFn().toISOString());
              return { file, ok: false, changedCats, error: e.message };
            }
            if (e instanceof VaultCorruptError) {
              // 远端 JSON 损坏或 kid 相同但 GCM 校验失败：用本地数据覆盖并记录事件
              forceOverwrite = true;
              remoteCats = {};
              this.opts.onCorruptRemote?.(file, e.message);
            } else {
              throw e;
            }
          }
        }

        // 将远端各小类合并进本地
        const mergedCats: Record<string, VaultWireRecord[]> = {};
        const roundChanges: Array<{ cat: string; ids: string[] }> = [];
        for (const catDef of catsForFile) {
          const remoteList = Array.isArray(remoteCats[catDef.cat]) ? remoteCats[catDef.cat]! : [];
          const { merged, changedIds } = db.applyRemoteCategory(catDef.cat, remoteList);
          mergedCats[catDef.cat] = merged;
          if (changedIds.length > 0) {
            roundChanges.push({ cat: catDef.cat, ids: changedIds });
          }
        }

        const needPush = !remoteFile || forceOverwrite || !catsEqual(mergedCats, remoteCats);
        if (!needPush) {
          db.markFileSyncOk(file, remoteFile.sha, this.nowFn().toISOString());
          for (const ch of roundChanges) {
            changedCats.push(ch);
            this.opts.onRemoteChange?.(ch.cat, ch.ids);
          }
          return { file, ok: true, pushed: false, repoRecreated, changedCats };
        }

        const env = encryptRemoteEnvelope(key, file, { schema: 1, cats: mergedCats });
        const payloadBuf = Buffer.from(JSON.stringify(env) + '\n', 'utf8');
        if (payloadBuf.byteLength > VAULT_MAX_FILE_BYTES) {
          const msg = `加密文件 ${filePath} 超过 900 KB 限制（当前 ${Math.ceil(payloadBuf.byteLength / 1024)} KB），已拒绝写入`;
          db.markFileSyncError(file, msg, this.nowFn().toISOString());
          return { file, ok: false, changedCats, error: msg };
        }

        try {
          // 提交信息固定为 `sync <file>`，不带任何时间、路径或个人信息
          const putRes = await this.gh.putContents(
            fullName,
            filePath,
            payloadBuf,
            `sync ${file}`,
            remoteFile?.sha,
          );
          db.markFileSyncOk(file, putRes.sha, this.nowFn().toISOString());
          for (const ch of roundChanges) {
            changedCats.push(ch);
            this.opts.onRemoteChange?.(ch.cat, ch.ids);
          }
          return {
            file,
            ok: true,
            pushed: true,
            corruptedOverwritten: forceOverwrite,
            repoRecreated,
            changedCats,
          };
        } catch (e) {
          if (e instanceof ShaConflictError && attempt < VAULT_MAX_SHA_RETRIES) {
            continue;
          }
          throw e;
        }
      }

      throw new ShaConflictError('远端文件持续发生并发冲突，重试已达上限');
    } catch (e) {
      const msg = sanitizeGitHubError(e);
      db.markFileSyncError(file, msg, this.nowFn().toISOString());
      return { file, ok: false, changedCats, error: msg };
    }
  }
}
