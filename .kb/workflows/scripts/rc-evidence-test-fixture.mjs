import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export function attachBuildRecord(data, request) {
  const build = { ...request, schema: 1, version: /^platform-v(\d+\.\d+\.\d+)-rc\./.exec(request.tag)[1], smokeImageId: 'sha256:' + 'f'.repeat(64), captureManifestSha256: 'd'.repeat(64), captureLockSha256: 'e'.repeat(64) };
  const bytes = execFileSync('python3', ['-c', 'import sys,io,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,"w"); z.writestr("record.json",sys.stdin.buffer.read()); z.close(); sys.stdout.buffer.write(b.getvalue())'], { input: JSON.stringify(build) });
  data.buildRecordZip = bytes;
  data.artifacts.artifacts.push({ id: 111, name: 'rc-build-record-' + request.candidateId, expired: false,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), workflow_run: { id: Number(request.runId) } });
  data.artifacts.total_count++;
  return data;
}
