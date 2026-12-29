'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const { source, fn, checks } = JSON.parse(fs.readFileSync(0, 'utf8'));
const grades = checks.map(([args, expected]) => {
  try {
    const script = new vm.Script(`
      const module = {exports: {}};
      (function(module, exports) {\n${source}\n})(module, module.exports);
      const args = ${JSON.stringify(args)};
      const value = module.exports[${JSON.stringify(fn)}](...args);
      JSON.stringify([args, value, value === undefined]);
    `);
    const value = script.runInNewContext(Object.create(null), {
      timeout: 250, contextCodeGeneration: { strings: false, wasm: false }
    });
    assert.deepStrictEqual(JSON.parse(value), [args, expected, false]);
    return true;
  } catch {
    return false;
  }
});
process.stdout.write(JSON.stringify(grades));
