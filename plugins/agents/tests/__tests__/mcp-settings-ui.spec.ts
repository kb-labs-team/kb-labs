import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { BuiltinMcpEndpoint, McpServerConfig } from '../../src/contracts/index.js';

const hooks = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateIndex = 0;
  let refIndex = 0;
  return {
    reset() {
      states.length = 0;
      refs.length = 0;
      stateIndex = 0;
      refIndex = 0;
    },
    beginRender() {
      stateIndex = 0;
      refIndex = 0;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIndex++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T) {
      const idx = refIndex++;
      if (!(idx in refs)) { refs[idx] = { current: initial }; }
      return refs[idx] as { current: T };
    },
  };
});

const studio = vi.hoisted(() => ({
  serversData: { servers: [] as McpServerConfig[], builtin: undefined as BuiltinMcpEndpoint | undefined },
  saveMutateAsync: vi.fn().mockResolvedValue({}),
  removeMutateAsync: vi.fn().mockResolvedValue({}),
  testMutateAsync: vi.fn().mockResolvedValue({ discovery: { serverId: 'kb-labs', tools: [], definitionTokens: 0 } }),
  refetch: vi.fn().mockResolvedValue({}),
}));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    default: { ...actual, useState: hooks.useState, useRef: hooks.useRef },
    useState: hooks.useState,
    useRef: hooks.useRef,
  };
});

vi.mock('@kb-labs/sdk/studio', () => ({
  UIButton: 'UIButton',
  UIInput: 'UIInput',
  UIInputTextArea: 'UIInputTextArea',
  UISwitch: 'UISwitch',
  UISelect: 'UISelect',
  UICheckbox: 'UICheckbox',
  UITypographyText: 'UITypographyText',
  UISegmented: 'UISegmented',
  UIForm: 'UIForm',
  UIFormItem: 'UIFormItem',
  UIList: 'UIList',
  UIListItem: 'UIListItem',
  UIListItemMeta: 'UIListItemMeta',
  UIEmptyState: 'UIEmptyState',
  UISpin: 'UISpin',
  UIAlert: 'UIAlert',
  UIAccordion: 'UIAccordion',
  UIModal: 'UIModal',
  UICard: 'UICard',
  UIStack: 'UIStack',
  UIFlex: 'UIFlex',
  UITitle: 'UITitle',
  usePluginI18n: () => ({
    locale: 'en',
    dir: 'ltr',
    ready: true,
    t: (key: string, params?: Record<string, string | number>, fallback?: string) => {
      const base = fallback ?? key;
      if (!params) { return base; }
      return base.replace(/\{(\w+)\}/g, (_m, name: string) => String(params[name] ?? `{${name}}`));
    },
    formatError: (_code: string, _details?: Record<string, string | number>, fallback?: { message?: string; hint?: string }) => ({
      message: fallback?.message,
      hint: fallback?.hint,
    }),
  }),
  useData: () => ({
    data: studio.serversData,
    isLoading: false,
    isError: false,
    error: null,
    refetch: studio.refetch,
  }),
  useMutateData: (urlOrFn: unknown) => {
    if (typeof urlOrFn === 'string' && urlOrFn.endsWith('/mcp/servers')) {
      return { mutateAsync: studio.saveMutateAsync, isLoading: false };
    }
    if (typeof urlOrFn === 'function') {
      return { mutateAsync: studio.removeMutateAsync, isLoading: false };
    }
    return { mutateAsync: studio.testMutateAsync, isLoading: false };
  },
}));

import { buildBuiltinMcpEndpoint } from '../../src/mcp/builtin-endpoint.js';
import {
  McpSettings,
  builtinMcpClientConfigJson,
  builtinMcpServerDraft,
  canConnectBuiltinMcp,
} from '../../src/studio/components/McpSettings.js';

function renderTree(): ReactNode {
  hooks.beginRender();
  return McpSettings();
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
  const matches: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (current: ReactNode) => {
    if (!current || typeof current !== 'object') { return; }
    if (Array.isArray(current)) { current.forEach(visit); return; }
    if ('props' in current) {
      const el = current as ReactElement<Record<string, unknown>>;
      if (predicate(el)) { matches.push(el); }
      visit(el.props.children as ReactNode);
      if (Array.isArray(el.props.actions)) { visit(el.props.actions as ReactNode); }
    }
  };
  visit(node);
  return matches;
}

const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');

afterEach(() => {
  hooks.reset();
  vi.clearAllMocks();
  if (originalClipboard) {
    Object.defineProperty(globalThis.navigator, 'clipboard', originalClipboard);
  } else {
    delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
  }
});

describe('built-in MCP endpoint and McpSettings preset flows', () => {
  const builtin: BuiltinMcpEndpoint = {
    id: 'kb-labs',
    name: 'KB Labs',
    transport: 'http',
    url: 'http://127.0.0.1:4000/api/v1/projects/prj_demo/mcp',
  };

  // case: S-374.9
  it('builds a secret-free canonical HTTP endpoint only for valid gateway origins', () => {
    expect(buildBuiltinMcpEndpoint('prj_test', 'http://127.0.0.1:4000')).toEqual({
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: 'http://127.0.0.1:4000/api/v1/projects/prj_test/mcp',
    });
    expect(buildBuiltinMcpEndpoint('prj_test', 'https://gateway.example.test/')).toEqual({
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: 'https://gateway.example.test/api/v1/projects/prj_test/mcp',
    });
    for (const invalid of [
      'ftp://127.0.0.1:4000',
      'http://user:pass@127.0.0.1:4000',
      'http://127.0.0.1:4000?token=secret',
      'http://127.0.0.1:4000#frag',
      'http://127.0.0.1:4000/subpath',
      'not-a-url',
    ]) {
      expect(buildBuiltinMcpEndpoint('prj_test', invalid)).toBeUndefined();
    }
    expect(buildBuiltinMcpEndpoint('', 'http://127.0.0.1:4000')).toBeUndefined();
  });

  // case: S-374.9
  it('builds the confirmation draft and external client JSON without secrets and toggles button visibility', () => {
    expect(builtinMcpServerDraft(builtin)).toEqual({
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: builtin.url,
      enabled: true,
      allowedTools: [],
      headerRefs: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
    });
    expect(builtinMcpServerDraft(builtin, false)).toEqual({
      id: 'kb-labs',
      name: 'KB Labs',
      transport: 'http',
      url: builtin.url,
      enabled: true,
      allowedTools: [],
    });
    expect(JSON.parse(builtinMcpClientConfigJson(builtin))).toEqual({
      mcpServers: {
        'kb-labs': {
          type: 'http',
          url: builtin.url,
          headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
        },
      },
    });
    expect(JSON.parse(builtinMcpClientConfigJson(builtin, false))).toEqual({
      mcpServers: {
        'kb-labs': {
          type: 'http',
          url: builtin.url,
        },
      },
    });
    expect(canConnectBuiltinMcp(builtin, [])).toBe(true);
    expect(canConnectBuiltinMcp(builtin, [{ ...builtinMcpServerDraft(builtin), enabled: false }])).toBe(true);
    expect(canConnectBuiltinMcp(builtin, [builtinMcpServerDraft(builtin)])).toBe(false);
    expect(canConnectBuiltinMcp(undefined, [])).toBe(false);

    studio.serversData = { servers: [builtinMcpServerDraft(builtin)], builtin };
    let tree = renderTree();
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Connect built-in KB Labs MCP')).toHaveLength(0);
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Copy MCP config')).toHaveLength(1);

    studio.serversData = { servers: [{ ...builtinMcpServerDraft(builtin), enabled: false }], builtin };
    tree = renderTree();
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Connect built-in KB Labs MCP')).toHaveLength(1);
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Copy MCP config')).toHaveLength(1);

    studio.serversData = { servers: [], builtin: undefined };
    tree = renderTree();
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Connect built-in KB Labs MCP')).toHaveLength(0);
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Copy MCP config')).toHaveLength(0);
    expect(findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Add server')).toHaveLength(1);
  });

  // case: S-374.4, S-374.9
  it('requires explicit confirmation before saving the built-in MCP preset and does not save on cancel', async () => {
    studio.serversData = { servers: [], builtin };
    let tree = renderTree();

    const connectBtn = findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Connect built-in KB Labs MCP')[0];
    expect(connectBtn).toBeDefined();
    (connectBtn!.props.onClick as () => void)();

    tree = renderTree();
    expect(studio.saveMutateAsync).not.toHaveBeenCalled();
    expect(studio.testMutateAsync).not.toHaveBeenCalled();
    const modal = findElements(tree, el => el.type === 'UIModal')[0]!;
    expect(modal.props.open).toBe(true);
    expect(modal.props.title).toBe('Enable server');
    expect(modal.props.okText).toBe('Confirm activation');

    // Cancel confirmation must leave nothing saved.
    (modal.props.onCancel as () => void)();
    tree = renderTree();
    expect(findElements(tree, el => el.type === 'UIModal')[0]!.props.open).toBe(false);
    expect(studio.saveMutateAsync).not.toHaveBeenCalled();

    // Discard draft, repeat and explicitly confirm activation.
    const cancelDraft = findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Cancel')[0]!;
    (cancelDraft.props.onClick as () => void)();
    tree = renderTree();
    const connectAgain = findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Connect built-in KB Labs MCP')[0]!;
    (connectAgain.props.onClick as () => void)();
    tree = renderTree();
    const reopenModal = findElements(tree, el => el.type === 'UIModal')[0]!;
    expect(reopenModal.props.open).toBe(true);
    (reopenModal.props.onOk as () => void)();
    await vi.waitFor(() => expect(studio.saveMutateAsync).toHaveBeenCalledTimes(1));

    expect(studio.saveMutateAsync).toHaveBeenCalledWith({
      config: {
        id: 'kb-labs',
        name: 'KB Labs',
        transport: 'http',
        url: builtin.url,
        headerRefs: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
        enabled: true,
        allowedTools: [],
      },
    });
    expect(studio.refetch).toHaveBeenCalledTimes(1);
    expect(studio.testMutateAsync).not.toHaveBeenCalled();
  });

  // case: S-374.9
  it('copies clean external client JSON when clipboard is available and shows manual fallback when unavailable', async () => {
    studio.serversData = { servers: [], builtin };
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let tree = renderTree();
    const copyBtn = findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Copy MCP config')[0]!;
    (copyBtn.props.onClick as () => void)();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

    expect(JSON.parse(writeText.mock.calls[0]![0] as string)).toEqual({
      mcpServers: {
        'kb-labs': {
          type: 'http',
          url: builtin.url,
          headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
        },
      },
    });
    tree = renderTree();
    expect(findElements(tree, el => el.type === 'UIAlert' && el.props.variant === 'success' && el.props.message === 'MCP configuration copied')).toHaveLength(1);
    expect(studio.saveMutateAsync).not.toHaveBeenCalled();

    // Now simulate unavailable clipboard.
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    (findElements(tree, el => el.type === 'UIButton' && el.props.children === 'Copy MCP config')[0]!.props.onClick as () => void)();
    await vi.waitFor(() => {
      tree = renderTree();
      expect(findElements(tree, el => el.type === 'UIAlert' && el.props.variant === 'error')).toHaveLength(1);
    });
    const fallback = findElements(tree, el => el.type === 'UIInputTextArea' && el.props['aria-label'] === 'Manual MCP configuration JSON')[0];
    expect(fallback).toBeDefined();
    expect(JSON.parse(fallback!.props.value as string)).toEqual({
      mcpServers: {
        'kb-labs': {
          type: 'http',
          url: builtin.url,
          headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' },
        },
      },
    });
  });
});
