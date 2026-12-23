# Fixed snapshots for Linux hosts

A root-owned systemd timer collects metrics on the host. The SSH account reads only the latest JSON file. The SSH key cannot select metrics or trigger a privileged refresh. Local and secured clients both need the SSH configuration on the machine running the plugin. The local CLI was verified against a live server. Remote team deployments and secured Studio sessions have not been tested.

## Files and ownership

- Install `snapshot.py` and the Python source exported as `REMOTE_COLLECTOR_PY` from `src/core/remote-script.ts` in `/usr/local/lib/kb-ops/` as `snapshot.py` and `metrics.py`. Use a root-owned directory with mode 0700 and files with mode 0600. Export the collector after building the plugin in this directory's parent with `node --input-type=module -e "import {REMOTE_COLLECTOR_PY} from './dist/core/remote-script.js'; process.stdout.write(REMOTE_COLLECTOR_PY)"`.
- Place a root-only `config.json` in that directory. The reader needs its own private primary group. Give `/var/lib/kb-ops` owner root and that group, mode 0750. Published snapshots use 0640, and the Restic cache belongs to root and group root. Restrict changes to scripts, directories and systemd units to administrators.
- Configure the units, paths and rootless users for the host. The example assumes a certificate inventory in `/etc/letsencrypt/live`. An empty inventory is reported as a collection issue. Omit `resticEnv` to skip Restic. If enabled, supply a root-only file with literal AWS and Restic settings. No shell substitution is performed.

```json
{
  "reader": "monitor",
  "resticEnv": "/root/.config/backup/restic.env",
  "metrics": {
    "discover": true,
    "expected": [],
    "rootless": [],
    "systemd": ["docker.service", "backup.timer"],
    "volumes": ["/var/lib/docker/volumes"],
    "backup": {"systemdService": "backup.service"}
  }
}
```

Install both unit files in /etc/systemd/system. Verify them with systemd-analyze, reload systemd, start kb-ops-snapshot.service and compare the resulting inventory with the host. Then enable kb-ops-snapshot.timer. It runs 90 seconds after each completion. Restic snapshot metadata is cached for 30 minutes. Raw healthcheck text, arbitrary logs, backup journal lines and Docker environment variables are excluded. The JSON contains infrastructure metadata including container names, service names, paths and certificate names. Treat it as private.

## Restrict SSH

Use a dedicated account without sudo, Docker access, writable privileged startup files or independent jobs. Check for existing sessions and supplementary groups. Use a shell without user startup hooks for non-interactive commands, such as /bin/dash on Ubuntu. Keep an independent administrative session available. Back up the current SSH configuration, shell and group membership first.

At the end of sshd_config, scope these directives to the dedicated account only. Replace monitor with the account name.

```text
Match User monitor
    ForceCommand /bin/cat /var/lib/kb-ops/snapshot.json
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    PermitTTY no
    PermitUserRC no
    DisableForwarding yes
    AllowAgentForwarding no
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
```

Verify the candidate with sshd -t and sshd -T -C for both accounts. Verify PermitUserEnvironment is disabled globally. Reload SSH and verify a new admin login. Confirm that arbitrary SSH commands return only the snapshot. Remove the monitoring account from the docker group, check that it has no remaining processes with old group permissions and verify socket access is denied. Set `ssh.forceCommand` to true for this host in the plugin. Test `kb ops status --host prod --fresh --json`, substituting your actual host ID.

A failed run leaves the previous snapshot on disk. Check service status and the snapshot timestamp. A snapshot older than five minutes is reported as stale. Partial snapshots report named collection errors. Do not expose raw logs to debug a missing metric.

## Recovery

Roll back a faulty collector by restoring the previous root-owned files and restarting the oneshot service. For SSH changes, compare the saved configuration with the live file, revert only the account-specific changes and validate with sshd -t before reloading. Verify a separate admin login before closing the original session. Keep Docker access revoked. To retire the collector, disable and stop its timer after switching or disabling monitoring.
