#!/bin/sh
# KB Labs — static verification for the kb-labs-platform Helm chart.
#
# Runs `helm lint` + a set of `helm template` assertions proving the
# render-time guardrails actually fire. Requires `helm`; does NOT require a
# live cluster (no `helm install`) — see README.md's "Verified, not yet
# live-tested" section for what that gap means.
#
# Usage (from this directory):
#   sh test.sh
#
# Exit 0 = all checks pass.

set -eu

# The CI workflow calls this script from the repository root; Helm resolves
# `.` relative to the caller's working directory, so run the chart checks from
# the chart directory regardless of where the script was invoked.
cd "$(dirname "$0")"

PASS=0
FAIL=0
STEPS=""

pass() { PASS=$((PASS + 1)); STEPS="$STEPS\n  [OK]   $1"; echo "[OK]   $1"; }
fail() { FAIL=$((FAIL + 1)); STEPS="$STEPS\n  [FAIL] $1: $2"; echo "[FAIL] $1: $2"; }
summary() {
  echo ""
  echo "========================================"
  echo "  helm chart checks: $PASS passed, $FAIL failed"
  printf "%b\n" "$STEPS"
  echo "========================================"
}

# ── helm lint ────────────────────────────────────────────────────────────
if helm lint . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret >/tmp/kb-helm-lint.out 2>&1; then
  pass "helm lint"
else
  fail "helm lint" "$(cat /tmp/kb-helm-lint.out)"
fi
rm -f /tmp/kb-helm-lint.out

# ── default values render cleanly with a tag set ────────────────────────
if helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret >/dev/null 2>&1; then
  pass "default values render"
else
  fail "default values render" "helm template failed unexpectedly"
fi

# ── image.tag is required ───────────────────────────────────────────────
OUT="$(helm template t . --set internalSecretSecretName=internal-secret 2>&1)" || true
case "$OUT" in
  *"image.tag is required"*) pass "missing image.tag fails the render with a clear message" ;;
  *) fail "missing image.tag fails the render with a clear message" "got: $OUT" ;;
esac

# ── workflow.replicas cannot exceed 1 ───────────────────────────────────
OUT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set services.workflow.replicas=2 2>&1)" || true
case "$OUT" in
  *"must stay 1"*) pass "workflow.replicas>1 fails the render"; echo "[CLAIM] S-267.5 PASS" ;;
  *) fail "workflow.replicas>1 fails the render" "got: $OUT" ;;
esac

# ── default render owns topology and secured gateway mode ───────────────
OUT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret 2>&1)"
if printf '%s\n' "$OUT" | grep -q '"topology":"k8s"' && printf '%s\n' "$OUT" | grep -q '"mode":"secured"'; then
  pass "default topology and secured access render"
else
  fail "default topology and secured access render" "topology ConfigMap or secured access is missing"
fi

# ── config set -> ConfigMap + volumeMount appear ────────────────────────
OUT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set-json 'config={"platform":{"adapters":{"cache":"@kb-labs/adapters-redis"}}}' 2>&1)"
case "$OUT" in
  *"kind: ConfigMap"*"@kb-labs/adapters-redis"*) pass "config set -> ConfigMap carries it" ;;
  *) fail "config set -> ConfigMap carries it" "ConfigMap missing or content wrong" ;;
esac
case "$OUT" in
  *"mountPath: /app/.kb/kb.config.override.json"*) pass "config set -> volumeMount appears" ;;
  *) fail "config set -> volumeMount appears" "no volumeMount for the Helm config overlay" ;;
esac

# ── disabling a service removes both its Deployment and Service ────────
OUT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set services.studio.enabled=false 2>&1)"
if echo "$OUT" | grep -q "t-studio"; then
  fail "disabled service is fully absent" "found a rendered resource for the disabled service"
else
  pass "disabled service is fully absent"
fi

# ── registry is optional and waits for state-daemon when enabled ────────
OUT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set services.marketplace-registry.enabled=true --show-only templates/deployment.yaml 2>&1)"
case "$OUT" in
  *"wait-for-state-daemon"*) pass "marketplace-registry has a wait-for-state-daemon initContainer" ;;
  *) fail "marketplace-registry has a wait-for-state-daemon initContainer" "initContainer not found" ;;
esac
# ── marketplace-registry uses authenticated exec probes (case: S-381.8) ─
REGISTRY_PROBE_CHECK="$(printf '%s\n' "$OUT" | node --input-type=module -e '
import { readFileSync } from "node:fs";
import { loadAll } from "js-yaml";
const docs = loadAll(readFileSync(0, "utf8")).filter(Boolean);
const reg = docs.find((d) => d.kind === "Deployment" && d.metadata?.labels?.["app.kubernetes.io/name"] === "marketplace-registry");
if (!reg) { console.error("missing marketplace-registry deployment"); process.exit(1); }
const container = reg.spec.template.spec.containers.find((c) => c.name === "marketplace-registry");
for (const probeName of ["livenessProbe", "readinessProbe"]) {
  const probe = container?.[probeName];
  if (!probe?.exec?.command || probe.httpGet) {
    console.error(`${probeName} must use authenticated exec probe, got ${JSON.stringify(probe)}`);
    process.exit(1);
  }
  const cmd = probe.exec.command.join(" ");
  if (!cmd.includes("x-internal-secret") || !cmd.includes("GATEWAY_INTERNAL_SECRET")) {
    console.error(`${probeName} exec probe missing x-internal-secret/GATEWAY_INTERNAL_SECRET: ${cmd}`);
    process.exit(1);
  }
}
console.log("ok");
' 2>&1)" || true
if [ "$REGISTRY_PROBE_CHECK" = "ok" ]; then
  pass "marketplace-registry uses authenticated exec liveness and readiness probes"
else
  fail "marketplace-registry uses authenticated exec liveness and readiness probes" "$REGISTRY_PROBE_CHECK"
fi

# ── ConfigMap checksum annotations trigger rollouts (case: S-381.8) ────
OUT_A="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set-json 'config={"platform":{"adapters":{"cache":"@kb-labs/adapters-redis"}}}' --show-only templates/deployment.yaml 2>&1)"
OUT_B="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set-json 'config={"platform":{"adapters":{"cache":"@kb-labs/adapters-memory"}}}' --show-only templates/deployment.yaml 2>&1)"
OUT_LOCK_1="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set-json 'config={"platform":{"adapters":{"cache":"@kb-labs/adapters-redis"}}}' --set-json 'marketplaceLock={"schemaVersion":3,"packages":{"@acme/a":"1.0.0"}}' --show-only templates/deployment.yaml 2>&1)"
OUT_LOCK_1_REPEAT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set-json 'config={"platform":{"adapters":{"cache":"@kb-labs/adapters-redis"}}}' --set-json 'marketplaceLock={"schemaVersion":3,"packages":{"@acme/a":"1.0.0"}}' --show-only templates/deployment.yaml 2>&1)"
OUT_LOCK_2="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret --set-json 'config={"platform":{"adapters":{"cache":"@kb-labs/adapters-redis"}}}' --set-json 'marketplaceLock={"schemaVersion":3,"packages":{"@acme/a":"2.0.0"}}' --show-only templates/deployment.yaml 2>&1)"
CHECKSUM_CHECK="$(OUT_A="$OUT_A" OUT_B="$OUT_B" OUT_LOCK_1="$OUT_LOCK_1" OUT_LOCK_1_REPEAT="$OUT_LOCK_1_REPEAT" OUT_LOCK_2="$OUT_LOCK_2" node --input-type=module -e '
import { loadAll } from "js-yaml";
const parse = (s) => loadAll(s).filter((d) => d && d.kind === "Deployment");
const gw = (docs) => docs.find((d) => d.metadata?.labels?.["app.kubernetes.io/name"] === "gateway");
const a = parse(process.env.OUT_A), b = parse(process.env.OUT_B);
const lock1 = parse(process.env.OUT_LOCK_1);
const lock1Repeat = parse(process.env.OUT_LOCK_1_REPEAT);
const lock2 = parse(process.env.OUT_LOCK_2);
if (a.length === 0) { console.error("no deployments rendered"); process.exit(1); }
const sha256Re = /^[a-f0-9]{64}$/;
for (const d of a) {
  const sum = d.spec?.template?.metadata?.annotations?.["checksum/config"];
  if (!sha256Re.test(sum ?? "")) {
    console.error(`${d.metadata.name} missing valid checksum/config annotation: ${sum}`);
    process.exit(1);
  }
}
if (gw(a).spec.template.metadata.annotations["checksum/config"] === gw(b).spec.template.metadata.annotations["checksum/config"]) {
  console.error("checksum/config did not change when config changed");
  process.exit(1);
}
const l1 = gw(lock1).spec.template.metadata.annotations;
const l1r = gw(lock1Repeat).spec.template.metadata.annotations;
const l2 = gw(lock2).spec.template.metadata.annotations;
if (!sha256Re.test(l1["checksum/marketplace-lock"] ?? "") || !sha256Re.test(l2["checksum/marketplace-lock"] ?? "")) {
  console.error("missing valid checksum/marketplace-lock annotation when marketplaceLock is set");
  process.exit(1);
}
if (l1["checksum/marketplace-lock"] === l2["checksum/marketplace-lock"]) {
  console.error("checksum/marketplace-lock did not change when marketplaceLock changed with identical config");
  process.exit(1);
}
if (l1["checksum/config"] === l2["checksum/config"]) {
  console.error("checksum/config did not change when marketplaceLock changed with identical config");
  process.exit(1);
}
if (l1["checksum/marketplace-lock"] !== l1r["checksum/marketplace-lock"] || l1["checksum/config"] !== l1r["checksum/config"]) {
  console.error("repeated identical Helm renders produced non-deterministic checksum annotations");
  process.exit(1);
}
console.log("ok");
' 2>&1)" || true
if [ "$CHECKSUM_CHECK" = "ok" ]; then
  pass "pod templates carry deterministic checksum/config and checksum/marketplace-lock annotations"
else
  fail "pod templates carry deterministic checksum/config and checksum/marketplace-lock annotations" "$CHECKSUM_CHECK"
fi

# ── internal secret is required and wired to every protected service ────
OUT="$(helm template t . --set image.tag=1.0.0 2>&1)" || true
case "$OUT" in
  *"GATEWAY_INTERNAL_SECRET is required"*) pass "missing internal secret name fails the render" ;;
  *) fail "missing internal secret name fails the render" "got: $OUT" ;;
esac
OUT="$(helm template t . --set image.tag=1.0.0 --set internalSecretSecretName=internal-secret 2>&1)"
SECRET_ENV_COUNT="$(printf '%s\n' "$OUT" | grep -c 'name: GATEWAY_INTERNAL_SECRET' || true)"
if [ "$SECRET_ENV_COUNT" -eq 3 ] && printf '%s\n' "$OUT" | grep -q 'name: internal-secret'; then
  pass "gateway, REST API, and Marketplace receive GATEWAY_INTERNAL_SECRET by default"
else
  fail "gateway, REST API, and marketplace-registry receive GATEWAY_INTERNAL_SECRET" "found $SECRET_ENV_COUNT secret env entries"
fi

summary
[ "$FAIL" -eq 0 ]
node ./verify_topology.mjs
