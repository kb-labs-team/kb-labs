import { describe, expect, it } from 'vitest';
import { MockProjectsSource } from '../../mocks/mock-projects-source';

describe('MockProjectsSource project management', () => {
  // case: S-124.16
  it('renames the selected project while preserving its identity and runtime', async () => {
    const source = new MockProjectsSource();
    const [project] = await source.listProjects();
    if (!project) {throw new Error('Expected a project');}
    const renamed = await source.manageProject(project.id, { type: 'rename', name: 'new-name' });
    expect(renamed).toEqual({ ...project, name: 'new-name' });
    expect(await source.getProject(project.id)).toEqual(renamed);
  });

  // case: S-124.17
  it('starts and restarts the selected project', async () => {
    const source = new MockProjectsSource();
    const [, project] = await source.listProjects();
    if (!project) {throw new Error('Expected a project');}
    const started = await source.manageProject(project.id, { type: 'start' });
    expect(started.runtime.state).toBe('ready');
    const restarted = await source.manageProject(project.id, { type: 'restart' });
    expect(restarted.runtime.state).toBe('ready');
    expect(restarted.runtime.restarts).toBe(started.runtime.restarts + 1);
    expect(await source.getProject(project.id)).toEqual(restarted);
  });
});
