import { execFile as execFileCallback } from "node:child_process";

export type FolderPickerPlatform = NodeJS.Platform;
export type FolderPickerCommand = (command: string, args: string[]) => Promise<{ stdout: string }>;

/** Injectable OS chooser; production always starts a fixed executable without a shell. */
export function createNativeFolderPicker(
  platform: FolderPickerPlatform,
  run: FolderPickerCommand,
): () => Promise<string | null> {
  if (platform === "darwin") {return () => pickMacFolder(run);}
  if (platform === "win32") {return () => pickWindowsFolder(run);}
  if (platform === "linux") {return () => pickLinuxFolder(run);}
  return async () => {
    throw unavailable();
  };
}

export function pickNativeFolder(): Promise<string | null> {
  return createNativeFolderPicker(process.platform, runExecFile)();
}

async function runExecFile(command: string, args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFileCallback(
      command,
      args,
      { encoding: "utf8", timeout: 120_000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout });
      },
    );
  });
}

async function pickMacFolder(run: FolderPickerCommand): Promise<string | null> {
  try {
    const { stdout } = await run("osascript", [
      "-e",
      "POSIX path of (choose folder with prompt \"Choose project folder\")",
    ]);
    return selectedPath(stdout);
  } catch (error) {
    if (isCancellation(error, false)) {return null;}
    throw unavailable(error);
  }
}

async function pickWindowsFolder(run: FolderPickerCommand): Promise<string | null> {
  // This script is constant. User input and selected paths are never interpolated into a command.
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = 'Choose project folder'",
    "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dialog.SelectedPath) }",
  ].join("; ");
  try {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-STA", "-Command", script]);
    return selectedPath(stdout);
  } catch (error) {
    if (isCancellation(error, false)) {return null;}
    throw unavailable(error);
  }
}

async function pickLinuxFolder(run: FolderPickerCommand): Promise<string | null> {
  try {
    const { stdout } = await run("zenity", ["--file-selection", "--directory", "--title=Choose project folder"]);
    return selectedPath(stdout);
  } catch (error) {
    if (isCancellation(error, true)) {return null;}
    if (!isMissingExecutable(error)) {throw unavailable(error);}
  }

  try {
    const { stdout } = await run("kdialog", ["--getexistingdirectory", ".", "Choose project folder"]);
    return selectedPath(stdout);
  } catch (error) {
    if (isCancellation(error, true)) {return null;}
    throw unavailable(error);
  }
}

function selectedPath(stdout: string): string | null {
  // CLI tools append one line ending; do not trim the selected path itself.
  const path = stdout.replace(/\r?\n$/, "");
  return path || null;
}

function isCancellation(error: unknown, acceptEmptyExitOne: boolean): boolean {
  if (typeof error !== "object" || error === null) {return false;}
  const candidate = error as { code?: unknown; stderr?: unknown; message?: unknown };
  const text = [candidate.stderr, candidate.message]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  if (/user canceled|user cancelled|operation canceled|operation cancelled/i.test(text)) {return true;}
  if (candidate.code === -128 || candidate.code === "-128") {return true;}
  return acceptEmptyExitOne && candidate.code === 1 && text.trim() === "";
}

function isMissingExecutable(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function unavailable(cause?: unknown): Error {
  return new Error("Native folder picker is unavailable on this Host.", cause === undefined ? undefined : { cause });
}
