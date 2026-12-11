// 通用加密存储 vault 第二版（类型模型）远端同步（GitHub 私有仓库 cosyee-vault）：
// manifest.json（明文）+ types.json + items-NN.json（按条目 id 分片，空分片不建文件）；
// 先 listContents 只拉 SHA 变化的文件，按文件串行、SHA 冲突重试 3 次、损坏覆盖、kid 不同报错、仓库重建、900KB 保护。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubClient, ShaConflictError, sanitizeGitHubError } from '../twofa/github.js';
import {
  VaultCorruptError,
  VaultKidMismatchError,
  decryptRemoteEnvelope,
  encryptRemoteEnvelope,
  parseRemoteEnvelope,
  type VaultItemsPlaintext,
  type VaultTypesPlaintext,
} from './crypto.js';
import type { VaultDb } from './db.js';
import { canonicalJson, type VaultWireItem, type VaultWireTag, type VaultWireType } from './merge.js';
import { DEFAULT_VAULT_SHARDS, parseShardFileName, shardFileName } from './types.js';

export const VAULT_REPO_NAME = 'cosyee-vault';
export const VAULT_MAX_FILE_BYTES = 900 * 1024;
export const VAULT_MAX_SHA_RETRIES = 3;
export const MANIFEST_FILE_PATH = 'manifest.json';
const README_FILE_PATH = 'README.md';
const DECRYPT_FILE_PATH = 'decrypt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface VaultManifest {
  format: 'cosyee-vault';
  schema: 2;
  shards: number;
}

/** 仓库根目录 README.md 内容（明文，不含任何个人信息） */
export function vaultReadmeContent(): string {
  return `# Cosyee Vault

本仓库由 [Cosyee](https://github.com/cosyeezz/cosyee) 自动维护，用于加密同步通用保险箱（账号密码、动态验证码、随笔、邮箱账号等）数据。

## 文件说明

- \`manifest.json\`：明文布局元数据（仅含格式版本与分片数，不含任何个人信息）。
- \`types.json\`：使用 AES-256-GCM 加密的类型与标签定义文件。
- \`items-00.json\` … \`items-15.json\`：按条目 ID 分片并用 AES-256-GCM 加密的条目密文文件；敏感参数额外经过字段级加密。数据密钥从不上传至 GitHub。
- \`decrypt.mjs\`：零依赖应急解密脚本（需要 Node.js 18+），仅凭恢复码即可离线解出明文。

## 应急恢复

在本仓库目录下运行：

\`\`\`bash
node decrypt.mjs types.json items-00.json
\`\`\`

按提示输入首次启用时离线保存的 14 组恢复码即可解密并查看内容（带 otp 类型的条目会同时输出 \`otpauth://\` 与当前验证码）。

## 安全提示

- 本仓库**必须始终保持私有（Private）**，切勿设为公开仓库。
- 请妥善离线保管恢复码；恢复码即数据密钥本身。
`;
}

/** 读取应急解密脚本内容：优先读取 cosyee-vault-decrypt.mjs，找不到时退回旧名 cosyee-2fa-decrypt.mjs */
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

function parseManifest(raw: Buffer): VaultManifest | null {
  try {
    const obj = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    if (
      obj &&
      typeof obj === 'object' &&
      obj.format === 'cosyee-vault' &&
      obj.schema === 2 &&
      typeof obj.shards === 'number' &&
      Number.isInteger(obj.shards) &&
      obj.shards >= 1 &&
      obj.shards <= 256
    ) {
      return { format: 'cosyee-vault', schema: 2, shards: obj.shards };
    }
    return null;
  } catch {
    return null;
  }
}

function typesPayloadEqual(
  a: { types: VaultWireType[]; tags: VaultWireTag[] },
  b: { types: VaultWireType[]; tags: VaultWireTag[] },
): boolean {
  const norm = (x: { types: VaultWireType[]; tags: VaultWireTag[] }) => ({
    types: [...x.types].sort((u, v) => u.key.localeCompare(v.key)),
    tags: [...x.tags].sort((u, v) => u.name.localeCompare(v.name)),
  });
  return canonicalJson(norm(a)) === canonicalJson(norm(b));
}

function itemsListEqual(a: VaultWireItem[], b: VaultWireItem[]): boolean {
  const sort = (list: VaultWireItem[]) => [...list].sort((u, v) => u.id.localeCompare(v.id));
  return canonicalJson(sort(a)) === canonicalJson(sort(b));
}

export interface RemoteSyncResult {
  file: string;
  ok: boolean;
  skipped?: boolean;
  pushed?: boolean;
  corruptedOverwritten?: boolean;
  repoRecreated?: boolean;
  changedTypeKeys: string[];
  changedTagNames: string[];
  changedItemIds: string[];
  error?: string;
}

export interface VaultRemoteOptions {
  gh: GitHubClient;
  now?: () => Date;
  onRemoteChange?: (kind: 'item' | 'type' | 'tag', ids: string[]) => void;
  onCorruptRemote?: (file: string, reason: string) => void;
}

export class VaultRemote {
  private readonly gh: GitHubClient;
  private readonly nowFn: () => Date;
  private readonly fileChains = new Map<string, Promise<unknown>>();
  private supportFilesCheckedForRepo: string | null = null;

  constructor(private readonly opts: VaultRemoteOptions) {
    this.gh = opts.gh;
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
    const dataFiles = items.filter(
      (i) => i.type === 'file' && i.name.endsWith('.json') && i.name !== MANIFEST_FILE_PATH,
    );
    for (const f of dataFiles) {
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

  /** 读取或写入 manifest.json（以远端 manifest.shards 为准，缺失或损坏则写入默认 16 片） */
  async ensureManifest(fullName: string, defaultShards = DEFAULT_VAULT_SHARDS): Promise<VaultManifest> {
    const cur = await this.gh.getContents(fullName, MANIFEST_FILE_PATH);
    if (cur) {
      const parsed = parseManifest(cur.content);
      if (parsed) return parsed;
    }
    const manifest: VaultManifest = {
      format: 'cosyee-vault',
      schema: 2,
      shards: defaultShards,
    };
    const buf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await this.gh.putContents(fullName, MANIFEST_FILE_PATH, buf, 'sync manifest.json', cur?.sha);
    return manifest;
  }

  /**
   * 全量同步：先 listContents 一次根目录，只拉取 SHA 与 sync_files.remote_sha 不同或本地 dirty 的文件；
   * 空分片绝不建远端文件。
   */
  async syncAll(db: VaultDb, key: Buffer, login: string): Promise<RemoteSyncResult[]> {
    const { fullName, created: repoRecreated } = await this.ensurePrivateRepo(login);
    if (repoRecreated) {
      db.markAllFilesDirty();
    }
    if (this.supportFilesCheckedForRepo !== fullName) {
      await this.ensureSupportFiles(fullName);
    }
    const manifest = await this.ensureManifest(fullName, db.getShards());
    if (manifest.shards !== db.getShards()) {
      db.setShards(manifest.shards);
    }

    const listing = await this.gh.listContents(fullName);
    const remoteShaByFile = new Map<string, string>();
    for (const entry of listing ?? []) {
      if (entry.type !== 'file' || !entry.name.endsWith('.json') || entry.name === MANIFEST_FILE_PATH) continue;
      const base = entry.name.slice(0, -'.json'.length);
      if (base === 'types' || parseShardFileName(base) !== null) {
        remoteShaByFile.set(base, entry.sha);
      }
    }

    const filesToCheck = new Set<string>(['types']);
    for (const s of db.nonEmptyShards()) {
      filesToCheck.add(shardFileName(s));
    }
    for (const f of remoteShaByFile.keys()) {
      filesToCheck.add(f);
    }

    const ordered = [...filesToCheck].sort((a, b) => {
      if (a === 'types') return -1;
      if (b === 'types') return 1;
      return a.localeCompare(b);
    });

    const results: RemoteSyncResult[] = [];
    for (const file of ordered) {
      const remoteSha = remoteShaByFile.get(file);
      const localSync = db.getSyncFile(file);

      // SHA 未变化且本地不脏：跳过 GET 与合并；若此前处于失败态则顺带清除失败记录
      if (remoteSha && !localSync.dirty && localSync.remoteSha === remoteSha) {
        if (localSync.failSince || localSync.lastError) {
          db.markFileSyncOk(file, remoteSha, this.nowFn().toISOString());
        }
        results.push({
          file,
          ok: true,
          skipped: true,
          pushed: false,
          repoRecreated,
          changedTypeKeys: [],
          changedTagNames: [],
          changedItemIds: [],
        });
        continue;
      }

      // 空分片且远端也不存在：不建文件
      const shard = parseShardFileName(file);
      if (shard !== null && !remoteSha && db.exportShardItems(shard).length === 0) {
        if (localSync.failSince || localSync.lastError) {
          db.markFileSyncOk(file, '', this.nowFn().toISOString());
        }
        results.push({
          file,
          ok: true,
          skipped: true,
          pushed: false,
          repoRecreated,
          changedTypeKeys: [],
          changedTagNames: [],
          changedItemIds: [],
        });
        continue;
      }

      const res = await this.syncFile(db, key, login, file, {
        preparedFullName: fullName,
        repoRecreated,
      });
      results.push(res);
    }

    return results;
  }

  /** 按 file 串行同步单个远端文件（'types' 或 'items-NN'） */
  syncFile(
    db: VaultDb,
    key: Buffer,
    login: string,
    file: string,
    opts?: { preparedFullName?: string; repoRecreated?: boolean },
  ): Promise<RemoteSyncResult> {
    const prev = this.fileChains.get(file) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.syncFileInner(db, key, login, file, opts));
    this.fileChains.set(file, next);
    return next;
  }

  private async syncFileInner(
    db: VaultDb,
    key: Buffer,
    login: string,
    file: string,
    opts?: { preparedFullName?: string; repoRecreated?: boolean },
  ): Promise<RemoteSyncResult> {
    const filePath = `${file}.json`;
    const isTypes = file === 'types';
    const shard = isTypes ? null : parseShardFileName(file);
    if (!isTypes && shard === null) {
      return {
        file,
        ok: false,
        changedTypeKeys: [],
        changedTagNames: [],
        changedItemIds: [],
        error: `未知的远端文件名：${file}`,
      };
    }

    let repoRecreated = opts?.repoRecreated ?? false;

    try {
      let fullName = opts?.preparedFullName;
      if (!fullName) {
        const ensured = await this.ensurePrivateRepo(login);
        fullName = ensured.fullName;
        repoRecreated = ensured.created;
        if (repoRecreated) {
          db.markAllFilesDirty();
        }
        if (this.supportFilesCheckedForRepo !== fullName) {
          await this.ensureSupportFiles(fullName);
        }
        const manifest = await this.ensureManifest(fullName, db.getShards());
        if (manifest.shards !== db.getShards()) {
          db.setShards(manifest.shards);
        }
      }

      for (let attempt = 0; attempt <= VAULT_MAX_SHA_RETRIES; attempt++) {
        const remoteFile = await this.gh.getContents(fullName, filePath);
        let forceOverwrite = false;

        if (isTypes) {
          let remoteTypes: VaultWireType[] = [];
          let remoteTags: VaultWireTag[] = [];
          if (remoteFile) {
            try {
              const plain = decryptRemoteEnvelope(key, file, remoteFile.content) as VaultTypesPlaintext;
              remoteTypes = plain.types;
              remoteTags = plain.tags;
            } catch (e) {
              if (e instanceof VaultKidMismatchError) {
                db.markFileSyncError(file, e.message, this.nowFn().toISOString());
                return {
                  file,
                  ok: false,
                  changedTypeKeys: [],
                  changedTagNames: [],
                  changedItemIds: [],
                  error: e.message,
                };
              }
              if (e instanceof VaultCorruptError) {
                forceOverwrite = true;
                this.opts.onCorruptRemote?.(file, e.message);
              } else {
                throw e;
              }
            }
          }

          const { mergedTypes, mergedTags, changedTypeKeys, changedTagNames } = db.applyRemoteTypesAndTags(
            remoteTypes,
            remoteTags,
          );
          const needPush =
            !remoteFile ||
            forceOverwrite ||
            !typesPayloadEqual({ types: mergedTypes, tags: mergedTags }, { types: remoteTypes, tags: remoteTags });

          if (!needPush) {
            db.markFileSyncOk(file, remoteFile.sha, this.nowFn().toISOString());
            if (changedTypeKeys.length > 0) this.opts.onRemoteChange?.('type', changedTypeKeys);
            if (changedTagNames.length > 0) this.opts.onRemoteChange?.('tag', changedTagNames);
            return {
              file,
              ok: true,
              pushed: false,
              repoRecreated,
              changedTypeKeys,
              changedTagNames,
              changedItemIds: [],
            };
          }

          const env = encryptRemoteEnvelope(key, file, { schema: 2, types: mergedTypes, tags: mergedTags });
          const payloadBuf = Buffer.from(JSON.stringify(env) + '\n', 'utf8');
          if (payloadBuf.byteLength > VAULT_MAX_FILE_BYTES) {
            const msg = `加密文件 ${filePath} 超过 900 KB 限制（当前 ${Math.ceil(payloadBuf.byteLength / 1024)} KB），已拒绝写入`;
            db.markFileSyncError(file, msg, this.nowFn().toISOString());
            return {
              file,
              ok: false,
              changedTypeKeys: [],
              changedTagNames: [],
              changedItemIds: [],
              error: msg,
            };
          }

          try {
            const putRes = await this.gh.putContents(
              fullName,
              filePath,
              payloadBuf,
              `sync ${file}`,
              remoteFile?.sha,
            );
            db.markFileSyncOk(file, putRes.sha, this.nowFn().toISOString());
            if (changedTypeKeys.length > 0) this.opts.onRemoteChange?.('type', changedTypeKeys);
            if (changedTagNames.length > 0) this.opts.onRemoteChange?.('tag', changedTagNames);
            return {
              file,
              ok: true,
              pushed: true,
              corruptedOverwritten: forceOverwrite,
              repoRecreated,
              changedTypeKeys,
              changedTagNames,
              changedItemIds: [],
            };
          } catch (e) {
            if (e instanceof ShaConflictError && attempt < VAULT_MAX_SHA_RETRIES) continue;
            throw e;
          }
        } else {
          let remoteItems: VaultWireItem[] = [];
          if (remoteFile) {
            try {
              const plain = decryptRemoteEnvelope(key, file, remoteFile.content) as VaultItemsPlaintext;
              remoteItems = plain.items;
            } catch (e) {
              if (e instanceof VaultKidMismatchError) {
                db.markFileSyncError(file, e.message, this.nowFn().toISOString());
                return {
                  file,
                  ok: false,
                  changedTypeKeys: [],
                  changedTagNames: [],
                  changedItemIds: [],
                  error: e.message,
                };
              }
              if (e instanceof VaultCorruptError) {
                forceOverwrite = true;
                this.opts.onCorruptRemote?.(file, e.message);
              } else {
                throw e;
              }
            }
          }

          const { changedIds } = db.applyRemoteItems(remoteItems, { markDirtyIfLocalDiffers: false });
          const shardItems = db.exportShardItems(shard!);

          // 空分片且远端没有文件：不建远端文件
          if (!remoteFile && shardItems.length === 0) {
            return {
              file,
              ok: true,
              pushed: false,
              repoRecreated,
              changedTypeKeys: [],
              changedTagNames: [],
              changedItemIds: changedIds,
            };
          }

          const needPush = !remoteFile || forceOverwrite || !itemsListEqual(shardItems, remoteItems);
          if (!needPush) {
            db.markFileSyncOk(file, remoteFile.sha, this.nowFn().toISOString());
            if (changedIds.length > 0) this.opts.onRemoteChange?.('item', changedIds);
            return {
              file,
              ok: true,
              pushed: false,
              repoRecreated,
              changedTypeKeys: [],
              changedTagNames: [],
              changedItemIds: changedIds,
            };
          }

          const env = encryptRemoteEnvelope(key, file, { schema: 2, items: shardItems });
          const payloadBuf = Buffer.from(JSON.stringify(env) + '\n', 'utf8');
          if (payloadBuf.byteLength > VAULT_MAX_FILE_BYTES) {
            const msg = `加密文件 ${filePath} 超过 900 KB 限制（当前 ${Math.ceil(payloadBuf.byteLength / 1024)} KB），已拒绝写入`;
            db.markFileSyncError(file, msg, this.nowFn().toISOString());
            return {
              file,
              ok: false,
              changedTypeKeys: [],
              changedTagNames: [],
              changedItemIds: [],
              error: msg,
            };
          }

          try {
            const putRes = await this.gh.putContents(
              fullName,
              filePath,
              payloadBuf,
              `sync ${file}`,
              remoteFile?.sha,
            );
            db.markFileSyncOk(file, putRes.sha, this.nowFn().toISOString());
            if (changedIds.length > 0) this.opts.onRemoteChange?.('item', changedIds);
            return {
              file,
              ok: true,
              pushed: true,
              corruptedOverwritten: forceOverwrite,
              repoRecreated,
              changedTypeKeys: [],
              changedTagNames: [],
              changedItemIds: changedIds,
            };
          } catch (e) {
            if (e instanceof ShaConflictError && attempt < VAULT_MAX_SHA_RETRIES) continue;
            throw e;
          }
        }
      }

      throw new ShaConflictError('远端文件持续发生并发冲突，重试已达上限');
    } catch (e) {
      const msg = sanitizeGitHubError(e);
      db.markFileSyncError(file, msg, this.nowFn().toISOString());
      return {
        file,
        ok: false,
        changedTypeKeys: [],
        changedTagNames: [],
        changedItemIds: [],
        error: msg,
      };
    }
  }
}
