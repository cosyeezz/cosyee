// ```sketch 块的懒加载入口：引擎和 roughjs 只在会话里真出现草图时才加载。
import { Suspense } from 'react';
import { lazyRetry } from '../../core/lazyRetry';
import './sketch.css';

const SketchBlock = lazyRetry(() => import('./SketchBlock'), 'sketch-block');

export function SketchFence({ src }: { src: string }) {
  return (
    <Suspense fallback={<div className="cz-flow__code cz-sketch__loading" aria-busy="true" />}>
      <SketchBlock src={src} />
    </Suspense>
  );
}
