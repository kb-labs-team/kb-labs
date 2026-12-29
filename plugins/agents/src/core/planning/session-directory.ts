import * as path from 'node:path';

export function sessionDirectory(workingDir: string, sessionId: string): string {
  if (
    typeof sessionId !== 'string'
    || sessionId.length === 0
    || sessionId.length > 200
    || sessionId === '.'
    || sessionId === '..'
    || /[/\\\0]/.test(sessionId)
    || !/^[a-zA-Z0-9._-]+$/.test(sessionId)
  ) {
    throw new Error('Invalid session ID');
  }
  const sessionsRoot = path.resolve(workingDir, '.kb', 'agents', 'sessions');
  const resolved = path.resolve(sessionsRoot, sessionId);
  const rel = path.relative(sessionsRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error('Invalid session ID');
  }
  return resolved;
}
