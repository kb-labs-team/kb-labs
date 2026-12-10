import { describe, expect, it, vi } from "vitest";
import { createNativeFolderPicker, type FolderPickerCommand } from "../native-folder-picker.js";

describe("native Host folder picker", () => {
  it("uses a fixed AppleScript command and returns the selected macOS path", async () => {
    const run = vi.fn<FolderPickerCommand>().mockResolvedValue({ stdout: "/Users/alex/My Project/\n" });
    const picker = createNativeFolderPicker("darwin", run);

    await expect(picker()).resolves.toBe("/Users/alex/My Project/");
    expect(run).toHaveBeenCalledWith("osascript", [
      "-e",
      "POSIX path of (choose folder with prompt \"Choose project folder\")",
    ]);
  });

  it("returns null for an explicit macOS cancellation", async () => {
    const run = vi.fn<FolderPickerCommand>().mockRejectedValue({ code: 1, stderr: "User canceled. (-128)" });
    await expect(createNativeFolderPicker("darwin", run)()).resolves.toBeNull();
  });

  it("uses zenity with fixed args and returns the selected Linux path", async () => {
    const run = vi.fn<FolderPickerCommand>().mockResolvedValue({ stdout: "/home/alex/My Project\n" });
    const picker = createNativeFolderPicker("linux", run);

    await expect(picker()).resolves.toBe("/home/alex/My Project");
    expect(run).toHaveBeenCalledWith("zenity", ["--file-selection", "--directory", "--title=Choose project folder"]);
  });

  it("preserves leading and trailing spaces in a selected path", async () => {
    const run = vi.fn<FolderPickerCommand>().mockResolvedValue({ stdout: "/home/alex/ My Project \n" });

    await expect(createNativeFolderPicker("linux", run)()).resolves.toBe("/home/alex/ My Project ");
  });

  it("returns null when the user cancels the Linux chooser", async () => {
    const run = vi.fn<FolderPickerCommand>().mockRejectedValue({ code: 1, stderr: "" });
    await expect(createNativeFolderPicker("linux", run)()).resolves.toBeNull();
    expect(run).toHaveBeenCalledOnce();
  });

  it("uses kdialog when zenity is missing", async () => {
    const run = vi.fn<FolderPickerCommand>()
      .mockRejectedValueOnce({ code: "ENOENT" })
      .mockResolvedValueOnce({ stdout: "/home/alex/work/project\n" });
    const picker = createNativeFolderPicker("linux", run);

    await expect(picker()).resolves.toBe("/home/alex/work/project");
    expect(run).toHaveBeenNthCalledWith(2, "kdialog", ["--getexistingdirectory", ".", "Choose project folder"]);
  });

  it("reports headless Linux instead of treating a missing display as cancellation", async () => {
    const run = vi.fn<FolderPickerCommand>().mockRejectedValue({ code: 1, stderr: "Gtk-WARNING: cannot open display" });
    await expect(createNativeFolderPicker("linux", run)()).rejects.toThrow("Native folder picker is unavailable");
    expect(run).toHaveBeenCalledOnce();
  });

  it("reports headless Linux when neither native chooser is installed", async () => {
    const run = vi.fn<FolderPickerCommand>().mockRejectedValue({ code: "ENOENT" });
    await expect(createNativeFolderPicker("linux", run)()).rejects.toThrow("Native folder picker is unavailable");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("uses a constant PowerShell script on Windows", async () => {
    const run = vi.fn<FolderPickerCommand>().mockResolvedValue({ stdout: "C:\\work\\project\r\n" });
    const picker = createNativeFolderPicker("win32", run);

    await expect(picker()).resolves.toBe("C:\\work\\project");
    const [command, args] = run.mock.calls[0]!;
    expect(command).toBe("powershell.exe");
    expect(args).toMatchObject(["-NoProfile", "-STA", "-Command", expect.stringContaining("FolderBrowserDialog")]);
  });

  it("does not try to open an OS chooser on unsupported Host platforms", async () => {
    const run = vi.fn<FolderPickerCommand>();
    await expect(createNativeFolderPicker("aix", run)()).rejects.toThrow("Native folder picker is unavailable");
    expect(run).not.toHaveBeenCalled();
  });
});
