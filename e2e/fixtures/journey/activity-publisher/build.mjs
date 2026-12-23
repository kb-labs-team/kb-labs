import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { manifest } from './manifest.js'

const root = fileURLToPath(new URL('.', import.meta.url))
const dist = join(root, 'dist')
mkdirSync(dist, { recursive: true })
cpSync(join(root, 'manifest.js'), join(dist, 'manifest.js'))
cpSync(join(root, 'src', 'commands'), join(dist, 'commands'), { recursive: true })
writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2))
