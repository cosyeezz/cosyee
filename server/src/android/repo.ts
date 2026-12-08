// 腾讯镜像的 SDK 清单（repository2-3.xml / sys-img2-3.xml）解析与选包，以及安装后要补的 package.xml。
// 清单结构固定、只读几个字段，不引第三方 XML 解析器。

import { compareVersions } from './sdk.js';

export const MIRROR_BASE = 'https://mirrors.cloud.tencent.com/AndroidSDK/';
export const REPO_URL = `${MIRROR_BASE}repository2-3.xml`;
export const SYSIMG_SUBDIR = 'sys-img/google_apis_playstore/';
export const SYSIMG_URL = `${MIRROR_BASE}${SYSIMG_SUBDIR}sys-img2-3.xml`;
export const PLAYSTORE_TAG = 'google_apis_playstore';
const STABLE_CHANNEL = 'channel-0';

export interface RemoteArchive {
  url: string;
  size: number;
  sha1: string;
  hostOs: string | null;
  hostArch: string | null;
}

export interface RemotePackage {
  path: string;
  revision: string;
  channel: string;
  displayName: string;
  /** <type-details …>…</type-details> 原文，生成 package.xml 时原样带上 */
  typeDetails: string;
  apiLevel: string | null;
  codename: string | null;
  tag: string | null;
  abi: string | null;
  archives: RemoteArchive[];
  dependencies: { path: string; min: string | null }[];
}

export interface Manifest {
  /** 根元素上的 xmlns 声明（name → uri），type-details 里的 xsi:type 前缀靠它解析 */
  namespaces: Record<string, string>;
  packages: RemotePackage[];
}

const decode = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function tagText(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? decode(m[1]!.trim()) : null;
}

function revisionOf(xml: string): string {
  const part = (t: string) => new RegExp(`<${t}>\\s*(\\d+)\\s*</${t}>`).exec(xml)?.[1];
  return [part('major') ?? '0', part('minor'), part('micro')].filter((x) => x !== undefined).join('.');
}

export function parseManifest(xml: string): Manifest {
  const namespaces: Record<string, string> = {};
  // 根元素：跳过 <?xml?> 和注释后的第一个元素
  const body = xml.replace(/<\?xml[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const root = /<[A-Za-z][^>]*>/.exec(body)?.[0] ?? '';
  for (const m of root.matchAll(/xmlns:([\w.-]+)="([^"]*)"/g)) namespaces[m[1]!] = m[2]!;

  const packages: RemotePackage[] = [];
  for (const m of body.matchAll(/<remotePackage\s+path="([^"]+)"[^>]*>([\s\S]*?)<\/remotePackage>/g)) {
    const pkgPath = decode(m[1]!);
    const inner = m[2]!;
    const typeDetails = /<type-details\b[^>]*\/>|<type-details\b[^>]*>[\s\S]*?<\/type-details>/.exec(inner)?.[0] ?? '';
    // 依赖里的 <min-revision> 和包自己的 <revision> 标签名不同，正则不会混
    const rev = /<revision>([\s\S]*?)<\/revision>/.exec(inner)?.[1] ?? '';
    const archives: RemoteArchive[] = [];
    for (const a of inner.matchAll(/<archive>([\s\S]*?)<\/archive>/g)) {
      const complete = /<complete>([\s\S]*?)<\/complete>/.exec(a[1]!)?.[1];
      if (!complete) continue;
      const url = tagText(complete, 'url');
      const sha1 = /<checksum[^>]*type="sha1"[^>]*>\s*([0-9a-fA-F]{40})\s*<\/checksum>/.exec(complete)?.[1]
        ?? /<checksum>\s*([0-9a-fA-F]{40})\s*<\/checksum>/.exec(complete)?.[1];
      const size = Number(tagText(complete, 'size'));
      if (!url || !sha1 || !Number.isFinite(size)) continue;
      archives.push({ url, size, sha1: sha1.toLowerCase(), hostOs: tagText(a[1]!, 'host-os'), hostArch: tagText(a[1]!, 'host-arch') });
    }
    const dependencies: { path: string; min: string | null }[] = [];
    for (const d of inner.matchAll(/<dependency\s+path="([^"]+)"[^>]*?(?:\/>|>([\s\S]*?)<\/dependency>)/g)) {
      const min = d[2] ? /<min-revision>([\s\S]*?)<\/min-revision>/.exec(d[2])?.[1] : undefined;
      dependencies.push({ path: decode(d[1]!), min: min ? revisionOf(min) : null });
    }
    packages.push({
      path: pkgPath,
      revision: revisionOf(rev),
      channel: /<channelRef\s+ref="([^"]+)"/.exec(inner)?.[1] ?? STABLE_CHANNEL,
      displayName: tagText(inner, 'display-name') ?? pkgPath,
      typeDetails,
      apiLevel: tagText(typeDetails, 'api-level'),
      codename: tagText(typeDetails, 'codename'),
      tag: /<tag>[\s\S]*?<id>([^<]*)<\/id>/.exec(typeDetails)?.[1]?.trim() ?? null,
      abi: tagText(typeDetails, 'abi'),
      archives,
      dependencies,
    });
  }
  return { namespaces, packages };
}

export interface HostId {
  /** 清单里的 host-os：macosx / windows / linux */
  os: string;
  /** 清单里的 host-arch：aarch64 / x64 */
  arch: string;
}

export function hostId(platform: NodeJS.Platform, arch: string): HostId {
  return {
    os: platform === 'darwin' ? 'macosx' : platform === 'win32' ? 'windows' : 'linux',
    arch: arch === 'arm64' ? 'aarch64' : 'x64',
  };
}

/** 选本机能用的压缩包：host-os 必须匹配（或不限），host-arch 精确匹配优先，其次不限 */
export function pickArchive(pkg: RemotePackage, host: HostId): RemoteArchive | null {
  const osOk = pkg.archives.filter((a) => a.hostOs === null || a.hostOs === host.os);
  return osOk.find((a) => a.hostArch === host.arch) ?? osOk.find((a) => a.hostArch === null) ?? null;
}

export interface SuiteItem {
  /** 界面上的称呼 */
  label: string;
  pkg: RemotePackage;
  archive: RemoteArchive;
  /** 完整下载地址 */
  url: string;
  /** 生成 package.xml 用的命名空间 */
  namespaces: Record<string, string>;
}

export interface Suite {
  platformTools: SuiteItem;
  emulator: SuiteItem;
  platform: SuiteItem;
  sysImage: SuiteItem;
  /** 例如 android-37.0 */
  apiDir: string;
}

const stableLatest = (pkgs: RemotePackage[], host: HostId): RemotePackage | null => {
  let best: RemotePackage | null = null;
  for (const p of pkgs) {
    if (p.channel !== STABLE_CHANNEL || !pickArchive(p, host)) continue;
    if (!best || compareVersions(p.revision, best.revision) > 0) best = p;
  }
  return best;
};

/**
 * 选出模拟器套件：先按系统镜像定 API（google_apis_playstore、指定 ABI、稳定通道、正式版 API，排除 _ps16k / -ext / 预览代号），
 * 再取同 API 的 platform，以及稳定通道最新的 platform-tools 和 emulator。
 */
export function pickSuite(repoXml: string, sysImgXml: string, host: HostId, abi: string): Suite {
  const repo = parseManifest(repoXml);
  const sys = parseManifest(sysImgXml);

  const images = sys.packages.filter((p) => {
    const parts = p.path.split(';');
    return (
      parts.length === 4 &&
      parts[0] === 'system-images' &&
      /^android-\d+(?:\.\d+)?$/.test(parts[1]!) &&
      parts[2] === PLAYSTORE_TAG &&
      parts[3] === abi &&
      p.tag === PLAYSTORE_TAG &&
      p.channel === STABLE_CHANNEL &&
      !p.codename &&
      pickArchive(p, host) !== null
    );
  });
  if (images.length === 0) throw new Error(`镜像清单里没有 ${abi} 的 Google Play 系统镜像`);
  images.sort((a, b) => {
    const api = compareVersions(a.path.split(';')[1]!.slice(8), b.path.split(';')[1]!.slice(8));
    return api !== 0 ? api : compareVersions(a.revision, b.revision);
  });
  const image = images[images.length - 1]!;
  const apiDir = image.path.split(';')[1]!;

  const platformPkg = stableLatest(repo.packages.filter((p) => p.path === `platforms;${apiDir}`), host);
  if (!platformPkg) throw new Error(`镜像清单里没有与系统镜像对应的 platforms;${apiDir}`);
  const tools = stableLatest(repo.packages.filter((p) => p.path === 'platform-tools'), host);
  if (!tools) throw new Error('镜像清单里没有本机可用的 platform-tools');
  const emu = stableLatest(repo.packages.filter((p) => p.path === 'emulator'), host);
  if (!emu) throw new Error('镜像清单里没有本机可用的 emulator');

  const item = (label: string, pkg: RemotePackage, m: Manifest, base: string): SuiteItem => {
    const archive = pickArchive(pkg, host)!;
    return { label, pkg, archive, url: new URL(archive.url, base).toString(), namespaces: m.namespaces };
  };
  return {
    platformTools: item('platform-tools', tools, repo, MIRROR_BASE),
    emulator: item('模拟器', emu, repo, MIRROR_BASE),
    platform: item(`Android 平台 ${apiDir.slice(8)}`, platformPkg, repo, MIRROR_BASE),
    sysImage: item(`系统镜像 ${apiDir.slice(8)}（Google Play，${abi}）`, image, sys, `${MIRROR_BASE}${SYSIMG_SUBDIR}`),
    apiDir,
  };
}

/** 系统镜像要求的最低模拟器版本 */
export function minEmulatorFor(image: RemotePackage): string | null {
  return image.dependencies.find((d) => d.path === 'emulator')?.min ?? null;
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/**
 * 生成本地 package.xml。type-details 的 xsi:type 带 sdk: / sys-img: / generic: 前缀，
 * 这些前缀必须在根元素上声明，否则 avdmanager / Android Studio 报 corrupted package.xml。
 */
export function packageXml(pkg: RemotePackage, namespaces: Record<string, string>): string {
  const ns: Record<string, string> = {
    common: 'http://schemas.android.com/repository/android/common/02',
    generic: 'http://schemas.android.com/repository/android/generic/02',
    sdk: 'http://schemas.android.com/sdk/android/repo/repository2/03',
    'sys-img': 'http://schemas.android.com/sdk/android/repo/sys-img2/03',
    xsi: 'http://www.w3.org/2001/XMLSchema-instance',
    ...namespaces,
  };
  const decl = Object.entries(ns)
    .map(([k, v]) => `xmlns:${k}="${escapeAttr(v)}"`)
    .join(' ');
  const [major, minor, micro] = pkg.revision.split('.');
  const rev =
    `<major>${major ?? '0'}</major>` +
    (minor !== undefined ? `<minor>${minor}</minor>` : '') +
    (micro !== undefined ? `<micro>${micro}</micro>` : '');
  const details = pkg.typeDetails || '<type-details xsi:type="generic:genericDetailsType"/>';
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<common:repository ${decl}>` +
    '<license id="android-sdk-license" type="text"/>' +
    `<localPackage path="${escapeAttr(pkg.path)}" obsolete="false">` +
    details +
    `<revision>${rev}</revision>` +
    `<display-name>${escapeText(pkg.displayName)}</display-name>` +
    '<uses-license ref="android-sdk-license"/>' +
    '</localPackage></common:repository>\n'
  );
}
