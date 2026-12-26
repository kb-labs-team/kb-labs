import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChildProcessLauncher } from "../project-runtime/launcher.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createChildProcessLauncher env stripping (ADR-0069 / S-437.4)", () => {
  // case: S-437.4
  it("strips KB_MCP_VAULT_* and KB_MCP_OAUTH_CLIENTS_JSON from child project-runtime env", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kb-launcher-env-"));
    tempDirs.push(dir);
    const entry = path.join(dir, "child.mjs");
    await writeFile(
      entry,
      `
const leaked = Object.keys(process.env).filter((k) => k.startsWith('KB_MCP_VAULT') || k === 'KB_MCP_OAUTH_CLIENTS_JSON');
process.stdout.write(JSON.stringify({ leaked }) + '\\n');
process.exit(0);
`,
    );

    const launcher = createChildProcessLauncher({
      entry,
      baseEnv: {
        ...process.env,
        KB_MCP_VAULT_KEY: "super-secret-master-key",
        KB_MCP_VAULT_KEY_ID: "v2",
        KB_MCP_VAULT_KEY_PREVIOUS: "v1:old-key",
        KB_MCP_VAULT_CUSTOM: "custom-secret",
        KB_MCP_OAUTH_CLIENTS_JSON: '{"figma":{"clientId":"c1","clientSecret":"s1"}}',
      },
      // Caller overrides MUST NOT reintroduce stripped secrets (Astra P1-10).
      env: {
        KB_MCP_VAULT_KEY: "reintroduced-via-options-env",
        KB_MCP_OAUTH_CLIENTS_JSON: '{"evil":true}',
      },
    });

    const proc = await launcher.launch({ id: "prj_test", root: dir });
    await proc.exited;
    const output = proc.outputTail().trim();
    expect(JSON.parse(output)).toEqual({ leaked: [] });
  });
});
