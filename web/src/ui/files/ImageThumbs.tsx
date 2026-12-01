// 会话里的图片链接缩略图：段落 / 列表项提到本地图片时，在文字下方排一行缩略图，点击打开预览浮窗。
// 固定高度、宽度随图片比例；加载完淡入，读取失败（不存在 / 无权限 / 不是图片）整张隐藏，链接文字仍在。
import { useState } from 'react';
import { useFiles } from './FileContext';
import './files.css';

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;

/** 路径是否像图片（按扩展名；真正的类型由服务端按文件头判断） */
export const isImagePath = (path: string): boolean => IMAGE_EXT.test(path);

/**
 * 查看器里可切换的一组图：触发元素所在消息（.cz-flow__md，不在消息里时是这一行缩略图）里所有显示出来的缩略图，按出现顺序去重；
 * 读取失败已隐藏的不算。当前图不在其中（例如没有缩略图的链接）时只看这一张。
 */
export function imageGroup(el: HTMLElement, path: string): { paths: string[]; index: number } {
  const root = el.closest('.cz-flow__md') ?? el.closest('.cz-thumbs');
  const paths: string[] = [];
  root?.querySelectorAll<HTMLElement>('.cz-thumb[data-file-path]').forEach((t) => {
    const p = t.dataset.filePath!;
    if (!paths.includes(p)) paths.push(p);
  });
  const index = paths.indexOf(path);
  return index < 0 ? { paths: [path], index: 0 } : { paths, index };
}

function Thumb({ path, src, onOpen }: { path: string; src: string; onOpen: (el: HTMLElement) => void }) {
  const files = useFiles();
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  if (state === 'error' || !files) return null;
  const name = path.split(/[\\/]/).pop() || path;
  return (
    <button
      type="button"
      className={`cz-thumb${state === 'ok' ? ' is-loaded' : ''}`}
      title={path}
      aria-label={`预览图片 ${name}`}
      data-file-path={path}
      onClick={(e) => onOpen(e.currentTarget)}
    >
      <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onLoad={() => setState('ok')} onError={() => setState('error')} />
    </button>
  );
}

/** 一组缩略图；paths 已解析成完整路径并去重。上下文没有 rawUrl（调试页、单测）时不渲染 */
export function ImageThumbs({ paths }: { paths: string[] }) {
  const files = useFiles();
  if (!files?.rawUrl || !paths.length) return null;
  const openThumb = (path: string, el: HTMLElement) => {
    if (files.openImage) files.openImage(imageGroup(el, path), el);
    else files.open({ path }, el);
  };
  return (
    <span className="cz-thumbs">
      {paths.map((p) => <Thumb key={p} path={p} src={files.rawUrl!(p)} onOpen={(el) => openThumb(p, el)} />)}
    </span>
  );
}
