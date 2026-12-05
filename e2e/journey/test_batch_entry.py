import ast
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from test_environment import isolated_environment
from scoreboard import build_scoreboard

REPO = Path(__file__).resolve().parents[2]
ENTRY_SHELL = shutil.which("dash") or "sh"


def _journey_step_line(source: str, step_name: str, case_id: str) -> int:
    """Resolve a declared step's current source line without pinning the fixture to line numbers."""
    tree = ast.parse((REPO / source).read_text(encoding="utf-8"), filename=source)
    matches = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        if node.func.attr != "step" or not node.args or not isinstance(node.args[0], ast.Constant):
            continue
        if node.args[0].value != step_name:
            continue
        cases = next((keyword.value for keyword in node.keywords if keyword.arg == "cases"), None)
        if isinstance(cases, (ast.List, ast.Tuple)) and any(
            isinstance(item, ast.Constant) and item.value == case_id for item in cases.elts
        ):
            matches.append(node.lineno)
    if len(matches) != 1:
        raise AssertionError(f"expected one {step_name!r} declaration for {case_id}, found {matches}")
    return matches[0]


class JourneyBatchEntryTests(unittest.TestCase):
    def test_runner_launch_passes_completion_owners_for_its_selector(self):
        source = (REPO / "e2e/journey/run.sh").read_text(encoding="utf-8")
        launch = source[source.index("run_journey() {"):source.index("\nRUN_INDEX=0")]
        result = subprocess.run(["bash", "-c", launch + r'''
set -eu
journey_compose() {
  local scope=unset registry=inherited arg
  for arg in "$@"; do
    case "$arg" in
      KB_JOURNEY_SELECTED_COMPLETION_OWNERS=*) scope="${arg#*=}" ;;
      KB_JOURNEY_MARKETPLACE_REGISTRY_URL=) registry=isolated ;;
    esac
  done
  printf '%s %s %s\n' "$KB_JOURNEY_RUNNER_SELECTOR" "$scope" "$registry" >&2
  printf 'runner-id\n'
}
start_container_monitor() { :; }
start_project_container_monitors() { :; }
docker() { printf '0\n'; }
RUN_INDEX=0
status=0
selection_json='{"selectedOwningStepsByRunner":{"service-local:explore":{"workflow owner":["S-002.1"]}}}'
run_journey agent:commit agent commit default
run_journey service-local:explore agent explore default
selection_json=''
COMPOSE_PROFILES=marketplace-registry
run_journey service-local:explore agent explore default
run_journey service-marketplace-registry:local agent explore default marketplace-registry
exit "$status"
'''], check=True, capture_output=True, text=True)
        self.assertEqual(result.stderr.splitlines(), [
            "agent:commit {} inherited",
            'service-local:explore {"workflow owner":["S-002.1"]} inherited',
            "service-local:explore unset isolated",
            "service-marketplace-registry:local unset inherited",
        ])

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="journey-batch-entry-")
        self.root = Path(self.temporary.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        (self.root / "e2e/journey").mkdir(parents=True)
        (self.root / "e2e/scripts").mkdir(parents=True)
        (self.root / "e2e/scripts/pack-extras.json").write_text(
            '[{"directory":"e2e/journey/fixtures/analytics-emitter"}]\n', encoding="utf-8")
        declared_extra = self.root / "e2e/journey/fixtures/analytics-emitter/dist"
        declared_extra.mkdir(parents=True)
        (declared_extra / "manifest.js").write_text("export const manifest = {};\n", encoding="utf-8")
        unlisted_extra = self.root / "e2e/journey/fixtures/unlisted/dist"
        unlisted_extra.mkdir(parents=True)
        (unlisted_extra / "manifest.js").write_text("export const manifest = {};\n", encoding="utf-8")
        (self.root / "core/fixture/dist").mkdir(parents=True)
        (self.root / "pnpm-workspace.yaml").write_text("packages: []\n")
        (self.root / "package.json").write_text('{"name":"journey-fixture","private":true}\n')
        (self.root / "core/fixture/package.json").write_text('{"name":"fixture-build-output","private":true}\n')
        (self.root / "prompts").mkdir()
        (self.root / "tools/kb-devkit").mkdir(parents=True)
        (self.root / "scripts/ci").mkdir(parents=True)
        shutil.copy2(REPO / "e2e/journey/batch.sh", self.root / "e2e/journey/batch.sh")
        shutil.copy2(REPO / "e2e/journey/candidate_archive.py", self.root / "e2e/journey/candidate_archive.py")
        shutil.copy2(REPO / "e2e/journey/batch_summary.py", self.root / "e2e/journey/batch_summary.py")
        shutil.copy2(REPO / "e2e/journey/dispatch_registry.py", self.root / "e2e/journey/dispatch_registry.py")
        shutil.copy2(REPO / "e2e/journey/invocations.py", self.root / "e2e/journey/invocations.py")
        shutil.copy2(REPO / "e2e/journey/journey_values.py", self.root / "e2e/journey/journey_values.py")
        shutil.copy2(REPO / "e2e/journey/journey_resources.py", self.root / "e2e/journey/journey_resources.py")
        shutil.copy2(REPO / "e2e/journey/redaction.py", self.root / "e2e/journey/redaction.py")
        shutil.copy2(REPO / "e2e/journey/jsonl.py", self.root / "e2e/journey/jsonl.py")
        shutil.copy2(REPO / "e2e/journey/scoreboard_contract.py", self.root / "e2e/journey/scoreboard_contract.py")
        shutil.copy2(REPO / "e2e/journey/scoreboard.py", self.root / "e2e/journey/scoreboard.py")
        shutil.copy2(REPO / "e2e/journey/journey_dependencies.py", self.root / "e2e/journey/journey_dependencies.py")
        shutil.copytree(REPO / "docs/qa/scenarios", self.root / "docs/qa/scenarios")
        shutil.copy2(REPO / "e2e/journey/preflight.sh", self.root / "e2e/journey/preflight.sh")
        shutil.copy2(REPO / "e2e/journey/tee-stage.sh", self.root / "e2e/journey/tee-stage.sh")
        shutil.copy2(REPO / "scripts/ci/journey-batch-selection.mjs", self.root / "scripts/ci/journey-batch-selection.mjs")
        shutil.copy2(REPO / "e2e/journey/prepare-candidate.sh", self.root / "e2e/journey/prepare-candidate.sh")
        shutil.copy2(
            REPO / "e2e/scripts/check-frozen-lockfile.sh",
            self.root / "e2e/scripts/check-frozen-lockfile.sh",
        )
        shutil.copy2(REPO / "e2e/scripts/build-pack-extras.mjs", self.root / "e2e/scripts/build-pack-extras.mjs")
        self.calls = self.root / "calls.log"
        import json
        self.scoreboard_fixtures = {}
        for mode in ("local", "secured"):
            catalog = self.root / f"catalog-{mode}"
            reports = self.root / f"reports-{mode}"
            catalog.mkdir()
            reports.mkdir()
            scoreboard = build_scoreboard(reports, catalog, [mode])
            fixture = self.root / f"scoreboard-{mode}.json"
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")
            self.scoreboard_fixtures[mode] = fixture
        self._script(self.root / "e2e/journey/run.sh", '''#!/bin/sh
printf 'journey %s %s\\n' "$KB_JOURNEY_ONLY" "$*" >> "$CALLS"
if [ "$*" = "--down" ] && [ "${FAIL_RESET:-}" = 1 ]; then
  printf 'reset failure fixture\\n' >&2
  exit 8
fi
if [ "$*" = "--down" ] && [ "${BLOCK_RESET:-}" = 1 ]; then
  printf 'ready\\n' >&"$READY_FD"
  cat "$BLOCK_FIFO"
fi
mode="${KB_JOURNEY_SELECTION_MODE:-}"
if [ -z "$mode" ]; then
  case "$KB_JOURNEY_ONLY" in
    service-local:explore*) mode=local ;;
    service-secured:explore*|service-marketplace-registry:secured*) mode=secured ;;
    *) mode=reset ;;
  esac
fi
if [ -n "$KB_JOURNEY_ONLY" ] && [ ! -s "$ROOT/core/fixture/dist/index.js" ]; then
  printf 'candidate build artifact missing\\n' >&2
  exit 10
fi
if [ -n "${KB_JOURNEY_CASES:-}" ]; then
  printf 'cases %s\\n' "$KB_JOURNEY_CASES" >> "$CALLS"
  if [ "${OMIT_SELECTED_EVIDENCE:-}" != "$mode" ]; then
  "$PYTHON" - "$REPORTS/selection-plan.json" "$mode" <<'PY'
import json, os, sys
plan = json.load(open(sys.argv[1], encoding="utf-8"))
claims = sorted(plan["steps"])
report = {"case_run": {"mode": sys.argv[2], "claims": [
    {"claimId": claim, "status": "PASS"} for claim in claims]}, "steps": [
    {"name": name, "mode": sys.argv[2], "status": "PASS", "cases": owner_claims}
    for name, owner_claims in plan["selectedOwningSteps"].items()]}
sys.path.insert(0, os.path.join(os.environ["ROOT"], "e2e/journey"))
from dispatch_registry import RUNNERS, installer_case_report_name, service_report_name
for selector in plan["runners"]:
    runner = RUNNERS[selector]
    for filename in (installer_case_report_name(sys.argv[2], runner.front_door, runner.scenario,
                                               runner.variant, selector),
                     service_report_name(sys.argv[2], selector)):
        with open(os.path.join(os.environ["REPORTS"], filename), "w", encoding="utf-8") as output:
            json.dump(report, output)
PY
  fi
fi
mkdir -p "$REPORTS"
if [ "${OMIT_SCOREBOARD:-}" != "$mode" ]; then
  case "$mode" in
    local) cp "$SCOREBOARD_LOCAL" "$REPORTS/case-scoreboard.json" ;;
    secured) cp "$SCOREBOARD_SECURED" "$REPORTS/case-scoreboard.json" ;;
  esac
fi
printf '%s report\\n' "$mode" > "$REPORTS/$mode.json"
if [ "$mode" = "${FAIL_MODE:-}" ] && [ ! -f "$ATTEMPT_MARKER" ]; then
  : > "$ATTEMPT_MARKER"
  if [ "${FAIL_KIND:-infra}" = infra ]; then
    printf 'failed to solve: fixture image failure\\n'
  else
    printf 'journey assertion failed\\n'
  fi
  exit 1
fi
exit 0
''')
        self._script(self.root / "e2e/journey/prepare-candidate.sh", '''#!/bin/sh
printf 'candidate\\n' >> "$CALLS"
if [ "${FAIL_CANDIDATE:-}" = 1 ]; then printf 'candidate failure fixture\\n'; exit 9; fi
mkdir -p "$ROOT/.journey/runner-inputs" "$ROOT/e2e/packages" "$ROOT/core/fixture/dist"
printf 'built artifact\\n' > "$ROOT/core/fixture/dist/index.js"
printf 'runner input\\n' > "$ROOT/.journey/runner-inputs/fixture.txt"
printf 'candidate package\\n' > "$ROOT/e2e/packages/candidate.tgz"
exit 0
''')
        self._script(self.bin / "node", '''#!/bin/sh
case "$*" in
  *journey-batch-selection.mjs*) exec "$REAL_NODE" "$@" ;;
esac
case "$*" in
  *scripts/ci/run-remote-stage.mjs*)
    "$REMOTE_DEVKIT_EXECUTABLE" > "$REMOTE_STAGE_LOG" 2>&1
    result=$?
    cat "$REMOTE_STAGE_LOG"
    exit "$result"
    ;;
esac
case "$*" in
  *build-pack-extras.mjs*) exit 0 ;;
esac
case "$*" in
  *--build-outputs*)
    printf 'build-output-check\\n' >> "$CALLS"
    if [ "${FAIL_OUTPUT_CHECK:-}" = 1 ]; then
      printf 'preflight fixture failed\\n'
      exit 1
    fi
    exit 0
    ;;
esac
exit 2
''')
        self._script(self.bin / "corepack", '''#!/bin/sh
exit 0
''')
        self._script(self.bin / "python3", '''#!/bin/sh
printf 'unit\\n' >> "$CALLS"
if [ "${FAIL_UNIT:-}" = 1 ]; then
  printf 'unit failure fixture\\n'
  exit 1
fi
exit 0
''')
        self._script(self.bin / "batch-python", f'''#!/bin/sh
case "$1" in
  *select_from_cases.py)
    if [ "${{2:-}}" = "--claim-step-ids-for-area" ]; then
      [ "${{3:-}}" = marketplace ] || exit 2
      case "${{4:-}}" in
        local) printf '%s\\n' "${{AREA_CLAIMS_LOCAL:-S-268.1,S-268.2}}" ;;
        secured) printf '%s\\n' "${{AREA_CLAIMS_SECURED:-S-268.1,S-268.2}}" ;;
        *) exit 2 ;;
      esac
      exit 0
    fi
    if [ "${{2:-}}" = "--uncovered-step-ids-for-area" ]; then
      [ "${{3:-}}" = marketplace ] || exit 2
      case "${{4:-}}" in
        local) printf '%s\\n' "${{AREA_UNCOVERED_LOCAL:-S-026.1}}" ;;
        secured) printf '%s\\n' "${{AREA_UNCOVERED_SECURED:-S-026.1}}" ;;
        *) exit 2 ;;
      esac
      exit 0
    fi
    mode="$KB_JOURNEY_SELECTION_MODE"
    case "$mode" in local) runners="${{SELECTED_RUNNERS_LOCAL:-[]}}" ;; secured) runners="${{SELECTED_RUNNERS_SECURED:-[]}}" ;; *) exit 2 ;; esac
    SELECTED_RUNNERS="$runners" "{sys.executable}" -c 'import json,os; tokens=[x.strip() for x in os.environ["KB_JOURNEY_CASES"].split(",") if x.strip()]; claims=[x if "." in x else x+".1" for x in tokens]; mode=os.environ["KB_JOURNEY_SELECTION_MODE"]; runners=json.loads(os.environ["SELECTED_RUNNERS"]); runners=["service-marketplace-registry:"+mode if r=="marketplace-registry" else r for r in runners]; owners={{"selected owner":claims}}; print(json.dumps({{"selection":tokens,"steps":claims,"prerequisiteSteps":[],"selectedOwningSteps":owners,"selectedClaimOwners":owners,"selectedOwningStepsByRunner":{{r:owners for r in runners}},"runners":runners}}))'
    ;;
  *) exec "{sys.executable}" "$@" ;;
esac
''')
        self._script(self.bin / "go", '''#!/bin/sh
{
  printf 'go build'
  for arg in "$@"; do
    [ "$arg" = "-trimpath" ] && printf ' -trimpath'
  done
  printf '\n'
} >> "$CALLS"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift
    cat > "$1" <<'SCRIPT'
#!/bin/sh
printf 'build\\n' >> "$CALLS"
if [ "${FAIL_AFFECTED_BUILD:-}" = 1 ]; then
  printf 'affected build fixture failure\\n'
  exit 1
fi
exit 0
SCRIPT
    chmod +x "$1"
    exit 0
  fi
  shift
done
exit 2
''')
        self._script(self.bin / "git", '''#!/bin/sh
[ "$1 $2" = "rev-parse HEAD" ] && { echo deadbeef; exit 0; }
if [ "$1" = "-C" ] && [ "$3 $4 $5" = "rev-parse --short HEAD" ]; then
  echo deadbee
  exit 0
fi
if [ "$1 $2 $3" = "rev-parse --verify --quiet" ]; then
  [ "${MISSING_BASE_REF:-}" = "$4" ] && exit 1
  echo deadbeef
  exit 0
fi
exit 2
''')
        self._script(self.bin / "pnpm", '''#!/bin/sh
[ "$*" = "-r list --depth -1 --parseable" ] || exit 2
printf '%s\\n' "$ROOT" "$ROOT/core/fixture"
''')
        real_tar = shutil.which("tar")
        self._script(self.bin / "tar", '''#!/bin/sh
if [ "${FAIL_TAR:-}" = 1 ]; then
  printf 'archive failure fixture\\n' >&2
  exit 4
fi
exec "$REAL_TAR" "$@"
''')
        self.env = {
            **isolated_environment(
                Path(self.root / "home"), self.bin,
                required_tools=("git", "dirname", "mkdir", "mktemp", "date", "rm", "cat", "cp", "grep", "env", "chmod", "mv", "node", "bash", "tar", "tee", "sort"),
            ),
            "CALLS": str(self.calls),
            "REPORTS": str(self.root / ".journey/reports"),
            "ATTEMPT_MARKER": str(self.root / "first-attempt"),
            "BLOCK_FIFO": str(self.root / "reset.fifo"),
            "KB_DEVKIT_BASE_REF": "origin/master",
            "ROOT": str(self.root),
            "BATCH_PYTHON": str(self.bin / "batch-python"),
            "PYTHON": sys.executable,
            "BATCH_SELECTION": "full",
            "REAL_TAR": real_tar,
            "REAL_NODE": shutil.which("node") or "node",
            "SCOREBOARD_LOCAL": str(self.scoreboard_fixtures["local"]),
            "SCOREBOARD_SECURED": str(self.scoreboard_fixtures["secured"]),
        }
        Path(self.env["REPORTS"]).mkdir(parents=True)

    def tearDown(self):
        self.temporary.cleanup()

    def _script(self, path, contents):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)
        path.chmod(0o755)

    # case: S-262.1
    def test_tee_stage_streams_output_and_preserves_command_exit_status(self):
        log = self.root / "stage.log"
        result = subprocess.run(
            [str(self.root / "e2e/journey/tee-stage.sh"), str(log), "fixture stage",
             sys.executable, "-c", "print('live fixture output'); raise SystemExit(9)"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )

        self.assertEqual(result.returncode, 9, result.stderr + result.stdout)
        self.assertIn("fixture stage started", result.stdout)
        self.assertIn("live fixture output", result.stdout)
        self.assertIn("fixture stage finished: exit 9", result.stdout)
        self.assertEqual(log.read_text(), result.stdout)

    def _run(self, mode="", failure_kind="infra", missing_base_ref="", fail_build=False):
        env = dict(self.env)
        if mode:
            env["FAIL_MODE"] = mode
            env["FAIL_KIND"] = failure_kind
        if missing_base_ref:
            env["KB_DEVKIT_BASE_REF"] = missing_base_ref
            env["MISSING_BASE_REF"] = missing_base_ref + "^{commit}"
        if fail_build:
            env["FAIL_AFFECTED_BUILD"] = "1"
        return subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    def test_mode_without_scoreboard_fails_with_entry_cause(self):
        import json
        env = dict(self.env, OMIT_SCOREBOARD="local")
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root, env=env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("produced no case scoreboard", result.stderr)
        self.assertIn("entry exited with 0", result.stderr)
        metadata = json.loads((self.root / "out/.artifact-local/local/batch-metadata.json").read_text())
        self.assertEqual(metadata["result"], "FAIL")
        self.assertIn("mode produced no case scoreboard", metadata["failureReason"])

    # case: S-262.8
    def test_partial_batch_dispatches_the_selected_claim_owner(self):
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        env = dict(self.env, SELECTED_RUNNERS_LOCAL='["agent:commit"]')

        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", "S-010,S-011"],
            cwd=self.root, env=env, text=True, capture_output=True, check=False,
        )

        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        calls = self.calls.read_text().splitlines()
        self.assertIn("journey agent:commit --no-build", calls)
        self.assertIn("cases S-010,S-011", calls)

    # case: S-262.8
    def test_partial_batch_dispatches_multiple_owners_in_the_same_mode(self):
        import json
        local_scoreboard = json.loads(self.scoreboard_fixtures["local"].read_text())
        local_scoreboard["selection"] = ["S-187.11"]
        self.scoreboard_fixtures["local"].write_text(json.dumps(local_scoreboard), encoding="utf-8")
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        env = dict(self.env, SELECTED_RUNNERS_LOCAL='["agent:commit","service-local:explore"]')

        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", "S-187.11"],
            cwd=self.root, env=env, text=True, capture_output=True, check=False,
        )

        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("journey agent:commit,service-local:explore --no-build",
                      self.calls.read_text().splitlines())
        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--cases", "S-187.11"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_SECURED="[]"),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", "S-187.11"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(summary.returncode, 0)
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertIn("local: PASS (partial evidence; no gate verdict)", rendered)
        self.assertIn("secured: no selected claims in this mode", rendered)
        self.assertIn("- Result: PARTIAL", rendered)

    # case: S-262.8
    def test_partial_case_set_split_across_modes_stays_partial_in_summary(self):
        import json
        for fixture in self.scoreboard_fixtures.values():
            scoreboard = json.loads(fixture.read_text())
            scoreboard["selection"] = ["S-045.4", "S-045.5"]
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        local = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", "S-045.4,S-045.5"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["service-local:explore"]'),
            text=True, capture_output=True, check=False,
        )
        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--cases", "S-045.4,S-045.5"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_SECURED='["service-secured:explore"]'),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(local.returncode, 0, local.stderr + local.stdout)
        self.assertEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        calls = self.calls.read_text().splitlines()
        self.assertIn("journey service-local:explore --no-build", calls)
        self.assertIn("journey service-secured:explore --no-build", calls)
        self.assertIn("cases S-045.4,S-045.5", calls)

        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", "S-045.4,S-045.5"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(summary.returncode, 0)
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertIn("- Result: PARTIAL", rendered)
        self.assertIn("Partial evidence is iteration-only and cannot produce a gate verdict.", rendered)

    # case: S-262.8
    def test_explicit_empty_case_selection_is_refused_without_running_a_batch(self):
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        calls_before = self.calls.read_text().splitlines()

        for empty_selection in ("", "   "):
            with self.subTest(selection=repr(empty_selection)):
                result = subprocess.run(
                    [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
                     str(producer), str(self.root / "local-artifact"), "--cases", empty_selection],
                    cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
                )

                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertIn("--cases requires at least one case or step ID", result.stderr)
                self.assertIn("next: node ./cli/bin/dist/bin.js qa cases list --json", result.stderr)
                self.assertEqual(self.calls.read_text().splitlines(), calls_before,
                                 "an empty selection must not start a mode runner")

    # case: S-262.8
    def test_mode_without_selected_claims_is_reported_as_partial_evidence(self):
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        local = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", "S-010"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["agent:commit"]'),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(local.returncode, 0, local.stderr + local.stdout)
        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--cases", "S-010"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_SECURED="[]"),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        self.assertIn("no selected claims in this mode", secured.stdout)
        self.assertFalse((self.root / "secured-artifact/secured/case-scoreboard.json").exists())
        self.assertNotIn("journey  --no-build", self.calls.read_text())

        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", "S-010"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )

        self.assertNotEqual(summary.returncode, 0)
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertIn("secured: no selected claims in this mode", rendered,
                      summary.stderr + summary.stdout + rendered)
        self.assertIn("Partial evidence is iteration-only and cannot produce a gate verdict.", rendered)

    # case: S-262.1
    def test_entry_runs_product_steps_in_order_and_exports_both_modes(self):
        result = self._run()
        unit_log = (self.root / "out/shared/unit.log")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout + self.calls.read_text()
                         + (unit_log.read_text() if unit_log.exists() else "unit log missing\n"))
        self.assertNotIn("not found", result.stderr)
        calls = self.calls.read_text().splitlines()
        self.assertEqual(calls, [
            "journey  --down",
            "go build -trimpath",
            "build",
            "build-output-check",
            "candidate",
            "unit",
            "journey service-local:explore,service-marketplace-registry:local --no-build",
            "journey service-marketplace-registry:secured,service-secured:explore --no-build",
        ])
        self.assertIn("- Result: PASS", (self.root / "out/shared/summary.md").read_text())
        self.assertTrue((self.root / "out/local/local.json").is_file())
        self.assertTrue((self.root / "out/secured/secured.json").is_file())
        for stage_log in ("reset.log", "build.log", "release-build-output-check.log", "unit.log", "candidate.log"):
            self.assertTrue((self.root / "out/shared" / stage_log).is_file(), stage_log)
        for mode in ("local", "secured"):
            self.assertTrue((self.root / f"out/{mode}/batch.log").is_file())
        self.assertIn("deadbeef", (self.root / "out/shared/run.json").read_text())
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("- Commit: `deadbeef`", summary)
        self.assertIn("- Baseline: `j28`", summary)
        self.assertIn("- Build base: `origin/master`", summary)
        self.assertEqual([line for line in summary.splitlines() if line.startswith("- Result:")], ["- Result: PASS"])
        import json
        for mode in ("local", "secured"):
            metadata = json.loads((self.root / f"out/{mode}/batch-metadata.json").read_text())
            self.assertEqual(metadata["mode"], mode)
            self.assertEqual(metadata["result"], "PASS")
            self.assertEqual(set(metadata["stageDurationsSeconds"]), {
                "reset", "build", "unit", "candidate", "local", "secured", "total",
            })
            self.assertTrue(all(isinstance(value, int) and value >= 0
                                for value in metadata["stageDurationsSeconds"].values()))

    # case: S-262.2
    def test_secured_product_failure_is_reported_non_gating_and_keeps_batch_green(self):
        result = self._run("secured", failure_kind="product")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("secured: FAIL (non-gating for Release 1)", summary)
        self.assertIn("- Result: PASS", summary)
        import json
        self.assertEqual(json.loads((self.root / "out/secured/batch-metadata.json").read_text())["result"], "FAIL")

    # case: S-262.2
    def test_secured_mode_job_exits_successfully_after_recording_non_gating_product_failure(self):
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact")],
            cwd=self.root,
            env={**self.env, "FAIL_MODE": "secured", "FAIL_KIND": "product"},
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        mode_dir = self.root / "secured-artifact/secured"
        self.assertIn("Result: FAIL (non-gating for Release 1)", (mode_dir / "batch.log").read_text())
        import json
        self.assertEqual(json.loads((mode_dir / "batch-metadata.json").read_text())["result"], "FAIL")

    # case: S-262.16
    def test_selected_secured_runner_crash_fails_the_mode_and_partial_summary(self):
        import json

        selected = "S-268.1,S-268.2"
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env,
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)

        local = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", selected],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["service-marketplace-registry:local"]'),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(local.returncode, 0, local.stderr + local.stdout)

        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--cases", selected],
            cwd=self.root,
            env={**self.env, "SELECTED_RUNNERS_SECURED": '["service-marketplace-registry:secured"]',
                 "FAIL_MODE": "secured", "FAIL_KIND": "product"},
            text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        secured_metadata = json.loads(
            (self.root / "secured-artifact/secured/batch-metadata.json").read_text())
        self.assertEqual(secured_metadata["result"], "FAIL")
        self.assertEqual(secured_metadata["requestedSelection"], ["S-268.1", "S-268.2"])

        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", selected],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertNotEqual(summary.returncode, 0, summary.stderr + rendered)
        self.assertIn("secured=[S-268.1, S-268.2]", rendered)
        self.assertIn("- Result: PARTIAL", rendered)
        self.assertNotIn("- Result: PASS", rendered)

    # case: S-262.17
    def test_selected_mode_gate_validates_release_contract_before_bypassing_mode_gate(self):
        import json
        mode_dir = self.root / "secured-gate-input"
        mode_dir.mkdir()
        scoreboard = json.loads(self.scoreboard_fixtures["secured"].read_text())
        scoreboard["releaseGate"] = {"modes": []}
        (mode_dir / "case-scoreboard.json").write_text(json.dumps(scoreboard), encoding="utf-8")

        result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"), "mode-gating",
             str(mode_dir), "secured", str(self.root / "producer"), str(self.root / "out"), "S-268.1"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )

        self.assertEqual(result.returncode, 2, result.stderr + result.stdout)
        self.assertIn("releaseGate.modes must equal ['local']; got []", result.stderr)

    # case: S-262.17
    def test_zero_exit_with_empty_selected_scoreboard_fails_the_mode(self):
        import json
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        stale_mode = self.root / "secured-empty-evidence/secured"
        stale_mode.mkdir(parents=True)
        (stale_mode / "selection-plan.json").write_text(
            '{"selectedOwningSteps":{"selected owner":["S-268.1"]}}', encoding="utf-8")
        (stale_mode / "service-secured.json").write_text(
            '{"case_run":{"mode":"secured","claims":[{"claimId":"S-268.1","status":"PASS"}]},'
            '"steps":[{"name":"selected owner","mode":"secured","status":"PASS","cases":["S-268.1"]}]}',
            encoding="utf-8")
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-empty-evidence"), "--cases", "S-268.1"],
            cwd=self.root,
            env={**self.env, "SELECTED_RUNNERS_SECURED": '["service-marketplace-registry:secured"]',
                 "OMIT_SELECTED_EVIDENCE": "secured"},
            text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("selected owning-step evidence is missing", result.stderr + result.stdout)
        metadata = json.loads(
            (self.root / "secured-empty-evidence/secured/batch-metadata.json").read_text())
        self.assertEqual(metadata["result"], "FAIL")

    # case: S-262.17
    def test_selected_mode_requires_raw_owning_step_and_claim_evidence(self):
        from batch_summary import selected_owners_have_evidence
        mode_dir = self.root / "selected-evidence"
        mode_dir.mkdir()
        plan = {"steps": ["S-268.1"], "prerequisiteSteps": [],
                "selectedClaimOwners": {"publish package": ["S-268.1"]},
                "runners": ["service-marketplace-registry:secured"],
                "selectedOwningStepsByRunner": {
                    "service-marketplace-registry:secured": {"publish package": ["S-268.1"]}}}
        (mode_dir / "selection-plan.json").write_text(__import__("json").dumps(plan), encoding="utf-8")
        report = {"case_run": {"mode": "secured", "claims": [
            {"claimId": "S-268.1", "status": "PASS"}]}, "steps": [
                {"name": "publish package", "mode": "secured", "status": "PASS", "cases": ["S-268.1"]}]}
        (mode_dir / "service-secured.json").write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "secured"))
        owner_report_path = mode_dir / "service-secured-marketplace-registry.json"
        owner_report_path.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertTrue(selected_owners_have_evidence(mode_dir, "secured"))
        report["case_run"]["claims"] = [
            {"claimId": "S-268.1", "kind": "journey", "status": "PASS"},
            {"claimId": "S-268.1", "kind": "e2e", "status": "FAIL"},
        ]
        owner_report_path.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertTrue(selected_owners_have_evidence(mode_dir, "secured"))
        report["case_run"]["claims"] = [
            {"claimId": "S-268.1", "kind": "e2e", "status": "PASS"},
        ]
        owner_report_path.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "secured"))
        report["case_run"]["claims"] = [{"claimId": "S-268.1", "status": "PASS"}]
        report["steps"] = []
        owner_report_path.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "secured"))

    def test_marketplace_release_plan_keeps_registry_and_npm_runner_evidence_separate(self):
        import json

        from batch_summary import selected_owners_have_evidence
        from dispatch_registry import service_report_name
        from select_from_cases import selection_from_coverage, selectors_from_coverage

        rows = [
            ("S-010.8", "e2e/journey/marketplace_steps.py",
             "install npm plugin with dependency from configured npm source"),
            ("S-010.9", "e2e/journey/runner.py",
             "Studio and CLI use the signed Marketplace Registry across a host restart"),
        ]
        for mode in ("local", "secured"):
            with self.subTest(mode=mode):
                coverage = [{"mode": mode, "cases": [
                    {"id": step.split(".")[0], "status": "active", "release": True, "steps": [
                        {"stepId": step, "claims": [{"kind": "journey", "source": source,
                                                     "line": _journey_step_line(source, name, step)}]},
                    ]} for step, source, name in rows
                ]}]
                registry_selector = f"service-marketplace-registry:{mode}"
                service_selector = f"service-{mode}:explore"
                self.assertIn(registry_selector, selectors_from_coverage(coverage))
                plan = selection_from_coverage(coverage, ",".join(step for step, _, _ in rows),
                                               mode=mode, requested_runners="")
                self.assertEqual(set(plan["runners"]), {service_selector, registry_selector})
                directory = self.root / mode
                directory.mkdir()
                (directory / "selection-plan.json").write_text(json.dumps(plan))
                for selector in (service_selector, registry_selector):
                    for owner, claims in plan["selectedOwningStepsByRunner"][selector].items():
                        report = {
                            "case_run": {"mode": mode, "claims": [
                                {"claimId": claim, "status": "PASS"} for claim in claims],
                            },
                            "steps": [{"name": owner, "mode": mode, "status": "PASS", "cases": claims}],
                        }
                        (directory / service_report_name(mode, selector)).write_text(json.dumps(report))
                self.assertTrue(selected_owners_have_evidence(directory, mode))
                (directory / service_report_name(mode, registry_selector)).unlink()
                self.assertFalse(selected_owners_have_evidence(directory, mode))

    # case: S-262.17
    def test_selected_owner_placeholder_is_ignored_only_for_the_unassigned_runner(self):
        from batch_summary import selected_owners_have_evidence
        import json

        mode_dir = self.root / "selected-owner-runner-placeholder"
        mode_dir.mkdir()
        owner = "Studio dashboard with empty project registry"
        claim = "S-120.1"
        assigned = "service-local:explore"
        unassigned = "agent:commit"
        plan = {
            "steps": [claim],
            "runners": [assigned, unassigned],
            "prerequisiteSteps": [],
            "selectedClaimOwners": {owner: [claim]},
            "selectedOwningStepsByRunner": {
                assigned: {owner: [claim]},
                unassigned: {},
            },
        }
        (mode_dir / "selection-plan.json").write_text(json.dumps(plan), encoding="utf-8")
        owner_report = {
            "case_run": {"mode": "local", "claims": [{"claimId": claim, "status": "PASS"}]},
            "steps": [{"name": owner, "mode": "local", "status": "PASS", "cases": [claim]}],
        }
        placeholder = {
            "case_run": {"mode": "local", "claims": []},
            "steps": [{
                "name": owner, "mode": "local", "status": "SKIPPED", "cases": [claim],
                "message": f"registered for runner(s) {assigned}; this execution used {unassigned}",
            }],
        }
        owner_path = mode_dir / "service-local.json"
        other_path = mode_dir / "installer-case-local-agent-commit-default.json"
        owner_path.write_text(json.dumps(owner_report), encoding="utf-8")
        other_path.write_text(json.dumps(placeholder), encoding="utf-8")
        self.assertTrue(selected_owners_have_evidence(mode_dir, "local"))

        nonowner_failure = {"case_run": {"mode": "local", "claims": []}, "steps": [{
            "name": owner, "mode": "local", "status": "FAIL", "cases": [claim]}]}
        other_path.write_text(json.dumps(nonowner_failure), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))
        other_path.write_text(json.dumps(placeholder), encoding="utf-8")
        self.assertTrue(selected_owners_have_evidence(mode_dir, "local"))

        # A dispatch placeholder cannot replace the assigned owner's direct PASS.
        owner_path.unlink()
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

        owner_path.write_text(json.dumps(owner_report), encoding="utf-8")
        placeholder["steps"][0]["message"] = (
            "registered for runner(s) unrelated:runner; this execution used agent:commit")
        other_path.write_text(json.dumps(placeholder), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

        # A PASS moved into a non-owner report cannot stand in for owner evidence.
        wrong_source = dict(owner_report)
        owner_path.unlink()
        other_path.write_text(json.dumps(wrong_source), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

        # Even a matching placeholder is invalid when it comes from its owner file.
        owner_path.write_text(json.dumps(placeholder), encoding="utf-8")
        placeholder["steps"][0]["message"] = (
            f"registered for runner(s) {assigned}; this execution used {assigned}")
        owner_path.write_text(json.dumps(placeholder), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

        plan["runners"] = ["unknown:selector"]
        (mode_dir / "selection-plan.json").write_text(json.dumps(plan), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

        plan["runners"] = [assigned, "service-marketplace-registry:local"]
        plan["selectedOwningStepsByRunner"] = {assigned: {owner: [claim]}}
        (mode_dir / "selection-plan.json").write_text(json.dumps(plan), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

        placeholder["steps"][0]["status"] = "FAIL"
        other_path.write_text(json.dumps(placeholder), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

    # case: S-262.17
    def test_real_s268_selection_plan_checks_prerequisite_by_name_and_owner_by_claim(self):
        from batch_summary import selected_owners_have_evidence
        from select_from_cases import selection_from_coverage
        coverage = [{"mode": "local", "cases": [{"id": "S-268", "status": "active", "steps": [{
            "stepId": "S-268.1", "claims": [{"kind": "journey",
                "source": "e2e/journey/marketplace_steps.py", "line": _journey_step_line(
                    "e2e/journey/marketplace_steps.py", "verify Commit Registry signature and provenance", "S-268.1"
                )}]}]}]}]
        plan = selection_from_coverage(coverage, "S-268.1", mode="local", requested_runners="")
        self.assertEqual(plan["selectedClaimOwners"], {
            "verify Commit Registry signature and provenance": ["S-268.1"]})
        self.assertIn("publish and install Commit through Registry", plan["prerequisiteSteps"])
        mode_dir = self.root / "real-selected-plan"
        mode_dir.mkdir()
        (mode_dir / "selection-plan.json").write_text(__import__("json").dumps(plan), encoding="utf-8")
        report = {"case_run": {"mode": "local", "claims": [
            {"claimId": "S-268.1", "status": "PASS"}]}, "steps": [
                {"name": "publish and install Commit through Registry", "mode": "local",
                 "status": "PASS", "cases": []},
                {"name": "verify Commit Registry signature and provenance", "mode": "local",
                 "status": "PASS", "cases": ["S-268.1"]}]}
        from dispatch_registry import RUNNERS, installer_case_report_name, service_report_name
        owner_selector = next(selector for selector, steps in plan["selectedOwningStepsByRunner"].items()
                              if "verify Commit Registry signature and provenance" in steps)
        runner = RUNNERS[owner_selector]
        owner_report = mode_dir / (service_report_name("local", owner_selector)
                                   if runner.service_profile == "nightly"
                                   else installer_case_report_name("local", runner.front_door, runner.scenario,
                                                                   runner.variant, owner_selector))
        owner_report.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertTrue(selected_owners_have_evidence(mode_dir, "local"))
        report["steps"] = report["steps"][1:]
        owner_report.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "local"))

    # case: S-262.17
    def test_two_real_secured_claims_require_pass_for_every_resolved_step(self):
        from batch_summary import selected_owners_have_evidence
        from select_from_cases import selection_from_coverage
        coverage = [{"mode": "secured", "cases": [{"id": "S-141", "status": "active", "steps": [
            {"stepId": "S-141.1", "claims": [{"kind": "journey",
                "source": "e2e/journey/mcp_project_steps.py", "line": _journey_step_line(
                    "e2e/journey/mcp_project_steps.py", "create project agent session", "S-141.1"
                )}]},
            {"stepId": "S-141.2", "claims": [{"kind": "journey",
                "source": "e2e/journey/mcp_project_steps.py", "line": _journey_step_line(
                    "e2e/journey/mcp_project_steps.py", "list project agent sessions", "S-141.2"
                )}]},
        ]}]}]
        plan = selection_from_coverage(coverage, "S-141.1,S-141.2", mode="secured", requested_runners="")
        self.assertEqual(plan["steps"], ["S-141.1", "S-141.2"])
        self.assertEqual(plan["selectedClaimOwners"], {
            "create project agent session": ["S-141.1"],
            "list project agent sessions": ["S-141.2"],
        })
        mode_dir = self.root / "two-secured-claims"
        mode_dir.mkdir()
        (mode_dir / "selection-plan.json").write_text(__import__("json").dumps(plan), encoding="utf-8")
        report = {"case_run": {"mode": "secured", "claims": [
            {"claimId": "S-141.1", "status": "PASS"}]}, "steps": [
            {"name": "create project agent session", "mode": "secured",
                 "status": "PASS", "cases": ["S-141.1"]}]}
        from dispatch_registry import RUNNERS
        owner_selector = next(selector for selector, steps in plan["selectedOwningStepsByRunner"].items()
                              if "create project agent session" in steps)
        runner = RUNNERS[owner_selector]
        report_path = mode_dir / ("service-secured.json" if runner.service_profile == "nightly" else
                                  f"installer-case-secured-{runner.front_door}-{runner.scenario}-"
                                  f"{runner.variant}.json")
        report_path.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertFalse(selected_owners_have_evidence(mode_dir, "secured"))
        report["case_run"]["claims"].append({"claimId": "S-141.2", "status": "PASS"})
        report["steps"].append({"name": "list project agent sessions", "mode": "secured",
                                "status": "PASS", "cases": ["S-141.2"]})
        report_path.write_text(__import__("json").dumps(report), encoding="utf-8")
        self.assertTrue(selected_owners_have_evidence(mode_dir, "secured"))

    # case: S-262.17
    def test_missing_selected_mode_artifact_uses_authoritative_selection(self):
        import json
        batch_result = self._run()
        self.assertEqual(batch_result.returncode, 0, batch_result.stderr + batch_result.stdout +
                         str(list(self.root.rglob("batch.log"))) +
                         ((self.root / "out/shared/summary.md").read_text()
                          if (self.root / "out/shared/summary.md").exists() else ""))
        local_dir = self.root / "out/.artifact-local/local"
        local_metadata_path = local_dir / "batch-metadata.json"
        local_metadata = json.loads(local_metadata_path.read_text())
        local_metadata["requestedSelection"] = ["S-268.1", "S-268.2"]
        local_metadata_path.write_text(json.dumps(local_metadata), encoding="utf-8")
        local_scoreboard_path = local_dir / "case-scoreboard.json"
        local_scoreboard = json.loads(local_scoreboard_path.read_text())
        local_scoreboard["selection"] = ["S-268.1", "S-268.2"]
        local_scoreboard_path.write_text(json.dumps(local_scoreboard), encoding="utf-8")
        stale = self.root / "selected-summary/secured/stale-report.json"
        stale.parent.mkdir(parents=True, exist_ok=True)
        stale.write_text('{"case_run":{"mode":"secured","claims":[]},"steps":[]}', encoding="utf-8")
        result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"),
             str(self.root / "selected-summary"), str(self.root / "out"),
             str(self.root / "out/.artifact-local"), str(self.root / "missing-secured"),
             "S-268.1,S-268.2"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        rendered = (self.root / "selected-summary/shared/summary.md").read_text()
        self.assertNotEqual(result.returncode, 0, result.stderr + rendered)
        self.assertIn("secured=[S-268.1, S-268.2]", rendered)
        self.assertIn("- Result: PARTIAL", rendered)
        self.assertNotIn("- Result: PASS", rendered)
        self.assertFalse(stale.exists())
        failed_mode_metadata = json.loads(
            (self.root / "selected-summary/secured/batch-metadata.json").read_text())
        self.assertEqual(failed_mode_metadata["result"], "FAIL")
        self.assertIn("case-scoreboard.json is missing", failed_mode_metadata["failureReason"])

    # case: S-262.17
    def test_summary_rejects_mode_metadata_or_scoreboard_selection_drift(self):
        import json
        batch_result = self._run()
        self.assertEqual(batch_result.returncode, 0, batch_result.stderr + batch_result.stdout)
        selected = ["S-268.1"]
        for mode in ("local", "secured"):
            directory = self.root / f"out/.artifact-{mode}/{mode}"
            metadata_path = directory / "batch-metadata.json"
            metadata = json.loads(metadata_path.read_text())
            metadata["requestedSelection"] = selected
            metadata_path.write_text(json.dumps(metadata), encoding="utf-8")
            scoreboard_path = directory / "case-scoreboard.json"
            scoreboard = json.loads(scoreboard_path.read_text())
            scoreboard["selection"] = selected
            scoreboard_path.write_text(json.dumps(scoreboard), encoding="utf-8")

        secured_scoreboard_path = self.root / "out/.artifact-secured/secured/case-scoreboard.json"
        secured_scoreboard = json.loads(secured_scoreboard_path.read_text())
        secured_scoreboard["selection"] = []
        secured_scoreboard_path.write_text(json.dumps(secured_scoreboard), encoding="utf-8")
        scoreboard_result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"),
             str(self.root / "drift-scoreboard"), str(self.root / "out"),
             str(self.root / "out/.artifact-local"), str(self.root / "out/.artifact-secured"),
             "S-268.1"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        scoreboard_summary = (self.root / "drift-scoreboard/shared/summary.md").read_text()
        self.assertNotEqual(scoreboard_result.returncode, 0)
        self.assertIn("scoreboard selection does not match the producer selection", scoreboard_summary)
        rejected_scoreboard_metadata = json.loads(
            (self.root / "drift-scoreboard/secured/batch-metadata.json").read_text())
        self.assertEqual(rejected_scoreboard_metadata["result"], "FAIL")
        self.assertIn("scoreboard selection", rejected_scoreboard_metadata["failureReason"])

        secured_scoreboard["selection"] = selected
        secured_scoreboard_path.write_text(json.dumps(secured_scoreboard), encoding="utf-8")
        secured_metadata_path = self.root / "out/.artifact-secured/secured/batch-metadata.json"
        secured_metadata = json.loads(secured_metadata_path.read_text())
        secured_metadata["requestedSelection"] = []
        secured_metadata_path.write_text(json.dumps(secured_metadata), encoding="utf-8")
        metadata_result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"),
             str(self.root / "drift-metadata"), str(self.root / "out"),
             str(self.root / "out/.artifact-local"), str(self.root / "out/.artifact-secured"),
             "S-268.1"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        metadata_summary = (self.root / "drift-metadata/shared/summary.md").read_text()
        self.assertNotEqual(metadata_result.returncode, 0)
        self.assertIn("requestedSelection does not match the producer selection", metadata_summary)

    # case: S-262.2
    def test_local_product_failure_fails_batch(self):
        result = self._run("local", failure_kind="product")
        self.assertNotEqual(result.returncode, 0)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("local: FAIL (gating)", summary)
        self.assertIn("- Result: FAIL", summary)

    # case: S-262.8
    def test_explicit_case_set_is_forwarded_to_the_mode_runner(self):
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", "S-023,S-024"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["agent:commit"]'),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("cases S-023,S-024", self.calls.read_text().splitlines())

    # case: S-262.18
    def test_product_area_records_partial_verdict_and_catalog_selection(self):
        import json

        # Give both mode scoreboards the same requested active-case scope.
        for fixture in self.scoreboard_fixtures.values():
            scoreboard = json.loads(fixture.read_text())
            scoreboard["selection"] = ["S-268.1", "S-268.2"]
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")

        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=dict(self.env, BATCH_SELECTION="area:marketplace"),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)

        local = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--area", "marketplace"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["marketplace-registry"]'),
            text=True, capture_output=True, check=False,
        )
        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--area", "marketplace"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_SECURED='["marketplace-registry"]'),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(local.returncode, 0, local.stderr + local.stdout)
        self.assertEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        for mode in ("local", "secured"):
            metadata = json.loads((self.root / f"{mode}-artifact/{mode}/batch-metadata.json").read_text())
            self.assertEqual(metadata["requestedArea"], "marketplace")
            self.assertEqual(metadata["requestedSelection"], ["S-268.1", "S-268.2"])
            self.assertEqual(metadata["requestedAreaUncoveredSteps"], ["S-026.1"])

        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", "@area:marketplace"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(summary.returncode, 0, summary.stderr)
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertIn("- Product area: `marketplace`", rendered)
        self.assertIn("Product area coverage: NOT COVERED", rendered)
        self.assertIn("S-026.1", rendered)

    # case: S-262.18
    def test_product_area_uses_mode_specific_claimable_steps(self):
        import json

        for mode, selected in (("local", ["S-268.1", "S-268.2"]),
                               ("secured", ["S-268.1"])):
            fixture = self.scoreboard_fixtures[mode]
            scoreboard = json.loads(fixture.read_text())
            scoreboard["selection"] = selected
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")

        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=dict(self.env, BATCH_SELECTION="area:marketplace"),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)

        local = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--area", "marketplace"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["marketplace-registry"]'),
            text=True, capture_output=True, check=False,
        )
        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--area", "marketplace"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_SECURED='["marketplace-registry"]',
                                    AREA_CLAIMS_SECURED="S-268.1",
                                    AREA_UNCOVERED_SECURED="S-026.1,S-268.2"),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(local.returncode, 0, local.stderr + local.stdout)
        self.assertEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        local_metadata = json.loads((self.root / "local-artifact/local/batch-metadata.json").read_text())
        secured_metadata = json.loads((self.root / "secured-artifact/secured/batch-metadata.json").read_text())
        self.assertEqual(local_metadata["requestedSelection"], ["S-268.1", "S-268.2"])
        self.assertEqual(secured_metadata["requestedSelection"], ["S-268.1"])
        self.assertEqual(secured_metadata["requestedAreaUncoveredSteps"], ["S-026.1", "S-268.2"])
        self.assertEqual(secured_metadata["requestedAreaCoverage"], "NOT_COVERED")

        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", "@area:marketplace"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(summary.returncode, 0, summary.stderr)
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertIn("local area steps: selected `S-268.1`, `S-268.2`", rendered)
        self.assertIn("secured area steps: selected `S-268.1`; NOT COVERED `S-026.1`, `S-268.2`", rendered)
        self.assertIn("- Result: PARTIAL", rendered)
        self.assertIn("- Result: PARTIAL", rendered)
        self.assertNotIn("- Result: PASS", rendered)

    # case: S-262.1
    def test_mode_refuses_a_candidate_artifact_from_another_commit(self):
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        run_metadata = producer / "shared/run.json"
        run_metadata.write_text('{"commit":"another-commit","baseline":"main"}\n')

        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact")],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("candidate artifact is bound to another-commit, checked out deadbeef", result.stderr)
        self.assertNotIn("journey service-local:explore --no-build", self.calls.read_text().splitlines())

    # case: S-262.8
    def test_explicit_case_selection_skips_shared_unit_suite_and_marks_summary_non_gating(self):
        import base64
        import json

        for mode, fixture in self.scoreboard_fixtures.items():
            scoreboard = json.loads(fixture.read_text())
            scoreboard["selection"] = ["S-268.1"] if mode == "local" else []
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")
        selection = "cases:" + base64.b64encode(b"S-268.1").decode("ascii")
        producer = self.root / "producer"
        prepared = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=dict(self.env, BATCH_SELECTION=selection),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr + prepared.stdout)
        self.assertNotIn("unit\n", self.calls.read_text().splitlines())
        self.assertIn("SKIPPED: shared generic journey unit suite", (producer / "shared/unit.log").read_text())

        local = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(producer), str(self.root / "local-artifact"), "--cases", "S-268.1"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_LOCAL='["marketplace-registry"]'),
            text=True, capture_output=True, check=False,
        )
        secured = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "secured",
             str(producer), str(self.root / "secured-artifact"), "--cases", "S-268.1"],
            cwd=self.root, env=dict(self.env, SELECTED_RUNNERS_SECURED="[]"),
            text=True, capture_output=True, check=False,
        )
        self.assertEqual(local.returncode, 0, local.stderr + local.stdout)
        self.assertEqual(secured.returncode, 0, secured.stderr + secured.stdout)
        summary = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(self.root / "summary"), str(producer), str(self.root / "local-artifact"),
             str(self.root / "secured-artifact"), "--selection", "S-268.1"],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(summary.returncode, 0)
        rendered = (self.root / "summary/shared/summary.md").read_text()
        self.assertIn("Shared generic journey unit suite: skipped for this partial selection", rendered)
        self.assertIn("full journey batch remains the gating verification", rendered)
        self.assertIn("- Result: PARTIAL", rendered)

    # case: S-262.17
    def test_unrequested_partial_scoreboard_is_rejected_as_foreign_artifact(self):
        import json
        original_gates = {}
        for mode, fixture in self.scoreboard_fixtures.items():
            scoreboard = json.loads(fixture.read_text())
            original_gates[mode] = scoreboard["releaseGate"]
            scoreboard["selection"] = ["S-023.1", "S-024.1"] if mode == "local" else []
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")

        result = self._run()
        self.assertNotEqual(result.returncode, 0, result.stderr + result.stdout)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("- Result: FAIL", summary)
        self.assertIn("producer selection is empty", summary)
        self.assertNotIn("- Result: PARTIAL", summary)

        for mode, fixture in self.scoreboard_fixtures.items():
            scoreboard = json.loads(fixture.read_text())
            scoreboard["selection"] = []
            scoreboard["releaseGate"] = original_gates[mode]
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")
        full_result = self._run()
        self.assertEqual(full_result.returncode, 0, full_result.stderr + full_result.stdout)
        self.assertIn("- Result: PASS", (self.root / "out/shared/summary.md").read_text())

    # case: S-262.8
    def test_empty_release_gate_cannot_turn_local_failure_into_pass(self):
        import json
        for fixture in self.scoreboard_fixtures.values():
            scoreboard = json.loads(fixture.read_text())
            scoreboard["releaseGate"]["modes"] = []
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")

        result = self._run("local", failure_kind="product")

        self.assertNotEqual(result.returncode, 0, result.stderr + result.stdout)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertNotIn("- Result: PASS", summary)
        self.assertIn("- Result: FAIL", summary)
        self.assertIn(
            f"next: e2e/journey/batch.sh mode local {self.root / 'out'} "
            f"{self.root / 'out/.artifact-local'}",
            result.stderr,
        )

    # case: S-262.8
    def test_finalizer_refuses_empty_release_gate_declarations(self):
        import json
        for fixture in self.scoreboard_fixtures.values():
            scoreboard = json.loads(fixture.read_text())
            scoreboard["releaseGate"]["modes"] = []
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")

        result = self._run()

        self.assertNotEqual(result.returncode, 0, result.stderr + result.stdout)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertNotIn("- Result: PASS", summary)
        self.assertIn("releaseGate.modes must equal ['local']; got []", summary)

    # case: S-262.8
    def test_finalizer_refuses_missing_release_gate_declarations(self):
        import json
        for fixture in self.scoreboard_fixtures.values():
            scoreboard = json.loads(fixture.read_text())
            scoreboard.pop("releaseGate")
            fixture.write_text(json.dumps(scoreboard), encoding="utf-8")

        result = self._run()

        self.assertNotEqual(result.returncode, 0, result.stderr + result.stdout)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertNotIn("- Result: PASS", summary)
        self.assertIn("releaseGate.modes must equal ['local']; got None", summary)

    # case: S-262.8
    def test_scoreboard_contract_does_not_duplicate_partiality(self):
        import json
        for fixture in self.scoreboard_fixtures.values():
            scoreboard = json.loads(fixture.read_text())
            self.assertNotIn("partial", scoreboard)

    # case: S-262.1
    def test_replaced_candidate_archive_cannot_reach_mode_or_summary_pass(self):
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        producer = self.root / "out/.artifact-local/shared/build-candidate.tar"
        if not producer.is_file():
            producer = self.root / "out/shared/build-candidate.tar"
        producer.write_bytes(b"substituted candidate archive")

        mode_result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(self.root / "out"), str(self.root / "tampered-local")],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(mode_result.returncode, 0, mode_result.stderr + mode_result.stdout)
        self.assertIn("candidate archive digest", mode_result.stderr)
        self.assertIn(f"next: e2e/journey/batch.sh prepare {self.root / 'out'}", mode_result.stderr)
        summary_result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"),
             str(self.root / "summary"), str(self.root / "out"),
             str(self.root / "out/.artifact-local"), str(self.root / "out/.artifact-secured")],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(summary_result.returncode, 0, summary_result.stderr + summary_result.stdout)
        self.assertIn(f"next: e2e/journey/batch.sh prepare {self.root / 'out'}", summary_result.stderr)
        self.assertNotIn("- Result: PASS", (self.root / "summary/shared/summary.md").read_text())

    # case: S-262.8
    def test_summary_rejects_mixed_commit_identities_at_finalization(self):
        import json
        producer = self.root / "producer"
        local = self.root / "local-artifact"
        secured = self.root / "secured-artifact"
        # Reuse a successful, fully produced fixture batch before changing only its commit identities.
        self._run()
        for mode, directory in (("shared", producer), ("local", local), ("secured", secured)):
            (directory / mode).mkdir(parents=True)
            shutil.copytree(self.root / f"out/{mode}", directory / mode, dirs_exist_ok=True)
        run = json.loads((producer / "shared/run.json").read_text())
        run["commit"] = "sha-a"
        (producer / "shared/run.json").write_text(json.dumps(run))
        for mode, directory, commit in (("shared", producer, "sha-a"),
                                        ("local", local, "sha-b"),
                                        ("secured", secured, "sha-c")):
            metadata_path = directory / mode / "batch-metadata.json"
            metadata = json.loads(metadata_path.read_text())
            metadata["commit"] = commit
            metadata_path.write_text(json.dumps(metadata))

        result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"),
             str(self.root / "mixed-summary"), str(producer), str(local), str(secured)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("commit", result.stderr)
        summary_path = self.root / "mixed-summary/shared/summary.md"
        if summary_path.exists():
            self.assertNotIn("- Result: PASS", summary_path.read_text())
            self.assertIn("- Result: FAIL", summary_path.read_text())
        for mode in ("shared", "local", "secured"):
            metadata_path = self.root / f"mixed-summary/{mode}/batch-metadata.json"
            if metadata_path.exists():
                self.assertEqual(json.loads(metadata_path.read_text())["result"], "FAIL")

    # case: S-262.1
    def test_shared_preflight_failure_fails_batch_even_when_product_lanes_do_not_run(self):
        result = self._run(fail_build=True)
        self.assertNotEqual(result.returncode, 0)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("- Failed stage: `build`", summary)
        self.assertIn("- Result: FAIL", summary)

    # case: S-262.1, S-262.2
    def test_producer_artifact_flows_through_both_mode_entrypoints_into_shared_layout(self):
        producer = self.root / "producer"
        baseline = 'batch "quoted" label'
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer), baseline],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertTrue((producer / "shared/build-candidate.tar").is_file())
        self.assertTrue((producer / "shared/batch-metadata.json").is_file())

        mode_outputs = {}
        for mode in ("local", "secured"):
            output = self.root / f"{mode}-artifact"
            result = subprocess.run(
                [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", mode,
                 str(producer), str(output)],
                cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            mode_outputs[mode] = output
            self.assertTrue((output / mode / "batch-metadata.json").is_file())
            self.assertTrue((output / mode / "batch.log").is_file())

        collected = self.root / "collected"
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "summarize",
             str(collected), str(producer), str(mode_outputs["local"]), str(mode_outputs["secured"])],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertTrue((collected / "shared/batch-metadata.json").is_file())
        self.assertTrue((collected / "local/batch-metadata.json").is_file())
        self.assertTrue((collected / "secured/batch-metadata.json").is_file())
        summary = (collected / "shared/summary.md").read_text()
        self.assertIn(f"- Baseline: `{baseline}`", summary)
        for stage in ("reset", "build", "unit", "candidate", "local", "secured", "total"):
            self.assertRegex(summary, rf"(?m)^- {stage}: [0-9]+ seconds$", msg=stage)
        for mode in ("local", "secured"):
            import json
            metadata = json.loads((collected / mode / "batch-metadata.json").read_text())
            self.assertEqual(metadata["mode"], mode)
            self.assertEqual(set(metadata["stageDurationsSeconds"]), {
                "reset", "build", "unit", "candidate", "local", "secured", "total",
            })

    # case: S-262.1
    def test_producer_archive_includes_declared_pack_extra_outputs_only(self):
        producer = self.root / "producer"
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(producer)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        archive = producer / "shared/build-candidate.tar"
        listed = subprocess.run(
            ["tar", "-tf", str(archive)], cwd=self.root, text=True, capture_output=True, check=True,
        ).stdout.splitlines()
        self.assertIn("./e2e/journey/fixtures/analytics-emitter/dist/manifest.js", listed)
        self.assertNotIn("./e2e/journey/fixtures/unlisted/dist/manifest.js", listed)

    # case: S-262.2
    def test_summary_preserves_available_evidence_when_mode_metadata_is_missing(self):
        producer = self.root / "producer"
        local = self.root / "local-artifact"
        secured = self.root / "secured-artifact"
        for directory in (producer / "shared", local / "local", secured / "secured"):
            directory.mkdir(parents=True)
        (producer / "shared/batch-metadata.json").write_text('{"result":"PASS","stageDurationsSeconds":{}}\n')
        (producer / "shared/run.json").write_text('{"commit":"deadbeef"}\n')
        (producer / "shared/build.log").write_text("build evidence\n")
        (producer / "shared/unit.log").write_text("unit evidence\n")
        (producer / "shared/candidate.log").write_text("candidate evidence\n")
        (local / "local/batch.log").write_text("local evidence\n")
        (local / "local/batch-metadata.json").write_text('{"stageDurationsSeconds":{}}\n')
        (secured / "secured/batch.log").write_text("secured evidence\n")

        output = self.root / "collected"
        result = subprocess.run(
            [sys.executable, str(self.root / "e2e/journey/batch_summary.py"),
             str(output), str(producer), str(local), str(secured)],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )

        self.assertEqual(result.returncode, 1, result.stderr + result.stdout)
        for relative in (
            "shared/batch-metadata.json", "shared/run.json", "shared/build.log",
            "shared/unit.log", "shared/candidate.log", "local/batch-metadata.json",
            "local/batch.log", "secured/batch.log",
        ):
            self.assertTrue((output / relative).is_file(), relative)
        summary = (output / "shared/summary.md").read_text()
        self.assertIn("Missing batch metadata", summary)
        self.assertIn("secured/batch-metadata.json", summary)

    # case: S-262.2
    def test_mode_entry_rejects_a_missing_producer_archive_with_a_recovery_step(self):
        missing_producer = self.root / "missing-producer"
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "mode", "local",
             str(missing_producer), str(self.root / "mode-output")],
            cwd=self.root, env=self.env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("producer artifact is missing its build-candidate.tar", result.stderr)
        self.assertIn("next: rerun the producer with e2e/journey/batch.sh prepare", result.stderr)


    # case: S-262.1
    def test_candidate_failure_stops_shared_lane_before_unit_and_modes(self):
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root, env={**self.env, "FAIL_CANDIDATE": "1"},
            text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        calls = self.calls.read_text().splitlines()
        self.assertIn("candidate", calls)
        self.assertNotIn("unit", calls)
        self.assertFalse(any(row.startswith("journey service-") for row in calls))
        self.assertIn("candidate failure fixture", (self.root / "out/shared/candidate.log").read_text())
        self.assertIn("- Failed stage: `candidate`", (self.root / "out/shared/summary.md").read_text())
        self.assertIn("next: e2e/journey/prepare-candidate.sh", result.stderr)

    # case: S-262.1
    def test_reset_failure_summary_has_one_final_result(self):
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(self.root / "out")],
            cwd=self.root, env={**self.env, "FAIL_RESET": "1"},
            text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertEqual([line for line in summary.splitlines() if line.startswith("- Result:")],
                         ["- Result: FAIL"])
        self.assertIn("reset failure fixture", (self.root / "out/shared/reset.log").read_text())

    # case: S-262.1
    def test_candidate_archive_failure_is_reported_in_shared_metadata(self):
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), "prepare", str(self.root / "out")],
            cwd=self.root, env={**self.env, "FAIL_TAR": "1"},
            text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("archive failure fixture", (self.root / "out/shared/candidate-package.log").read_text())
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("- Failed stage: `candidate`", summary)
        self.assertIn("- Stage log: `candidate-package.log`", summary)
        self.assertIn('next: tar -cf "', result.stderr)
        import json
        metadata = json.loads((self.root / "out/shared/batch-metadata.json").read_text())
        self.assertEqual(metadata["result"], "FAIL")

    # case: S-262.4
    def test_shared_devkit_build_is_path_independent_for_digest_cache(self):
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        go_builds = [row for row in self.calls.read_text().splitlines()
                     if row.startswith("go build ")]
        self.assertEqual(len(go_builds), 1)
        self.assertEqual(go_builds[0], "go build -trimpath")

    # case: S-262.1
    def test_entry_retries_only_a_docker_image_build_failure_once(self):
        result = self._run("local")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        local_runs = [row for row in self.calls.read_text().splitlines()
                      if row == "journey service-local:explore,service-marketplace-registry:local --no-build"]
        self.assertEqual(len(local_runs), 2)
        self.assertTrue((self.root / "out/local/infra-failed.log").is_file())
        self.assertEqual(
            sum(row == "journey service-marketplace-registry:secured,service-secured:explore --no-build"
                for row in self.calls.read_text().splitlines()),
            1,
        )

    # case: S-262.1
    def test_entry_does_not_retry_a_non_image_failure(self):
        result = self._run("local", "ordinary")
        self.assertNotEqual(result.returncode, 0)
        local_runs = [row for row in self.calls.read_text().splitlines()
                      if row == "journey service-local:explore,service-marketplace-registry:local --no-build"]
        self.assertEqual(len(local_runs), 1)
        secured_runs = [row for row in self.calls.read_text().splitlines()
                        if row == "journey service-marketplace-registry:secured,service-secured:explore --no-build"]
        self.assertEqual(len(secured_runs), 1)
        self.assertFalse((self.root / "out/local/infra-failed.log").exists())
        self.assertTrue((self.root / "out/local/local.json").is_file())
        self.assertTrue((self.root / "out/secured/secured.json").is_file())
        self.assertFalse((self.root / "out/local/secured.json").exists())
        self.assertFalse((self.root / "out/secured/local.json").exists())
        self.assertTrue((self.root / "out/secured/batch.log").is_file())
        for mode in ("local", "secured"):
            for stage_log in ("reset.log", "build.log", "unit.log", "candidate.log"):
                self.assertTrue((self.root / f"out/{mode}/{stage_log}").is_file())
            import json
            mode_metadata = json.loads((self.root / f"out/{mode}/batch-metadata.json").read_text())
            self.assertEqual(mode_metadata["mode"], mode)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertEqual([line for line in summary.splitlines() if line.startswith("- Result:")], ["- Result: FAIL"])

    # case: S-262.1
    def test_interrupted_entry_finalizes_one_result_and_timing_metadata(self):
        import select
        import signal

        fifo = Path(self.env["BLOCK_FIFO"])
        os.mkfifo(fifo)
        ready_read, ready_write = os.pipe()
        env = {**self.env, "BLOCK_RESET": "1", "READY_FD": str(ready_write)}
        process = subprocess.Popen(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root,
            env=env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            pass_fds=(ready_write,),
        )
        os.close(ready_write)
        try:
            ready, _, _ = select.select([ready_read], [], [], 10)
            self.assertTrue(ready, "batch did not reach the blocking reset fixture")
            self.assertEqual(os.read(ready_read, 6), b"ready\n")
            os.killpg(process.pid, signal.SIGTERM)
            _, stderr = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 143, stderr)
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.communicate(timeout=10)
            os.close(ready_read)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertEqual([line for line in summary.splitlines() if line.startswith("- Result:")], ["- Result: INTERRUPTED"])
        import json
        metadata = json.loads((self.root / "out/shared/batch-metadata.json").read_text())
        self.assertGreaterEqual(metadata["stageDurationsSeconds"]["reset"], 0)
        self.assertEqual(metadata["result"], "INTERRUPTED")

    # case: S-262.1
    def test_entry_names_missing_base_ref_before_affected_build(self):
        result = self._run(missing_base_ref="origin/master")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("affected-build base ref 'origin/master' is missing", result.stderr)
        self.assertIn("next: git fetch --all --prune", result.stderr)
        self.assertNotIn("not found", result.stderr)
        self.assertFalse(self.calls.exists())
        self.assertTrue((self.root / "out/shared/summary.md").is_file())
        self.assertTrue((self.root / "out/shared/batch-metadata.json").is_file())
        self.assertTrue((self.root / "out/shared/build.log").is_file())

    # case: S-262.2
    def test_unit_failure_summary_points_to_relative_stage_log(self):
        env = {**self.env, "FAIL_UNIT": "1"}
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        summary = (self.root / "out/shared/summary.md").read_text()
        self.assertIn("- Failed stage: `unit`", summary)
        self.assertIn("- Stage log: `unit.log`", summary)
        self.assertEqual([line for line in summary.splitlines() if line.startswith("- Result:")], ["- Result: FAIL"])
        unit_log = (self.root / "out/shared/unit.log").read_text()
        self.assertIn("Journey unit suite started", unit_log)
        self.assertIn("unit failure fixture\n", unit_log)
        self.assertIn("Journey unit suite finished: exit 1", unit_log)

    # case: S-262.1
    def test_entry_declares_shared_artifacts_before_build_failure(self):
        artifact_outputs = self.root / "github-output"
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root,
            env={**self.env, "FAIL_AFFECTED_BUILD": "1", "GITHUB_OUTPUT": str(artifact_outputs)},
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("devkit affected build failed", result.stderr)
        self.assertNotIn("not found", result.stderr)
        shared = self.root / "out/shared"
        self.assertTrue((shared / "summary.md").is_file())
        self.assertTrue((shared / "batch-metadata.json").is_file())
        self.assertTrue((shared / "build.log").is_file())
        declarations = dict(line.split("=", 1) for line in artifact_outputs.read_text().splitlines())
        self.assertEqual(declarations, {
            "artifact_shared": str(shared),
            "artifact_local": str(self.root / "out/local"),
            "artifact_secured": str(self.root / "out/secured"),
        })
        self.assertFalse((self.root / "out/local").exists())
        self.assertFalse((self.root / "out/secured").exists())

    # case: S-262.2
    def test_workflow_splits_shared_producer_and_parallel_mode_consumers(self):
        workflow = REPO / ".github/workflows/journey-batch.yml"
        parsed = subprocess.run(
            ["node", "-e", "const fs=require('fs');const y=require('js-yaml').load(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(JSON.stringify(y))", str(workflow)],
            cwd=REPO,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(parsed.returncode, 0, parsed.stderr)
        import json
        spec = json.loads(parsed.stdout)
        self.assertIn("workflow_dispatch", spec["on"])
        self.assertEqual(spec["on"]["push"]["branches"], ["batch/**"])
        self.assertNotIn("pull_request", spec["on"])
        self.assertIn("baseline", spec["on"]["workflow_dispatch"]["inputs"])
        self.assertIn("recorded in batch metadata", spec["on"]["workflow_dispatch"]["inputs"]["baseline"]["description"])
        self.assertNotIn("cases", spec["on"]["workflow_dispatch"]["inputs"])
        self.assertEqual(spec["jobs"]["producer"]["outputs"]["selection"], "${{ steps.selection.outputs.selection }}")
        self.assertEqual(spec["jobs"]["local"]["env"]["BATCH_SELECTION"], "${{ needs.producer.outputs.selection }}")
        self.assertEqual(spec["jobs"]["secured"]["env"]["BATCH_SELECTION"], "${{ needs.producer.outputs.selection }}")
        for mode in ("local", "secured"):
            command = next(step["run"] for step in spec["jobs"][mode]["steps"]
                           if step.get("name") == f"Run {mode} journey stage")
            self.assertIn('journey-batch-selection.mjs run "$BATCH_SELECTION" --', command)
        self.assertEqual(
            spec["concurrency"]["group"],
            "journey-batch-${{ github.run_id }}",
        )
        self.assertFalse(spec["concurrency"]["cancel-in-progress"])
        jobs = spec["jobs"]
        self.assertEqual(set(jobs), {"producer", "local", "secured", "summary"})
        producer_steps = jobs["producer"]["steps"]
        selection_step = next(step for step in producer_steps if step.get("id") == "selection")
        self.assertIn('journey-batch-selection.mjs resolve "$GITHUB_EVENT_NAME" "$GITHUB_REF_NAME"', selection_step["run"])
        package_cache = next(step for step in producer_steps if step.get("id") == "tgz-cache")
        self.assertEqual(package_cache["uses"], "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9")
        self.assertEqual(package_cache["with"]["path"], "e2e/packages/")
        self.assertEqual(package_cache["with"]["key"],
                         "journey-batch-tgz-v2-${{ runner.os }}-${{ github.sha }}")
        self.assertNotIn("restore-keys", package_cache["with"])
        producer_entry = next(step for step in producer_steps if step.get("name") == "Produce shared build and candidate")
        self.assertEqual(
            producer_entry["run"],
            'node scripts/ci/run-remote-stage.mjs --journey-batch-prepare "$BATCH_PRODUCER_OUTPUT" "$BATCH_BASELINE"',
        )
        self.assertEqual(
            producer_entry["env"]["KB_JOURNEY_PACKAGES_READY"],
            "${{ steps.tgz-cache.outputs.cache-hit == 'true' && '1' || '0' }}",
        )
        self.assertEqual(jobs["producer"]["timeout-minutes"], 60)
        self.assertEqual(jobs["local"]["needs"], "producer")
        self.assertEqual(jobs["secured"]["needs"], "producer")
        self.assertEqual(jobs["summary"]["needs"], ["producer", "local", "secured"])
        self.assertEqual(jobs["local"]["timeout-minutes"], 180)
        self.assertEqual(jobs["secured"]["timeout-minutes"], 120)
        self.assertFalse(jobs["local"].get("strategy", {}).get("fail-fast", True))
        self.assertFalse(jobs["secured"].get("strategy", {}).get("fail-fast", True))
        for mode in ("local", "secured"):
            steps = jobs[mode]["steps"]
            self.assertTrue(any(step.get("uses", "").startswith("actions/download-artifact@")
                                and step.get("with", {}).get("name") == "journey-build-candidate"
                                for step in steps))
            run = next(step for step in steps if "batch.sh" in step.get("run", ""))
            self.assertIn(f'-- e2e/journey/batch.sh mode {mode} "$BATCH_PRODUCER_INPUT" "$BATCH_OUTPUT"', run["run"])
            upload = next(step for step in steps if step.get("uses", "").startswith("actions/upload-artifact@"))
            self.assertEqual(upload["with"]["name"], f"journey-{mode}")
        shared_upload = next(step for step in jobs["summary"]["steps"]
                             if step.get("uses", "").startswith("actions/upload-artifact@"))
        self.assertEqual(shared_upload["with"]["name"], "journey-shared")
        build_upload = next(step for step in producer_steps
                            if step.get("uses", "").startswith("actions/upload-artifact@"))
        self.assertEqual(build_upload["with"]["name"], "journey-build-candidate")
        summary_downloads = [step["with"]["name"] for step in jobs["summary"]["steps"]
                             if step.get("uses", "").startswith("actions/download-artifact@")]
        self.assertEqual(summary_downloads, [
            "journey-build-candidate", "journey-local", "journey-secured",
        ])
        summary_stage = next(step for step in jobs["summary"]["steps"]
                             if step.get("id") == "summarize")
        self.assertNotIn("continue-on-error", summary_stage)
        self.assertEqual(jobs["local"]["strategy"]["fail-fast"], False)
        self.assertEqual(jobs["secured"]["strategy"]["fail-fast"], False)
        node_setup = next(step for step in producer_steps if step.get("uses", "").startswith("actions/setup-node@"))
        self.assertEqual(node_setup["with"]["node-version-file"], "package.json")

    # case: S-262.1
    def test_missing_release_output_fails_build_stage_before_candidate(self):
        env = {**self.env, "FAIL_OUTPUT_CHECK": "1"}
        result = subprocess.run(
            [ENTRY_SHELL, str(self.root / "e2e/journey/batch.sh"), str(self.root / "out")],
            cwd=self.root, env=env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        build_log = (self.root / "out/shared/build.log").read_text()
        self.assertIn("preflight fixture failed", build_log)
        self.assertNotIn("candidate", self.calls.read_text())
        self.assertIn("- Failed stage: `build`", (self.root / "out/shared/summary.md").read_text())

    # case: S-262.1
    def test_candidate_output_preflight_fails_before_package_packing(self):
        shutil.copy2(REPO / "e2e/journey/prepare-candidate.sh", self.root / "e2e/journey/prepare-candidate.sh")
        shutil.copy2(REPO / "e2e/compose-owner.sh", self.root / "e2e/compose-owner.sh")
        shutil.copy2(REPO / "e2e/journey/candidate-services.sh", self.root / "e2e/journey/candidate-services.sh")
        shutil.copy2(REPO / "e2e/journey/phase-timing.sh", self.root / "e2e/journey/phase-timing.sh")
        shutil.copy2(REPO / "e2e/journey/prepare-candidate-indexes.sh", self.root / "e2e/journey/prepare-candidate-indexes.sh")
        compose_source = self.root / "compose-workspace-source.txt"
        self._script(self.bin / "docker", '''#!/bin/sh
if [ "$1 $2" = "compose version" ]; then
  printf '%s' "${KB_JOURNEY_WORKSPACE_SOURCE:-}" > "$COMPOSE_SOURCE"
  exit 0
fi
exit 1
''')
        env = {**self.env, "FAIL_OUTPUT_CHECK": "1", "COMPOSE_SOURCE": str(compose_source)}
        result = subprocess.run(
            ["bash", str(self.root / "e2e/journey/prepare-candidate.sh")],
            cwd=self.root, env=env, text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("preflight fixture failed", result.stdout)
        self.assertEqual(Path(compose_source.read_text()).resolve(), self.root.resolve())
        self.assertFalse((self.root / "e2e/packages").exists())


if __name__ == "__main__":
    unittest.main()
