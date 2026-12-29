import { defineHandler, PluginError, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { ProjectMcpService, type McpServerConfig } from '../../mcp/project-service.js';
import { effectiveInstructions, listInstructionFiles, listSkillSettings, readInstructionFile, setSkillEnabled, writeInstructionFile } from '../../workspace/project-settings.js';
import { assertHumanOperator, assertProjectPluginsWrite, assertSafeMcpTarget, isSecuredMode } from './operator-gate.js';

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) { throw new Error(`Provide ${label}.`); }
  return value;
}
function param(input: RestInput, key: string) {
  return stringValue((input.params as Record<string, unknown> | undefined)?.[key], key);
}
function body(input: RestInput): Record<string, unknown> {
  const value = input.body;
  if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Provide a request body.'); }
  return value as Record<string, unknown>;
}
export const skillsHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    assertProjectPluginsWrite(ctx);
    return { skills: listSkillSettings(ctx.cwd) };
  },
});
export const skillHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertProjectPluginsWrite(ctx);
    const name = param(input, 'name');
    const skill = listSkillSettings(ctx.cwd).find(item => item.name === name);
    if (!skill) { throw new Error('Skill not found.'); }
    const { readProjectSkill } = await import('../../core/prompt/project-instructions.js');
    return { skill: { ...skill, content: readProjectSkill(ctx.cwd, name, true)!.content } };
  },
});
export const setSkillHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    const name = param(input, 'name');
    const enabled = body(input).enabled;
    if (typeof enabled !== 'boolean') { throw new PluginError('Provide enabled.', 'KB_RUNTIME_INPUT_INVALID'); }
    setSkillEnabled(ctx.cwd, name, enabled);
    return { skill: listSkillSettings(ctx.cwd).find(item => item.name === name) };
  },
});
export const instructionsHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    assertProjectPluginsWrite(ctx);
    return { files: listInstructionFiles(ctx.cwd).map(({ path, exists, tokenEstimate }) => ({ path, exists, tokenEstimate })) };
  },
});
export const instructionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertProjectPluginsWrite(ctx);
    return readInstructionFile(ctx.cwd, stringValue((input.query as Record<string, unknown> | undefined)?.path, 'path'));
  },
});
export const saveInstructionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    const data = body(input);
    if (typeof data.content !== 'string') { throw new Error('Provide content.'); }
    return writeInstructionFile(ctx.cwd, stringValue(data.path, 'path'), data.content);
  },
});
export const effectiveInstructionHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertProjectPluginsWrite(ctx);
    const path = (input.query as Record<string, unknown> | undefined)?.path;
    if (path !== undefined && typeof path !== 'string') { throw new Error('Invalid path.'); }
    return effectiveInstructions(ctx.cwd, path);
  },
});
export const mcpServersHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    assertProjectPluginsWrite(ctx);
    const service = new ProjectMcpService(ctx.cwd);
    const servers = await service.list();
    const builtin = service.builtinEndpoint();
    const securedMode = isSecuredMode(ctx);
    const mcpAuthRequired = securedMode || process.env.KB_MCP_LOCAL_AUTH !== 'optional';
    const caller = ctx.caller;
    const canMintTokens =
      caller?.authenticated !== false && caller?.principalType !== 'pat';
    return {
      servers,
      ...(builtin ? { builtin } : {}),
      securedMode,
      mcpAuthRequired,
      canMintTokens,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
    };
  },
});
export const saveMcpServerHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    const config = body(input).config as McpServerConfig;
    if (!config || typeof config !== 'object') { throw new Error('Provide server configuration.'); }
    assertSafeMcpTarget(config, { securedMode: isSecuredMode(ctx) });
    return { server: await new ProjectMcpService(ctx.cwd).save(config) };
  },
});
export const removeMcpServerHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    await new ProjectMcpService(ctx.cwd).remove(param(input, 'id'));
    return { removed: true };
  },
});
export const testMcpServerHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    const securedMode = isSecuredMode(ctx);
    const data = body(input);
    const service = new ProjectMcpService(ctx.cwd);
    if (data.config) {
      const config = data.config as McpServerConfig;
      if (typeof config !== 'object') { throw new Error('Provide server configuration.'); }
      assertSafeMcpTarget(config, { securedMode });
      return { discovery: await service.testConfig(config, { securedMode }) };
    }
    const id = stringValue(data.id, 'id');
    const saved = (await service.list()).find(server => server.id === id);
    if (saved) {
      assertSafeMcpTarget(saved, { securedMode });
    }
    return { discovery: await service.test(id, { securedMode }) };
  },
});
export const mcpProposalsHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    assertProjectPluginsWrite(ctx);
    return { proposals: await new ProjectMcpService(ctx.cwd).proposals() };
  },
});
export const approveMcpProposalHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    const id = param(input, 'id');
    const service = new ProjectMcpService(ctx.cwd);
    const proposal = (await service.proposals()).find(item => item.id === id);
    if (proposal?.config) {
      assertSafeMcpTarget(proposal.config, { securedMode: isSecuredMode(ctx) });
    }
    return { proposal: await service.approve(id) };
  },
});
export const declineMcpProposalHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    assertHumanOperator(ctx);
    assertProjectPluginsWrite(ctx);
    return { proposal: await new ProjectMcpService(ctx.cwd).decline(param(input, 'id')) };
  },
});
