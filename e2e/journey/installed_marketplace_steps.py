"""Installed Marketplace release boundary journeys (S-375)."""
from __future__ import annotations
import json
import hashlib
import base64
import re
import shutil
import sys
import os
import tempfile
import tarfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Mapping, Sequence
from urllib.parse import urlsplit
from release_index import stable_platform_version
from installed_fixture import installed_path, layout_value, stop_fixture_host as stop_installer_fixture_host
from invocations import CompletedProcess, decode_ux_error_result, decode_ux_success_result, read_kb_create_cli_result, read_ux_cli_result, read_ux_cli_stream, run_command as evidence_run_command, run_pty_command
import jsonl
from journey_resources import active_platform_root, preserved_fixture_roots, register_preserved_fixture_root
from npm_candidate_fault_proxy import NpmCandidateFaultProxy
from installer_case_steps import (assert_s348_default_adapter_rows, assert_s348_openai_credential_warnings, component_profile_environment, isolated_apply_launcher, selected_component_service_ids)
CommandRunner = Callable[..., CompletedProcess]

def _gateway_registry_path(launcher: str, env: Mapping[str, str]) -> Path:
    home = Path(launcher).absolute().parents[2]
    return Path(env.get("XDG_DATA_HOME") or home / ".local" / "share") / "kb-create" / "gateway-roots.json"


def _spec_matches_install_record(spec: str, record: Mapping[str, object]) -> bool:
    if spec == record.get("spec"):
        return True
    package = record.get("package")
    record_id = record.get("id")
    version = record.get("version")
    for candidate in (package, record_id):
        if isinstance(candidate, str) and candidate:
            if spec == candidate or (isinstance(version, str) and version and spec == f"{candidate}@{version}"):
                return True
    return False


def assert_s375_marketplace_install_provenance(receipt: Mapping[str, object]) -> None:
    """Match sealed Marketplace default adapters and any requested non-adapter installs."""
    plan = receipt.get("plan")
    pins = plan.get("marketplaceDefaults") if isinstance(plan, Mapping) else None
    request = plan.get("request") if isinstance(plan, Mapping) else None
    install_specs = request.get("marketplaceInstallSpecs") if isinstance(request, Mapping) else None
    allowed_specs = [spec for spec in (install_specs or []) if isinstance(spec, str) and spec]
    installs = receipt.get("marketplaceInstalls")
    if not isinstance(pins, list) or not pins or not isinstance(installs, list):
        raise RuntimeError("installed receipt omitted Marketplace default pins or provenance records")
    adapter_records = [record for record in installs
                       if isinstance(record, Mapping) and record.get("primaryKind", "adapter") == "adapter"]
    other_records = [record for record in installs
                     if isinstance(record, Mapping) and record.get("primaryKind", "adapter") != "adapter"]
    if len(adapter_records) + len(other_records) != len(installs):
        raise RuntimeError("installed receipt contains an invalid Marketplace provenance record")
    records_by_id = {record.get("id"): record for record in adapter_records
                     if isinstance(record.get("id"), str)}
    if len(records_by_id) != len(adapter_records) or len(pins) != len({
            pin.get("id") for pin in pins if isinstance(pin, Mapping)}):
        raise RuntimeError("installed receipt contains duplicate Marketplace default pins or provenance records")
    pin_ids = {pin.get("id") for pin in pins if isinstance(pin, Mapping)}
    if set(records_by_id) != pin_ids:
        raise RuntimeError("installed Marketplace provenance does not cover exactly the sealed default pins")
    for pin in pins:
        if not isinstance(pin, Mapping) or not isinstance(pin.get("id"), str):
            raise RuntimeError("installed plan contains an invalid Marketplace default pin")
        record = records_by_id.get(pin["id"])
        source = pin.get("source")
        expected_source = source.get("kind") if isinstance(source, Mapping) else None
        expected_source_url = source.get("url") if isinstance(source, Mapping) else None
        if (not isinstance(record, Mapping)
                or record.get("package") != pin.get("package")
                or record.get("version") != pin.get("version")
                or record.get("sha256") != pin.get("sha256")
                or record.get("integrity") != pin.get("integrity")
                or not isinstance(expected_source, str) or record.get("source") != expected_source
                or not isinstance(expected_source_url, str) or not expected_source_url
                or record.get("sourceUrl") != expected_source_url):
            raise RuntimeError(f"Marketplace provenance does not match the sealed default pin {pin['id']!r}")
    for record in other_records:
        if not any(_spec_matches_install_record(spec, record) for spec in allowed_specs):
            raise RuntimeError(
                f"installed receipt contains unexpected non-adapter Marketplace record {record.get('id')!r}"
            )


def component_profile_cli_command(platform_root: Path, args: Sequence[str]) -> list[str]:
    """Address the CLI installed in this profile rather than relying on a shared PATH shim."""
    executable = active_platform_root(platform_root) / ".kb/v2/bin/kb"
    if not executable.is_file():
        raise RuntimeError(f"installed component profile CLI is missing: {executable}")
    return [str(executable), *args]


def _stop_s375_owned_host(root: Path, launcher: str, run_command: CommandRunner,
                          env: Mapping[str, str] | None = None) -> None:
    """Retain the fixture whenever a staged host cannot be confirmed stopped."""
    if (root / ".journey-uncertain-host-start").exists():
        raise RuntimeError("unexpected host startup was reported; preserve the fixture for inspection")
    receipt = installed_path(root, "currentLink", ".kb/v2/receipt.json")
    if receipt.is_file():
        stop_installer_fixture_host(root, launcher, run_command)
    pid_files = list(root.rglob("host.pid")) if root.exists() else []
    if pid_files:
        stopped = run_command([launcher, "stop", "--platform-root", str(root), "--json"],
                              env=env, timeout=120)
        if stopped.returncode or any(path.exists() for path in pid_files):
            raise RuntimeError("could not confirm the run-owned staged host stopped")
    if root.exists() and any(root.rglob("host.pid")):
        raise RuntimeError("run-owned host state remains after stop")


@contextmanager
def _temporary_installed_fixture_directory(parent_dir: Path, *, prefix: str, root_name: str,
                                           launcher: str, run_command: CommandRunner):
    """Stop the disposable host before removing its root; retain it if cleanup fails."""
    parent = Path(tempfile.mkdtemp(prefix=prefix, dir=parent_dir))
    rollback_root = parent / root_name
    operation_error: BaseException | None = None
    try:
        yield parent
    except BaseException as error:
        operation_error = error

    cleanup_error: BaseException | None = None
    try:
        _stop_s375_owned_host(rollback_root, launcher, run_command)
    except BaseException as error:
        cleanup_error = error
    if cleanup_error is None:
        try:
            shutil.rmtree(parent)
        except BaseException as error:
            cleanup_error = error
    if cleanup_error is not None:
        register_preserved_fixture_root(parent)
        if operation_error is not None:
            raise RuntimeError(
                f"{operation_error}; installed fixture cleanup also failed: {cleanup_error}; "
                f"fixture root preserved at {parent}"
            ) from operation_error
        raise RuntimeError(
            f"installed fixture cleanup failed: {cleanup_error}; fixture root preserved at {parent}"
        ) from cleanup_error
    if operation_error is not None:
        raise operation_error.with_traceback(operation_error.__traceback__)


@contextmanager
def _s375_artifact_directory(parent_dir: Path):
    """Keep derived index/package fixtures when a nested installed root needs preservation."""
    parent = Path(tempfile.mkdtemp(prefix="s375-marketplace-failure-", dir=parent_dir))
    operation_error: BaseException | None = None
    try:
        yield parent
    except BaseException as error:
        operation_error = error

    preserved_children = [path for path in preserved_fixture_roots()
                          if Path(path) == parent or Path(path).is_relative_to(parent)]
    cleanup_error: BaseException | None = None
    if preserved_children:
        register_preserved_fixture_root(parent)
    else:
        try:
            shutil.rmtree(parent)
        except BaseException as error:
            cleanup_error = error
            register_preserved_fixture_root(parent)

    if cleanup_error is not None:
        if operation_error is not None:
            raise RuntimeError(
                f"{operation_error}; S-375.3 artifact fixture cleanup also failed: {cleanup_error}; "
                f"fixture root preserved at {parent}"
            ) from operation_error
        raise RuntimeError(
            f"S-375.3 artifact fixture cleanup failed: {cleanup_error}; fixture root preserved at {parent}"
        ) from cleanup_error
    if operation_error is not None:
        raise operation_error.with_traceback(operation_error.__traceback__)


@contextmanager
def _s375_attempt_root(parent_dir: Path, *, launcher: str, run_command: CommandRunner,
                       env: Mapping[str, str]):
    """Own one S-375 isolated install root, stopping any host even if activation failed."""
    parent = Path(tempfile.mkdtemp(prefix="s375-marketplace-install-", dir=parent_dir))
    root = parent / "root"
    operation_error: BaseException | None = None
    try:
        yield root
    except BaseException as error:
        operation_error = error

    cleanup_error: BaseException | None = None
    try:
        _stop_s375_owned_host(root, launcher, run_command, env)
        shutil.rmtree(parent)
    except BaseException as error:
        cleanup_error = error
    if cleanup_error is not None:
        register_preserved_fixture_root(parent)
        if operation_error is not None:
            raise RuntimeError(
                f"{operation_error}; S-375.3 root cleanup also failed: {cleanup_error}; "
                f"fixture root preserved at {parent}"
            ) from operation_error
        raise RuntimeError(
            f"S-375.3 root cleanup failed: {cleanup_error}; fixture root preserved at {parent}"
        ) from cleanup_error
    if operation_error is not None:
        raise operation_error.with_traceback(operation_error.__traceback__)


def _s375_install_log_files(root: Path, env: Mapping[str, str]) -> set[Path]:
    """Find text logs/diagnostic files rooted in the attempt or its npm cache."""
    cache = Path(env.get("npm_config_cache") or env.get("NPM_CONFIG_CACHE")
                 or (Path(env["HOME"]) / ".npm"))
    roots = (root, cache / "_logs")
    found: set[Path] = set()
    for directory in roots:
        if not directory.is_dir():
            continue
        for path in directory.rglob("*"):
            if not path.is_file():
                continue
            name = path.name.lower()
            if path.suffix.lower() in {".log", ".jsonl"} or "diagnostic" in name:
                found.add(path)
    return found


def _s375_update_index(*, stable_index: Path, packages: Path, registry_url: str) -> Path:
    """Verify the generated N+1 index and its Marketplace archives came from candidate tarballs."""
    update_index = stable_index.parent / "release-index-update.json"
    if not update_index.is_file():
        raise RuntimeError("S-375 Marketplace fixture omitted its separately sealed update index")
    stable = json.loads(stable_index.read_text(encoding="utf-8"))
    update = json.loads(update_index.read_text(encoding="utf-8"))
    stable_version, update_version = stable_platform_version(stable), stable_platform_version(update)
    def numeric_version(value: str) -> tuple[int, int, int] | None:
        match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", value)
        return tuple(int(part) for part in match.groups()) if match else None
    old, new = numeric_version(stable_version), numeric_version(update_version)
    if old is None or new is None or new <= old:
        raise RuntimeError("S-375 update index is not a newer stable platform candidate")

    pins = [pin for pin in update.get("marketplaceDefaults", [])
            if isinstance(pin, dict) and pin.get("platformVersion") == update_version]
    stable_pins = [pin for pin in stable.get("marketplaceDefaults", [])
                   if isinstance(pin, dict) and pin.get("platformVersion") == stable_version]
    if (not pins or {pin.get("id") for pin in pins} != {pin.get("id") for pin in stable_pins}
            or any(pin.get("source", {}).get("url") != registry_url for pin in pins)):
        raise RuntimeError("S-375 update index changed the default adapter set or its sealed source")
    for pin in pins:
        package, version = pin.get("package"), pin.get("version")
        if not isinstance(package, str) or not isinstance(version, str):
            raise RuntimeError("S-375 update pin has no exact package identity")
        archive = packages / f"{package.removeprefix('@').replace('/', '-')}-{version}.tgz"
        if not archive.is_file():
            raise RuntimeError(f"S-375 update pin has no exact local candidate archive: {package}@{version}")
        sha256, sha512 = hashlib.sha256(), hashlib.sha512()
        with archive.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                sha256.update(chunk)
                sha512.update(chunk)
        integrity = "sha512-" + base64.b64encode(sha512.digest()).decode("ascii")
        if pin.get("sha256") != sha256.hexdigest() or pin.get("integrity") != integrity:
            raise RuntimeError(f"S-375 update pin digest differs from its candidate archive: {package}")
    return update_index


def _s375_receipt_runtime_inventory(receipt: Mapping[str, object]) -> list[tuple[str, ...]]:
    plan = receipt.get("plan")
    rows = plan.get("platformRuntimeArtifacts", []) if isinstance(plan, Mapping) else []
    inventory = []
    for artifact in rows:
        if not isinstance(artifact, Mapping):
            continue
        provenance = artifact.get("provenance")
        integrity = provenance.get("integrity", "") if isinstance(provenance, Mapping) else ""
        inventory.append(tuple(str(value) for value in (
            artifact.get("package", ""), artifact.get("version", ""),
            artifact.get("sha256", ""), integrity)))
    return sorted(inventory)


def _s375_assert_installed_runtime_graph(index: Mapping[str, object], receipt: Mapping[str, object],
                                         install_root: Path) -> None:
    """Verify sealed runtime overrides and the peer packages materialized at the root."""
    version = stable_platform_version(index)
    plan = receipt.get("plan")
    service_graph = plan.get("serviceGraph") if isinstance(plan, Mapping) else None
    selected_version = service_graph.get("platformVersion") if isinstance(service_graph, Mapping) else None
    if selected_version != version:
        raise RuntimeError("S-375 installed receipt does not select the platform in the sealed index")
    cache_root = install_root / layout_value("sharedRuntimePaths.kb_v2_cache.statePath")
    package_root = install_root / layout_value("packageManagerStateDirectories.installer.path")
    workspace_path = package_root / "pnpm-workspace.yaml"
    try:
        workspace_text = workspace_path.read_text(encoding="utf-8")
    except OSError as error:
        raise RuntimeError("S-375 installed runtime workspace configuration is missing") from error
    if not re.search(r"(?m)^autoInstallPeers:\s*false\s*$", workspace_text):
        raise RuntimeError("S-375 installed runtime graph does not disable pnpm peer auto-install")

    bundle = next((row for row in index.get("platforms", [])
                   if isinstance(row, Mapping) and row.get("version") == version), None)
    if not isinstance(bundle, Mapping):
        raise RuntimeError(f"S-375 sealed index has no platform bundle {version}")
    raw_artifacts = bundle.get("runtimeArtifacts")
    if not isinstance(raw_artifacts, list) or any(not isinstance(row, Mapping) for row in raw_artifacts):
        raise RuntimeError("S-375 sealed runtime inventory is malformed")
    artifacts = raw_artifacts
    receipt_rows = plan.get("platformRuntimeArtifacts") if isinstance(plan, Mapping) else None
    if not isinstance(receipt_rows, list) or any(not isinstance(row, Mapping) for row in receipt_rows):
        raise RuntimeError("S-375 receipt runtime inventory is malformed")
    inventory_by_name: dict[str, Mapping[str, object]] = {}
    for artifact in artifacts:
        name, artifact_version, sha256 = (artifact.get(key) for key in ("package", "version", "sha256"))
        if not all(isinstance(value, str) and value for value in (name, artifact_version, sha256)):
            raise RuntimeError("S-375 sealed runtime inventory contains an incomplete artifact")
        if name in inventory_by_name:
            raise RuntimeError(f"S-375 sealed runtime inventory repeats package {name}")
        inventory_by_name[str(name)] = artifact

    roots = plan.get("artifacts", []) if isinstance(plan, Mapping) else []
    if not isinstance(roots, list) or any(not isinstance(row, Mapping) for row in roots):
        raise RuntimeError("S-375 selected install artifact roots are malformed")
    root_by_package = {row.get("package"): row for row in roots if isinstance(row.get("package"), str)}
    defaults = plan.get("marketplaceDefaults", []) if isinstance(plan, Mapping) else []
    if not isinstance(defaults, list) or any(not isinstance(row, Mapping) for row in defaults):
        raise RuntimeError("S-375 selected Marketplace runtime edges are malformed")
    selected: dict[str, tuple[str, str, str, str]] = {}
    selected_providers: set[str] = set()
    for pin in defaults:
        dependencies = pin.get("runtimeDependencies", [])
        if not isinstance(dependencies, list) or any(not isinstance(row, Mapping) for row in dependencies):
            raise RuntimeError("S-375 Marketplace runtime dependency edges are malformed")
        for dependency in dependencies:
            if dependency.get("owner") != "platform":
                continue
            name = dependency.get("package")
            sealed = inventory_by_name.get(name) if isinstance(name, str) else None
            identity = tuple(str(dependency.get(key, "")) for key in ("package", "version", "sha256", "integrity"))
            if sealed is None or identity != tuple(str(sealed.get(key, "")) for key in
                                                    ("package", "version", "sha256", "integrity")):
                raise RuntimeError(f"S-375 Marketplace runtime edge is not sealed in selected platform: {name}")
            root = root_by_package.get(name)
            if root is not None:
                if (root.get("version") != sealed.get("version") or root.get("sha256") != sealed.get("sha256")
                        or root.get("tarball") != sealed.get("tarball")):
                    raise RuntimeError(f"S-375 selected artifact root conflicts with sealed runtime edge: {name}")
                continue
            prior = selected.get(name)
            if prior is not None and prior != identity:
                raise RuntimeError(f"S-375 selected runtime edges conflict for {name}")
            selected[name] = identity
            if dependency.get("dependencyType") == "peer":
                selected_providers.add(name)

    selected_receipt = _s375_receipt_runtime_inventory(receipt)
    expected_selected = sorted(selected.values())
    if selected_receipt != expected_selected:
        raise RuntimeError("S-375 receipt runtime graph differs from selected Marketplace runtime edges")
    if len(receipt_rows) != len(selected):
        raise RuntimeError("S-375 receipt runtime graph contains extra or duplicate dependencies")

    by_name: dict[str, Mapping[str, object]] = {}
    overrides: dict[str, str] = {}
    for name in selected:
        artifact = inventory_by_name[name]
        _name, artifact_version, sha256 = (artifact.get(key) for key in ("package", "version", "sha256"))
        archive_path = cache_root / "packages" / f"{sha256}.tgz"
        try:
            archive = archive_path.read_bytes()
        except OSError as error:
            raise RuntimeError(f"S-375 exact runtime archive is not materialized: {name}@{artifact_version}") from error
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode("ascii")
        if hashlib.sha256(archive).hexdigest() != sha256 or integrity != artifact.get("integrity"):
            raise RuntimeError(f"S-375 materialized runtime archive differs from sealed SHA/SRI: {name}@{artifact_version}")
        by_name[str(name)] = artifact
        overrides[str(name)] = "file:" + str(archive_path.resolve())

    for name, spec in overrides.items():
        line = re.compile(r"(?m)^\s*[\"']?" + re.escape(name) + r"[\"']?:\s*[\"']?" +
                          re.escape(spec) + r"[\"']?\s*$")
        if len(line.findall(workspace_text)) != 1:
            raise RuntimeError(f"S-375 runtime override does not point to its exact sealed archive: {name}")

    providers = plan.get("platformRuntimeProviders", []) if isinstance(plan, Mapping) else []
    if (not isinstance(providers, list) or any(not isinstance(name, str) for name in providers)
            or len(providers) != len(set(providers)) or set(providers) != selected_providers):
        raise RuntimeError("S-375 receipt runtime peer providers differ from selected Marketplace peer edges")
    package_json_path = package_root / "package.json"
    try:
        package_json = json.loads(package_json_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError("S-375 installed runtime package manifest is missing") from error
    dependencies = package_json.get("dependencies", {})
    if not isinstance(dependencies, Mapping):
        raise RuntimeError("S-375 installed runtime dependencies are invalid")
    for name in providers:
        artifact = by_name.get(name) if isinstance(name, str) else None
        if artifact is None:
            raise RuntimeError(f"S-375 required peer provider is absent from sealed runtime graph: {name}")
        expected_spec = "file:" + str((cache_root / "packages" / f"{artifact['sha256']}.tgz").resolve())
        if dependencies.get(name) != expected_spec:
            raise RuntimeError(f"S-375 required peer provider does not use its exact sealed archive: {name}")
        manifest_path = package_root / "node_modules" / Path(*name.split("/")) / "package.json"
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError(f"S-375 required peer provider is not materialized: {name}") from error
        if manifest.get("name") != name or manifest.get("version") != artifact.get("version"):
            raise RuntimeError(f"S-375 installed peer provider differs from sealed identity: {name}")


def _s375_runtime_projection(root: Path) -> tuple[tuple[str, ...], dict]:
    """Capture all workspace overrides and direct dependencies, including unrelated entries."""
    package_root = root / layout_value("packageManagerStateDirectories.installer.path")
    lines = (package_root / "pnpm-workspace.yaml").read_text(encoding="utf-8").splitlines()
    overrides: list[str] = []
    in_overrides = False
    for line in lines:
        if line == "overrides:":
            in_overrides = True
            continue
        if in_overrides and line and not line[0].isspace():
            break
        if in_overrides and line.strip():
            overrides.append(line.strip())
    if not in_overrides:
        raise RuntimeError("S-375 installed workspace omitted its override map")
    manifest = json.loads((package_root / "package.json").read_text(encoding="utf-8"))
    dependencies = manifest.get("dependencies")
    if not isinstance(dependencies, dict):
        raise RuntimeError("S-375 installed runtime dependencies are invalid")
    return tuple(sorted(overrides)), dependencies


def _s375_marketplace_lock_entries(lock_bytes: bytes) -> dict:
    try:
        lock = json.loads(lock_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("S-375 installed Marketplace lock is not valid JSON") from error
    adapters = lock.get("adapters") if isinstance(lock, dict) else None
    if lock.get("schema") != "kb.marketplace/3" or not isinstance(adapters, dict):
        raise RuntimeError("S-375 installed Marketplace lock omitted its adapter entries")
    return adapters


def _s375_assert_no_secret_leak(*, completed: CompletedProcess[str], error: Mapping[str, object],
                                root: Path, calls_path: Path, calls_before: int,
                                secrets: set[str], label: str) -> None:
    visible = "\n".join((completed.stdout or "", completed.stderr or "", json.dumps(error)))
    if any(secret and secret in visible for secret in secrets):
        raise RuntimeError(f"{label} diagnostic exposed a credential value")
    if not calls_path.is_file():
        raise RuntimeError(f"{label} Journey invocation log is unavailable")
    new_calls = jsonl.read_jsonl(calls_path)[calls_before:]
    matching = [row.value for row in new_calls if row.error is None and isinstance(row.value, dict)
                and isinstance(row.value.get("argv"), list) and str(root) in row.value["argv"]]
    if len(matching) != 1 or any(secret and secret in json.dumps(matching[0]) for secret in secrets):
        raise RuntimeError(f"{label} invocation log is missing or exposed a credential value")
    failed_output = calls_path.parent / "failed-command-output.jsonl"
    if failed_output.is_file():
        matching_failures = [row.value for row in jsonl.read_jsonl(failed_output)
                             if row.error is None and isinstance(row.value, dict)
                             and isinstance(row.value.get("argv"), list)
                             and str(root) in row.value["argv"]]
        if any(secret and secret in json.dumps(row) for row in matching_failures for secret in secrets):
            raise RuntimeError(f"{label} failed-command log exposed a credential value")


def _s375_lock_matches_receipt(lock_bytes: bytes, receipt: Mapping[str, object]) -> dict:
    adapters = _s375_marketplace_lock_entries(lock_bytes)
    records = receipt.get("marketplaceInstalls")
    if not isinstance(records, list):
        raise RuntimeError("S-375 receipt omitted Marketplace install provenance")
    plan = receipt.get("plan")
    request = plan.get("request") if isinstance(plan, Mapping) else None
    install_specs = request.get("marketplaceInstallSpecs") if isinstance(request, Mapping) else None
    allowed_specs = [spec for spec in (install_specs or []) if isinstance(spec, str) and spec]
    adapter_records = [row for row in records
                       if isinstance(row, Mapping) and row.get("primaryKind", "adapter") == "adapter"]
    other_records = [row for row in records
                     if isinstance(row, Mapping) and row.get("primaryKind", "adapter") != "adapter"]
    for record in other_records:
        if not any(_spec_matches_install_record(spec, record) for spec in allowed_specs):
            raise RuntimeError(
                f"S-375 receipt contains unexpected non-adapter Marketplace record {record.get('id')!r}"
            )
    by_id = {row.get("id"): row for row in adapter_records}
    if not by_id or set(by_id) != set(adapters):
        raise RuntimeError("S-375 Marketplace lock does not contain exactly the receipt's default adapter entries")
    for adapter_id, record in by_id.items():
        row = adapters[adapter_id]
        if (row.get("package") != record.get("package")
                or row.get("version") != record.get("version")
                or row.get("integrity") != record.get("integrity")
                or row.get("artifactSha256") != record.get("sha256")
                or row.get("marketplaceSource") != record.get("source")
                or row.get("marketplaceSourceUrl") != record.get("sourceUrl")
                or row.get("source") != "marketplace"
                or row.get("enabled") is not True):
            raise RuntimeError(f"S-375 Marketplace lock does not match exact enabled default {adapter_id}")
    return adapters


def _s375_assert_lock_for_index(lock_bytes: bytes, receipt: Mapping[str, object],
                                index: Mapping[str, object]) -> dict:
    """Require lock and receipt provenance to equal every sealed default pin."""
    adapters = _s375_lock_matches_receipt(lock_bytes, receipt)
    pins = update_pins_by_id(index)
    if not pins or set(pins) != set(adapters):
        raise RuntimeError("S-375 installed Marketplace entries differ from the sealed default set")
    for adapter_id, pin in pins.items():
        row = adapters[adapter_id]
        source_url = pin.get("source", {}).get("url") if isinstance(pin.get("source"), Mapping) else None
        if (row.get("package") != pin.get("package") or row.get("version") != pin.get("version")
                or row.get("artifactSha256") != pin.get("sha256")
                or row.get("integrity") != pin.get("integrity")
                or row.get("marketplaceSourceUrl") != source_url):
            raise RuntimeError(f"S-375 installed Marketplace entry differs from sealed pin {adapter_id}")
    return adapters


def _s375_fixture_health(*, launcher: str, root: Path, env: Mapping[str, str], label: str) -> dict:
    status_result = evidence_run_command([launcher, "status", "--platform-root", str(root), "--json"],
                                         env=env, timeout=60)
    status = decode_ux_success_result(read_kb_create_cli_result("status", status_result))
    doctor_result = evidence_run_command([launcher, "doctor", "--platform-root", str(root), "--json"],
                                         env=env, timeout=180)
    doctor = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor_result))
    if (status_result.returncode != 0 or status.get("running") is not True
            or status.get("reachable") is not True or doctor_result.returncode != 0
            or doctor.get("running") is not True or doctor.get("reachable") is not True):
        raise RuntimeError(f"{label} did not leave the previous or restored host healthy")
    return status


def _s375_json_command(run_command: CommandRunner, args: list[str], label: str,
                       env: Mapping[str, str]) -> dict:
    """Run an S-375 lifecycle command with its isolated environment bound to the runner."""
    result = run_command(args, env=env, timeout=1200)
    if result.returncode:
        raise RuntimeError(f"{label} failed; inspect structured installer diagnostics")
    payload = decode_ux_success_result(read_kb_create_cli_result(args[1], result))
    if not isinstance(payload, dict):
        raise RuntimeError(f"{label} did not return a structured result")
    return payload


def _run_s375_default_workflow(*, launcher: str, root: Path, project: Path,
                               env: Mapping[str, str]) -> None:
    from adapter_defaults_steps import _project_state_dir
    from workflow_steps import _run_id, _terminal_run, _wait_for_workflow_fixtures, prepare_workflow_fixtures

    env = dict(env)
    env["KB_JOURNEY_PLATFORM_ROOT"] = str(root)
    env["KB_JOURNEY_CLI_PATH"] = component_profile_cli_command(root, [])[0]
    workflows = project / ".kb" / "workflows"
    workflows.mkdir(parents=True, exist_ok=True)
    hello = workflows / "e2e-hello.yml"
    if hello.exists():
        raise RuntimeError("S-375.5 clean project unexpectedly already contains e2e-hello.yml")
    hello.write_text(
        "name: e2e-hello\nversion: 1.0.0\ndescription: S-375 rollback default-storage workflow\n"
        "on:\n  manual: true\njobs:\n  smoke:\n    runsOn: local\n    steps:\n"
        "      - name: Say hello\n        id: hello\n        uses: builtin:shell\n"
        "        with:\n          command: echo rollback-workflow\n",
        encoding="utf-8",
    )
    prepare_workflow_fixtures(project, include_command_fixture=True)
    _wait_for_workflow_fixtures(env=env, cwd=project, clock=time.monotonic,
                                sleep=time.sleep, additional_ids=("e2e-hello",))
    started = evidence_run_command(
        component_profile_cli_command(root, ["workflow", "run", "--workflow-id=e2e-hello", "--json"]),
        cwd=str(project), env=env, timeout=180)
    if started.returncode != 0:
        raise RuntimeError("S-375.5 restored Workflow component could not start e2e-hello")
    run_id = _run_id(decode_ux_success_result(read_ux_cli_result(started)))
    detail = _terminal_run(run_id, env=env, cwd=project)
    if detail.get("status") != "success":
        raise RuntimeError("S-375.5 restored Workflow component did not complete e2e-hello")
    project_state = _project_state_dir(project, dict(env))
    storage_root = project_state / "storage"
    adapters = evidence_run_command(
        component_profile_cli_command(root, ["adapter", "list", "--json"]),
        cwd=str(project), env=env, timeout=120)
    adapter_data = decode_ux_success_result(read_ux_cli_result(adapters))
    storage = next((row for row in adapter_data.get("adapters", [])
                    if isinstance(row, dict) and row.get("slot") == "storage"), None)
    record_path = storage_root / "workflows" / f"{run_id}.json"
    if (not isinstance(storage, dict) or storage.get("baseDir") != str(storage_root)
            or not record_path.is_file()):
        raise RuntimeError("S-375.5 restored default-backed Workflow did not write its default-storage record")
    try:
        record = json.loads(record_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError("S-375.5 restored default-storage record is not readable JSON") from error
    if record.get("runId") != run_id or str(record.get("status", "")).lower() != "success":
        raise RuntimeError("S-375.5 default-storage record does not match the successful restored Workflow run")


def run_s375_workflow_default_storage_step(*, launcher: str, stable_index: Path,
                                          platform_root: Path, registry: str,
                                          run_command: CommandRunner,
                                          env: Mapping[str, str] | None) -> None:
    """Install the exact Workflow selection and prove its real run uses Marketplace defaults."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-375.2 requires the isolated installed Journey environment")
    from adapter_defaults_steps import _assert_no_project_adapter_config, _project_state_dir, config
    from workflow_steps import (_run_id, _terminal_run, _wait_for_workflow_fixtures,
                                prepare_workflow_fixtures)

    with _temporary_installed_fixture_directory(
            Path(env["HOME"]), prefix="s375-workflow-defaults-", root_name="platform",
            launcher=launcher, run_command=run_command) as parent:
        home = parent
        root = home / "platform"
        project = home / "project"
        project.mkdir()
        bin_dir = home / ".local" / "bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        isolated_launcher = isolated_apply_launcher(launcher, bin_dir)
        child_env = component_profile_environment(env, home, project, "s375-workflow-defaults", registry=registry)
        child_env["KB_JOURNEY_PLATFORM_ROOT"] = str(root)
        answered: set[str] = set()

        def answer_prompts(transcript: str) -> str | None:
            answers = (
                ("Scenario [", "custom\n"),
                ("Platform channel [", "\n"),
                ("Optional components [", "workflow\n"),
                ("Studio access [", "\n"),
                ("Plugins (comma-separated IDs; blank for none)", "\n"),
                ("Adapters (comma-separated IDs; blank for automatic providers)", "\n"),
            )
            for prefix, answer in answers:
                if prefix in transcript and prefix not in answered:
                    answered.add(prefix)
                    return answer
            return None

        completed, _ = run_pty_command(
            [isolated_launcher, "install", "--index", str(stable_index), "--platform-root", str(root),
             "--project-root", str(project)],
            env=child_env, timeout=1200, on_output=answer_prompts, raise_on_timeout=False,
        )
        transcript = completed.stdout or ""
        if completed.returncode != 0:
            raise RuntimeError(f"S-375.2 Workflow profile install failed with exit {completed.returncode}: "
                               "inspect the structured installer diagnostics")
        receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        plan = receipt.get("plan", {})
        request = plan.get("request", {})
        if request.get("components") != ["workflow"]:
            raise RuntimeError(f"S-375.2 install did not select Workflow exactly: {request.get('components')!r}")
        if (receipt.get("projectCanonicalPath") != str(project.resolve())
                or not isinstance(receipt.get("projectId"), str) or not receipt["projectId"]):
            raise RuntimeError("S-375.2 install did not register its fixture project")
        index = json.loads(Path(stable_index).read_text(encoding="utf-8"))
        platform_bundle = next((item for item in index.get("platforms", [])
                                if isinstance(item, dict) and item.get("serviceSelection")), None)
        if not isinstance(platform_bundle, dict):
            raise RuntimeError("S-375.2 sealed index omitted component-selection metadata")
        service_ids = {row.get("id") for row in plan.get("serviceGraph", {}).get("services", [])
                       if isinstance(row, dict)}
        if service_ids != selected_component_service_ids(platform_bundle, ("workflow",)):
            raise RuntimeError("S-375.2 installed plan did not resolve exactly the Workflow-selected service graph")
        assert_s375_marketplace_install_provenance(receipt)

        child_env["KB_JOURNEY_CLI_PATH"] = component_profile_cli_command(root, [])[0]
        cli = lambda args: evidence_run_command(
            component_profile_cli_command(root, args), cwd=str(project), env=child_env, timeout=180)
        adapter_list = cli(["adapter", "list", "--json"])
        adapter_data = decode_ux_success_result(read_ux_cli_result(adapter_list))
        rows = {row.get("slot"): row for row in adapter_data.get("adapters", [])
                if isinstance(row, dict) and isinstance(row.get("slot"), str)}
        if adapter_list.returncode != 0:
            raise RuntimeError("S-375.2 installed CLI could not list default adapters")
        assert_s348_default_adapter_rows(rows)

        doctor = evidence_run_command([isolated_launcher, "doctor", "--platform-root", str(root), "--json"],
                                      env=child_env, timeout=180)
        doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
        if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
            raise RuntimeError("S-375.2 doctor did not report a healthy running and reachable host")
        assert_s348_openai_credential_warnings(
            [row for row in doctor_data.get("findings", []) if isinstance(row, dict)])
        if "OPENAI_API_KEY" in child_env:
            raise RuntimeError("S-375.2 local install unexpectedly inherited OPENAI_API_KEY")

        _assert_no_project_adapter_config(project)
        platform_config = config(active_platform_root(root)).get("platform", {})
        for key in ("adapters", "adapterOptions"):
            if platform_config.get(key):
                raise RuntimeError(f"S-375.2 install wrote user platform {key}")

        workflows = project / ".kb" / "workflows"
        workflows.mkdir(parents=True, exist_ok=True)
        hello = workflows / "e2e-hello.yml"
        if hello.exists():
            raise RuntimeError("S-375.2 clean fixture project already contains e2e-hello.yml")
        hello.write_text(
            "name: e2e-hello\nversion: 1.0.0\ndescription: Installed Journey default-storage smoke workflow\n"
            "on:\n  manual: true\njobs:\n  smoke:\n    runsOn: local\n    steps:\n"
            "      - name: Say hello\n        id: hello\n        uses: builtin:shell\n"
            "        with:\n          command: echo hello-workflow\n",
            encoding="utf-8",
        )
        prepare_workflow_fixtures(project, include_command_fixture=True)
        _wait_for_workflow_fixtures(env=child_env, cwd=project, clock=time.monotonic,
                                    sleep=time.sleep, additional_ids=("e2e-hello",))
        started = cli(["workflow", "run", "--workflow-id=e2e-hello", "--json"])
        if started.returncode != 0:
            raise RuntimeError("S-375.2 could not start e2e-hello using the installed Workflow component")
        run_id = _run_id(decode_ux_success_result(read_ux_cli_result(started)))
        detail = _terminal_run(run_id, env=child_env, cwd=project)
        if detail.get("status") != "success":
            raise RuntimeError(f"S-375.2 e2e-hello did not finish successfully: {detail!r}")

        project_state = _project_state_dir(project, child_env)
        storage_root = project_state / "storage"
        if rows.get("storage", {}).get("baseDir") != str(storage_root):
            raise RuntimeError("S-375.2 did not use the default filesystem storage root for the registered project")
        run_record = storage_root / "workflows" / f"{run_id}.json"
        if not run_record.is_file():
            raise RuntimeError("S-375.2 successful workflow run record is missing from default storage")
        try:
            record = json.loads(run_record.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError("S-375.2 default-storage workflow record is not readable JSON") from error
        if record.get("runId") != run_id or str(record.get("status", "")).lower() != "success":
            raise RuntimeError("S-375.2 default-storage record does not match the successful e2e-hello run")


def _assert_candidate_platform_assets_preserved(original: Mapping[str, object],
                                                derived: Mapping[str, object],
                                                registry_url: str) -> None:
    """Preserve sealed bytes while allowing runtime tarballs' expected registry origin change."""
    def platform_rows(index: Mapping[str, object]) -> dict[tuple[str, str, str], Mapping[str, object]]:
        rows = index.get("platforms")
        if not isinstance(rows, list) or not rows:
            raise RuntimeError("release index omitted platform asset rows")
        result: dict[tuple[str, str, str], Mapping[str, object]] = {}
        for row in rows:
            if not isinstance(row, Mapping):
                raise RuntimeError("release index contains an invalid platform asset row")
            key = tuple(row.get(field) for field in ("id", "version", "package"))
            if any(not isinstance(value, str) or not value for value in key):
                raise RuntimeError("release index platform asset row omitted its ID, version, or package")
            if key in result:
                raise RuntimeError(f"release index contains duplicate platform asset row {key!r}")
            result[key] = row
        return result

    def origin(value: object) -> tuple[str, str, int | None] | None:
        if not isinstance(value, str):
            return None
        try:
            parsed = urlsplit(value)
            if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
                return None
            return parsed.scheme.lower(), parsed.hostname.lower(), parsed.port
        except ValueError:
            return None

    pins = original.get("marketplaceDefaults")
    if not isinstance(pins, list):
        raise RuntimeError("candidate index omitted source pins for platform artifact URL validation")
    source_origins = {
        origin(pin.get("source", {}).get("url"))
        for pin in pins if isinstance(pin, Mapping) and isinstance(pin.get("source"), Mapping)
    }
    source_origins.discard(None)
    expected_new_origin = origin(registry_url)
    if len(source_origins) != 1 or expected_new_origin is None:
        raise RuntimeError("candidate test index has ambiguous Marketplace registry origins")
    old_origin = next(iter(source_origins))

    before, after = platform_rows(original), platform_rows(derived)
    if set(before) != set(after):
        raise RuntimeError("derived test index changed candidate platform bundle identities")
    for identity, original_platform in before.items():
        derived_platform = after[identity]
        if original_platform.get("binaries", []) != derived_platform.get("binaries", []):
            raise RuntimeError(
                f"derived test index changed candidate platform binaries for {identity[0]}@{identity[1]}"
            )
        runtime_before = original_platform.get("runtimeArtifacts", [])
        runtime_after = derived_platform.get("runtimeArtifacts", [])
        if (not isinstance(runtime_before, list) or not isinstance(runtime_after, list)
                or len(runtime_before) != len(runtime_after)):
            raise RuntimeError(
                f"derived test index changed candidate platform runtimeArtifacts for {identity[0]}@{identity[1]}"
            )
        for before_artifact, after_artifact in zip(runtime_before, runtime_after):
            if not isinstance(before_artifact, Mapping) or not isinstance(after_artifact, Mapping):
                raise RuntimeError("candidate platform runtimeArtifacts contains an invalid row")
            before_identity = {key: value for key, value in before_artifact.items() if key != "tarball"}
            after_identity = {key: value for key, value in after_artifact.items() if key != "tarball"}
            if before_identity != after_identity:
                raise RuntimeError(
                    f"derived test index changed candidate platform runtime artifact identity or digest "
                    f"for {before_artifact.get('package')}@{before_artifact.get('version')}"
                )
            before_url, after_url = before_artifact.get("tarball"), after_artifact.get("tarball")
            try:
                before_parts = urlsplit(before_url) if isinstance(before_url, str) else None
                after_parts = urlsplit(after_url) if isinstance(after_url, str) else None
            except ValueError:
                before_parts = after_parts = None
            if (before_parts is None or after_parts is None or origin(before_url) != old_origin
                    or origin(after_url) != expected_new_origin
                    or (before_parts.path, before_parts.query, before_parts.fragment) !=
                    (after_parts.path, after_parts.query, after_parts.fragment)):
                raise RuntimeError(
                    f"derived test index changed candidate runtime artifact URL beyond the expected registry origin "
                    f"for {before_artifact.get('package')}@{before_artifact.get('version')}"
                )


def _s375_release_sealer(env: Mapping[str, str]) -> Path:
    # Container runner owns the Linux executable; the native workflow builds
    # its own executable for the host rather than executing a builder binary.
    if env.get("KB_JOURNEY_NATIVE_ROOT"):
        value = env.get("KB_JOURNEY_RELEASE_INDEX_SEALER")
        if not value:
            raise RuntimeError("native Journey release-index sealer was not configured")
        return Path(value)
    return Path("/usr/local/bin/kb-create-release-index")


def _s375_test_index(*, workspace: Path, candidate_root: Path, original_index: Path,
                     packages: Path, output: Path, sealer: Path, registry_url: str,
                     env: Mapping[str, str]) -> Path:
    """Reseal an isolated test index from the already packed candidate bytes."""
    candidate_manifest = candidate_root / "candidate-provenance.json"
    original = json.loads(original_index.read_text(encoding="utf-8"))
    builder_index = json.loads((candidate_root / "release-index.json").read_text(encoding="utf-8"))
    if original.get("digest") != builder_index.get("digest"):
        raise RuntimeError("S-375.3 installer index does not match the verified builder candidate")
    provenance = json.loads(candidate_manifest.read_text(encoding="utf-8"))
    expected_commit = env.get("KB_JOURNEY_EXPECTED_SOURCE_COMMIT") or provenance.get("sourceCommit")
    expected_tree = env.get("KB_JOURNEY_EXPECTED_SOURCE_TREE") or provenance.get("sourceTree")
    if not expected_commit or not expected_tree:
        raise RuntimeError("S-375.3 cannot verify the builder candidate source identity")
    verification = evidence_run_command(
        [sys.executable, str(workspace / "e2e/journey/candidate_provenance.py"), "verify",
         "--root", str(workspace), "--expected-commit", expected_commit, "--expected-tree", expected_tree],
        cwd=str(workspace), env=env, timeout=30)
    if verification.returncode != 0:
        raise RuntimeError("S-375.3 original builder candidate failed identity verification")
    if not sealer.is_file():
        raise RuntimeError("S-375 release-index sealer is unavailable for this runner")
    tools = candidate_root / "journey-test-tools"
    preparer = tools / "prepare-release-index.mjs"
    index_preparer = tools / "prepare-index.mjs"
    if not preparer.is_file() or not index_preparer.is_file():
        raise RuntimeError("S-375 candidate artifact omitted the bundled release preparers")
    candidate_packages = _s375_select_candidate_packages(
        original, packages, output.parent / f"{output.stem}-candidate-packages",
        workspace=workspace)
    executable_sealer = output.parent / "kb-create-release-index-test-tool"
    shutil.copyfile(sealer, executable_sealer)
    executable_sealer.chmod(0o700)

    runtime = next((item for item in original.get("platforms", [])
                    if isinstance(item, dict) and item.get("package") == "@kb-labs/core-runtime"), None)
    source_revision = provenance.get("sourceCommit")
    if not isinstance(runtime, dict) or not isinstance(source_revision, str):
        raise RuntimeError("S-375.3 original candidate omitted its platform runtime identity")
    binary = next((item for item in runtime.get("binaries", [])
                   if isinstance(item, dict) and isinstance(item.get("url"), str)), None)
    if not binary:
        raise RuntimeError("S-375.3 original candidate omitted its binary source URL")
    binary_url = urlsplit(binary["url"])
    path_parts = binary_url.path.rstrip("/").split("/")
    if len(path_parts) >= 3 and path_parts[-3] == "binaries":
        binary_base_path = "/".join(path_parts[:-3])
    else:
        binary_base_path = "/".join(path_parts[:-2])
    binary_base = f"{binary_url.scheme}://{binary_url.netloc}{binary_base_path}"

    args = ["node", str(preparer),
            "--packages-dir", str(candidate_packages),
            "--registry-manifest", str(workspace / "e2e/platform/registry-manifest.json"),
            "--sealer", str(executable_sealer),
            "--binary-dir", str(candidate_root),
            "--binary-manifest", str(candidate_root / "binary-manifest.json"),
            "--binary-manifest-map", str(candidate_root / "binary-manifest-map.json"),
            "--release-config", str(workspace / "tools/kb-create/config/platform-release.jsonc"),
            "--binary-version", runtime["version"],
            "--source-revision", source_revision,
            "--prepare-script", str(index_preparer),
            "--package-registry", registry_url,
            "--binary-base-url", binary_base,
            "--output", str(output)]
    prepared = evidence_run_command(args, cwd=str(workspace), env=env, timeout=900)
    if prepared.returncode != 0 or not output.is_file():
        detail = ((prepared.stderr or "")[-600:] + " " + (prepared.stdout or "")[-600:]).strip()
        raise RuntimeError(
            f"S-375 could not seal the isolated index from candidate tarballs "
            f"(exit={prepared.returncode}): {detail}")

    # The release preparer publishes generated Marketplace update tarballs
    # beside its input packages; retain those exact bytes for the fault proxy.
    update_packages = output.parent / "update-packages"
    if update_packages.is_dir():
        for archive in candidate_packages.glob("*.tgz"):
            target = packages / archive.name
            if not target.exists():
                shutil.copyfile(archive, target)
            update_target = update_packages / archive.name
            if not update_target.exists():
                shutil.copyfile(archive, update_target)
    derived = json.loads(output.read_text(encoding="utf-8"))
    if stable_platform_version(derived) != stable_platform_version(original):
        raise RuntimeError("S-375.3 derived index changed the exact candidate platform version")
    _assert_candidate_platform_assets_preserved(original, derived, registry_url)
    def pins(index: dict) -> dict[tuple[str, str], dict]:
        return {(row.get("package"), row.get("version")): row
                for row in index.get("marketplaceDefaults", []) if isinstance(row, dict)}
    original_pins, derived_pins = pins(original), pins(derived)
    if not original_pins or set(original_pins) != set(derived_pins):
        raise RuntimeError("S-375.3 derived index changed the candidate default package identities")
    for identity, original_pin in original_pins.items():
        derived_pin = derived_pins[identity]
        for field in ("id", "package", "version", "platformVersion", "sha256", "integrity", "runtimeDependencies"):
            if derived_pin.get(field) != original_pin.get(field):
                raise RuntimeError(f"S-375.3 derived index changed candidate pin {identity[0]} {field}")
        if derived_pin.get("source", {}).get("url") != registry_url:
            raise RuntimeError(f"S-375.3 derived index did not seal the run-owned source for {identity[0]}")
    return output


def _s375_select_candidate_packages(index: Mapping[str, object], source: Path, destination: Path,
                                    *, workspace: Path, marketplace_manifest: Path | None = None) -> Path:
    """Select only sealed package identities from the multi-version E2E registry fixture."""
    identities: set[tuple[str, str]] = set()
    marketplace_hashes: dict[tuple[str, str], str] = {}

    def add_rows(rows: object) -> None:
        if not isinstance(rows, list):
            return
        for row in rows:
            if not isinstance(row, Mapping):
                continue
            package, version = row.get("package"), row.get("version")
            if isinstance(package, str) and package and isinstance(version, str) and version:
                identities.add((package, version))

    for key in ("sdks", "plugins", "adapters", "marketplaceDefaults"):
        add_rows(index.get(key))
    for platform in index.get("platforms", []) if isinstance(index.get("platforms"), list) else []:
        if not isinstance(platform, Mapping):
            continue
        add_rows([platform])
        for key in ("members", "runtimeArtifacts", "adapterRefs"):
            add_rows(platform.get(key))
    for pin in index.get("marketplaceDefaults", []) if isinstance(index.get("marketplaceDefaults"), list) else []:
        if isinstance(pin, Mapping):
            runtime_dependencies = pin.get("runtimeDependencies")
            if isinstance(runtime_dependencies, list):
                # The production release sealer records only internal @kb-labs
                # runtime edges here. External npm packages resolve from the
                # configured registry and have no candidate workspace tarball.
                add_rows([edge for edge in runtime_dependencies
                          if isinstance(edge, Mapping)
                          and isinstance(edge.get("package"), str)
                          and edge["package"].startswith("@kb-labs/")])
    if marketplace_manifest is not None:
        # The sealed index omits the Marketplace plugin closure. The builder's
        # provenance-verified stage manifest contains its exact tarball identities.
        rows = json.loads(marketplace_manifest.read_text(encoding="utf-8"))
        if not isinstance(rows, list) or not rows:
            raise RuntimeError("S-375.3 candidate Marketplace stage manifest is empty or invalid")
        for row in rows:
            if (not isinstance(row, Mapping) or not isinstance(row.get("name"), str)
                    or not row["name"] or not isinstance(row.get("version"), str) or not row["version"]
                    or not isinstance(row.get("sha256"), str)
                    or not re.fullmatch(r"[0-9a-f]{64}", row["sha256"])):
                raise RuntimeError("S-375.3 candidate Marketplace stage identity is invalid")
            identity = (row["name"], row["version"])
            if identity in marketplace_hashes and marketplace_hashes[identity] != row["sha256"]:
                raise RuntimeError("S-375.3 candidate Marketplace stage has conflicting digests")
            marketplace_hashes[identity] = row["sha256"]
            identities.add(identity)
    # Product Marketplace plugins are deliberately outside the platform index.
    # Select their packed workspace versions and their internal runtime closure
    # from the verified candidate rather than including synthetic update tarballs.
    workspace_versions: dict[str, str] = {}
    ignored = {"node_modules", ".git", ".journey", "dist", "build", "coverage", ".cache"}
    for directory, children, files in os.walk(workspace):
        children[:] = [child for child in children if child not in ignored and not child.startswith(".")]
        if "package.json" not in files:
            continue
        manifest = json.loads((Path(directory) / "package.json").read_text(encoding="utf-8"))
        name, version = manifest.get("name"), manifest.get("version")
        if isinstance(name, str) and name.startswith("@kb-labs/") and isinstance(version, str):
            workspace_versions[name] = version
    plugins = ("mind", "agents", "review", "commit", "release", "quality", "steward")
    pending = ["@kb-labs/" + plugin for plugin in plugins]
    seen: set[str] = set()
    while pending:
        package = pending.pop()
        if package in seen:
            continue
        seen.add(package)
        version = workspace_versions.get(package)
        if not version:
            raise RuntimeError(f"S-375 candidate workspace package identity missing: {package}")
        filename = f"{package.removeprefix('@').replace('/', '-')}-{version}.tgz"
        artifact = source / filename
        if not artifact.is_file():
            raise RuntimeError(f"S-375 candidate package missing: {package}@{version}")
        with tarfile.open(artifact, "r:gz") as archive:
            stream = archive.extractfile("package/package.json")
            if stream is None:
                raise RuntimeError("S-375 candidate package manifest is missing")
            with stream:
                manifest = json.load(stream)
        if manifest.get("name") != package or manifest.get("version") != version:
            raise RuntimeError("S-375 candidate package identity does not match its manifest")
        identities.add((package, version))
        for field in ("dependencies", "optionalDependencies", "peerDependencies"):
            deps = manifest.get(field, {})
            if isinstance(deps, Mapping):
                pending.extend(name for name in deps if isinstance(name, str) and name.startswith("@kb-labs/"))
    if not identities:
        raise RuntimeError("S-375 candidate index contains no package identities")
    versions_by_package: dict[str, str] = {}
    for package, version in identities:
        previous = versions_by_package.get(package)
        if previous is not None and previous != version:
            raise RuntimeError(f"S-375.3 sealed candidate index contains duplicate package identities: {package}")
        versions_by_package[package] = version

    if destination.exists():
        raise RuntimeError("S-375.3 candidate package selection directory already exists")
    destination.mkdir(parents=True)
    filename_owners: dict[str, tuple[str, str]] = {}
    for package, version in sorted(identities):
        filename = f"{package.removeprefix('@').replace('/', '-')}-{version}.tgz"
        previous = filename_owners.get(filename)
        if previous is not None and previous != (package, version):
            raise RuntimeError("S-375.3 candidate package filenames are ambiguous")
        filename_owners[filename] = (package, version)
        artifact = source / filename
        if not artifact.is_file():
            raise RuntimeError(f"S-375.3 sealed candidate package artifact is missing: {package}@{version}")
        expected_digest = marketplace_hashes.get((package, version))
        if expected_digest:
            digest = hashlib.sha256()
            with artifact.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != expected_digest:
                raise RuntimeError(f"S-375.3 candidate Marketplace package digest differs: {package}@{version}")
        shutil.copyfile(artifact, destination / filename)
    return destination


def _native_original_candidate_index(stable_index: Path, env: Mapping[str, str] | None) -> Path:
    """Resolve the verified builder index when native installs consume a derived index."""
    if not env or not env.get("KB_JOURNEY_NATIVE_ROOT"):
        return Path(stable_index)
    workspace = Path(env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    original = workspace / ".journey/release/journey-candidate/release-index.json"
    if not original.is_file():
        raise RuntimeError("native Journey original candidate index is missing")
    raw = original.read_bytes()
    expected_sha = env.get("KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256", "").casefold()
    expected_digest = env.get("KB_JOURNEY_EXPECTED_RELEASE_DIGEST", "").casefold()
    value = json.loads(raw)
    if (not expected_sha or hashlib.sha256(raw).hexdigest() != expected_sha
            or not isinstance(value, dict) or str(value.get("digest", "")).casefold() != expected_digest):
        raise RuntimeError("native Journey original candidate index does not match verified candidate identity")
    return original


def run_s375_marketplace_install_failures_step(*, launcher: str, stable_index: Path,
                                               platform_root: Path, registry: str,
                                               run_command: CommandRunner,
                                               secret_value: str,
                                               env: Mapping[str, str] | None) -> None:
    """Prove missing and altered Marketplace artifacts fail before install activation."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-375.3 requires the isolated installed Journey environment")
    from release_index import stable_platform_version as _stable_version

    base_env = dict(env)
    workspace = Path(base_env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    candidate_root = workspace / ".journey/release/journey-candidate"
    source_packages = workspace / "e2e/packages"
    if not workspace.is_dir() or not source_packages.is_dir():
        raise RuntimeError("S-375.3 runner does not have the builder candidate workspace assets")
    original_index = _native_original_candidate_index(stable_index, base_env)
    candidate_index = candidate_root / "release-index.json"
    if not candidate_index.is_file():
        raise RuntimeError("S-375.3 builder candidate release index is missing")
    sealer = _s375_release_sealer(base_env)
    index = json.loads(candidate_index.read_text(encoding="utf-8"))
    pins = [pin for pin in index.get("marketplaceDefaults", [])
            if isinstance(pin, dict) and pin.get("platformVersion") == _stable_version(index)]
    if not pins:
        raise RuntimeError("S-375.3 candidate has no Marketplace defaults to fault")
    target = pins[0]
    target_package, target_version = target.get("package"), target.get("version")
    if not isinstance(target_package, str) or not isinstance(target_version, str):
        raise RuntimeError("S-375.3 candidate default pin has no exact package identity")

    with _s375_artifact_directory(Path(base_env["HOME"])) as parent:
        # Two attempts have independent, owner-cleaned install roots while one
        # run-owned proxy and its source URL are sealed into the derived index.
        packages = parent / "candidate-packages"
        shutil.copytree(source_packages, packages)
        derived_index = parent / "release-index-test.json"
        with NpmCandidateFaultProxy(registry) as proxy:
            _s375_test_index(workspace=workspace, candidate_root=candidate_root,
                             original_index=original_index, packages=packages, output=derived_index,
                             sealer=sealer, registry_url=proxy.base_url, env=base_env)

            proxy._load_local_packages(packages)
            secret_values = {secret_value} | {value for key, value in base_env.items()
                                               if value and any(token in key.upper() for token in
                                                                ("PASSWORD", "TOKEN", "SECRET", "API_KEY"))}
            for mode in ("missing", "altered"):
                proxy.set_fault(mode, target_package, target_version)
                with _s375_attempt_root(parent, launcher=launcher,
                                        run_command=run_command, env=base_env) as root:
                    install_env = dict(base_env)
                    install_env["NPM_CONFIG_REGISTRY"] = registry
                    install_env["npm_config_registry"] = registry
                    gateway_registry = _gateway_registry_path(launcher, install_env)
                    gateway_before = gateway_registry.read_bytes() if gateway_registry.is_file() else None
                    calls_path = Path(install_env.get("KB_JOURNEY_INVOCATIONS", "")) / "invocations/calls.jsonl"
                    calls_before = len(jsonl.read_jsonl(calls_path)) if calls_path.is_file() else 0
                    log_files_before = {path: (path.stat().st_mtime_ns, path.stat().st_size)
                                        for path in _s375_install_log_files(root, install_env)}
                    args = [launcher, "install", "--json", "--index", str(derived_index),
                            "--platform-root", str(root), "--service-profile", "default",
                            "--scenario", "custom", "--secret-env",
                            "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                            "--marketplace-npm-url", proxy.base_url]
                    completed = run_command(args, env=install_env, timeout=1200)
                    stream = read_ux_cli_stream(completed)
                    events = [record.get("data") for record in stream[:-1]
                              if isinstance(record.get("data"), dict)]
                    if any(event.get("phase") == "Start host" for event in events):
                        root.mkdir(parents=True, exist_ok=True)
                        (root / ".journey-uncertain-host-start").touch()
                        raise RuntimeError(f"S-375.3 {mode} failure reached the host startup phase")
                    try:
                        error = decode_ux_error_result(read_kb_create_cli_result("install", completed))
                    except (ValueError, json.JSONDecodeError) as failure:
                        raise RuntimeError(f"S-375.3 {mode} fault did not return a structured install error") from failure
                    error_text = " ".join(str(error.get(key, ""))
                                           for key in ("message", "cause", "reason", "hint"))
                    if (completed.returncode == 0 or error.get("code") != "KB_MARKETPLACE_INSTALL_FAILED"
                            or f"{target_package}@{target_version}" not in error_text):
                        raise RuntimeError(f"S-375.3 {mode} artifact fault did not identify the exact Marketplace pin")
                    if mode == "missing" and not re.search(r"404|not found|not-found|unresolved", error_text, re.I):
                        raise RuntimeError("S-375.3 missing package failure omitted its not-found diagnostic")
                    if mode == "altered" and not re.search(r"integrity|digest|sha-?256|checksum", error_text, re.I):
                        raise RuntimeError("S-375.3 altered artifact failure omitted its integrity diagnostic")
                    expected_hit = "metadata" if mode == "missing" else "tarball"
                    if (mode, expected_hit) not in proxy.hits:
                        raise RuntimeError(f"S-375.3 {mode} failure did not reach its selected proxy fault")
                    if (root / layout_value("currentLink")).is_symlink():
                        raise RuntimeError(f"S-375.3 {mode} failure left an active platform pointer")
                    if list(root.rglob("receipt.json")):
                        raise RuntimeError(f"S-375.3 {mode} failure wrote a successful receipt")
                    if list(root.rglob("host.pid")):
                        raise RuntimeError(f"S-375.3 {mode} failure started or registered a host process")
                    visible = "\n".join((completed.stdout or "", completed.stderr or "", json.dumps(error)))
                    if any(secret in visible for secret in secret_values):
                        raise RuntimeError(f"S-375.3 {mode} diagnostic exposed a credential value")
                    for log_path in _s375_install_log_files(root, install_env):
                        current_stat = log_path.stat()
                        before_stat = log_files_before.get(log_path)
                        is_attempt_output = log_path.is_relative_to(root)
                        if not is_attempt_output and before_stat == (current_stat.st_mtime_ns, current_stat.st_size):
                            continue
                        try:
                            log_text = log_path.read_text(encoding="utf-8", errors="replace")
                        except OSError as failure:
                            raise RuntimeError(f"S-375.3 could not inspect install log {log_path.name}") from failure
                        if any(secret in log_text for secret in secret_values):
                            raise RuntimeError(f"S-375.3 {mode} install log exposed a credential value")
                    if (gateway_registry.read_bytes() if gateway_registry.is_file() else None) != gateway_before:
                        raise RuntimeError(f"S-375.3 {mode} failure changed Gateway registration")

                    # The CLI diagnostic and the Journey invocation log are both
                    # user-visible evidence. Product host logs do not exist because
                    # this operation must fail before activation/host startup.
                    if not calls_path.is_file():
                        raise RuntimeError("S-375.3 invocation log is unavailable for credential-leak verification")
                    new_calls = jsonl.read_jsonl(calls_path)[calls_before:]
                    matching_calls = [row.value for row in new_calls if row.error is None
                                      and isinstance(row.value, dict)
                                      and isinstance(row.value.get("argv"), list)
                                      and str(root) in row.value["argv"]]
                    if len(matching_calls) != 1:
                        raise RuntimeError(f"S-375.3 {mode} invocation log did not record exactly one install call")
                    if any(secret in json.dumps(matching_calls[0]) for secret in secret_values):
                        raise RuntimeError(f"S-375.3 {mode} invocation log exposed a credential value")
                    failed_output_path = calls_path.parent / "failed-command-output.jsonl"
                    if failed_output_path.is_file():
                        failed_rows = jsonl.read_jsonl(failed_output_path)
                        matching_failures = [row.value for row in failed_rows if row.error is None
                                             and isinstance(row.value, dict)
                                             and isinstance(row.value.get("argv"), list)
                                             and str(root) in row.value["argv"]]
                        if any(secret in json.dumps(row) for row in matching_failures for secret in secret_values):
                            raise RuntimeError(f"S-375.3 {mode} failed-command log exposed a credential value")


def run_s375_observed_install_step(*, launcher: str, stable_index: Path,
                                   platform_root: Path, registry: str,
                                   run_command: CommandRunner,
                                   env: Mapping[str, str] | None) -> None:
    """Observe the installed defaults lifecycle and all Node HTTP destinations."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-375.8 requires an isolated installed Journey environment")
    from workflow_steps import (_run_id, _terminal_run, _wait_for_workflow_fixtures,
                                prepare_workflow_fixtures)
    from adapter_defaults_steps import _assert_no_project_adapter_config, config
    from network_sentinel import NetworkSentinelProxy

    base_env = dict(env)
    node = shutil.which("node", path=base_env.get("PATH"))
    if not node:
        raise RuntimeError("S-375.8 cannot observe installed requests without the Journey Node runtime")
    node_version = evidence_run_command([node, "--version"], env=base_env, timeout=10)
    version_match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", node_version.stdout.strip())
    if node_version.returncode != 0 or not version_match or int(version_match.group(1)) < 24:
        raise RuntimeError("S-375.8 requires Node 24 env-proxy support on the installed Journey runner")

    workspace = Path(base_env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    candidate_root = workspace / ".journey/release/journey-candidate"
    source_packages = workspace / "e2e/packages"
    candidate_index = candidate_root / "release-index.json"
    sealer = _s375_release_sealer(base_env)
    if not candidate_index.is_file() or not source_packages.is_dir():
        raise RuntimeError("S-375.8 runner is missing its verified builder candidate assets")

    with _s375_artifact_directory(Path(base_env["HOME"])) as artifacts:
        packages = artifacts / "candidate-packages"
        shutil.copytree(source_packages, packages)
        index_path = artifacts / "release-index-test.json"
        with NpmCandidateFaultProxy(registry) as marketplace_proxy:
            _s375_test_index(workspace=workspace, candidate_root=candidate_root,
                             original_index=_native_original_candidate_index(stable_index, base_env), packages=packages,
                             output=index_path, sealer=sealer,
                             registry_url=marketplace_proxy.base_url, env=base_env)
            marketplace_proxy._load_local_packages(packages)
            with NetworkSentinelProxy() as observer:
                with _s375_attempt_root(artifacts, launcher=launcher,
                                        run_command=run_command, env=base_env) as root:
                    project = root.parent / "project"
                    project.mkdir()
                    bin_dir = root.parent / ".local" / "bin"
                    bin_dir.mkdir(parents=True, exist_ok=True)
                    isolated_launcher = isolated_apply_launcher(launcher, bin_dir)
                    child_env = component_profile_environment(
                        base_env, root.parent, project, "s375-observed-install", registry=registry)
                    child_env["KB_JOURNEY_PLATFORM_ROOT"] = str(root)
                    child_env.update({
                        "NODE_USE_ENV_PROXY": "1",
                        "HTTP_PROXY": observer.url, "HTTPS_PROXY": observer.url,
                        "http_proxy": observer.url, "https_proxy": observer.url,
                        "ALL_PROXY": observer.url, "all_proxy": observer.url,
                        "NO_PROXY": "", "no_proxy": "",
                    })
                    if "OPENAI_API_KEY" in child_env:
                        raise RuntimeError("S-375.8 observer install unexpectedly has OPENAI_API_KEY")
                    install = run_command(
                        [isolated_launcher, "install", "--json", "--index", str(index_path),
                         "--platform-root", str(root), "--project-root", str(project),
                         "--service-profile", "default", "--scenario", "custom",
                         "--components", "workflow", "--secret-env",
                         "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                         "--registry", registry, "--marketplace-npm-url", marketplace_proxy.base_url],
                        env=child_env, timeout=1200)
                    stream = read_ux_cli_stream(install)
                    if install.returncode != 0:
                        raise RuntimeError("S-375.8 observed install failed; inspect the structured installer diagnostics")
                    events = [record.get("data") for record in stream[:-1]
                              if isinstance(record.get("data"), dict)]
                    host_starts = [(i, event) for i, event in enumerate(events)
                                   if event.get("phase") == "Start host" and event.get("state") == "started"]
                    render_completions = [i for i, event in enumerate(events)
                                          if event.get("phase") == "Render config" and event.get("state") == "completed"]
                    if (len(host_starts) != 1 or len(render_completions) != 1
                            or render_completions[0] >= host_starts[0][0]):
                        raise RuntimeError("S-375.8 lifecycle stream did not prove config rendering before first host start")

                    receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
                    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                    assert_s375_marketplace_install_provenance(receipt)
                    active_root = active_platform_root(root)
                    lock_path = active_root / layout_value("versionStatePaths.kb_marketplace_lock")
                    index = json.loads(index_path.read_text(encoding="utf-8"))
                    _s375_assert_lock_for_index(lock_path.read_bytes(), receipt, index)
                    _s375_assert_installed_runtime_graph(index, receipt, root)
                    pid_path = root / layout_value("hostStateDirectory") / "host.pid"
                    pid_record = json.loads(pid_path.read_text(encoding="utf-8"))
                    from datetime import datetime
                    started_at = datetime.fromisoformat(str(pid_record.get("startedAt")).replace("Z", "+00:00"))
                    # The verified populated lock is rewritten after Marketplace
                    # bootstrap and before Start host; the first lock may be empty.
                    if max(receipt_path.stat().st_mtime, lock_path.stat().st_mtime) >= started_at.timestamp():
                        raise RuntimeError("S-375.8 receipt or populated Marketplace lock was not persisted before host start")

                    cli = lambda args: evidence_run_command(
                        component_profile_cli_command(root, args), cwd=str(project),
                        env=child_env, timeout=180)
                    adapter_list = cli(["adapter", "list", "--json"])
                    adapter_data = decode_ux_success_result(read_ux_cli_result(adapter_list))
                    rows = {row.get("slot"): row for row in adapter_data.get("adapters", [])
                            if isinstance(row, dict) and isinstance(row.get("slot"), str)}
                    if adapter_list.returncode != 0:
                        raise RuntimeError("S-375.8 installed adapter diagnostics failed")
                    assert_s348_default_adapter_rows(rows)
                    doctor = evidence_run_command(
                        [isolated_launcher, "doctor", "--platform-root", str(root), "--json"],
                        env=child_env, timeout=180)
                    doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
                    if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                            or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
                        raise RuntimeError("S-375.8 doctor did not confirm the installed Gateway is reachable")
                    assert_s348_openai_credential_warnings(
                        [row for row in doctor_data.get("findings", []) if isinstance(row, dict)])
                    _assert_no_project_adapter_config(project)
                    for key in ("adapters", "adapterOptions"):
                        if config(active_root).get("platform", {}).get(key):
                            raise RuntimeError(f"S-375.8 install wrote user platform {key}")
                    _run_s375_default_workflow(launcher=launcher, root=root, project=project, env=child_env)

                    parsed_registry = urlsplit(registry)
                    registry_host = (parsed_registry.hostname or "").lower()
                    registry_port = parsed_registry.port or (443 if parsed_registry.scheme == "https" else 80)
                    marketplace_port = urlsplit(marketplace_proxy.base_url).port
                    targets = {(host, port) for _method, host, port in observer.events}
                    if (registry_host, registry_port) not in targets:
                        raise RuntimeError("S-375.8 observer saw no request to the configured test npm registry")
                    if not any(port == marketplace_port and host in {"127.0.0.1", "localhost"}
                               for host, port in targets):
                        raise RuntimeError("S-375.8 observer saw no request to its sealed Marketplace source")
                    gateway_url = receipt.get("plan", {}).get("request", {}).get("gatewayUrl")
                    if not isinstance(gateway_url, str):
                        gateway_url = config(active_root).get("platform", {}).get("adapterOptions", {}).get(
                            "serviceTransport", {}).get("services", {}).get("gateway", {}).get("url")
                    gateway = urlsplit(gateway_url or "")
                    gateway_host = (gateway.hostname or "").lower()
                    gateway_port = gateway.port
                    if not gateway_host or not gateway_port or (gateway_host, gateway_port) not in targets:
                        raise RuntimeError("S-375.8 observer saw no separately identified local Gateway request")
                    if any(host == "openai.com" or host.endswith(".openai.com")
                           for _method, host, _port in observer.events):
                        raise RuntimeError("S-375.8 network observer recorded a blocked OpenAI endpoint request")


def run_s375_marketplace_update_rollback_step(*, launcher: str, stable_index: Path,
                                              platform_root: Path, registry: str,
                                              run_command: CommandRunner,
                                              env: Mapping[str, str] | None) -> None:
    """Prove Marketplace update failure is atomic and exact snapshot rollback restores defaults."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-375.4/.5 require the isolated installed Journey environment")
    base_env = dict(env)
    original_index = _native_original_candidate_index(stable_index, base_env)
    workspace = Path(base_env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    candidate_root = workspace / ".journey/release/journey-candidate"
    source_packages = workspace / "e2e/packages"
    candidate_index = candidate_root / "release-index.json"
    sealer = _s375_release_sealer(base_env)
    if not workspace.is_dir() or not source_packages.is_dir() or not candidate_index.is_file():
        raise RuntimeError("S-375.4/.5 runner is missing the verified builder candidate assets")

    with _s375_artifact_directory(Path(base_env["HOME"])) as artifacts:
        stable_packages = artifacts / "candidate-packages"
        shutil.copytree(source_packages, stable_packages)
        stable_index = artifacts / "release-index-test.json"
        # A temporary proxy supplies the sealed source URL while the test
        # index is derived. Its package overlay is loaded after the N+1 archives
        # are generated below, before either index is consumed.
        with NpmCandidateFaultProxy(registry) as proxy:
            _s375_test_index(workspace=workspace, candidate_root=candidate_root,
                             original_index=original_index, packages=stable_packages,
                             output=stable_index, sealer=sealer,
                             registry_url=proxy.base_url, env=base_env)
            update_packages = stable_index.parent / "update-packages"
            if not update_packages.is_dir():
                raise RuntimeError("S-375.4/.5 derived candidate omitted its N+1 Marketplace archives")
            for archive in update_packages.glob("*.tgz"):
                shutil.copy2(archive, stable_packages / archive.name)
            proxy._load_local_packages(stable_packages)
            update_index = _s375_update_index(stable_index=stable_index,
                                              packages=update_packages,
                                              registry_url=proxy.base_url)
            stable_data = json.loads(stable_index.read_text(encoding="utf-8"))
            update_data = json.loads(update_index.read_text(encoding="utf-8"))
            stable_version = stable_platform_version(stable_data)
            update_version = stable_platform_version(update_data)
            update_pins = [pin for pin in update_data.get("marketplaceDefaults", [])
                           if isinstance(pin, dict) and pin.get("platformVersion") == update_version]
            if not update_pins:
                raise RuntimeError("S-375.4/.5 update candidate has no exact Marketplace defaults")
            stable_by_id = {pin.get("id"): pin for pin in stable_data.get("marketplaceDefaults", [])
                            if isinstance(pin, dict) and pin.get("platformVersion") == stable_version}
            update_by_id = {pin.get("id"): pin for pin in update_pins if isinstance(pin.get("id"), str)}
            changed_defaults = [adapter_id for adapter_id, pin in update_by_id.items()
                                if adapter_id in stable_by_id
                                and (pin.get("package"), pin.get("version")) !=
                                (stable_by_id[adapter_id].get("package"), stable_by_id[adapter_id].get("version"))]
            if not changed_defaults:
                raise RuntimeError("S-375.4/.5 update candidate did not advance any sealed Marketplace default pin")
            target = next(pin for pin in update_pins if pin.get("id") in changed_defaults)
            target_package, target_version = target.get("package"), target.get("version")
            if not isinstance(target_package, str) or not isinstance(target_version, str):
                raise RuntimeError("S-375.4/.5 update default has no exact package identity")

            # S-375.4: install the stable candidate, then inject one exact
            # missing N+1 package while update applies. Verify every protected
            # active-state byte and the still-running host afterward.
            proxy.set_fault("pass", "", "")
            with _s375_attempt_root(artifacts, launcher=launcher,
                                    run_command=run_command, env=base_env) as failure_root:
                failure_env = dict(base_env)
                failure_env["NPM_CONFIG_REGISTRY"] = registry
                failure_env["npm_config_registry"] = registry
                gateway_path = _gateway_registry_path(launcher, failure_env)
                install = run_command(
                    [launcher, "install", "--json", "--index", str(stable_index),
                     "--platform-root", str(failure_root), "--service-profile", "default",
                     "--scenario", "custom", "--components", "workflow", "--secret-env",
                     "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                     "--registry", registry, "--marketplace-npm-url", proxy.base_url],
                    env=failure_env, timeout=1200)
                if install.returncode != 0:
                    raise RuntimeError("S-375.4 failed to install its healthy baseline candidate")
                active_link = installed_path(failure_root, "currentLink")
                gateway_before = gateway_path.read_bytes() if gateway_path.is_file() else None
                receipt_path = installed_path(failure_root, "currentLink", ".kb/v2/receipt.json")
                provenance_path = installed_path(failure_root, "currentLink", ".kb/v2/installed-provenance.json")
                lock_path = active_platform_root(failure_root) / layout_value("versionStatePaths.kb_marketplace_lock")
                if not all(path.is_file() for path in (receipt_path, provenance_path, lock_path)):
                    raise RuntimeError("S-375.4 baseline omitted its receipt, provenance, or Marketplace lock")
                receipt_before = receipt_path.read_bytes()
                provenance_before = provenance_path.read_bytes()
                lock_before = lock_path.read_bytes()
                link_before = active_link.readlink()
                active_root_before = active_platform_root(failure_root)
                receipt_data = json.loads(receipt_before)
                assert_s375_marketplace_install_provenance(receipt_data)
                _s375_assert_lock_for_index(lock_before, receipt_data, stable_data)
                _s375_fixture_health(launcher=launcher, root=failure_root,
                                     env=failure_env, label="S-375.4 baseline")

                proxy.set_fault("missing", target_package, target_version)
                logs_before = {path: (path.stat().st_mtime_ns, path.stat().st_size)
                               for path in _s375_install_log_files(failure_root, failure_env)}
                calls_path = Path(failure_env.get("KB_JOURNEY_INVOCATIONS", "")) / "invocations/calls.jsonl"
                calls_before = len(jsonl.read_jsonl(calls_path)) if calls_path.is_file() else 0
                failed_update = run_command(
                    [launcher, "update", "--json", "--index", str(update_index),
                     "--platform-root", str(failure_root), "--registry", registry,
                     "--marketplace-npm-url", proxy.base_url],
                    env=failure_env, timeout=1200)
                try:
                    error = decode_ux_error_result(read_kb_create_cli_result("update", failed_update))
                except (ValueError, json.JSONDecodeError) as failure:
                    raise RuntimeError("S-375.4 missing default did not return a structured update error") from failure
                error_text = json.dumps(error, sort_keys=True)
                if (failed_update.returncode == 0 or error.get("code") != "KB_UPDATE_APPLY_FAILED"
                        or "KB_MARKETPLACE_INSTALL_FAILED" not in error_text
                        or f"{target_package}@{target_version}" not in error_text
                        or not re.search(r"404|not found|not-found|unresolved", error_text, re.I)):
                    raise RuntimeError("S-375.4 update failure did not identify its exact missing default")
                if ("missing", "metadata") not in proxy.hits:
                    raise RuntimeError("S-375.4 update did not reach the exact run-owned missing-package fault")
                if (receipt_path.read_bytes() != receipt_before
                        or provenance_path.read_bytes() != provenance_before
                        or lock_path.read_bytes() != lock_before or not active_link.is_symlink()
                        or active_link.readlink() != link_before
                        or active_platform_root(failure_root) != active_root_before):
                    raise RuntimeError("S-375.4 failed update changed active receipt, provenance, lock, or pointer")
                gateway_after = gateway_path.read_bytes() if gateway_path.is_file() else None
                if gateway_after != gateway_before:
                    raise RuntimeError("S-375.4 failed update changed Gateway registration")
                secret_values = {value for key, value in failure_env.items()
                                 if value and any(token in key.upper() for token in
                                                  ("PASSWORD", "TOKEN", "SECRET", "API_KEY"))}
                _s375_assert_no_secret_leak(completed=failed_update, error=error,
                                            root=failure_root, calls_path=calls_path,
                                            calls_before=calls_before, secrets=secret_values,
                                            label="failed Marketplace update")
                for log_path in _s375_install_log_files(failure_root, failure_env):
                    current_stat = log_path.stat()
                    if not log_path.is_relative_to(failure_root) and logs_before.get(log_path) == (
                            current_stat.st_mtime_ns, current_stat.st_size):
                        continue
                    try:
                        log_text = log_path.read_text(encoding="utf-8", errors="replace")
                    except OSError as failure:
                        raise RuntimeError(f"S-375.4 could not inspect changed log {log_path.name}") from failure
                    if any(secret and secret in log_text for secret in secret_values):
                        raise RuntimeError("S-375.4 failed update log exposed a credential value")
                _s375_fixture_health(launcher=launcher, root=failure_root,
                                     env=failure_env, label="S-375.4 failed update")

            # S-375.5: on an independent clean root, apply the sealed N+1
            # candidate, record its snapshot ID, then restore exact baseline
            # default pins and runtime inventory before running Workflow again.
            proxy.set_fault("pass", "", "")
            with _s375_attempt_root(artifacts, launcher=launcher,
                                    run_command=run_command, env=base_env) as rollback_root:
                project = rollback_root.parent / "project"
                project.mkdir()
                rollback_env = dict(base_env)
                rollback_env["NPM_CONFIG_REGISTRY"] = registry
                rollback_env["npm_config_registry"] = registry
                rollback_env["KB_JOURNEY_PLATFORM_ROOT"] = str(rollback_root)
                install = run_command(
                    [launcher, "install", "--json", "--index", str(stable_index),
                     "--platform-root", str(rollback_root), "--project-root", str(project),
                     "--service-profile", "default", "--scenario", "explore",
                     "--components", "workflow", "--secret-env",
                     "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                     "--registry", registry, "--marketplace-npm-url", proxy.base_url],
                    env=rollback_env, timeout=1200)
                if install.returncode != 0:
                    raise RuntimeError("S-375.5 failed to install its exact Workflow baseline")
                receipt_path = installed_path(rollback_root, "currentLink", ".kb/v2/receipt.json")
                active_link = installed_path(rollback_root, "currentLink")
                baseline_root = active_platform_root(rollback_root)
                baseline_receipt_bytes = receipt_path.read_bytes()
                baseline_receipt = json.loads(baseline_receipt_bytes)
                baseline_lock_path = baseline_root / layout_value("versionStatePaths.kb_marketplace_lock")
                baseline_lock = baseline_lock_path.read_bytes()
                baseline_entries = _s375_assert_lock_for_index(baseline_lock, baseline_receipt, stable_data)
                assert_s375_marketplace_install_provenance(baseline_receipt)
                _s375_assert_installed_runtime_graph(stable_data, baseline_receipt, rollback_root)
                baseline_inventory = _s375_receipt_runtime_inventory(baseline_receipt)
                baseline_projection = _s375_runtime_projection(rollback_root)
                if baseline_receipt.get("plan", {}).get("request", {}).get("components") != ["workflow"]:
                    raise RuntimeError("S-375.5 baseline did not select Workflow exactly")
                _s375_fixture_health(launcher=launcher, root=rollback_root,
                                     env=rollback_env, label="S-375.5 baseline")
                updated = _s375_json_command(
                    run_command,
                    [launcher, "update", "--json", "--index", str(update_index),
                     "--platform-root", str(rollback_root), "--registry", registry,
                     "--marketplace-npm-url", proxy.base_url],
                    "S-375.5 update to the sealed N+1 candidate", rollback_env)
                if updated.get("operation") != "update":
                    raise RuntimeError("S-375.5 candidate update returned the wrong operation result")
                snapshot_id = updated.get("snapshot", {}).get("id")
                if not isinstance(snapshot_id, str) or not snapshot_id:
                    raise RuntimeError("S-375.5 update omitted its exact rollback snapshot ID")
                outgoing_root = active_platform_root(rollback_root)
                outgoing_receipt_path = installed_path(rollback_root, "currentLink", ".kb/v2/receipt.json")
                outgoing_receipt = json.loads(outgoing_receipt_path.read_text(encoding="utf-8"))
                outgoing_version = outgoing_receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
                if outgoing_version != update_version:
                    raise RuntimeError("S-375.5 update did not activate its exact N+1 platform")
                outgoing_lock_path = outgoing_root / layout_value("versionStatePaths.kb_marketplace_lock")
                outgoing_lock = outgoing_lock_path.read_bytes()
                outgoing_entries = _s375_assert_lock_for_index(outgoing_lock, outgoing_receipt, update_data)
                _s375_assert_installed_runtime_graph(update_data, outgoing_receipt, rollback_root)
                if (set(outgoing_entries) != set(baseline_entries)
                        or {key: value.get("version") for key, value in outgoing_entries.items()}
                           != {key: value.get("version") for key, value in update_pins_by_id(update_data).items()}):
                    raise RuntimeError("S-375.5 outgoing Marketplace lock does not match the sealed N+1 defaults")
                rollback = _s375_json_command(
                    run_command,
                    [launcher, "rollback", "--json", "--yes", "--snapshot", snapshot_id,
                     "--platform-root", str(rollback_root), "--registry", registry],
                    "S-375.5 rollback the recorded snapshot", rollback_env)
                restored_root = active_platform_root(rollback_root)
                restored_receipt = json.loads(installed_path(
                    rollback_root, "currentLink", ".kb/v2/receipt.json").read_text(encoding="utf-8"))
                restored_lock_path = restored_root / layout_value("versionStatePaths.kb_marketplace_lock")
                restored_lock = restored_lock_path.read_bytes()
                restored_version = restored_receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
                _s375_assert_installed_runtime_graph(stable_data, restored_receipt, rollback_root)
                if (rollback.get("operation") != "rollback"
                        or restored_version != stable_version
                        or restored_lock != baseline_lock
                        or _s375_assert_lock_for_index(restored_lock, restored_receipt, stable_data) != baseline_entries
                        or _s375_receipt_runtime_inventory(restored_receipt) != baseline_inventory
                        or _s375_runtime_projection(rollback_root) != baseline_projection):
                    raise RuntimeError("S-375.5 rollback did not restore the exact sealed defaults/runtime inventory")
                _s375_fixture_health(launcher=launcher, root=rollback_root,
                                     env=rollback_env, label="S-375.5 rollback")
                _run_s375_default_workflow(launcher=launcher, root=rollback_root,
                                           project=project, env=rollback_env)


def update_pins_by_id(index: Mapping[str, object]) -> dict[str, Mapping[str, object]]:
    version = stable_platform_version(index)
    pins = index.get("marketplaceDefaults", [])
    return {str(pin.get("id")): pin for pin in pins if isinstance(pin, Mapping)
            and pin.get("platformVersion") == version and isinstance(pin.get("id"), str)}

