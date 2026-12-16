import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProjectRegistry } from '../registry.js';
import { resolveProjectExecutionContext } from '../project-execution-context.js';

describe('resolveProjectExecutionContext', () => {
  let kbHome: string;
  let projectRoot: string;
  let registry: ReturnType<typeof createProjectRegistry>;
  let projectId: string;
  let projectName: string;

  beforeEach(async () => {
    kbHome = await mkdtemp(join(tmpdir(), 'kb-project-context-'));
    projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'kb-project-context-root-')));
    registry = createProjectRegistry({ root: kbHome });
    const { project } = await registry.add(projectRoot);
    projectId = project.id;
    projectName = project.name;
  });

  afterEach(async () => {
    await rm(kbHome, { recursive: true, force: true });
    await rm(projectRoot, { recursive: true, force: true });
  });

  it('resolves an exact active project ID to its local execution context', async () => {
    await expect(resolveProjectExecutionContext(registry, projectId)).resolves.toEqual({
      projectId,
      projectRoot,
      registrationId: expect.any(String),
    });
  });

  it('rejects project names and paths at the execution boundary', async () => {
    await expect(resolveProjectExecutionContext(registry, projectName)).rejects.toMatchObject({
      code: 'KB_PROJECT_UNKNOWN',
    });
    await expect(resolveProjectExecutionContext(registry, projectRoot)).rejects.toMatchObject({
      code: 'KB_PROJECT_UNKNOWN',
    });
  });

  it('rejects a project that is disabled', async () => {
    const file = JSON.parse(await readFile(registry.filePath, 'utf8')) as {
      projects: Array<{ id: string; status: string }>;
    };
    file.projects[0]!.status = 'disabled';
    await writeFile(registry.filePath, `${JSON.stringify(file)}\n`);

    await expect(resolveProjectExecutionContext(registry, projectId)).rejects.toMatchObject({
      code: 'KB_PROJECT_UNKNOWN',
    });
  });

  it('rejects a registered project whose directory is missing', async () => {
    await rm(projectRoot, { recursive: true, force: true });

    await expect(resolveProjectExecutionContext(registry, projectId)).rejects.toMatchObject({
      code: 'KB_PROJECT_UNKNOWN',
    });
  });

  it('preserves registry identity corruption instead of reporting an unknown project', async () => {
    const otherRoot = await mkdtemp(join(tmpdir(), 'kb-project-context-other-'));
    try {
      const file = JSON.parse(await readFile(registry.filePath, 'utf8')) as {
        projects: Array<{ path: string }>;
      };
      file.projects[0]!.path = otherRoot;
      await writeFile(registry.filePath, `${JSON.stringify(file)}\n`);

      await expect(resolveProjectExecutionContext(registry, projectId)).rejects.toMatchObject({
        code: 'KB_PROJECT_REGISTRY_CORRUPT',
      });
    } finally {
      await rm(otherRoot, { recursive: true, force: true });
    }
  });
});
