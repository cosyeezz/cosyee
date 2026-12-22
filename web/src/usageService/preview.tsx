import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/tokens.css';
import '../ui/kit/kit.css';
import { Chip } from '../ui/kit/Chip';
import { UsageView } from './UsageView';
import { demoAccount, demoSession, synthetic, type Scene } from './synthetic';

const mount = document.getElementById('usage-root')!;
const small = mount.dataset.sample === 'static';
function Preview() {
  const [session, setSession] = useState(false);
  const [scene, setScene] = useState<Scene | 'sample'>('normal');
  const port = useMemo(() => scene === 'sample' ? synthetic('normal', undefined, undefined, 56)
    : synthetic(scene, undefined, undefined, small ? 112 : undefined), [scene]);
  return <main className="us-preview">
    <div className="us-actions us-choices"><b>本地合成数据</b>
      <Chip selected={!session} onClick={() => setSession(false)}>账号</Chip>
      <Chip selected={session} onClick={() => setSession(true)}>会话右栏</Chip>
      {([['normal', '常规'], ['delayed', '积压'], ['empty', '空'], small ? ['sample', '小样本'] as const : ['large', '十万笔'] as const, ['error', '错误'], ['denied', '拒绝']] as const)
        .map(([key, label]) => <Chip key={key} selected={scene === key} onClick={() => setScene(key)}>{label}</Chip>)}
    </div>
    {session ? <aside><UsageView compact port={port} entry={demoSession} /></aside> : <UsageView port={port} entry={demoAccount} />}
  </main>;
}
createRoot(mount).render(<Preview />);
