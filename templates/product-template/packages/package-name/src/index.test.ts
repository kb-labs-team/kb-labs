import { describe, it, expect } from "vitest";
import { hello } from "./index.js";

describe("hello", () => {
  it("returns default greeting", () => {
    expect(hello()).toBe("Hello, KB Labs!");
  });

  it("greets the provided name", () => {
    expect(hello("World")).toBe("Hello, World!");
  });
});
