/**
 * @module @kb-labs/host-app/onboarding-route
 *
 * Host-owned `GET /api/v1/onboarding` route exposing non-secret preset
 * selection metadata persisted by `kb-create` (`onboarding.json`) so Studio
 * can tailor its Dashboard First Win mission card.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { HostRoutes } from "@kb-labs/gateway-app";
import { sendData } from "./envelope.js";

export const ONBOARDING_SCHEMA = "kb.create.onboarding/v1";

/** Allowlisted non-secret fields matching `tools/kb-create/v2/scenario/presets.go`. */
export interface OnboardingMetadata {
  readonly schema: string;
  readonly preset: string;
  readonly title: string;
  readonly installedAt: string;
}

export interface OnboardingRouteOptions {
  /** Platform installation root containing `.kb/data/state/onboarding.json`. */
  readonly platformRoot?: string;
  /** Optional override for `KB_DATA_DIR` fallback (defaults to `process.env.KB_DATA_DIR`). */
  readonly dataDir?: string;
}

function parseOnboardingMetadata(raw: unknown): OnboardingMetadata | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const { schema, preset, title, installedAt } = record;
  if (
    typeof schema !== "string" ||
    schema !== ONBOARDING_SCHEMA ||
    typeof preset !== "string" ||
    preset.trim() === "" ||
    typeof title !== "string" ||
    typeof installedAt !== "string"
  ) {
    return null;
  }
  return { schema, preset, title, installedAt };
}

function candidateOnboardingPaths(options: OnboardingRouteOptions): string[] {
  const paths: string[] = [];
  if (options.platformRoot && options.platformRoot.trim() !== "") {
    paths.push(join(options.platformRoot, ".kb", "data", "state", "onboarding.json"));
  }
  const dataDir = options.dataDir ?? process.env.KB_DATA_DIR;
  if (dataDir && dataDir.trim() !== "") {
    paths.push(join(dataDir, "state", "onboarding.json"));
  }
  return paths;
}

async function readOnboardingMetadata(options: OnboardingRouteOptions): Promise<OnboardingMetadata | null> {
  for (const filePath of candidateOnboardingPaths(options)) {
    let rawText: string;
    try {
      rawText = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(rawText);
      const clean = parseOnboardingMetadata(parsed);
      if (clean !== null) {
        return clean;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Builds the `GET /api/v1/onboarding` Fastify plugin. Mount via
 * `combineHostRoutes(...)` in `services/host/app/src/host.ts`.
 */
export function createOnboardingRoute(options: OnboardingRouteOptions = {}): HostRoutes {
  return async function onboardingRoute(app: FastifyInstance) {
    app.get("/api/v1/onboarding", { config: { authScope: "public" } }, async (_request, reply) => {
      const metadata = await readOnboardingMetadata(options);
      return sendData(reply, metadata);
    });
  };
}
