import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { createErrorEnvelope } from "@kb-labs/core-platform";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sendData, sendEnvelope } from "./envelope.js";

type RunCommand = (command: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{ stdout: string }>;
const chooseFolder = `try
  activate
  return POSIX path of (choose folder with prompt "Select a project folder for KB Labs Studio")
on error number -128
  return ""
end try`;

async function pickMacDirectory(): Promise<string | null> {
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || !uid || (await stat("/dev/console")).uid !== uid) {
    throw new Error("No local macOS desktop for this Host user");
  }
  return pickInMacSession(promisify(execFile));
}

export async function pickInMacSession(run: RunCommand): Promise<string | null> {
  const session = await run("/bin/launchctl", ["managername"], {
    encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 1024,
  });
  if (session.stdout.trim() !== "Aqua") {throw new Error("Host is outside the macOS graphical session");}
  const { stdout } = await run("/usr/bin/osascript", ["-e", chooseFolder], {
    encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
  });
  // Remove only osascript's record terminator. Spaces/newlines can belong to a path.
  const path = stdout.replace(/\n$/, "");
  if (!path) {return null;}
  if (!isAbsolute(path)) {throw new Error("Invalid folder selection");}
  return path;
}

function isLoopback(address: string | undefined): boolean {
  if (!address) {return false;}
  const ip = address.replace(/^::ffff:/, "");
  return ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."));
}

function isLoopbackName(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || isLoopback(hostname);
}

function canOpenDialog(app: FastifyInstance, request: FastifyRequest): boolean {
  const listener = app.server.address();
  const { headers, socket } = request;
  if (!listener || typeof listener === "string" || !isLoopback(listener.address) ||
      !isLoopback(socket.remoteAddress) || headers["x-kb-directory-picker"] !== "1" ||
      !headers.host || !headers.origin || Object.keys(headers).some((name) =>
        name === "forwarded" || name === "x-real-ip" || name.startsWith("x-forwarded-"))) {
    return false;
  }
  try {
    const host = new URL("http://" + headers.host);
    const origin = new URL(headers.origin);
    // A loopback Studio dev proxy preserves the browser's Origin on its own port.
    return host.host === headers.host && isLoopbackName(host.hostname) &&
      Number(host.port || "80") === listener.port && origin.origin === headers.origin &&
      ["http:", "https:"].includes(origin.protocol) && isLoopbackName(origin.hostname);
  } catch {
    return false;
  }
}

export function registerDirectoryPicker(
  app: FastifyInstance,
  pick: () => Promise<string | null> = pickMacDirectory,
): void {
  let active = false;
  app.post("/api/v1/projects/pick-directory", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!canOpenDialog(app, request)) {
      return sendEnvelope(reply, createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: "open a folder dialog on the Host" },
        message: "Folder selection requires a local Studio connection.",
        hint: "Enter the absolute project path on the Host.",
      }));
    }
    if (active) {
      return sendEnvelope(reply, createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
        message: "A folder dialog is already open on the Host.",
        hint: "Finish the open dialog or enter the absolute project path.",
      }));
    }
    active = true;
    try {
      return sendData(reply, { path: await pick() });
    } catch {
      return sendEnvelope(reply, createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
        message: "The Host could not open or complete the macOS folder dialog.",
        hint: "Enter the absolute project path on the Host.",
      }));
    } finally {
      active = false;
    }
  });
}
