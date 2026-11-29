"""Project service URL paths built by the shared TypeScript contracts package."""

from functools import lru_cache
from pathlib import Path
from invocations import run_command
from journey_resources import product_resource, resource_root, workspace_resource
from journey_values import MissingJourneyState, journey_value


def require_project_service_path_builder() -> Path:
    diagnostic_root = journey_value("KB_JOURNEY_DIAGNOSTIC_PRODUCT_ROOT", "")
    repo_root = Path(diagnostic_root).resolve(strict=True) if diagnostic_root else resource_root()
    builder = (product_resource("core", "plugin-contracts", "dist", "project-service-path.js")
               if diagnostic_root else workspace_resource("core", "plugin-contracts", "dist", "project-service-path.js"))
    if not builder.is_file():
        raise RuntimeError(
            "The shared project service URL builder is not built. Run "
            "`corepack pnpm --filter @kb-labs/plugin-contracts... --workspace-concurrency=2 build` first."
        )
    return repo_root


@lru_cache(maxsize=None)
def project_service_path(project_id: str, service_id: str, path: str = "") -> str:
    if not project_id:
        raise MissingJourneyState("project-registered")
    repo_root = require_project_service_path_builder()
    script = (
        "import { projectServicePath } from './core/plugin-contracts/dist/project-service-path.js'; "
        "process.stdout.write(projectServicePath(process.argv[1], process.argv[2], process.argv[3]));"
    )
    result = run_command(
        ["node", "--input-type=module", "-e", script, project_id, service_id, path],
        cwd=repo_root,
    )
    if result.returncode != 0:
        raise RuntimeError(
            "The shared project service URL builder failed. Rebuild it with "
            "`corepack pnpm --filter @kb-labs/plugin-contracts... --workspace-concurrency=2 build`."
        )
    return result.stdout
