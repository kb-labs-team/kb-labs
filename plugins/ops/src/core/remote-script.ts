export interface RemoteCollectorOptions {
  discover: boolean;
  expected: string[];
  rootless: Array<{ user: string; expected: string[] }>;
  systemd: string[];
  volumes: string[];
  backup?: {
    systemdService: string;
    resticEnvFile?: string;
    journalLines: number;
  };
  includeRestic: boolean;
}

export const PYTHON_RESTIC_ENV_PARSER = String.raw`
ALLOWED_RESTIC_ENV_KEYS = {
    'RESTIC_REPOSITORY', 'RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_REGION', 'AWS_REGION',
    'B2_ACCOUNT_ID', 'B2_ACCOUNT_KEY',
    'AZURE_ACCOUNT_NAME', 'AZURE_ACCOUNT_KEY',
    'GOOGLE_PROJECT_ID', 'GOOGLE_APPLICATION_CREDENTIALS',
}

def parse_restic_env_file(file_path):
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    fd = os.open(file_path, flags)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('not a regular file')
        with os.fdopen(fd, 'r', encoding='utf-8') as f:
            fd = -1
            contents = f.read()
    finally:
        if fd != -1:
            os.close(fd)
    values = {}
    for raw in contents.splitlines():
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        line = re.sub(r'^export\s+', '', line)
        match = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)=(.*)$', line)
        if not match:
            raise ValueError('invalid assignment')
        key, value = match.group(1), match.group(2)
        if key not in ALLOWED_RESTIC_ENV_KEYS:
            raise ValueError('unsupported key')
        if '$(' in value or chr(96) in value or '\n' in value or '\r' in value:
            raise ValueError('command substitution is forbidden')
        value = value.strip()
        if value and value[0] in ('"', "'"):
            quote = value[0]
            end = value.find(quote, 1)
            if end == -1:
                raise ValueError('unterminated quote')
            tail = value[end + 1:].strip()
            if tail and not tail.startswith('#'):
                raise ValueError('invalid trailing characters')
            value = value[1:end]
        else:
            comment = value.find(' #')
            if comment != -1:
                value = value[:comment].rstrip()
        values[key] = value
    return values
`.trim();

/**
 * Self-contained read-only Python 3 script executed on the target host.
 * Never reads Docker Config.Env or prints environment variables/secrets.
 */
export const REMOTE_COLLECTOR_PY = String.raw`
import base64, datetime, json, os, pathlib, pwd, re, shutil, socket, stat, subprocess, sys, time

OPTS = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))

${PYTHON_RESTIC_ENV_PARSER}

ERRORS = set()
SNAPSHOT = OPTS.get('fixedSnapshot', False)

def run(args, timeout=20):
    try:
        result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=timeout)
        if SNAPSHOT and result.returncode:
            ERRORS.add('docker' if 'docker' in args else args[0])
        return result
    except Exception:
        if SNAPSHOT:
            ERRORS.add('docker' if 'docker' in args else args[0])
        return None

def parse_size(raw):
    if not raw:
        return 0
    m = re.match(r'^([0-9.]+)\s*([KMGTP]?i?B|B)$', raw.strip(), re.I)
    if not m:
        return 0
    val = float(m.group(1))
    unit = m.group(2).lower()
    mult = {
        'b': 1, 'kb': 1e3, 'mb': 1e6, 'gb': 1e9, 'tb': 1e12,
        'kib': 1024, 'mib': 1024**2, 'gib': 1024**3, 'tib': 1024**4,
    }.get(unit, 1)
    return int(val * mult)

def read_cpu_stat():
    try:
        with open('/proc/stat') as f:
            parts = f.readline().split()[1:]
        nums = [int(x) for x in parts[:8]]
        return nums + [0] * (8 - len(nums))
    except Exception:
        return None

def collect_cpu():
    cores = os.cpu_count() or 1
    load1 = load5 = load15 = 0.0
    try:
        with open('/proc/loadavg') as f:
            p = f.read().split()
            load1, load5, load15 = float(p[0]), float(p[1]), float(p[2])
    except Exception:
        pass
    out = {'cores': cores, 'load1': load1, 'load5': load5, 'load15': load15}
    s1 = read_cpu_stat()
    if s1:
        time.sleep(0.15)
        s2 = read_cpu_stat()
        if s2:
            d = [max(0, b - a) for a, b in zip(s1, s2)]
            total = sum(d)
            if total > 0:
                out['userPct'] = round(100.0 * (d[0] + d[1]) / total, 1)
                out['sysPct'] = round(100.0 * d[2] / total, 1)
                out['idlePct'] = round(100.0 * d[3] / total, 1)
                out['iowaitPct'] = round(100.0 * d[4] / total, 1)
                out['stealPct'] = round(100.0 * d[7] / total, 1)
    return out

def collect_memory():
    vals = {}
    with open('/proc/meminfo') as f:
        for line in f:
            parts = line.split()
            if len(parts) >= 2:
                vals[parts[0].rstrip(':')] = int(parts[1]) * 1024
    total = vals.get('MemTotal', 0)
    avail = vals.get('MemAvailable', 0)
    used = max(0, total - avail)
    return {
        'totalBytes': total,
        'availableBytes': avail,
        'usedBytes': used,
        'usedPct': round(100.0 * used / total, 1) if total > 0 else 0.0,
        'cachedBytes': vals.get('Cached', 0),
        'swapTotalBytes': vals.get('SwapTotal', 0),
        'swapFreeBytes': vals.get('SwapFree', 0),
    }

def collect_disk():
    usage = shutil.disk_usage('/')
    out = {
        'mount': '/',
        'totalBytes': usage.total,
        'usedBytes': usage.used,
        'usedPct': round(100.0 * usage.used / usage.total, 1) if usage.total > 0 else 0.0,
    }
    try:
        st = os.statvfs('/')
        if st.f_files > 0:
            iused = st.f_files - st.f_favail
            out['inodesTotal'] = st.f_files
            out['inodesUsed'] = iused
            out['inodesPct'] = round(100.0 * iused / st.f_files, 1)
    except Exception:
        pass
    return out

def collect_docker(prefix, runtime, owner_user, discover, expected):
    names = []
    if discover:
        p = run(prefix + ['ps', '-a', '--format', '{{.Names}}'], 15)
        if p and p.returncode == 0:
            names = [line.strip() for line in p.stdout.splitlines() if line.strip()]
    for e in expected:
        if e not in names:
            names.append(e)
    stats_map = {}
    ps = run(prefix + ['stats', '--no-stream', '--format', '{{json .}}'], 25)
    if ps and ps.returncode == 0:
        for line in ps.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                stats_map[obj.get('Name', '')] = obj
            except Exception:
                pass
    results = []
    existing = []
    if names:
        # Request only the fields used below. Never transfer container environment values.
        fmt = ('{"Name":{{json .Name}},"State":{{json .State}},'
               '"RestartCount":{{json .RestartCount}},"Image":{{json .Image}},'
               '"Config":{"Image":{{json .Config.Image}}}}')
        inspect = prefix + ['inspect', '--type', 'container', '--format', fmt, '--']
        pi = run(inspect + names, 25)
        if pi:
            for line in pi.stdout.splitlines():
                try:
                    existing.append(json.loads(line))
                except ValueError:
                    ERRORS.add('docker.inspect')
        if SNAPSHOT and len(existing) != len(names):
            ERRORS.add('docker.inspect')
    for item in existing:
        name = item.get('Name', '').lstrip('/')
        state_obj = item.get('State') or {}
        health_obj = state_obj.get('Health') or {}
        h_status = (health_obj.get('Status') or 'none').lower()
        if h_status not in ('healthy', 'unhealthy', 'starting'):
            h_status = 'none'
        h_logs = []
        for entry in (health_obj.get('Log') or [])[-5:]:
            h_logs.append({
                'exitCode': int(entry.get('ExitCode', 0)),
                'output': '' if SNAPSHOT else str(entry.get('Output', ''))[:400],
                'start': entry.get('Start'),
                'end': entry.get('End'),
            })
        st = stats_map.get(name, {})
        cpu_str = str(st.get('CPUPerc', '')).rstrip('%')
        mem_pct_str = str(st.get('MemPerc', '')).rstrip('%')
        mem_usage_parts = str(st.get('MemUsage', '')).split('/')
        net_parts = str(st.get('NetIO', '')).split('/')
        pids_str = str(st.get('PIDs', '')).strip()
        rec = {
            'name': name,
            'runtime': runtime,
            'state': str(state_obj.get('Status') or ('running' if state_obj.get('Running') else 'exited')),
            'status': str(state_obj.get('Status') or 'unknown'),
            'health': h_status,
            'healthLogs': h_logs,
            'restartCount': int(item.get('RestartCount') or 0),
            'oomKilled': bool(state_obj.get('OOMKilled')),
            'exitCode': int(state_obj.get('ExitCode') or 0),
            'startedAt': state_obj.get('StartedAt'),
            'image': str((item.get('Config') or {}).get('Image') or ''),
            'imageDigest': str(item.get('Image') or ''),
        }
        if owner_user:
            rec['ownerUser'] = owner_user
        try:
            if cpu_str:
                rec['cpuPct'] = float(cpu_str)
            if mem_pct_str:
                rec['memPct'] = float(mem_pct_str)
            if len(mem_usage_parts) == 2:
                rec['memUsageBytes'] = parse_size(mem_usage_parts[0])
                rec['memLimitBytes'] = parse_size(mem_usage_parts[1])
            if len(net_parts) == 2:
                rec['netRxBytes'] = parse_size(net_parts[0])
                rec['netTxBytes'] = parse_size(net_parts[1])
            if pids_str.isdigit():
                rec['pids'] = int(pids_str)
        except Exception:
            pass
        results.append(rec)
    return results

def collect_docker_df():
    p = run(['docker', 'system', 'df', '--format', '{{json .}}'], 20)
    if not p or p.returncode != 0:
        return None
    df = {'imagesBytes': 0, 'containersBytes': 0, 'volumesBytes': 0, 'buildCacheBytes': 0, 'reclaimableBytes': 0}
    for line in p.stdout.splitlines():
        try:
            obj = json.loads(line)
            t = str(obj.get('Type', '')).lower()
            sz = parse_size(str(obj.get('Size', '')))
            reclaim_raw = str(obj.get('Reclaimable', '')).split('(')[0]
            rc = parse_size(reclaim_raw)
            if 'image' in t:
                df['imagesBytes'] = sz
            elif 'container' in t:
                df['containersBytes'] = sz
            elif 'volume' in t:
                df['volumesBytes'] = sz
            elif 'build' in t:
                df['buildCacheBytes'] = sz
            df['reclaimableBytes'] += rc
        except Exception:
            pass
    return df

def collect_volumes(paths):
    out = []
    for path in paths:
        if not os.path.exists(path):
            continue
        p = run(['du', '-sb', path], 30)
        if p and p.returncode == 0 and p.stdout.strip():
            try:
                out.append({'path': path, 'bytes': int(p.stdout.split()[0])})
            except Exception:
                pass
    return out

def collect_top_processes():
    p = run(['ps', '-eo', 'comm,pcpu,pmem', '--sort=-pcpu', '--no-headers'], 10)
    if not p or p.returncode != 0:
        return []
    out = []
    for line in p.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[0] != 'ps':
            try:
                out.append({'name': parts[0], 'cpuPct': float(parts[1]), 'memPct': float(parts[2])})
                if len(out) >= 8:
                    break
            except Exception:
                pass
    return out

def collect_systemd(units):
    out = []
    for unit in units:
        p = run(['systemctl', 'show', unit, '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result'], 10)
        data = {}
        if p and p.returncode == 0:
            for line in p.stdout.splitlines():
                if '=' in line:
                    k, v = line.split('=', 1)
                    data[k] = v
        out.append({
            'unit': unit,
            'activeState': data.get('ActiveState', 'unknown'),
            'subState': data.get('SubState', 'unknown'),
            'result': data.get('Result') or None,
        })
    return out

def collect_backup(cfg, include_restic):
    if not cfg:
        return None
    svc = cfg['systemdService']
    p = run([
        'env', 'TZ=UTC', 'systemctl', 'show', svc,
        '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result',
        '-p', 'ExecMainStartTimestamp', '-p', 'ExecMainExitTimestamp', '-p', 'ExecMainStatus',
    ], 15)
    data = {}
    if p and p.returncode == 0:
        for line in p.stdout.splitlines():
            if '=' in line:
                k, v = line.split('=', 1)
                data[k] = v
    jp = None if SNAPSHOT else run(['journalctl', '-u', svc, '-n', str(int(cfg.get('journalLines', 40))), '--no-pager', '-o', 'short-iso'], 15)
    tail = jp.stdout.splitlines()[-40:] if jp and jp.returncode == 0 else []
    snaps = []
    env_file = cfg.get('resticEnvFile')
    if include_restic and env_file:
        try:
            restic_env = dict(os.environ)
            restic_env.update(parse_restic_env_file(env_file))
            restic_env.pop('RESTIC_PASSWORD_COMMAND', None)
            rp = subprocess.run(
                ['restic', 'snapshots', '--json'],
                env=restic_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=40,
            )
            if rp.returncode == 0 and rp.stdout.strip():
                parsed = json.loads(rp.stdout)
                parsed.sort(key=lambda s: s.get('time', ''), reverse=True)
                for s in parsed[:20]:
                    snaps.append({
                        'shortId': s.get('short_id') or str(s.get('id', ''))[:8],
                        'time': s.get('time', ''),
                        'tags': s.get('tags') or [],
                        'hostname': s.get('hostname'),
                    })
        except Exception:
            pass
    exit_code = None
    if str(data.get('ExecMainStatus', '')).isdigit():
        exit_code = int(data['ExecMainStatus'])
    return {
        'service': svc,
        'activeState': data.get('ActiveState', 'unknown'),
        'subState': data.get('SubState', 'unknown'),
        'result': data.get('Result') or None,
        'lastStartAt': data.get('ExecMainStartTimestamp') or None,
        'lastExitAt': data.get('ExecMainExitTimestamp') or None,
        'exitCode': exit_code,
        'journalTail': tail,
        'resticSnapshots': snaps,
    }

def collect_certs():
    base = pathlib.Path('/etc/letsencrypt/live')
    try:
        entries = sorted(base.iterdir())
    except FileNotFoundError:
        return []
    except OSError:
        ERRORS.add('certs')
        return []
    out = []
    now = datetime.datetime.now(datetime.timezone.utc)
    for d in entries:
        pem = d / 'fullchain.pem'
        try:
            if not pem.is_file():
                if d.is_dir():
                    ERRORS.add('certs')
                continue
        except OSError:
            ERRORS.add('certs')
            continue
        p = run(['openssl', 'x509', '-enddate', '-noout', '-in', str(pem)], 10)
        if p and p.returncode == 0 and '=' in p.stdout:
            raw = p.stdout.strip().split('=', 1)[1]
            try:
                dt = datetime.datetime.strptime(raw, '%b %d %H:%M:%S %Y %Z').replace(tzinfo=datetime.timezone.utc)
                days = int((dt - now).total_seconds() // 86400)
                out.append({'name': d.name, 'notAfter': dt.isoformat(), 'daysRemaining': days})
            except Exception:
                ERRORS.add('certs')
        else:
            ERRORS.add('certs')
    return out

uptime_sec = 0
try:
    with open('/proc/uptime') as f:
        uptime_sec = int(float(f.read().split()[0]))
except Exception:
    pass

containers = collect_docker(['docker'], 'root', None, OPTS.get('discover', True), OPTS.get('expected', []))
for rl in OPTS.get('rootless', []):
    user = rl.get('user')
    if not user:
        continue
    try:
        uid = pwd.getpwnam(user).pw_uid
        prefix = ['runuser', '-u', user, '--', 'env', 'XDG_RUNTIME_DIR=/run/user/' + str(uid), 'docker']
        containers.extend(collect_docker(prefix, 'rootless', user, OPTS.get('discover', True), rl.get('expected', [])))
    except Exception:
        ERRORS.add('docker.rootless')

payload = {
    'hostname': socket.gethostname(),
    'uptimeSec': uptime_sec,
    'cpu': collect_cpu(),
    'memory': collect_memory(),
    'disk': collect_disk(),
    'rebootRequired': os.path.exists('/var/run/reboot-required'),
    'containers': containers,
    'dockerDf': collect_docker_df(),
    'volumes': collect_volumes(OPTS.get('volumes', [])),
    'topProcesses': collect_top_processes(),
    'systemd': collect_systemd(OPTS.get('systemd', [])),
    'backup': collect_backup(OPTS.get('backup'), OPTS.get('includeRestic', False)),
    'certs': collect_certs(),
}
payload['collectionErrors'] = sorted(ERRORS)
print(json.dumps(payload))
`.trim();

export function buildRemoteCollectorCommand(opts: RemoteCollectorOptions): string {
  const scriptB64 = Buffer.from(REMOTE_COLLECTOR_PY, 'utf-8').toString('base64');
  const optsB64 = Buffer.from(JSON.stringify(opts), 'utf-8').toString('base64');
  return `python3 -c "import base64; exec(base64.b64decode('${scriptB64}').decode('utf-8'))" '${optsB64}'`;
}
