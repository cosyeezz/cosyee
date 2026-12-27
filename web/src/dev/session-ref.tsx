// 会话 id 识别显示调试页：http://127.0.0.1:5273/?dev=session-ref
// 三块：侧栏会话行「⋯」菜单（复制标题 / 复制会话 ID）、会话流里的会话标识（用户消息 / 助手回复 / 会话间消息来源）、输入框会话芯片。
import { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@cosyee/shared';
import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { sessionRefText } from '../core/sessionRefs';
import { Composer } from '../ui/composer/Composer';
import { writeSessionDraft } from '../ui/composer/draft';
import { FlowMetaContext, defaultSkillLoader, type FlowMeta } from '../ui/flow/flowContext';
import { Markdown } from '../ui/flow/Markdown';
import { UserMessage } from '../ui/flow/UserMessage';
import { Icon } from '../ui/icons/Icon';
import { Menu } from '../ui/menus/Menu';
import { sessionRowMenu } from '../ui/sidebar/SessionRowMenu';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl } from '../mock/composer';

const A = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const B = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
const UNKNOWN = '00000000-1111-4222-8333-444444444444';
const SESSIONS: SessionSummary[] = [
  { phase: 'idle', id: A, cwd: 'F:/proj', title: '修复登录跳转', lastActiveAt: 0, pinned: null } as unknown as SessionSummary,
  { phase: 'idle', id: B, cwd: 'F:/proj', title: '整理本周的提交说明并写成周报', lastActiveAt: 0, pinned: null } as unknown as SessionSummary,
];
const META: FlowMeta = { mcpServers: [], loadSkill: defaultSkillLoader, findSession: (id) => SESSIONS.find((s) => s.id === id) };

const DRAFT_KEY = 'dev-session-ref';
writeSessionDraft(DRAFT_KEY, { text: `把结论发给 ${A}，顺便问问 ${B} 那边进度`, quotes: [] });

const ASSISTANT = [
  `已经把修复方案发给 ${A}，对方回复会出现在本会话。`,
  '',
  `- 周报会话：${B}`,
  `- 不认识的 id 原样显示：${UNKNOWN}`,
  `- 行内代码不转换：\`${A}\``,
].join('\n');

const USER = `请参考${sessionRefText('修复登录跳转', A)}里的结论再改一版`;
const PEER = `登录跳转修好了，麻烦帮忙回归一下\n\n⟦会话间消息｜来自会话「修复登录跳转」｜machine: win-a｜sessionId: ${A}⟧`;

export default function SessionRefDev() {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // 锚点挂上后再打开菜单（首帧 ref 还是空的）
  useEffect(() => setOpen(true), []);
  const s = SESSIONS[0]!;
  return (
    <FlowMetaContext.Provider value={META}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)', maxWidth: 760, margin: '0 auto', padding: 'var(--sp-4)' }}>
        <section id="sr-menu" style={{ display: 'flex', justifyContent: 'flex-end', minHeight: 230, padding: 'var(--sp-2)' }}>
          <button ref={moreRef} type="button" className="cz-sidebar__act is-on" aria-label="更多操作" onClick={() => setOpen((o) => !o)}>
            <Icon name="more" size={16} />
          </button>
          {open && (
            <Menu
              anchor={moreRef.current}
              placement="bottom"
              align="end"
              minWidth={196}
              onClose={() => setOpen(false)}
              items={sessionRowMenu({ s, running: false, armDelete: false, onArmDelete: () => {}, onTogglePin: () => {}, onDelete: () => {} })}
            />
          )}
        </section>
        <section id="sr-flow" className="cz-flow" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', padding: 'var(--sp-2)' }}>
          <UserMessage text={USER} attachments={[]} />
          <UserMessage text={PEER} attachments={[]} />
          <Markdown text={ASSISTANT} />
        </section>
        <section id="sr-composer" style={{ padding: 'var(--sp-2)' }}>
          <Composer
            sessionKey={DRAFT_KEY}
            onSend={() => {}}
            onInterrupt={() => {}}
            running={false}
            pick={mockPick}
            supportsMixed={false}
            previewInfo={mockPreviewInfo}
            previewRawUrl={mockPreviewRawUrl}
            slashCommands={MOCK_SLASH_COMMANDS}
            skills={MOCK_SKILLS}
            config={{ model: 'sonnet', effort: 'medium' }}
            onConfigChange={() => {}}
          />
        </section>
      </div>
    </FlowMetaContext.Provider>
  );
}
