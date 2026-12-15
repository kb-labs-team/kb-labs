import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import { qk } from '../query-keys';
import type { AddProjectParams, CreateProjectParams, ProjectManagementAction, ProjectsDataSource } from '../sources/projects-source';

export function useProjects(source: ProjectsDataSource) {
  return useQuery({
    queryKey: qk.projects.list(),
    queryFn: () => source.listProjects(),
    refetchInterval: 10_000,
    staleTime: 5_000,
  });
}

export function useProject(source: ProjectsDataSource, id: string | null) {
  return useQuery({
    queryKey: qk.projects.byId(id ?? ''),
    enabled: Boolean(id),
    queryFn: () => source.getProject(id as string),
  });
}

export function useAddProject(source: ProjectsDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: AddProjectParams) => source.addProject(params),
    onSuccess: (project) => {
      queryClient.setQueryData<ProjectEntry[]>(qk.projects.list(), (current) => [
        ...(current ?? []).filter((entry) => entry.id !== project.id),
        project,
      ]);
      void queryClient.invalidateQueries({ queryKey: qk.projects.all });
    },
  });
}

export function useCreateProject(source: ProjectsDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: CreateProjectParams) => source.createProject(params),
    onSuccess: (project) => {
      queryClient.setQueryData<ProjectEntry[]>(qk.projects.list(), (current) => [
        ...(current ?? []).filter((entry) => entry.id !== project.id),
        project,
      ]);
      void queryClient.invalidateQueries({ queryKey: qk.projects.all });
    },
  });
}

export function useRemoveProject(source: ProjectsDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => source.removeProject(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.projects.all });
    },
  });
}

export function useManageProject(source: ProjectsDataSource) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: ProjectManagementAction }) => source.manageProject(id, action),
    onSuccess: (project) => {
      queryClient.setQueryData<ProjectEntry[]>(qk.projects.list(), (current) => {
        const entries = current ?? [];
        return entries.some((entry) => entry.id === project.id)
          ? entries.map((entry) => entry.id === project.id ? project : entry)
          : [...entries, project];
      });
      queryClient.setQueryData(qk.projects.byId(project.id), project);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.projects.all });
    },
  });
}
