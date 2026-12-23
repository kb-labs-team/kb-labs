/**
 * @module @kb-labs/studio-app/providers/command-palette-provider
 * Command Palette provider - manages commands and quick search
 */

import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import { useUIMessage } from '@kb-labs/studio-ui-kit';
import { useDataSources } from './data-sources-provider';
import { useStudioTheme } from '@/hooks/use-studio-theme';
import { useRegistryV2 } from './registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { getCommands, getPluginPaletteItems, saveRecentCommand, getRecentCommands } from '@/utils/commands';
import { formatShortcut, matchModifierShortcut } from '@/utils/hotkeys';
import { KBQuickSearch, type SearchableItem } from '@/components/ui';

interface CommandPaletteContextValue {
  /** Open command palette */
  open: () => void;
  /** Close command palette */
  close: () => void;
  /** Toggle command palette */
  toggle: () => void;
  /** Check if palette is open */
  isOpen: boolean;
}

const CommandPaletteContext = React.createContext<CommandPaletteContextValue | undefined>(
  undefined
);

export function CommandPaletteProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [messageApi, contextHolder] = useUIMessage();
  const navigate = useNavigate();
  const auth = useAuth();
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const { resolvedTheme, setTheme } = useStudioTheme();
  const sources = useDataSources();
  const { registry, registryUrl, refreshRegistry } = useRegistryV2();
  const copyRegistryUrl = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(new URL(registryUrl, window.location.origin).href);
      messageApi.success('Registry URL copied');
    } catch (error) {
      messageApi.error(`Failed to copy registry URL: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [registryUrl, messageApi]);

  const pluginItems = React.useMemo(
    () =>
      auth.isProjectPermissionsLoading
        ? []
        : getPluginPaletteItems(registry, auth.permissions, {
            enforcePluginAccess: auth.enforcePluginAccess,
          }),
    [registry, auth.permissions, auth.isProjectPermissionsLoading, auth.enforcePluginAccess],
  );

  // Commands configuration
  const allCommands = React.useMemo(
    () =>
      getCommands({
        access,
        canInvalidateCache:
          auth.status === 'authenticated' &&
          (auth.permissions.has('*') || auth.permissions.has('users:read')),
        canManageProjectAccess:
          auth.status === 'authenticated' &&
          !access.isMachine &&
          (auth.permissions.has('*') ||
            auth.permissions.has('project:members:manage') ||
            auth.permissions.has('users:read')),
        copyRegistryUrl: registryUrl ? copyRegistryUrl : undefined,
        onOpenShortcuts: () => {
          window.dispatchEvent(new CustomEvent('kb-studio:command', { detail: { id: 'open-shortcuts' } }));
        },
        navigate,
        resolvedTheme,
        toggleTheme: () => {
          const newTheme = resolvedTheme === 'dark' ? 'light' : 'dark';
          setTheme(newTheme);
          messageApi.success(`Switched to ${newTheme} mode`);
        },
        refreshRegistry: async () => {
          try {
            await refreshRegistry();
            messageApi.success('Registry refreshed successfully');
          } catch (error) {
            messageApi.error(
              `Failed to refresh registry: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        },
        invalidateCache: async () => {
          try {
            const result = await sources.cache.invalidateCache();
            messageApi.success(
              `Cache invalidated! Rev: ${result.previousRev ?? 'N/A'} → ${result.newRev}`
            );
          } catch (error) {
            messageApi.error(
              `Failed to invalidate cache: ${error instanceof Error ? error.message : String(error)}`
            );
            return;
          }
          try {
            await refreshRegistry();
          } catch (error) {
            messageApi.error(
              `Failed to refresh registry: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        },
      }),
    [access, auth, navigate, resolvedTheme, setTheme, refreshRegistry, sources, registryUrl, copyRegistryUrl, messageApi]
  );

  // Get recent commands and merge with all commands
  const items = React.useMemo(() => {
    const recentIds = getRecentCommands();
    const seenPaths = new Set<string>();
    const commandItems: SearchableItem[] = [...allCommands]
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
      .map((cmd) => ({
        id: cmd.id,
        title: cmd.title,
        description: cmd.description,
        category: cmd.category,
        path: cmd.action ? `command:${cmd.id}` : cmd.path,
        icon: cmd.icon,
        badge: cmd.shortcut,
        keywords: cmd.tags,
      }));
    const unique = [...commandItems, ...pluginItems].filter(item => {
      if (seenPaths.has(item.path)) { return false; }
      seenPaths.add(item.path);
      return true;
    });
    const recent = recentIds.flatMap(id => unique.filter(item => item.id === id));
    return [...recent, ...unique.filter(item => !recentIds.includes(item.id))];
  }, [allCommands, pluginItems, isOpen]);

  // Handle command execution
  const handleNavigate = React.useCallback(
    (path: string) => {
      const command = allCommands.find((cmd) => (cmd.action ? `command:${cmd.id}` : cmd.path) === path);
      if (!command) {
        const pluginItem = pluginItems.find(item => item.path === path);
        if (pluginItem) {
          saveRecentCommand(pluginItem.id);
          navigate(pluginItem.path);
        }
        setIsOpen(false);
        return;
      }

      // Save to recent
      saveRecentCommand(command.id);

      // Execute action or navigate
      if (command.action) {
        command.action();
      } else if (command.path) {
        // Handle URL params (e.g., /settings?tab=appearance)
        if (command.path.includes('?')) {
          const [basePath, search] = command.path.split('?');
          navigate({ pathname: basePath, search: `?${search}` });
        } else {
          navigate(command.path);
        }
      }

      setIsOpen(false);
    },
    [allCommands, navigate, pluginItems]
  );

  // Keyboard shortcut: Cmd+K / Ctrl+K (layout-independent via event.code, yields to plugins)
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (matchModifierShortcut(e) === 'commandPalette') {
        e.preventDefault();
        setIsOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const value = React.useMemo(
    () => ({
      open: () => setIsOpen(true),
      close: () => setIsOpen(false),
      toggle: () => setIsOpen((prev) => !prev),
      isOpen,
    }),
    [isOpen]
  );

  return (
    <CommandPaletteContext.Provider value={value}>
      {contextHolder}
      {children}
      <KBQuickSearch
        open={isOpen}
        onClose={() => setIsOpen(false)}
        items={items}
        onNavigate={handleNavigate}
        placeholder="Search pages and commands…"
      />
    </CommandPaletteContext.Provider>
  );
}

/**
 * Hook to use command palette
 */
export function useCommandPalette() {
  const context = React.useContext(CommandPaletteContext);
  if (!context) {
    throw new Error('useCommandPalette must be used within CommandPaletteProvider');
  }
  return context;
}

export function useOptionalCommandPalette(): CommandPaletteContextValue | undefined {
  return React.useContext(CommandPaletteContext);
}
