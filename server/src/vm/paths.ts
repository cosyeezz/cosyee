import { win32 } from 'node:path';
import { fault, type PathMap } from '../engine/contract.ts';

function macAbsolute(path: string) {
  return typeof path === 'string' && path.startsWith('/') && !/[\\\x00-\x1f]/.test(path)
    && path.slice(1).split('/').every(part => part && part !== '.' && part !== '..');
}

/** Identity mapping is not a grant. Only explicitly planned roots are exported. */
export const macPaths: PathMap = {
  toGuest(path) {
    if (!macAbsolute(path)) throw fault('INVALID_ARGUMENT', '需要规范的 macOS 绝对路径');
    return path;
  },
  toHost(path) { return macAbsolute(path) ? path : null; },
};

/** Additional grants must not shadow the sandbox runtime, account homes or an entire drive namespace. */
export function validGuestDirectory(path: string) {
  return macAbsolute(path) && !/^\/(?:home|root|usr|bin|sbin|lib(?:64)?|etc|proc|dev|sys|engine|cli|ipc|start\.json|run|var|opt)(?:\/|$)/.test(path)
    && !/^\/(?:mnt(?:\/[a-z])?|tmp)$/i.test(path);
}

function valid(part: string) {
  return part && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part)
    && !/^(con|aux|prn|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(part);
}

export const drvfs: PathMap = {
  toGuest(path) {
    const match = /^([a-z]):[\\/](.+?)\/?$/i.exec(path.replaceAll('\\', '/'));
    if (!match || !match[2].split('/').every(valid)) throw fault('INVALID_ARGUMENT', '只支持本地盘上的绝对路径');
    return '/mnt/' + match[1].toLowerCase() + '/' + match[2];
  },
  toHost(path) {
    const match = /^\/mnt\/([a-z])\/(.+)$/.exec(path);
    if (!match || !match[2].split('/').every(valid)) return null;
    return win32.join(match[1].toUpperCase() + ':\\', match[2]);
  },
};
