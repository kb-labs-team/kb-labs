"""Publish a fixed, root-controlled snapshot. No SSH input is consumed."""
import base64
import datetime
import json
import os
from pathlib import Path
import pwd
import shlex
import subprocess
import tempfile
import time

BASE = Path('/usr/local/lib/kb-ops')
STATE = Path('/var/lib/kb-ops')


def sanitize(data):
    for item in data['containers']:
        for entry in item.get('healthLogs', []):
            entry['output'] = ''
    if data.get('backup'):
        data['backup']['journalTail'] = []


def publish(path, data, gid):
    encoded = json.dumps(data, allow_nan=False).encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(encoded)
            f.flush()
            os.fchown(f.fileno(), -1, gid)
            os.fchmod(f.fileno(), 0o640)
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def restic_env(path):
    env = {}
    for line in path.read_text().splitlines():
        fields = shlex.split(line, comments=True)
        if fields[:1] == ['export']:
            fields = fields[1:]
        if len(fields) == 1:
            k, _, v = fields[0].partition('=')
            if k in ('RESTIC_REPOSITORY', 'RESTIC_PASSWORD_FILE', 'AWS_ACCESS_KEY_ID',
                     'AWS_SECRET_ACCESS_KEY', 'AWS_DEFAULT_REGION', 'AWS_REGION'):
                env[k] = v
    return env


def restic(path):
    cache = STATE / 'restic.json'
    if cache.exists() and 0 <= time.time() - cache.stat().st_mtime < 1800:
        return json.loads(cache.read_text())
    proc = subprocess.run(['/usr/bin/restic', '--no-lock', '--no-cache', 'snapshots', '--json'],
                          env={**restic_env(path), 'HOME': '/root', 'PATH': '/usr/bin:/bin'},
                          capture_output=True, check=True, timeout=35)
    rows = sorted(json.loads(proc.stdout), key=lambda s: s['time'], reverse=True)
    result = [{'shortId': x['id'][:8], 'time': x['time']} for x in rows[:20]]
    publish(cache, result, 0)
    return result


def main():
    conf = json.loads((BASE / 'config.json').read_text())
    opts = conf['metrics']
    opts.update(fixedSnapshot=True, includeRestic=False)
    arg = base64.b64encode(json.dumps(opts).encode()).decode()
    proc = subprocess.run(['/usr/bin/python3', '-I', str(BASE / 'metrics.py'), arg],
                          capture_output=True, timeout=95, check=True)
    data = json.loads(proc.stdout)
    sanitize(data)
    errors = data['collectionErrors']
    if conf.get('resticEnv'):
        try:
            data['backup']['resticSnapshots'] = restic(Path(conf['resticEnv']))
        except Exception:
            errors.append('restic')
    if len(data['volumes']) != len(opts['volumes']):
        errors.append('volumes')
    if not data['dockerDf']:
        errors.append('dockerDf')
    if any(c['state']=='running' and 'cpuPct' not in c for c in data['containers']):
        errors.append('docker.stats')
    if not data['topProcesses']:
        errors.append('topProcesses')
    if not data['certs']:
        errors.append('certs')
    if data['backup'] and not data['backup']['lastExitAt']:
        errors.append('backup')
    data['collectedAt'] = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    publish(STATE/'snapshot.json', data, pwd.getpwnam(conf['reader']).pw_gid)


if __name__ == '__main__':
    main()
