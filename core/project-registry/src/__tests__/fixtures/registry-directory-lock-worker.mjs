import fs, { open, readFile, writeFile, unlink } from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'

const root = process.argv[2]
const mode = process.argv[3]
const lock = join(root, 'projects.json.lock')

if (mode === 'delayed-reaper') {
  const originalUnlink = fs.unlink.bind(fs)
  let delayed = false
  fs.unlink = async (path) => {
    if (!delayed && String(path).startsWith(lock + '/owner-')) {
      delayed = true
      process.send?.('before-reap')
      await new Promise((resolve) => { process.once('message', resolve) })
      try {
        return await originalUnlink(path)
      } finally {
        process.send?.('after-reap')
      }
    }
    return originalUnlink(path)
  }
  syncBuiltinESMExports()
}

// Node's source runner does not map TypeScript's emitted .js imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === './errors.js' ? './errors.ts' : specifier, context)
  },
})
const { withRegistryDirectoryLock } = await import(new URL('../../registry-directory-lock.ts', import.meta.url).href)

try {
  await withRegistryDirectoryLock(lock, async () => {
    if (mode === 'hold') {
      process.send?.('held')
      await new Promise(() => { setInterval(() => {}, 1000) })
    }
    const guard = join(root, 'critical-section')
    const handle = await open(guard, 'wx')
    try {
      const counter = join(root, 'counter')
      const previous = Number(await readFile(counter, 'utf8'))
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      await writeFile(counter, String(previous + 1))
    } finally {
      await handle.close()
      await unlink(guard)
    }
  }, { timeoutMs: 10000, retryMs: 2 })
  process.send?.('done')
} catch (error) {
  process.send?.({ error: String(error) })
  process.exitCode = 1
}
