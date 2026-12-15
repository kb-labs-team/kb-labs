"""Bounded, allowlisted summaries for test-only pnpm NDJSON observation."""
import json
import os

CODES = frozenset({"ENOENT", "EACCES", "EPERM", "ENOTDIR", "EISDIR", "ENOSPC",
                   "EEXIST", "EXDEV", "ELOOP", "ECONNRESET", "ETIMEDOUT"})
SYSCALLS = frozenset({"open", "stat", "lstat", "scandir", "mkdir", "rename",
                      "unlink", "readlink", "copyfile", "link", "symlink", "realpath"})
PNPM_CODES = frozenset({"ERR_PNPM_NO_OFFLINE_TARBALL", "ERR_PNPM_FETCH_404",
                        "ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY", "ERR_PNPM_UNEXPECTED_STORE"})
MAX_LINE = 65536


def category(value, root, env):
    if not isinstance(value, str) or not value:
        return "absent"
    if not os.path.isabs(value):
        return "relative"
    value = os.path.normpath(value)
    for name, base in (("project", root), ("store", env.get("PNPM_STORE_DIR")),
                       ("cache", env.get("npm_config_cache")),
                       ("corepack", env.get("COREPACK_HOME"))):
        if base and os.path.isabs(base) and os.path.commonpath([value, os.path.normpath(base)]) == os.path.normpath(base):
            return name
    return "other_absolute"


def summarize(line, root, env):
    try:
        event = json.loads(line)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(event, dict) or event.get("level") not in ("error", "fatal"):
        return None
    nested = event.get("err")
    nested = nested if isinstance(nested, dict) else {}
    code = event.get("code") or nested.get("code")
    syscall = event.get("syscall") or nested.get("syscall")
    path = event.get("path") or nested.get("path")
    return {"level": event["level"], "code": code if isinstance(code, str) and code in CODES | PNPM_CODES else "other_or_absent",
            "syscall": syscall if isinstance(syscall, str) and syscall in SYSCALLS else "other_or_absent",
            "pathCategory": category(path, root, env), "nestedError": bool(nested)}


class Lines:
    def __init__(self, root, env):
        self.root, self.env = root, env
        self.buffer = b""
        self.discard = False
        self.events = []

    def feed(self, chunk):
        # Split each chunk so even a single oversized line stays bounded.
        for index, part in enumerate(chunk.split(b"\n")):
            if index:
                if not self.discard and len(self.events) < 32:
                    event = summarize(self.buffer, self.root, self.env)
                    if event is not None:
                        self.events.append(event)
                self.buffer, self.discard = b"", False
            if not self.discard:
                if len(self.buffer) + len(part) > MAX_LINE:
                    self.buffer, self.discard = b"", True
                else:
                    self.buffer += part

    def finish(self):
        self.feed(b"\n")
        return self.events
