#!/bin/sh
set -eu
real_node=$(command -v node)
case "$real_node" in /*) ;; *) exit 1 ;; esac
mkdir -p /tmp/kb-probe-bin
ln -s "$real_node" /tmp/kb-probe-bin/real-node
cp /probe/node_shim.py /tmp/kb-probe-bin/node
chmod 755 /tmp/kb-probe-bin/node
set +e
python3 /usr/local/bin/kb-journey-runner
status=$?
set -e
# The tmpfs reports are inspected before container teardown and never exported.
python3 /probe/attest.py /summary /probe-output/install-proof.json "$status" >/dev/null 2>&1 || true
exit "$status"
