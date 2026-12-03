import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Render, type Config } from '@puckeditor/core';
import type { DesignBoardData, DesignData, DesignSpec } from '@cosyee/shared';
import type { ThemeMode } from '../tokens';
import { applyIframeDesign, attachIframeHeadSync, syncDocumentMarkers } from './iframeSync';

export interface ViewportFrameProps {
  width: number;
  config: Config;
  data: DesignBoardData;
  spec: DesignSpec;
  design: DesignData | null;
  mode: ThemeMode;
  selectedId: string | null;
  hoveredId: string | null;
  badIds: ReadonlySet<string>;
  interactive?: boolean;
  onDocReady?: (doc: Document | null) => void;
  onHeightChange?: (height: number) => void;
  onSelect?: (id: string | null) => void;
  onHover?: (id: string | null) => void;
}

const EMPTY_SRCDOC = '<!doctype html><html><head></head><body><div id="cz-board-mount"></div></body></html>';

export function ViewportFrame({
  width,
  config,
  data,
  spec,
  design,
  mode,
  selectedId,
  hoveredId,
  badIds,
  interactive = true,
  onDocReady,
  onHeightChange,
  onSelect,
  onHover,
}: ViewportFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [mountNode, setMountNode] = useState<HTMLElement | null>(null);
  const [iframeDoc, setIframeDoc] = useState<Document | null>(null);

  const onDocReadyRef = useRef(onDocReady);
  onDocReadyRef.current = onDocReady;
  const onHeightRef = useRef(onHeightChange);
  onHeightRef.current = onHeightChange;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onHoverRef = useRef(onHover);
  onHoverRef.current = onHover;

  const handleLoad = () => {
    const doc = iframeRef.current?.contentDocument ?? null;
    if (!doc) return;
    let mount = doc.getElementById('cz-board-mount');
    if (!mount) {
      mount = doc.createElement('div');
      mount.id = 'cz-board-mount';
      doc.body.appendChild(mount);
    }
    setIframeDoc(doc);
    setMountNode(mount);
    onDocReadyRef.current?.(doc);
  };

  useEffect(() => {
    return () => {
      onDocReadyRef.current?.(null);
    };
  }, []);

  // Sync host stylesheets + overlay css
  useEffect(() => {
    if (!iframeDoc) return;
    return attachIframeHeadSync(iframeDoc);
  }, [iframeDoc]);

  // Apply theme & active design vars
  useEffect(() => {
    if (!iframeDoc) return;
    applyIframeDesign(iframeDoc, spec, design, mode);
  }, [iframeDoc, spec, design, mode]);

  // Sync selection / hover / bad outlines
  useEffect(() => {
    if (!iframeDoc) return;
    syncDocumentMarkers(iframeDoc, selectedId, hoveredId, badIds);
  }, [iframeDoc, selectedId, hoveredId, badIds, data]);

  // Measure content height
  useEffect(() => {
    if (!iframeDoc || !mountNode) return;
    const report = () => {
      const h = Math.max(200, Math.ceil(mountNode.scrollHeight || iframeDoc.body.scrollHeight || 280));
      onHeightRef.current?.(h);
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(mountNode);
    return () => ro.disconnect();
  }, [iframeDoc, mountNode, data, width]);

  // Click / hover delegation inside read-only iframe
  useEffect(() => {
    if (!iframeDoc || !interactive) return;
    const closestNode = (target: EventTarget | null) =>
      (target as { closest?: (s: string) => HTMLElement | null } | null)?.closest?.(
        '[data-puck-id]',
      ) ?? null;
    const onClick = (e: MouseEvent) => {
      const el = closestNode(e.target);
      e.preventDefault();
      e.stopPropagation();
      onSelectRef.current?.(el?.dataset.puckId ?? null);
    };
    const onMove = (e: MouseEvent) => {
      const el = closestNode(e.target);
      onHoverRef.current?.(el?.dataset.puckId ?? null);
    };
    const onLeave = () => onHoverRef.current?.(null);

    iframeDoc.addEventListener('click', onClick, true);
    iframeDoc.addEventListener('mousemove', onMove);
    iframeDoc.addEventListener('mouseleave', onLeave);
    return () => {
      iframeDoc.removeEventListener('click', onClick, true);
      iframeDoc.removeEventListener('mousemove', onMove);
      iframeDoc.removeEventListener('mouseleave', onLeave);
    };
  }, [iframeDoc, interactive]);

  return (
    <iframe
      ref={iframeRef}
      title={`画板预览 ${width}px`}
      srcDoc={EMPTY_SRCDOC}
      onLoad={handleLoad}
      className="cz-board-iframe"
      sandbox="allow-same-origin allow-scripts"
    >
      {mountNode && createPortal(<Render config={config} data={data} />, mountNode)}
    </iframe>
  );
}
