import json
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "e2e/journey/stage-candidate-fixture.mjs"


class StageCandidateFixtureTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="journey-candidate-fixture-")
        self.root = Path(self.temporary.name)
        self.packages = self.root / "packages"
        self.packages.mkdir()
        self.index = self.root / "release-index.json"
        self.index.write_text(json.dumps({"packages": []}), encoding="utf-8")
        (self.packages / "@kb-labs+sample-1.2.3.tgz").write_bytes(b"packed-package")
        (self.packages / ".npmrc").write_text("//registry.example/:_authToken=not-for-upload", encoding="utf-8")
        (self.packages / "candidate.log").write_text("must not be staged", encoding="utf-8")

    def tearDown(self):
        self.temporary.cleanup()

    def run_stage(self, output, cap=None):
        command = ["node", str(SCRIPT), str(self.index), str(self.packages), str(output)]
        if cap is not None:
            command = ["node", "--input-type=module", "-e",
                       "const { stage } = await import(process.argv[1]); stage(process.argv[2], process.argv[3], process.argv[4], Number(process.argv[5]));",
                       "file://" + str(SCRIPT), str(self.index), str(self.packages), str(output), str(cap)]
        return subprocess.run(command, cwd=REPO, text=True, capture_output=True, check=False)

    def test_stages_only_index_and_package_archives(self):
        output = self.root / "producer/candidate-fixture"
        result = self.run_stage(output)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(path.relative_to(output).as_posix() for path in output.rglob("*") if path.is_file()),
                         ["packages/@kb-labs+sample-1.2.3.tgz", "release-index.json"])
        self.assertEqual((output / "release-index.json").read_bytes(), self.index.read_bytes())
        self.assertEqual((output / "packages/@kb-labs+sample-1.2.3.tgz").read_bytes(), b"packed-package")

    def test_size_cap_skips_fixture_without_partial_output(self):
        output = self.root / "producer/candidate-fixture"
        result = self.run_stage(output, cap=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("above the 1-byte cap", result.stderr)
        self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
