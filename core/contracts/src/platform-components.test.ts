import { describe, expect, it } from "vitest";
import { resolvePlatformComponents } from "./platform-components.js";

describe("resolvePlatformComponents", () => {
  // case: S-348.7
  it("keeps omitted selections compatible and preserves explicit empty or chosen components", () => {
    expect(resolvePlatformComponents(undefined)).toBeUndefined();
    expect(resolvePlatformComponents(null)).toBeUndefined();
    expect(resolvePlatformComponents([])).toEqual([]);
    expect(resolvePlatformComponents(["workflow"])).toEqual(["workflow"]);
    expect(resolvePlatformComponents(["mcp"])).toEqual(["mcp"]);
    expect(resolvePlatformComponents(["studio"])).toEqual(["studio"]);
  });

  it("rejects malformed or unknown selections with a useful diagnostic", () => {
    expect(() => resolvePlatformComponents("workflow")).toThrow(/platform\.components/);
    expect(() => resolvePlatformComponents(["unknown"])).toThrow(/unknown.*platform\.components/i);
  });
});
