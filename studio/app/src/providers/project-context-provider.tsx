import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { AuthContext } from '../auth/auth-provider';

const STORAGE_KEY = 'kb-studio-active-project';

interface ProjectContextValue {
  projectId: string | null;
  isSwitchingProject: boolean;
  setProjectId: (projectId: string | null) => void;
  finishProjectSwitch: () => void;
}

const ProjectContext = createContext<ProjectContextValue | null>(null);

export function readStoredProjectId(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function ProjectContextProvider({ children }: { children: ReactNode }) {
  const auth = useContext(AuthContext);
  const [projectId, updateProjectId] = useState<string | null>(readStoredProjectId);
  const [isSwitchingProject, setIsSwitchingProject] = useState(false);
  const finishProjectSwitch = useCallback(() => setIsSwitchingProject(false), []);
  const refreshPermissions = auth?.status === 'authenticated' ? auth.refreshPermissions : undefined;

  const value = useMemo<ProjectContextValue>(
    () => ({
      projectId,
      isSwitchingProject,
      setProjectId: (nextProjectId) => {
        if (nextProjectId === projectId) {
          return;
        }
        setIsSwitchingProject(projectId !== null && nextProjectId !== null);
        updateProjectId(nextProjectId);
        // Immediately cancel any stale previous-project permission request and refresh for nextProjectId
        // in the exact same React commit so stale privileged controls never flash (S-403.4).
        if (refreshPermissions) {
          void refreshPermissions(nextProjectId);
        }
        try {
          if (nextProjectId === null) {
            window.localStorage.removeItem(STORAGE_KEY);
          } else {
            window.localStorage.setItem(STORAGE_KEY, nextProjectId);
          }
        } catch {
          // The in-memory selection still works when browser storage is disabled.
        }
      },
      finishProjectSwitch,
    }),
    [projectId, isSwitchingProject, finishProjectSwitch, refreshPermissions],
  );

  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>;
}

export function useProjectContext(): ProjectContextValue {
  const context = useContext(ProjectContext);
  if (!context) {
    throw new Error('useProjectContext must be used within ProjectContextProvider');
  }
  return context;
}

export function useOptionalProjectContext(): ProjectContextValue | null {
  return useContext(ProjectContext);
}
