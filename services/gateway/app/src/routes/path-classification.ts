const gatewayPathRoots: ReadonlySet<string> = new Set([
  "auth", "health", "ready", "metrics",
  "hosts", "clients", "internal", "webhooks", "telemetry", "docs", "docs-all",
  "openapi.json", "openapi-merged.json", "echo",
]);

const gatewayObservabilityPaths: ReadonlySet<string> = new Set([
  "/observability/describe",
  "/observability/health",
]);

export function isGatewayPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
  if (normalized === "/api" || normalized.startsWith("/api/")
    || normalized === "/platform" || normalized.startsWith("/platform/")
    || gatewayObservabilityPaths.has(normalized)) {
    return true;
  }
  const first = normalized.split("/").filter(Boolean)[0];
  return first !== undefined && gatewayPathRoots.has(first);
}
