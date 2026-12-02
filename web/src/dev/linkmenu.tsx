// 外链右键菜单调试页：http://127.0.0.1:5173/?dev=linkmenu
// 正文里的链接走真实 Markdown 渲染；右下角固定一个链接，用来看菜单贴边翻转。
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/layout/AppShell.css';
import '../ui/flow/flow.css';
import { ExternalLink } from '../ui/browser/LinkMenu';
import { Markdown } from '../ui/flow/Markdown';

const TEXT = `文档在 [Vite 配置参考](https://vite.dev/config/server-options.html) 里，issue 见 https://github.com/vitejs/vite/issues/12345 。

行内代码链接：\`https://registry.npmjs.org/react\`，邮件 [联系我们](mailto:hi@example.com)。`;

export default function LinkMenuDev() {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)', padding: 32, boxSizing: 'border-box' }}>
      <div style={{ maxWidth: 640 }} id="md">
        <Markdown text={TEXT} />
      </div>
      <div className="cz-term__line" style={{ fontFamily: 'var(--font-mono)', fontSize: 13, marginTop: 16, color: 'var(--text-2)' }}>
        $ npm run dev → Local:{' '}
        <ExternalLink className="cz-term__link" href="http://127.0.0.1:5173/">http://127.0.0.1:5173/</ExternalLink>
      </div>
      <div id="corner" style={{ position: 'fixed', right: 16, bottom: 12, fontSize: 13 }}>
        <ExternalLink href="https://www.example-really-long-subdomain.example.com/path/to/page">右下角链接</ExternalLink>
      </div>
    </div>
  );
}
