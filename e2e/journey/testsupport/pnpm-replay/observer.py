"""Bounded, allowlisted summaries for test-only pnpm NDJSON observation."""
import json
from collections import deque
import os
import re

CODES = frozenset({"ENOENT", "EACCES", "EPERM", "ENOTDIR", "EISDIR", "ENOSPC",
                   "EEXIST", "EXDEV", "ELOOP", "ECONNRESET", "ETIMEDOUT"})
SYSCALLS = frozenset({"access", "chmod", "chown", "close", "copyfile", "fchmod", "fchown",
                      "fdatasync", "fstat", "fsync", "ftruncate", "futimes", "lchown", "link",
                      "lstat", "mkdir", "mkdtemp", "open", "opendir", "read", "readdir",
                      "readlink", "realpath", "rename", "rmdir", "scandir", "spawn", "stat",
                      "symlink", "truncate", "unlink", "utimes", "write"})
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


FS_CODES = frozenset({"ENOENT", "EACCES", "EPERM", "ENOTDIR", "EISDIR", "ENOSPC",
                      "EMFILE", "ENFILE", "EIO", "EROFS", "EXDEV", "EEXIST", "ELOOP"})
TEXT_KINDS = frozenset({"node_filesystem", "errno_token", "warning_token", "node_error_header",
                        "node_error_property", "node_syscall_property", "node_spawn_header", "node_spawn_syscall", "module_not_found", "heap_oom"})
TEXT_CODES = FS_CODES | {"MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "HEAP_OOM", "SPAWN", "SYSCALL"}
ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
FS_MESSAGE = re.compile(
    r"\b(" + "|".join(sorted(FS_CODES)) + r"): (?:no such file or directory|permission denied|"
    r"operation not permitted|not a directory|illegal operation on a directory|no space left on device|"
    r"too many open files(?: in system)?|input/output error|read-only file system|"
    r"cross-device link not permitted|file already exists|too many symbolic links encountered), "
    r"([a-z]+) ['\"]([^'\"\r\n]+)['\"]", re.IGNORECASE)


def plain_signal(line, root, env):
    # JSON records are handled separately, so progress and warning payloads
    # cannot be mistaken for terminal plain-text errors.
    line = ANSI.sub(b"", line).strip()
    if not line or line.startswith(b"{"):
        return None
    text = line.decode("utf-8", errors="replace").strip()
    errno_pattern = r"\b(" + "|".join(sorted(FS_CODES)) + r")\b"
    # pnpm emits a padded WARN prefix in human output. A warning can include
    # Node error text, so classify it before looking for a filesystem error.
    if re.match(r"^(?:WARN(?:ING)?|warning)\b", text, re.IGNORECASE):
        match = re.search(errno_pattern, text)
        if match:
            return {"kind": "warning_token", "code": match[1], "syscall": "other_or_absent", "pathCategory": "absent"}
        return None
    match = FS_MESSAGE.search(text)
    if match and match[1].upper() in FS_CODES and match[2].lower() in SYSCALLS:
        return {"kind": "node_filesystem", "code": match[1].upper(), "syscall": match[2].lower(),
                "pathCategory": category(match[3], root, env)}
    # Node's spawn error names the requested executable. ENOENT can also
    # result from a missing cwd, so this path is only a target category.
    match = re.fullmatch(r"Error: (?:spawn|spawnSync|execFile|execFileSync) (.+) (" +
                         "|".join(sorted(FS_CODES)) + r")", text)
    if match:
        return {"kind": "node_spawn_header", "code": match[2], "syscall": "spawn",
                "pathCategory": category(match[1], root, env)}
    match = re.fullmatch(r"""syscall: ['"](?:spawn|spawnSync) (.+)['"],?""", text)
    if match:
        return {"kind": "node_spawn_syscall", "code": "SPAWN", "syscall": "spawn",
                "pathCategory": category(match[1], root, env)}
    match = re.fullmatch(r"""syscall: ['"]([^'"]+)['"],?""", text)
    if match and match[1] in SYSCALLS | {"uv_cwd"}:
        return {"kind": "node_syscall_property", "code": "SYSCALL", "syscall": match[1], "pathCategory": "absent"}
    for kind, pattern in (
        ("node_error_header", r"^Error: (" + "|".join(sorted(FS_CODES)) + r"):"),
        ("node_error_property", r"^code: ['\"](" + "|".join(sorted(FS_CODES)) + r")[ '\"]"),
    ):
        match = re.search(pattern, text)
        if match:
            return {"kind": kind, "code": match[1], "syscall": "other_or_absent", "pathCategory": "absent"}
    for code in ("ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"):
        if re.search(r"(?:Error \[" + code + r"\]|code: ['\"]" + code + r"['\"])", text):
            return {"kind": "module_not_found", "code": code, "syscall": "other_or_absent", "pathCategory": "absent"}
    if "JavaScript heap out of memory" in text or "Reached heap limit" in text:
        return {"kind": "heap_oom", "code": "HEAP_OOM", "syscall": "other_or_absent", "pathCategory": "absent"}
    match = re.search(r"\b(" + "|".join(sorted(FS_CODES)) + r")\b", text)
    if match:
        return {"kind": "errno_token", "code": match[1], "syscall": "other_or_absent", "pathCategory": "absent"}
    return None


def exit_category(status):
    if status == 0:
        return "success"
    if status == 1:
        return "exit_1"
    if status == 137:
        return "exit_137"
    if status == -9:
        return "signal_kill"
    if status < 0:
        return "other_signal"
    return "other_nonzero"


class Lines:
    def __init__(self, root, env):
        self.root, self.env = root, env
        self.buffer = b""
        self.discard = False
        self.events = []
        self.signals = []
        self.tail = deque(maxlen=16)

    def feed(self, chunk):
        # Split each chunk so even a single oversized line stays bounded.
        for index, part in enumerate(chunk.split(b"\n")):
            if index:
                if not self.discard and len(self.events) < 32:
                    event = summarize(self.buffer, self.root, self.env)
                    if event is not None:
                        self.events.append(event)
                if not self.discard:
                    clean = ANSI.sub(b"", self.buffer).strip()
                    if clean:
                        footer = bool(re.fullmatch(rb"Node\.js v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?", clean))
                        signal = plain_signal(self.buffer, self.root, self.env)
                        self.tail.append(("footer" if footer else "signal", signal))
                if not self.discard and len(self.signals) < 16:
                    signal = plain_signal(self.buffer, self.root, self.env)
                    if signal is not None and signal not in self.signals:
                        self.signals.append(signal)
                self.buffer, self.discard = b"", False
            if not self.discard:
                if len(self.buffer) + len(part) > MAX_LINE:
                    self.buffer, self.discard = b"", True
                else:
                    self.buffer += part

    def finish(self):
        self.feed(b"\n")
        return self.events

    def terminal_node_evidence(self):
        # A Node version footer must be the final nonempty line. Corroborate
        # only code and syscall properties in the nearby terminal stack.
        if not self.tail or self.tail[-1][0] != "footer":
            return "absent", "absent"
        code, syscall = "absent", "absent"
        for _, signal in reversed(list(self.tail)[:-1]):
            if not signal:
                continue
            if syscall == "absent" and signal["kind"] in {"node_syscall_property", "node_spawn_syscall",
                                                           "node_spawn_header", "node_filesystem"}:
                syscall = signal["syscall"]
            if code == "absent" and signal["kind"] in {"node_error_property", "node_error_header",
                                                       "node_filesystem", "node_spawn_header", "module_not_found"}:
                code = signal["code"]
        return code, syscall


def validate_probe_records(raw):
    """Drop the entire probe payload unless every field belongs to its vocabulary."""
    if len(raw) > 8192:
        return []
    try:
        rows = [json.loads(line) for line in raw.splitlines() if line]
    except (ValueError, UnicodeError, RecursionError):
        return []
    if len(rows) > 8:
        return []
    categories = {"absent", "relative", "project", "store", "cache", "corepack", "other_absolute"}
    codes = TEXT_CODES - {"SPAWN", "SYSCALL", "HEAP_OOM"}
    calls = SYSCALLS | {"uv_cwd", "other_or_absent"}
    for row in rows:
        if (not isinstance(row, dict) or set(row) != {"origin", "relation", "depth", "code", "syscall", "pathCategory"}
                or row["origin"] not in ("uncaughtException", "unhandledRejection", "other")
                or row["relation"] not in ("root", "cause", "aggregate")
                or type(row["depth"]) is not int or not 0 <= row["depth"] <= 3
                or (row["relation"] == "root") != (row["depth"] == 0)
                or not isinstance(row["code"], str) or row["code"] not in codes | {"other_or_absent"}
                or not isinstance(row["syscall"], str) or row["syscall"] not in calls
                or not isinstance(row["pathCategory"], str) or row["pathCategory"] not in categories):
            return []
    if rows and (rows[0]["relation"] != "root" or any(row["relation"] == "root" for row in rows[1:])
                 or any(row["origin"] != rows[0]["origin"] for row in rows)):
        return []
    return rows
