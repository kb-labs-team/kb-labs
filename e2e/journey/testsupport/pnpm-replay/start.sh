#!/bin/sh
set -eu
stage() {
  printf '%s\n' "$1" >> /probe-output/stages
}
stage runner_entry
if ! real_node=$(command -v node); then stage node_unavailable; exit 1; fi
case "$real_node" in /*) ;; *) stage node_unavailable; exit 1 ;; esac
if ! { mkdir -p /tmp/kb-probe-bin &&
       ln -s "$real_node" /tmp/kb-probe-bin/real-node &&
       cp /probe/node_shim.py /tmp/kb-probe-bin/node &&
       chmod 755 /tmp/kb-probe-bin/node; } >/dev/null 2>&1; then
  stage shim_setup_failed
  exit 1
fi
stage shim_ready
set +e
python3 /usr/local/bin/kb-journey-runner
status=$?
set -e
if [ "$status" -eq 0 ]; then stage runner_success; else stage runner_failure; fi
# The tmpfs reports are inspected before container teardown and never exported.
python3 /probe/attest.py /summary /probe-output/install-proof.json "$status" >/dev/null 2>&1 || true
exit "$status"
