import type { RuntimeAddress } from "./manager.js";

/** Port zero is a bind request, not a connected runtime address. */
export function hasValidRuntimeAddress(address: RuntimeAddress): boolean {
  return address.host.trim().length > 0 &&
    Number.isInteger(address.port) &&
    address.port >= 1 &&
    address.port <= 65535;
}
