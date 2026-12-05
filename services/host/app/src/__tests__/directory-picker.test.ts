import { request } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickInMacSession, registerDirectoryPicker } from "../directory-picker.js";

describe("Host directory picker", () => {
  let app: FastifyInstance;
  beforeEach(() => { app = Fastify(); });
  afterEach(async () => { await app.close(); });

  async function setup(pick: () => Promise<string | null>, host = "127.0.0.1") {
    registerDirectoryPicker(app, pick);
    const origin = await app.listen({ host, port: 0 });
    const target = origin.replace("0.0.0.0", "127.0.0.1");
    return (headers: Record<string, string> = {}) => new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
      const req = request(target + "/api/v1/projects/pick-directory", {
        method: "POST",
        headers: { origin: target, "x-kb-directory-picker": "1", ...headers },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
        res.on("end", () => { resolve({ status: res.statusCode, body: JSON.parse(body) }); });
      });
      req.on("error", reject).end();
    });
  }

  // case: S-120.11
  it("returns the selected path without registering anything", async () => {
    const post = await setup(async () => "/Users/demo/My Projects");
    expect((await post()).body).toEqual({ ok: true, data: { path: "/Users/demo/My Projects" } });
  });

  // case: S-120.12
  it("returns null on native cancellation", async () => {
    const post = await setup(async () => null);
    expect((await post()).body).toEqual({ ok: true, data: { path: null } });
  });

  // case: S-120.13
  it("denies forwarded, non-browser and non-loopback requests before launching a dialog", async () => {
    const pick = vi.fn(async () => null);
    const post = await setup(pick);
    for (const headers of [
      { "x-forwarded-for": "127.0.0.1" }, { forwarded: "" }, { origin: "null" },
      { origin: "https://127.0.0.1.example.org" }, { "x-kb-directory-picker": "" },
      { host: "evil.example.org" }, { host: "127.0.0.1:1" },
    ] as Record<string, string>[]) {
      expect((await post(headers)).status).toBe(403);
    }
    expect(pick).not.toHaveBeenCalled();
  });

  // case: S-120.13
  it.each(["Background", "unavailable"])("refuses a %s GUI session before launching the picker", async (session) => {
    const run = vi.fn(async () => {
      if (session === "unavailable") {throw new Error("launchctl failed");}
      return { stdout: session };
    });
    const post = await setup(() => pickInMacSession(run));
    expect((await post()).status).toBe(503);
    expect(run.mock.calls).toEqual([["/bin/launchctl", ["managername"],
      expect.objectContaining({ timeout: 2_000, killSignal: "SIGKILL" })]]);
  });

  it("opens the folder picker after confirming an Aqua session", async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: "Aqua\n" })
      .mockResolvedValueOnce({ stdout: "/Users/demo/My Project/\n" });
    expect(await pickInMacSession(run)).toBe("/Users/demo/My Project/");
    expect(run.mock.calls.map(([command]) => command)).toEqual(["/bin/launchctl", "/usr/bin/osascript"]);
  });

  it("denies even a loopback connection to a wildcard listener", async () => {
    const pick = vi.fn(async () => null);
    const post = await setup(pick, "0.0.0.0");
    expect((await post()).status).toBe(403);
    expect(pick).not.toHaveBeenCalled();
  });

  it("allows one dialog at a time and releases the slot after failure", async () => {
    let reject!: (error: Error) => void;
    const promise = new Promise<string | null>((_resolve, onReject) => { reject = onReject; });
    const pick = vi.fn<() => Promise<string | null>>().mockReturnValueOnce(promise).mockResolvedValue(null);
    const post = await setup(pick);
    const first = post();
    await vi.waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    expect((await post()).status).toBe(503);
    reject(new Error("desktop unavailable"));
    expect((await first).body).toMatchObject({ ok: false, error: { code: "KB_SERVICE_UNAVAILABLE" } });
    expect((await post()).status).toBe(200);
  });
});
