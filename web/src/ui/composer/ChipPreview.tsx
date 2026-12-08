// 标签预览浮窗：贴在标签上方（空间不够则下方），无遮罩，不抢焦点。
// 不含任何可聚焦元素；容器 mousedown 默认 preventDefault，使焦点留在编辑区（路径文字除外，允许选中复制）。
// 图片缩略图点击打开图片查看器（灯箱）并关掉浮窗；没有文件上下文（未选会话）时不可点击。
import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { parseElementRef, type ElementRef, type PreviewInfo } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { elementName } from '../../core/composer';
import { uploadExpired, uploadRef } from '../../core/uploads';
import { useFiles } from '../files/FileContext';
import { Icon } from '../icons/Icon';
import { readChip, type ChipData } from './editorDom';
import { CHIP_ICON } from './chipElement';
import './ChipPreview.css';

export interface ChipPreviewProps {
  /** 被点击的标签元素 */
  anchor: HTMLElement;
  /** 直接给出标签数据（会话流里的附件标签没有 data- 属性）；不给则从 anchor 的 dataset 读 */
  chip?: ChipData;
  onClose: () => void;
  /** 从编辑区移除该标签（编辑区里的标签才有） */
  onRemove?: () => void;
  previewInfo: (token: string) => Promise<PreviewInfo>;
  previewRawUrl: (token: string) => string;
  /** 从本设备上传的文件已被清理（按上传时间判断，或取信息返回 404） */
  onGone?: () => void;
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

interface Place { left: number; top?: number; bottom?: number; maxHeight: number }

function place(anchor: HTMLElement): Place {
  const r = anchor.getBoundingClientRect();
  const W = 320;
  const gap = 8;
  const spaceAbove = r.top - gap - 8;
  const spaceBelow = window.innerHeight - r.bottom - gap - 8;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - W - 8));
  if (spaceAbove >= 140 || spaceAbove >= spaceBelow) {
    return { left, bottom: window.innerHeight - r.top + gap, maxHeight: Math.max(spaceAbove, 80) };
  }
  return { left, top: r.bottom + gap, maxHeight: Math.max(spaceBelow, 80) };
}

export function ChipPreview({ anchor, chip: chipProp, onClose, onRemove, previewInfo, previewRawUrl, onGone }: ChipPreviewProps) {
  const chip = chipProp ?? readChip(anchor);
  // 从本设备上传的文件：过了保留期就直接当作已清理，不再请求
  const upload = uploadRef(chip.path);
  const [gone, setGone] = useState(() => !!upload && uploadExpired(upload));
  const token = gone ? undefined : chip.token;
  const isImage = chip.kind === 'img';
  const isVideo = chip.kind === 'video';
  // 抓取的元素：描述文件旁边有同名截图（iframe / shadow DOM 里的元素没有截图，加载失败就不显示）
  const element = chip.kind === 'el' ? elementName(chip.path) : null;
  // 新版抓取的元素：标签里就是定位文字，拆成字段显示
  const ref = chip.kind === 'el' ? parseElementRef(chip.path) : null;
  const [pos, setPos] = useState<Place>(() => place(anchor));
  const [info, setInfo] = useState<PreviewInfo | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const files = useFiles();

  // 取文件信息（大小 / 修改时间）
  useEffect(() => {
    if (!token || ref) return;
    let cancelled = false;
    previewInfo(token)
      .then((i) => { if (!cancelled) setInfo(i); })
      .catch((e: unknown) => {
        // 上传的文件 404 = 已被清理；其它情况信息拿不到就只显示路径
        if (!cancelled && upload && (e as { status?: number })?.status === 404) setGone(true);
      });
    return () => { cancelled = true; };
  }, [token, previewInfo]);
  useEffect(() => { if (gone) onGone?.(); }, [gone, onGone]);

  // 跟随标签位置（滚动 / 缩放 / 编辑区增高）
  useLayoutEffect(() => {
    const update = () => {
      if (!anchor.isConnected) { onClose(); return; }
      const n = place(anchor);
      // 位置没变就不触发重渲染
      setPos((p) => (p.left === n.left && p.top === n.top && p.bottom === n.bottom && p.maxHeight === n.maxHeight ? p : n));
    };
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    const stopPoll = startVisibleInterval(update, 300);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      stopPoll();
    };
  }, [anchor, onClose]);

  // 点外面 / Esc 关闭（点标签本身由 Composer 负责切换）
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchor.contains(t)) return;
      if ((t as Element).closest?.('.cz-preview')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
        e.preventDefault();
        onClose(); // 只关浮窗，不动输入内容与外层浮层
      }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, onClose]);

  const rawUrl = element ? api.elementRawUrl(`${element}.png`) : isImage && token ? previewRawUrl(token) : '';
  const videoUrl = isVideo && token ? previewRawUrl(token) : '';
  const path = info?.path ?? chip.path;
  const meta: string[] = [];
  if (info?.size != null && info.kind === 'file') meta.push(formatSize(info.size));
  if (info?.mtime != null) meta.push(new Date(info.mtime).toLocaleString());

  // 挂到 body：输入框可能嵌在自我优化面板里，面板的 backdrop-filter 会让 fixed 相对面板定位
  return createPortal(
    <div
      className="cz-preview"
      style={{ left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight }}
      onMouseDown={(e) => {
        // 视频控件需要正常的鼠标事件（拖动进度、音量）
        if (!(e.target as Element).closest('.cz-preview__path, video')) e.preventDefault();
      }}
    >
      {rawUrl && !imgFailed && (files?.openImage ? (
        <button
          type="button"
          tabIndex={-1}
          className="cz-preview__thumb is-zoomable"
          title="点击放大"
          aria-label={`放大查看 ${chip.label}`}
          onClick={() => {
            // 抓取元素的截图不是标签指向的文件，只按名字显示，不提供文件操作
            files.openImage!({ paths: [element ? chip.label : path], index: 0, srcs: [rawUrl], virtual: !!element }, anchor);
            onClose();
          }}
        >
          <img src={rawUrl} alt={chip.label} draggable={false} onError={() => setImgFailed(true)} />
        </button>
      ) : (
        <div className="cz-preview__thumb">
          <img src={rawUrl} alt={chip.label} onError={() => setImgFailed(true)} />
        </div>
      ))}
      {videoUrl && !videoFailed && (
        <div className="cz-preview__thumb cz-preview__thumb--video">
          <video src={videoUrl} preload="metadata" controls playsInline onError={() => setVideoFailed(true)} />
        </div>
      )}
      {ref ? (
        <ElementCard r={ref} />
      ) : (
        <div className="cz-preview__head">
          <Icon name={CHIP_ICON[chip.kind]} size={16} />
          <span className="cz-preview__path">{path}</span>
        </div>
      )}
      {gone && <div className="cz-preview__meta cz-preview__gone">文件已清理（上传超过 7 天）</div>}
      {!gone && meta.length > 0 && <div className="cz-preview__meta">{meta.join(' · ')}</div>}
      {onRemove && (
        <button type="button" className="cz-preview__remove" onClick={() => { onRemove(); onClose(); }}>
          <Icon name="trash" size={14} />
          <span>移除</span>
        </button>
      )}
    </div>,
    document.body,
  );
}

/** 抓取元素的预览：选择器可选中复制，其余字段按行列出 */
function ElementCard({ r }: { r: ElementRef }) {
  const rows: [string, string][] = [];
  if (r.text) rows.push(['文字', r.text]);
  if (r.where) rows.push(['位置', r.where === 'iframe' ? '在 iframe 里（选择器相对 iframe 的文档）' : '在 shadow DOM 里（选择器相对所在的 shadow root）']);
  if (r.url) rows.push(['页面', r.url]);
  rows.push(['身份', r.profile.name || r.profile.id]);
  return (
    <>
      <div className="cz-preview__head">
        <Icon name={CHIP_ICON.el} size={16} />
        <span className="cz-preview__title">内置浏览器元素 &lt;{r.tag}&gt;</span>
      </div>
      <div className="cz-preview__path cz-preview__sel">{r.selector}</div>
      <dl className="cz-preview__fields">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
