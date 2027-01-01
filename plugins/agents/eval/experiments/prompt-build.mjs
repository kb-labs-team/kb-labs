// Build an isolated CLI experiment using the same tsup toolchain for both arms.
// Run in plugins/agents with Node 24 and workspace dependencies.
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'tsup';
import settings from '../../tsup.config.ts';

const [destination, promptFile] = process.argv.slice(2);
const outDir = resolve(destination);
mkdirSync(outDir);
const target = resolve('src/core/prompt/system-prompt-builder.ts');
let loaded = false;
const experiment = {
  name: 'static-instructions',
  setup(builder) {
    builder.onLoad({ filter: /system-prompt-builder\.ts$/ }, ({ path }) => {
      if (path !== target) { return; }
      const source = readFileSync(path, 'utf8');
      const marker = 'function buildStaticPrompt(): string {\n  return `';
      const [prefix, tail] = source.split(marker);
      const end = tail.indexOf('`;\n}');
      if (end < 0 || source.split(marker).length !== 2) { throw Error('Unexpected prompt source'); }
      const instructions = promptFile ? readFileSync(promptFile, 'utf8').trim() : tail.slice(0, end);
      if (!instructions || /[`\\]|\$\{/.test(instructions)) { throw Error('Expected plain text'); }
      console.log('Static instructions, chars', instructions.length);
      loaded = true;
      return { loader: 'ts', contents: prefix + marker + instructions + tail.slice(end) };
    });
  },
};
await build({
  ...settings, config: false, dts: false, onSuccess: undefined, outDir,
  entry: { 'cli/commands/run': 'src/cli/commands/run.ts' },
  esbuildPlugins: [...(settings.esbuildPlugins ?? []), experiment],
});
if (!loaded) { throw Error('Prompt was not bundled'); }
