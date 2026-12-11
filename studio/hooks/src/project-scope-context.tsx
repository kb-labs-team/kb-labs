import { createContext, useContext, type ReactNode } from 'react';

const ProjectScopeContext = createContext<string | null>(null);

/** Internal context used by Studio to route plugin REST calls to the active project. */
export function ProjectScopeProvider({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  return <ProjectScopeContext.Provider value={projectId}>{children}</ProjectScopeContext.Provider>;
}

export function useProjectScope(): string | null {
  return useContext(ProjectScopeContext);
}
