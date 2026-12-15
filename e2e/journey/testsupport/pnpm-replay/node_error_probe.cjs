// Test-only observer. The monitor does not handle or suppress the exception.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const fd = Number(process.env.KB_PNPM_PROBE_FD);
delete process.env.KB_PNPM_PROBE_FD;
const codes = new Set(['ENOENT','EACCES','EPERM','ENOTDIR','EISDIR','ENOSPC','EMFILE','ENFILE',
  'EIO','EROFS','EXDEV','EEXIST','ELOOP','MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND']);
const calls = new Set(['access','chmod','chown','close','copyfile','fchmod','fchown','fdatasync',
  'fstat','fsync','ftruncate','futimes','lchown','link','lstat','mkdir','mkdtemp','open','opendir',
  'read','readdir','readlink','realpath','rename','rmdir','scandir','spawn','stat','symlink',
  'truncate','unlink','utimes','write','uv_cwd']);
function category(value) {
  if (typeof value !== 'string' || !value) return 'absent';
  if (!path.isAbsolute(value)) return 'relative';
  const normalized = path.normalize(value);
  let cwd;
  try { cwd = process.cwd(); } catch {}
  for (const [label, base] of [['project',cwd], ['store',process.env.PNPM_STORE_DIR],
    ['cache',process.env.npm_config_cache], ['corepack',process.env.COREPACK_HOME]]) {
    if (!base || !path.isAbsolute(base)) continue;
    const relative = path.relative(base, normalized);
    if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) return label;
  }
  return 'other_absolute';
}
// Read own data properties only. Error messages and arbitrary enumerable
// properties are never inspected. Bound the graph even for cyclic causes.
function ownValue(object, key) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
}
if (Number.isSafeInteger(fd) && fd >= 3) {
  let recorded = false;
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    if (recorded) return;
    recorded = true;
    try {
      const normalizedOrigin = origin === 'uncaughtException' || origin === 'unhandledRejection' ? origin : 'other';
      const queue = [{value: error, relation: 'root', depth: 0}];
      const seen = new WeakSet();
      let count = 0;
      while (queue.length && count < 8) {
        const {value, relation, depth} = queue.shift();
        if (!value || typeof value !== 'object' || seen.has(value)) continue;
        seen.add(value);
        count++;
        const rawCode = ownValue(value, 'code');
        const rawSyscall = ownValue(value, 'syscall');
        const rawCall = typeof rawSyscall === 'string' ? rawSyscall.split(/\s+/, 1)[0] : '';
        const record = {origin: normalizedOrigin, relation, depth,
          code: typeof rawCode === 'string' && codes.has(rawCode) ? rawCode : 'other_or_absent',
          syscall: calls.has(rawCall) ? rawCall : 'other_or_absent',
          pathCategory: category(ownValue(value, 'path'))};
        fs.writeSync(fd, JSON.stringify(record) + '\n');
        if (depth >= 3) continue;
        const cause = ownValue(value, 'cause');
        if (cause && typeof cause === 'object' && queue.length + count < 8)
          queue.push({value: cause, relation: 'cause', depth: depth + 1});
        if (value instanceof AggregateError) {
          const errors = ownValue(value, 'errors');
          if (Array.isArray(errors)) {
            const length = Math.min(ownValue(errors, 'length') || 0, 8);
            for (let i = 0; i < length && queue.length + count < 8; i++) {
              const member = ownValue(errors, String(i));
              if (member && typeof member === 'object')
                queue.push({value: member, relation: 'aggregate', depth: depth + 1});
            }
          }
        }
      }
    } catch {}
  });
}
