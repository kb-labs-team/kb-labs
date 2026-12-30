import { describe, expect, it } from 'vitest';
import { createFsReadTool, createFsWriteTool, createFsListTool, createFsReplaceTool } from '../../src/tools/tools/filesystem/filesystem.js';
import { createGrepSearchTool } from '../../src/tools/tools/search/search.js';
import { createReportTool } from '../../src/tools/tools/interaction/reporting.js';

describe('repeated native tool definitions', () => {
  // case: S-370.113
  it('keeps common schemas concise while retaining inputs and constraints', () => {
    const context = { workingDir: '/project' };
    const tools = [createFsReadTool(context), createFsWriteTool(context), createFsListTool(context),
      createFsReplaceTool(context), createGrepSearchTool(context), createReportTool(context)];
    const definitions = tools.map(tool => tool.definition);
    expect(JSON.stringify(definitions).length).toBeLessThan(5400);
    const write = definitions.find(def => def.function.name === 'fs_write')!.function.parameters;
    expect(write.required).toEqual(['path', 'content']);
    expect(write.properties).toHaveProperty('additionalFiles');
    const replace = definitions.find(def => def.function.name === 'fs_replace')!.function.parameters;
    expect(replace.properties).toHaveProperty('additionalReplacements');
    const report = definitions.find(def => def.function.name === 'report')!.function.parameters;
    expect(report.required).toEqual(['answer']);
    expect(report.properties).toHaveProperty('status');
  });
});
