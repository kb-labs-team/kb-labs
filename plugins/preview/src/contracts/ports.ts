const RESERVED_PREVIEW_PORTS: ReadonlySet<number> = new Set([
  5050, 5070, 7777, 7778, 7779, 6379, 9229, 5432, 27017, 6333,
]);

export function isReservedPreviewPort(port: number): boolean {
  return RESERVED_PREVIEW_PORTS.has(port);
}
