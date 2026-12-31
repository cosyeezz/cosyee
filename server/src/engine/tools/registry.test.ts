import { describe, expect, it } from 'vitest';
import { COSYEE_DEFS } from '../../context.js';
import {
  agentTools,
  ORGANIZE_DECISION_TOOL_NAME,
  RECORD_DECISION_TOOL_NAME,
  REQUEST_COMPACTION_TOOL_NAME,
} from '../../delegate/mcp.js';
import { OWN_TOOL_NAMES } from '../../evolve/targets.js';
import { mainPromptPreview } from '../../systemPrompt/preview.js';
import type { RunnerInit } from '../../claude/runnerTypes.js';
import type { ResourceRequest } from '../contract.js';
import { definitions } from '../host/appResources.js';
import { buildToolCatalog, eagerBridgeTool, engineToolLoad, hostBridgeTools } from '../kit/catalog.js';
import { hostedName, hostedPermission } from './hosted.js';
import {
  AGENT_HOST_TOOL_NAMES,
  DELEGATE_HOST_TOOL_CANONICAL_NAMES,
  DELEGATE_HOST_TOOL_NAMES,
  HOST_DEFINITION_TOOL_NAMES,
  HOST_TOOLS,
  HOSTED_KIT_TOOL_NAMES,
  OVERRIDABLE_HOST_TOOL_NAMES,
  PREVIEW_MAIN_HOST_TOOLS,
  SUBAGENT_GUARDED_MAIN_TOOLS,
  selectByRegistry,
} from './registry.js';
import { testResourceRequest } from '../testing/specFixture.js';

describe('宿主工具唯一登记表（registry.ts）与派生一致性', () => {
  it('hostBridgeTools 顺序、成员与说明逐字节锁定（进提示缓存）', () => {
    const expectedAll = [
      'Skill',
      'AskUserQuestion',
      ...AGENT_HOST_TOOL_NAMES.map(name => 'mcp__cosyee__' + name),
      'mcp__cosyee__request_compaction',
      'mcp__cosyee__record_decision',
      'mcp__cosyee__tool_result_search',
      'mcp__cosyee__vault_save',
      'mcp__cosyee__vault_search',
      'mcp__cosyee__vault_get',
      'mcp__cosyee__vault_request_secret',
      'mcp__cosyee__organize_decision',
    ];
    expect(hostBridgeTools('codex')).toEqual(expectedAll);
    expect(hostBridgeTools('agy')).toEqual(expectedAll.filter((n) => n !== 'AskUserQuestion'));
    expect(hostBridgeTools('pi', { vaultEnabled: false, sessionSendEnabled: false })).toEqual(
      expectedAll.filter((n) => !n.includes('vault_')),
    );

    const expectedDescriptions: Record<string, string> = {
      mcp__cosyee__CapabilitySearch: '按需发现可用的工具和技能',
      Skill: '加载并调用已启用的技能（Skill）指令',
      AskUserQuestion: '向用户展示结构化问答卡片并等待回复',
      mcp__cosyee__AgentList: '查询可用的代理角色与执行资源',
      mcp__cosyee__AgentStart: '启动独立的代理任务',
      mcp__cosyee__AgentAppend: '向获授权的任务或会话追加消息',
      mcp__cosyee__AgentCancel: '取消代理任务',
      mcp__cosyee__AgentResult: '查询代理任务的状态与结果',
      mcp__cosyee__request_compaction: '向宿主申请在安全边界压缩当前会话上下文',
      mcp__cosyee__organize_decision: '读取并整理当前会话纪要',
      mcp__cosyee__record_decision: '记录关键设计决策与里程碑到会话纪要',
      mcp__cosyee__tool_result_search: '在被截短的工具结果里查找',
      mcp__cosyee__vault_save: '将敏感凭据或私密信息加密存入隐私库',
      mcp__cosyee__vault_search: '按关键词检索隐私库中的条目摘要',
      mcp__cosyee__vault_get: '读取隐私库条目的非敏感元数据详情',
      mcp__cosyee__vault_request_secret: '经用户授权后提取隐私库中的敏感密钥值',
    };

    const catalog = buildToolCatalog({ engine: 'codex', tools: Object.keys(expectedDescriptions) });
    for (const [name, desc] of Object.entries(expectedDescriptions)) {
      expect(catalog[name]?.description, name).toBe(desc);
    }
  });

  it('Pi 开启 tool_search 时仅追加常驻，整理经搜索加载', () => {
    const names = [RECORD_DECISION_TOOL_NAME, ORGANIZE_DECISION_TOOL_NAME];
    const active = ['tool_search', RECORD_DECISION_TOOL_NAME];
    expect(engineToolLoad('pi', names, { active })).toEqual({
      [RECORD_DECISION_TOOL_NAME]: { load: 'resident' },
      [ORGANIZE_DECISION_TOOL_NAME]: { load: 'deferred' },
    });
    expect(engineToolLoad('pi', names, { active: [...active, ORGANIZE_DECISION_TOOL_NAME] })[ORGANIZE_DECISION_TOOL_NAME])
      .toEqual({ load: 'deferred', loaded: true });
  });

  it('hosted.ts 权限与名称映射从登记表派生且与原规则一致', () => {
    // Skill 不在 hostedPermission / hostedName 表内（走独立文档路径）
    expect(hostedPermission('Skill')).toBeUndefined();
    expect(hostedName('Skill')).toBeUndefined();

    for (const entry of HOST_TOOLS) {
      if (entry.permission) {
        expect(hostedPermission(entry.name)).toBe(entry.permission);
        expect(hostedName(entry.canonicalName)).toBe(entry.name);
      }
      expect(eagerBridgeTool(entry.canonicalName)).toBe(entry.eager);
    }
  });

  it('delegate/mcp.ts 名单与 appTools 主会话拦截集合从登记表派生', () => {
    expect(DELEGATE_HOST_TOOL_CANONICAL_NAMES).toEqual(AGENT_HOST_TOOL_NAMES.map(name => 'mcp__cosyee__' + name));
    expect(REQUEST_COMPACTION_TOOL_NAME).toBe('mcp__cosyee__request_compaction');
    expect(ORGANIZE_DECISION_TOOL_NAME).toBe('mcp__cosyee__organize_decision');
    expect(eagerBridgeTool(ORGANIZE_DECISION_TOOL_NAME)).toBe(false);
    expect(eagerBridgeTool(RECORD_DECISION_TOOL_NAME)).toBe(true);
    expect(RECORD_DECISION_TOOL_NAME).toBe('mcp__cosyee__record_decision');
    expect([...SUBAGENT_GUARDED_MAIN_TOOLS].sort()).toEqual([
      ...[...AGENT_HOST_TOOL_NAMES].sort(),
      'organize_decision',
      'record_decision',
      'request_compaction',
    ]);
  });

  it('可覆盖工具白名单（OWN_TOOL_NAMES）与预览 target 保持一致，不可改工具不显示 target', () => {
    expect(OWN_TOOL_NAMES).toEqual(OVERRIDABLE_HOST_TOOL_NAMES);
    expect(OWN_TOOL_NAMES).toEqual(['request_compaction']);

    const preview = mainPromptPreview(
      {
        appPromptParts: () => [],
        toolOverrides: () => ({
          request_compaction: { description: 'Overridden description' },
          // 不可覆盖工具即使出现在 overrides 里也不应生效
          confirm_intent: { description: 'Should not apply' },
          record_decision: { description: 'Should not apply' },
          AgentAppend: { description: 'Should not apply' },
        }),
      },
      null,
    );

    expect(preview.tools.map((t) => t.name)).toEqual(PREVIEW_MAIN_HOST_TOOLS.map((t) => t.name));
    expect(preview.tools.map((t) => t.name)).toEqual([
      ...AGENT_HOST_TOOL_NAMES,
      'request_compaction',
      'record_decision',
    ]);

    for (const tool of preview.tools) {
      const entry = HOST_TOOLS.find((e) => e.name === tool.name)!;
      expect(tool.target).toBe(entry.overridable ? `tool:${tool.name}` : undefined);
    }

    expect(preview.tools.find((t) => t.name === 'request_compaction')?.description).toBe('Overridden description');
    expect(preview.tools.some(t => t.name === 'confirm_intent')).toBe(false);
    expect(preview.tools.find((t) => t.name === 'record_decision')?.description).not.toBe('Should not apply');
    expect(preview.tools.find((t) => t.name === 'AgentAppend')?.description).not.toBe('Should not apply');
  });

  it('agentTools、context.COSYEE_DEFS 与 appResources.definitions 均由登记表派生，对不上时报错', () => {
    expect(agentTools([]).map((t) => t.name)).toEqual(DELEGATE_HOST_TOOL_NAMES);
    expect(DELEGATE_HOST_TOOL_NAMES).toEqual(AGENT_HOST_TOOL_NAMES);

    // 3. context.ts COSYEE_DEFS 说明清单由登记表派生
    expect([...COSYEE_DEFS.keys()]).toEqual(PREVIEW_MAIN_HOST_TOOLS.map((t) => t.name));

    // 4. appResources.ts definitions() 全开关启用时的工具名单与顺序由登记表决定
    const req: ResourceRequest = testResourceRequest({
      type: 'codex',
      accountId: 'acc-1',
      sessionId: 'sess-1',
      cwd: process.cwd(),
      kind: 'chat',
      ephemeral: false,
      unattended: false,
    });
    const allDefs = definitions(
      {
        engine: 'codex',
        accountId: 'acc-1',
        onNativeId() {},
        requestCompaction: () => undefined,
        init: {
          sessionId: 'sess-1',
          cwd: process.cwd(),
          isNew: true,
          config: { model: 'gpt-5', effort: 'medium' },
          hooks: {},
          capabilities: {} as never,
          delegateJobs: {} as never,
          sessionSend: async () => ({ ok: true } as never),
          decisions: {} as never,
          vaultDeps: { vault: {} as never, cards: {} as never },
        } as unknown as RunnerInit,
      },
      req,
      true,
    );
    expect(allDefs.map((d) => d.name)).toEqual([...HOSTED_KIT_TOOL_NAMES, ...HOST_DEFINITION_TOOL_NAMES]);
    // 独立硬编码期望顺序（不从登记表派生），任意交换两项工具顺序必红
    expect(allDefs.map((d) => d.name)).toEqual([
      'Skill',
      'AskUserQuestion',
      'CapabilitySearch',
      'AgentList',
      'AgentStart',
      'AgentAppend',
      'AgentCancel',
      'AgentResult',
      'record_decision',
      'request_compaction',
      'tool_result_search',
      'vault_save',
      'vault_search',
      'vault_get',
      'vault_request_secret',
      'organize_decision',
    ]);

    expect(AGENT_HOST_TOOL_NAMES).toEqual(['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult']);

    // 5. 登记表与定义表对不上（缺少定义或存在未登记的孤立定义）时必须抛出异常
    const defsMap = new Map([
      ['a', { name: 'a' }],
      ['b', { name: 'b' }],
    ]);
    expect(selectByRegistry(['b', 'a'], defsMap, 'test').map((d) => d.name)).toEqual(['b', 'a']);
    expect(() => selectByRegistry(['a', 'b', 'missing'], defsMap, 'test')).toThrow(/missing/);
    expect(() => selectByRegistry(['a'], defsMap, 'test')).toThrow(/b/);
  });
});
