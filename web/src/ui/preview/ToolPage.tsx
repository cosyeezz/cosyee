// 工具专属只读预览页：页头分组与加载状态标签、开关工具条、概览卡、定义卡（描述 + SchemaTable / 委派辅助工具 / CLI 内置说明）、调用统计。
import { useEffect, useMemo, useState } from 'react';
import type { ContextMcpServer, ContextUsage, ToolLoadClass, ToolStats, Turn } from '@cosyee/shared';
import { Icon, type IconName } from '../icons/Icon';
import { Switch } from '../context/Switch';
import { formatTokens } from '../context/formatTokens';
import { toolInfo } from '../context/toolCatalog';
import { COSYEE_MCP_SERVER, delegateAuxItems } from '../context/tools';
import { CallsCard } from './CallsCard';
import { SchemaTable } from './SchemaTable';
import {
  COSYEE_TOOL_PREFIX,
  DELEGATE_TOOL,
  genericToolPurposeZh,
  isCosyeeTool,
  parseMcpToolName,
  splitToolDescription,
  toolGroupLabel,
  toolLabel,
} from './helpers';

const LOAD_LABEL: Record<ToolLoadClass, string> = {
  resident: '常驻',
  deferred: '懒加载',
  unknown: '未确定',
};

function sanitizeBrand(text: string): string {
  // 分组已由页头标签表明，去掉用途文案开头的「xx 自带：」前缀
  return text
    .replace(/^\s*(Cosyee|应用)\s*自带[：:]\s*/, '')
    .replace(/Cosyee\s*自带/g, '应用自带')
    .replace(/Cosyee/g, '当前应用');
}

function toolIconName(name: string): IconName {
  if (name === DELEGATE_TOOL || name === 'Agent' || name === 'Task') return 'tool-agent';
  if (name.startsWith('mcp__')) return 'tool-mcp';
  if (name === 'Bash' || name === 'PowerShell') return 'tool-bash';
  if (name === 'Read' || name === 'LS' || name === 'NotebookRead') return 'tool-read';
  if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') return 'tool-edit';
  if (name === 'Glob' || name === 'Grep' || name === 'ToolSearch' || name === 'LSP') return 'tool-search';
  if (name === 'WebFetch' || name === 'WebSearch') return 'tool-web';
  if (name === 'Skill') return 'tool-skill';
  if (name === 'TodoWrite' || name.startsWith('Task')) return 'tool-todo';
  return 'tool-generic';
}

export interface ToolPageProps {
  name: string;
  usage?: ContextUsage;
  tools?: string[];
  turns?: Turn[];
  toolStats?: ToolStats;
  maximized: boolean;
  onToggleMax: () => void;
  onRequestClose: () => void;
  onToolToggle?: (name: string, enabled: boolean) => void;
  sessionTitle?: (sessionId: string) => string | undefined;
  onJumpSession?: (sessionId: string) => void;
}

export function ToolPage({
  name,
  usage,
  tools,
  turns,
  toolStats,
  maximized,
  onToggleMax,
  onRequestClose,
  onToolToggle,
  sessionTitle,
  onJumpSession,
}: ToolPageProps) {
  const disabledFromUsage = useMemo(
    () => (usage?.disabledTools ?? []).includes(name),
    [usage, name],
  );
  const [localEnabled, setLocalEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    setLocalEnabled(null);
  }, [name, disabledFromUsage]);

  const enabled = localEnabled ?? !disabledFromUsage;
  const label = toolLabel(name);
  const own = isCosyeeTool(name);
  const mcpParsed = useMemo(() => parseMcpToolName(name), [name]);
  const isCliBuiltin = !own && !mcpParsed;

  const toolTokMap = useMemo(
    () => new Map((usage?.toolTokens ?? []).map((t) => [t.name, t])),
    [usage],
  );
  const tokEntry = toolTokMap.get(name);
  const loadEntry = usage?.toolLoad?.[name];

  const cosyeeDefs = useMemo(
    () =>
      new Map<string, ContextMcpServer['tools'][number]>(
        (usage?.mcpServers ?? [])
          .find((s) => s.name === COSYEE_MCP_SERVER)
          ?.tools.map((t) => [`${COSYEE_TOOL_PREFIX}${t.name}`, t]) ?? [],
      ),
    [usage],
  );

  const mcpDef = useMemo(() => {
    if (own) return cosyeeDefs.get(name) ?? null;
    if (!mcpParsed) return null;
    const server = (usage?.mcpServers ?? []).find((s) => s.name === mcpParsed.server);
    return server?.tools.find((t) => t.name === mcpParsed.tool) ?? null;
  }, [own, cosyeeDefs, name, mcpParsed, usage]);

  const activeInitTools = tools?.length ? tools : usage?.tools;
  const auxTools = useMemo(() => {
    if (name !== DELEGATE_TOOL) return [];
    return delegateAuxItems({
      initTools: activeInitTools,
      cosyeeTools: cosyeeDefs,
      mcpTools: usage?.mcpTools,
      toolTokens: toolTokMap,
      toolLoad: usage?.toolLoad,
      delegateEnabled: enabled,
    });
  }, [name, activeInitTools, cosyeeDefs, usage, toolTokMap, enabled]);

  const isInactive = tokEntry?.inactive === true;
  const loadClass: ToolLoadClass = loadEntry?.load ?? (tokEntry?.deferred ? 'deferred' : 'resident');
  const isDeferred = loadClass === 'deferred';
  const isLoaded = enabled && isDeferred && (loadEntry?.loaded === true || tokEntry?.loaded === true);
  const isEstimated = tokEntry?.estimated === true;
  const tok = enabled || isInactive ? (tokEntry?.tokens ?? mcpDef?.tokens ?? null) : null;

  const info = toolInfo(name);
  const purpose = sanitizeBrand(info?.purpose ?? genericToolPurposeZh(name));
  const note = info?.note ? sanitizeBrand(info.note) : null;

  const loadStateTag = !enabled
    ? '已停用'
    : isLoaded
      ? '已加载'
      : isDeferred
        ? '懒加载'
        : LOAD_LABEL[loadClass];

  const loadExplanation = isInactive
    ? '运行中已停用，调用会被拦截；定义仍在当前上下文中，压缩后重建进程才释放。'
    : !enabled
      ? '已停用，模型无法看到或调用此工具。'
      : isLoaded
        ? '懒加载工具，本会话已按需加载完整定义到上下文。'
        : isDeferred
          ? '懒加载：平时只占列表名称，模型需要时通过 ToolSearch 加载完整定义。'
          : loadClass === 'resident'
            ? '常驻工具：完整定义随每次请求发送给模型。'
            : '加载方式未确定。';

  const tokenText =
    tok === null
      ? !enabled
        ? '不占上下文'
        : '—'
      : `${isEstimated ? '~' : ''}${formatTokens(tok)} token`;

  const parsedDef = useMemo(() => splitToolDescription(mcpDef?.description), [mcpDef?.description]);

  const systemToolsCats = useMemo(() => {
    const cats = usage?.categories ?? [];
    const resident = cats.find((c) => /^system tools$/i.test(c.name.trim()))?.tokens ?? null;
    const deferred = cats.find((c) => /system tools.*deferred/i.test(c.name.trim()))?.tokens ?? null;
    return { resident, deferred };
  }, [usage]);

  const handleToggle = () => {
    if (!onToolToggle) return;
    const next = !enabled;
    setLocalEnabled(next);
    onToolToggle(name, next);
  };

  const groupLabel = toolGroupLabel(name);
  const footerParts = [
    name,
    groupLabel,
    tok !== null ? `${isEstimated ? '~' : ''}${tok.toLocaleString()} token` : !enabled ? '已停用' : null,
  ].filter(Boolean);

  return (
    <>
      <header className="cz-fp__head">
        <div className="cz-fp__title">
          <Icon name={toolIconName(name)} size={16} />
          <span className="cz-fp__name" title={name}>
            {label}
          </span>
          <span className="cz-ep__badge">{groupLabel}</span>
          <span
            className={`cz-ep__badge${!enabled ? ' is-off' : isLoaded ? ' is-accent' : isDeferred ? ' is-warn' : ''}`}
          >
            {loadStateTag}
          </span>
        </div>
        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label={maximized ? '还原' : '最大化'}
          title={maximized ? '还原' : '最大化'}
          onClick={onToggleMax}
        >
          <Icon name={maximized ? 'window-restore' : 'maximize'} size={16} />
        </button>
        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label="关闭"
          title="关闭 (Esc)"
          onClick={onRequestClose}
        >
          <Icon name="close" size={16} />
        </button>
      </header>

      <div className="cz-fp__bar cz-ep__bar">
        <div className="cz-ep__switch-row">
          <Switch
            on={enabled}
            label={`${enabled ? '停用' : '启用'}工具 ${label}`}
            disabled={!onToolToggle}
            onChange={handleToggle}
          />
          <span className={`cz-ep__switch-text${enabled ? '' : ' is-off'}`}>
            {isInactive ? '已停用（压缩后释放）' : enabled ? '已启用' : '已停用'}
          </span>
          {!onToolToggle && <span className="cz-ep__muted">（只读）</span>}
        </div>
        <span className="cz-fp__spacer" />
        <span className="cz-ep__bar-meta">{tokenText}</span>
      </div>

      <div className="cz-fp__body cz-ep__body">
        <div className="cz-ep__grid cz-ep__fade-in">
          <div className="cz-ep__main">
            <section className="cz-ep__card cz-ep__def-card" aria-label="工具定义">
              <div className="cz-ep__card-head">
                <h3 className="cz-ep__card-title">工具定义</h3>
                <span className="cz-ep__muted">{groupLabel}</span>
              </div>

              {isCliBuiltin ? (
                <div className="cz-ep__builtin-note">
                  <div className="cz-ep__info-icon">
                    <Icon name="info" size={18} />
                  </div>
                  <p className="cz-ep__builtin-text">CLI 不提供单个工具的定义原文，只给合计 token</p>
                  {(systemToolsCats.resident !== null || systemToolsCats.deferred !== null) && (
                    <div className="cz-ep__builtin-totals">
                      {systemToolsCats.resident !== null && (
                        <span>常驻内置工具合计：{formatTokens(systemToolsCats.resident)} token</span>
                      )}
                      {systemToolsCats.deferred !== null && (
                        <span>懒加载内置工具合计：{formatTokens(systemToolsCats.deferred)} token</span>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="cz-ep__def-body">
                  {parsedDef.desc ? (
                    <pre className="cz-ep__def-desc" tabIndex={0}>
                      {parsedDef.desc}
                    </pre>
                  ) : (
                    <div className="cz-ep__empty-inline">
                      {own ? '未获取到该应用自带工具的定义原文，刷新上下文后再试。' : '该 MCP 服务器未提供此工具的定义原文。'}
                    </div>
                  )}

                  {(parsedDef.schema || parsedDef.rawSchema) && (
                    <SchemaTable schema={parsedDef.schema} rawSchema={parsedDef.rawSchema} />
                  )}

                  {name === DELEGATE_TOOL && auxTools.length > 0 && (
                    <div className={`cz-ep__aux${enabled ? '' : ' is-off'}`}>
                      <div className="cz-ep__aux-head">
                        <span className="cz-ep__schema-title">配套辅助工具（{auxTools.length}）</span>
                        <span className="cz-ep__muted">
                          {enabled ? '随 delegate 一并启用' : '随 delegate 停用'}
                        </span>
                      </div>
                      <ul className="cz-ep__aux-list">
                        {auxTools.map((a) => {
                          const aLabel = toolLabel(a.name);
                          const aPurpose = sanitizeBrand(toolInfo(a.name)?.purpose ?? genericToolPurposeZh(a.name));
                          return (
                            <li key={a.name} className="cz-ep__aux-item">
                              <div className="cz-ep__aux-top">
                                <code className="cz-ep__aux-name">{aLabel}</code>
                                <span className="cz-ep__chip">{LOAD_LABEL[a.load]}</span>
                                {a.loaded && <span className="cz-ep__chip is-accent">已加载</span>}
                                <span className="cz-ep__aux-tok">
                                  {enabled && a.tokens !== null ? `${formatTokens(a.tokens)} token` : '—'}
                                </span>
                              </div>
                              <div className="cz-ep__aux-desc">{aPurpose}</div>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>

          <div className="cz-ep__side">
            <section className="cz-ep__card cz-ep__overview" aria-label="概览">
              <div className="cz-ep__card-head">
                <h3 className="cz-ep__card-title">概览</h3>
                <span
                  className={`cz-ep__tok-pill${tok === null ? ' is-muted' : ''}`}
                  title={isEstimated ? '按定义长度权重从合计中分摊估算' : undefined}
                >
                  {tokenText}
                  {isEstimated && tok !== null ? '（估算）' : ''}
                </span>
              </div>
              <p className="cz-ep__desc">{purpose}</p>
              <dl className="cz-ep__kv">
                <div className="cz-ep__kv-row">
                  <dt>加载方式</dt>
                  <dd>{loadExplanation}</dd>
                </div>
                {info?.core && (
                  <div className="cz-ep__kv-row">
                    <dt>重要性</dt>
                    <dd>核心工具，停用后多数基础任务无法完成，不建议停用。</dd>
                  </div>
                )}
                {note && (
                  <div className="cz-ep__kv-row">
                    <dt>说明</dt>
                    <dd>{note}</dd>
                  </div>
                )}
              </dl>
            </section>

            <div className="cz-ep__calls">
              <CallsCard
                kind="tool"
                name={name}
                turns={turns}
                toolStats={toolStats}
                sessionTitle={sessionTitle}
                onJumpSession={onJumpSession}
              />
            </div>
          </div>
        </div>
      </div>

      <footer className="cz-fp__foot">{footerParts.join(' · ')}</footer>
    </>
  );
}
