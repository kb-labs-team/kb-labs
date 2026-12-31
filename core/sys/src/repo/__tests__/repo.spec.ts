import { describe, it, expect } from 'vitest'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { findRepoRoot, discoverSubRepos } from '../repo'

async function mkd(prefix = 'kb-core-sys-repo-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

describe('findRepoRoot', () => {
  it('finds directory containing any marker (e.g., .git) when called from subdir', async () => {
    const root = await mkd()
    const sub = path.join(root, 'a/b/c')
    await fsp.mkdir(sub, { recursive: true })
    await fsp.mkdir(path.join(root, '.git'))

    const found = await findRepoRoot(sub)
    expect(found).toBe(root)
  })

  it('falls back to start directory if no marker is found up the tree', async () => {
    const start = await mkd()
    const found = await findRepoRoot(start)
    // Implementation returns the start directory as fallback
    expect(found).toBe(path.resolve(start))
  })

  it('stops at a nested git worktree (.git file) instead of escaping to an outer pnpm-workspace.yaml', async () => {
    const outer = await mkd('kb-outer-monorepo-')
    await fsp.writeFile(path.join(outer, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    await fsp.mkdir(path.join(outer, '.git'))

    const worktree = path.join(outer, '.worktrees', 'clean-wt')
    const nested = path.join(worktree, 'apps', 'demo')
    await fsp.mkdir(nested, { recursive: true })
    await fsp.writeFile(path.join(worktree, '.git'), 'gitdir: ../../.git/worktrees/clean-wt\n')
    await fsp.writeFile(path.join(nested, 'package.json'), '{"name":"demo"}\n')

    expect(await findRepoRoot(nested)).toBe(worktree)
  })

  it('walks past a monorepo subdirectory package.json to the workspace root', async () => {
    const root = await mkd('kb-monorepo-')
    const pkgDir = path.join(root, 'packages', 'app')
    await fsp.mkdir(pkgDir, { recursive: true })
    await fsp.writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    await fsp.writeFile(path.join(pkgDir, 'package.json'), '{"name":"app"}\n')

    expect(await findRepoRoot(pkgDir)).toBe(root)
  })

  it('falls back to the nearest package.json when no workspace or .git marker exists', async () => {
    const root = await mkd('kb-pkg-only-')
    const nested = path.join(root, 'src', 'feature')
    await fsp.mkdir(nested, { recursive: true })
    await fsp.writeFile(path.join(root, 'package.json'), '{"name":"solo"}\n')

    expect(await findRepoRoot(nested)).toBe(root)
  })
})


describe('discoverSubRepos', () => {
  it('parses .gitmodules and returns SubRepo objects', async () => {
    const root = await mkd()
    await fsp.writeFile(
      path.join(root, '.gitmodules'),
      '[submodule "my-plugin"]\n\tpath = plugins/my-plugin\n\turl = git@example.com\n',
    )
    await fsp.mkdir(path.join(root, 'plugins/my-plugin'), { recursive: true })

    const repos = discoverSubRepos(root)
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({
      path: 'plugins/my-plugin',
      category: 'plugins',
      name: 'my-plugin',
    })
    expect(repos[0]!.absolutePath).toBe(path.join(root, 'plugins/my-plugin'))
  })

  it('falls back to flat layout scan when .gitmodules is absent', async () => {
    const root = await mkd()
    await fsp.mkdir(path.join(root, 'my-sub/.git'), { recursive: true })

    const repos = discoverSubRepos(root)
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({ path: 'my-sub', category: '', name: 'my-sub' })
    expect(repos[0]!.absolutePath).toBe(path.join(root, 'my-sub'))
  })

  it('returns empty array when no sub-repos exist', async () => {
    const root = await mkd()
    expect(discoverSubRepos(root)).toEqual([])
  })
})
