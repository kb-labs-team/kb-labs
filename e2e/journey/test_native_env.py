import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).parent


class NativeEnvironmentIsolationTests(unittest.TestCase):
    def test_native_root_cleanup_removes_read_only_go_module_cache_directories(self):
        with tempfile.TemporaryDirectory(prefix="native-cleanup-readonly-") as temporary:
            base = Path(temporary)
            native_root = base / "run"
            module = native_root / "home/go/pkg/mod/example.test/module@v1.0.0"
            module.mkdir(parents=True)
            (module / "source.go").write_text("package module\n", encoding="utf-8")
            for directory in sorted(native_root.rglob("*"), reverse=True):
                if directory.is_dir():
                    directory.chmod(0o555)
            native_root.chmod(0o555)

            result = subprocess.run(
                ["bash", "-c", 'source "$1"; journey_remove_native_root "$2"',
                 "native-cleanup-test", str(ROOT / "native-env.sh"), str(native_root)],
                capture_output=True, text=True, check=False,
            )

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(native_root.exists())

    def test_native_lock_directory_is_user_scoped_not_tmp_scoped(self):
        with tempfile.TemporaryDirectory(prefix="native-lock-path-") as temporary:
            root = Path(temporary)
            home, temp_dir = root / "home", root / "tmp"
            home.mkdir()
            temp_dir.mkdir()
            workspace = ROOT.parents[1]
            script = (
                'source "$1"; journey_acquire_native_lock "$2"; '
                'printf "%s\\n" "$JOURNEY_NATIVE_LOCK_READY"; journey_release_native_lock'
            )
            result = subprocess.run(
                ["bash", "-c", script, "native-lock-path", str(ROOT / "native-env.sh"), str(workspace)],
                env={**os.environ, "HOME": str(home), "TMPDIR": str(temp_dir)},
                capture_output=True, text=True, timeout=5, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            ready = Path(result.stdout.strip())
            self.assertTrue(ready.is_relative_to(home / ".cache" / "kb-labs" / "journey-locks"), ready)
            self.assertFalse(ready.is_relative_to(temp_dir), ready)

    def test_native_entry_environment_redirects_xdg_tmp_and_launcher_roots(self):
        with tempfile.TemporaryDirectory(prefix="native-env-isolation-") as temporary:
            base = Path(temporary)
            isolated = base / "run"
            ambient = base / "ambient"
            ambient.mkdir()
            command = [
                "bash", "-c",
                'source "$1"; journey_configure_native_isolation "$2"; '
                'python3 -c \'import json,os,pathlib,tempfile; '
                'paths={key:os.environ[key] for key in ("HOME","XDG_DATA_HOME","XDG_CONFIG_HOME",'
                '"XDG_CACHE_HOME","XDG_STATE_HOME","TMPDIR","RUNNER_TEMP","NPM_CONFIG_USERCONFIG")}; '
                '[pathlib.Path(value if key != "NPM_CONFIG_USERCONFIG" else pathlib.Path(value).parent)'
                '.joinpath("isolation-probe").write_text("ok") for key,value in paths.items()]; '
                'print(json.dumps({"paths":paths,"removed":[key for key in '
                '("KB_HOME","KB_PLATFORM_ROOT","KB_NET_OFFSET","KB_PROJECT_ROOT","KB_PROJECT_ID",'
                '"KB_JOURNEY_KB_CREATE_PATH","KB_JOURNEY_CLI_PATH","KB_JOURNEY_BASE_URL",'
                '"KB_GATEWAY_URL","KB_CREATE_BINARY","KB_CREATE_RELEASE_INDEX","KB_CREATE_PACKAGE_TAG") '
                'if key in os.environ]}))\' ',
                "native-env-test", str(ROOT / "native-env.sh"), str(isolated),
            ]
            hostile = {
                **os.environ,
                "HOME": str(ambient),
                "XDG_DATA_HOME": str(ambient / "data"),
                "XDG_CONFIG_HOME": str(ambient / "config"),
                "XDG_CACHE_HOME": str(ambient / "cache"),
                "XDG_STATE_HOME": str(ambient / "state"),
                "TMPDIR": str(ambient / "tmp"),
                "RUNNER_TEMP": str(ambient / "runner-temp"),
                "NPM_CONFIG_USERCONFIG": str(ambient / ".npmrc"),
                "KB_HOME": str(ambient / ".kb"),
                "KB_PLATFORM_ROOT": str(ambient / "platform"),
                "KB_NET_OFFSET": "700",
                "KB_PROJECT_ROOT": str(ambient / "project"),
                "KB_PROJECT_ID": "ambient-project",
                "KB_JOURNEY_KB_CREATE_PATH": str(ambient / "kb-create"),
                "KB_JOURNEY_CLI_PATH": str(ambient / "kb"),
                "KB_JOURNEY_BASE_URL": "http://127.0.0.1:4000",
                "KB_GATEWAY_URL": "http://127.0.0.1:4000",
                "KB_CREATE_BINARY": str(ambient / "binary"),
                "KB_CREATE_RELEASE_INDEX": str(ambient / "index"),
                "KB_CREATE_PACKAGE_TAG": "ambient-tag",
            }
            result = subprocess.run(command, env=hostile, text=True, capture_output=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = json.loads(result.stdout)
            for value in output["paths"].values():
                self.assertTrue(Path(value).is_relative_to(isolated), value)
            self.assertEqual(output["paths"]["NPM_CONFIG_USERCONFIG"], str(isolated / "home/.npmrc"))
            self.assertEqual(output["removed"], [])
            self.assertEqual(list(ambient.rglob("*")), [])


if __name__ == "__main__":
    unittest.main()
