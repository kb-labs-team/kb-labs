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
if (Number.isSafeInteger(fd) && fd >= 3) {
  let recorded = false;
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    if (recorded) return;
    recorded = true;
    try {
      const code = error && typeof error.code === 'string' && codes.has(error.code) ? error.code : 'other_or_absent';
      const rawCall = error && typeof error.syscall === 'string' ? error.syscall.split(/\s+/, 1)[0] : '';
      const syscall = calls.has(rawCall) ? rawCall : 'other_or_absent';
      const record = {origin: origin === 'uncaughtException' || origin === 'unhandledRejection' ? origin : 'other',
        code, syscall, pathCategory: category(error && error.path)};
      fs.writeSync(fd, JSON.stringify(record) + '\n');
    } catch {}
  });
}
