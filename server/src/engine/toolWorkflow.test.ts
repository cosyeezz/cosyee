import { expect, it } from 'vitest';
import { filterDisabledToolsForEngine, isToolApplicableToEngine } from '@cosyee/shared';
import { idleDeclarations, tool } from '../capabilities/catalog.js';
import { KeywordRoutes } from '../capabilities/generator.js';
import { fallbackKind } from '../translate/service.js';
import { buildToolCatalog, engineToolLoad, staticEngineTools } from './kit/catalog.js';

const matrix = [
  ['claude', 'sdk', true, ['AskUserQuestion','mcp__other__x','unknown'], [], 'subscription', true],
  ['agy', 'host', false, [], ['read_file','write_file','edit_file','run_command','manage_task','search_web','ask_question','update_steps','schedule','list_resources','read_resource'], 'subscription', false],
  ['codex', 'host', true, ['AskUserQuestion','mcp__other__x'], ['exec_command','write_stdin','web_search','view_image'], 'subscription', false],
  ['pi', 'native', true, ['AskUserQuestion','ls'], ['read','write','edit','bash','powershell','grep','find','ls'], 'api', true],
  ['codebuddy', 'host', true, ['AskUserQuestion'], [], 'subscription', false],
  ['dsh', 'host', true, ['AskUserQuestion'], [], 'api', false],
  ['kirocli', 'host', true, ['AskUserQuestion'], [], 'kiro', false],
] as const;

for (const [engine, route, panel, optional, native, billing, isolated] of matrix) {
  it(`${engine}：目录不授予权限，隔离路线独立于账号族`, () => {
    const scope = {engine, account:'a', environment:'local', project:'p', session:'s'};
    expect(idleDeclarations(scope,true).length > 0).toBe(panel);
    expect(tool(scope,{name:'confirm_intent',description:'确认',inputSchema:{}})?.route).toBe(route);
    expect(filterDisabledToolsForEngine(['Skill','ExitPlanMode','invoke_subagent','read_file','AskUserQuestion','ls','mcp__other__x','unknown'],engine)).toEqual(optional);
    expect(isToolApplicableToEngine('mcp__other__x',engine,new Set())).toBe(false);
    expect(isToolApplicableToEngine('Skill',engine,new Set(['Skill']))).toBe(false);
    expect(staticEngineTools(engine)).toEqual(native);
    expect(fallbackKind(engine)).toBe(billing);
    const routes = new KeywordRoutes({accounts:()=>[{backend:engine,group:engine,id:'a',label:'A'}],
      auxiliary:()=>({backend:engine,group:engine,model:'m'}),generation:()=>1,factory:()=>{throw Error('不能启动');}});
    expect(Boolean(routes.forScope(scope).auxiliary)).toBe(isolated);
  });
}

it('原生回执、封禁优先级和对外说明', () => {
  expect(buildToolCatalog({engine:'agy',tools:['invoke_subagent']}).invoke_subagent).toEqual({
    description:'CLI 原生子代理启动（由 Cosyee 委派接管，已封禁）',source:'native',lockedReason:'host_blocked',active:false});
  expect(isToolApplicableToEngine('invoke_subagent','agy',new Set(['invoke_subagent']))).toBe(false);
  expect(engineToolLoad('agy',['read_file']).read_file.load).toBe('resident');
  expect(engineToolLoad('pi',['read','ls'])).toEqual({read:{load:'resident'},ls:{load:'unknown'}});
  expect(engineToolLoad('pi',['read'],{active:[]}).read.load).toBe('unknown');
  expect(engineToolLoad('codex',['mcp__other__x'],{codexMcp:'deferred'})['mcp__other__x'].load).toBe('deferred');
  expect(staticEngineTools('codex','gpt-5.5')).toContain('apply_patch');
});
