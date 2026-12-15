"""Install a test-only Compose overlay after candidate provenance has been verified."""
import json
from pathlib import Path
import subprocess
import sys

COMMIT = "29ac97a48fc467c681210fe096d4900c40667abc"
RUN = "49452074887"


def check_identity(actual, expected):
    if actual != expected:
        raise ValueError("candidate identity mismatch")


def prepare(candidate, probe, output):
    candidate, probe, output = (Path(p).resolve() for p in (candidate, probe, output))
    if output.is_relative_to(candidate) or probe.is_relative_to(candidate):
        raise ValueError("probe and output must be outside the candidate")
    actual = subprocess.check_output(["git", "-C", str(candidate), "rev-parse", "HEAD"], text=True).strip()
    check_identity(actual, COMMIT)
    owner = candidate / "e2e/compose-owner.sh"
    original = owner.read_text()
    marker = '  JOURNEY_COMPOSE=("${COMPOSE_OWNER_COMMAND[@]}" "${JOURNEY_COMPOSE_FILES[@]}")'
    if original.count(marker) != 1:
        raise ValueError("unexpected Compose owner")
    overlay = output.parent / "pnpm-probe-compose.json"
    if not output.is_dir() or not probe.is_dir():
        raise ValueError("probe directories missing")
    config = {"services": {"runner": {
        "entrypoint": ["/bin/sh", "/probe/start.sh"],
        "logging": {"driver": "none"},
        "environment": {"KB_JOURNEY_RUNNER_PATH": "/tmp/kb-probe-bin:/usr/local/bin:/usr/bin:/bin"},
        "volumes": [
            {"type": "bind", "source": str(probe), "target": "/probe", "read_only": True},
            {"type": "bind", "source": str(output), "target": "/probe-output"},
            {"type": "tmpfs", "target": "/summary"},
        ],
    }}}
    overlay.write_text(json.dumps(config))
    # Compose receives the overlay only for this disposable checkout.
    import shlex
    replacement = '  JOURNEY_COMPOSE_FILES+=(-f ' + shlex.quote(str(overlay)) + ')\n' + marker
    owner.write_text(original.replace(marker, replacement))


if __name__ == "__main__":
    prepare(*sys.argv[1:])
