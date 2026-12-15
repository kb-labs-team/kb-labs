import fs from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'

const [root, project] = process.argv.slice(2)
const readFile = fs.readFile.bind(fs)
let intercepted = false
fs.readFile = async (path, ...args) => {
  try {
    return await readFile(path, ...args)
  } catch (error) {
    if (!intercepted && String(path) === root + '/projects.json' && error.code === 'ENOENT') {
      intercepted = true
      process.send?.('legacy-read')
      await new Promise((resolve) => { process.once('message', resolve) })
    }
    throw error
  }
}
syncBuiltinESMExports()
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.includes('/core/project-registry/src/')) {
      return nextResolve(specifier.replace(/\.js$/, '.ts'), context)
    }
    return nextResolve(specifier, context)
  },
})
try {
  const { createProjectRegistry } = await import(new URL('../../registry.ts', import.meta.url).href)
  await createProjectRegistry({ root }).add(project)
  process.send?.('done')
} catch (error) {
  process.send?.({ error: String(error) })
  process.exitCode = 1
}
