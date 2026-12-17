import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && specifier.endsWith('.js') && context.parentURL?.includes('/core/project-registry/src/')) {
      return nextResolve(specifier.replace(/\.js$/, '.ts'), context)
    }
    return nextResolve(specifier, context)
  },
})
const { openProjectRegistryV2 } = await import(new URL('../../project-registry-v2.ts', import.meta.url).href)
const [root, bindingJson, signals] = process.argv.slice(2)
const binding = JSON.parse(bindingJson)
const wait = new Int32Array(new SharedArrayBuffer(4))
try {
  await openProjectRegistryV2(root).withActiveRegistration(binding, () => {
    writeFileSync(join(signals, 'entered'), '')
    const deadline = Date.now() + 5000
    while (!existsSync(join(signals, 'release'))) {
      if (Date.now() > deadline) { throw new Error('Test release timed out') }
      Atomics.wait(wait, 0, 0, 5)
    }
    writeFileSync(join(signals, 'committed'), '')
    return 'committed'
  })
  process.send?.('done')
} catch (error) {
  process.send?.({ error: String(error) })
  process.exitCode = 1
}
