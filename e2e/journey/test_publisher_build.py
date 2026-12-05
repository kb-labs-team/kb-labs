import os
import pathlib
import json
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
BUILDER = ROOT / "e2e" / "publisher" / "build-image.sh"


class PublisherBuildTests(unittest.TestCase):
    def load_workflow(self, workflow):
        result = subprocess.run(
            ["ruby", "-rjson", "-ryaml", "-e", "puts JSON.generate(YAML.load_file(ARGV.fetch(0)))", str(ROOT / workflow)],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_build_owner_uses_repository_root_for_all_copy_sources(self):
        with tempfile.TemporaryDirectory(prefix="kb-publisher-build-") as temp:
            bin_dir = pathlib.Path(temp) / "bin"
            bin_dir.mkdir()
            capture = pathlib.Path(temp) / "docker-args"
            docker = bin_dir / "docker"
            docker.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$CAPTURE\"\n")
            docker.chmod(0o755)
            env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", CAPTURE=str(capture))
            subprocess.run(["bash", str(BUILDER)], cwd=ROOT, env=env, check=True)
            args = capture.read_text().splitlines()

        context = pathlib.Path(args[-1])
        self.assertEqual(context, ROOT)
        dockerfile = (ROOT / "e2e/publisher/Dockerfile").read_text().splitlines()
        for line in dockerfile:
            fields = line.split()
            if fields and fields[0] == "COPY":
                for source in fields[1:-1]:
                    self.assertTrue((context / source).exists(), source)

    def test_workflows_invoke_the_publisher_owner(self):
        workflows = [
            ".github/workflows/ci-pr.yml",
            ".github/workflows/reusable-e2e-platform-build.yml",
            ".github/workflows/reusable-e2e-playwright.yml",
            ".github/workflows/reusable-e2e-docker.yml",
            ".github/workflows/reusable-launcher-e2e.yml",
            ".github/workflows/reusable-master-launcher-e2e.yml",
        ]
        for workflow in workflows:
            workflow_data = self.load_workflow(workflow)
            action_steps = []

            def visit(value):
                if isinstance(value, dict):
                    if value.get("uses") == "./.github/actions/build-publisher":
                        action_steps.append(value)
                    for nested in value.values():
                        visit(nested)
                elif isinstance(value, list):
                    for nested in value:
                        visit(nested)

            visit(workflow_data)
            self.assertTrue(action_steps, workflow)

    def test_master_ci_calls_the_publisher_owner_with_proven_source(self):
        ci = self.load_workflow(".github/workflows/ci.yml")
        caller = ci["jobs"]["launcher-e2e"]
        self.assertEqual(caller["uses"], "./.github/workflows/reusable-master-launcher-e2e.yml")
        self.assertEqual(caller["with"]["checkout-ref"], "${{ inputs.checkout-ref || github.sha }}")

        reusable = self.load_workflow(".github/workflows/reusable-master-launcher-e2e.yml")
        steps = reusable["jobs"]["launcher-e2e"]["steps"]
        checkout = next(step for step in steps if step.get("uses", "").startswith("actions/checkout@"))
        self.assertEqual(checkout["with"]["ref"], "${{ inputs.checkout-ref }}")
        verify = next(step for step in steps if step.get("name") == "Verify tested source SHA")
        self.assertEqual(verify["env"]["EXPECTED_SHA"], "${{ inputs.checkout-ref }}")
        self.assertIn('"$EXPECTED_SHA" =~ ^[0-9a-fA-F]{40}$', verify["run"])
        self.assertIn('test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"', verify["run"])

        build_index = next(i for i, step in enumerate(steps) if step.get("uses") == "./.github/actions/build-publisher")
        publish_index = next(i for i, step in enumerate(steps) if step.get("name") == "Publish packages to Verdaccio")
        self.assertIn("docker compose run --rm publisher", steps[publish_index]["run"])
        self.assertLess(build_index, publish_index)


if __name__ == "__main__":
    unittest.main()
