import { describe, expect, it } from 'vitest';
import { CORE_CAPABILITIES, capabilityFilter, executionCategory } from '../../src/tools/capabilities.js';

describe('CORE_CAPABILITIES and executionCategory', () => {
  it('maps core tools to their declared capabilities', () => {
    expect(CORE_CAPABILITIES.fs_read).toBe('filesystem');
    expect(CORE_CAPABILITIES.shell_exec).toBe('shell');
    expect(CORE_CAPABILITIES.grep_search).toBe('search');
    expect(CORE_CAPABILITIES.find_definition).toBe('code-navigation');
    expect(CORE_CAPABILITIES.task_submit).toBe('delegation');
    expect(CORE_CAPABILITIES.todo_create).toBe('todo');
    expect(CORE_CAPABILITIES.report).toBe('reporting');
    expect(CORE_CAPABILITIES.mcp_list).toBe('mcp_settings');
  });

  it('normalizes audit categories independently of SDK capability names', () => {
    expect(executionCategory('find_definition')).toBe('search');
    expect(executionCategory('report')).toBe('interaction');
    expect(executionCategory('ask_parent')).toBe('interaction');
    expect(executionCategory('todo_update')).toBe('organization');
    expect(executionCategory('fs_write')).toBe('filesystem');
    expect(executionCategory('unknown_custom_tool')).toBe('general');
  });
});

describe('capabilityFilter', () => {
  it('allows everything when policy is empty or omitted', () => {
    const allowAll = capabilityFilter();
    expect(allowAll('filesystem')).toBe(true);
    expect(allowAll(undefined)).toBe(true);
  });

  it('enforces allowedCapabilities strictly including undefined capabilities', () => {
    const filter = capabilityFilter({ allowedCapabilities: ['filesystem', 'search'] });
    expect(filter('filesystem')).toBe(true);
    expect(filter('search')).toBe(true);
    expect(filter('shell')).toBe(false);
    expect(filter(undefined)).toBe(false);
  });

  it('enforces blockedCapabilities and precedence over allowedCapabilities', () => {
    const filter = capabilityFilter({
      allowedCapabilities: ['filesystem', 'shell'],
      blockedCapabilities: ['shell'],
    });
    expect(filter('filesystem')).toBe(true);
    expect(filter('shell')).toBe(false);
    expect(filter('memory')).toBe(false);

    const blockOnly = capabilityFilter({ blockedCapabilities: ['shell'] });
    expect(blockOnly('shell')).toBe(false);
    expect(blockOnly('filesystem')).toBe(true);
    expect(blockOnly(undefined)).toBe(true);
  });
});
