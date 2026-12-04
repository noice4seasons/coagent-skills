"""One no-replace rename syscall per file. Read one JSON pair per line."""
import ctypes
import errno
import json
import os
import sys


def rename_function():
    if sys.platform == "win32":
        # Windows os.rename refuses an existing destination. os.replace would overwrite.
        return os.rename
    if sys.platform.startswith("linux"):
        libc = ctypes.CDLL(None, use_errno=True)
        native = getattr(libc, "renameat2", None)
        if native is not None:
            def rename(source, dest):
                # AT_FDCWD, RENAME_NOREPLACE
                if native(-100, os.fsencode(source), -100, os.fsencode(dest), 1) != 0:
                    code = ctypes.get_errno()
                    raise OSError(code, os.strerror(code))
            return rename
    return None


def reply(**message):
    print(json.dumps(message, ensure_ascii=True), flush=True)


rename = rename_function()
reply(ready=bool(rename))
if rename:
    for line in sys.stdin:
        try:
            source, dest = json.loads(line)
            rename(source, dest)
            reply(ok=True)
        except OSError as exc:
            tag = "move_failed"
            if exc.errno in (errno.EEXIST, errno.ENOENT, errno.ENOTEMPTY):
                tag = "concurrent_conflict"
            elif exc.errno in (errno.EXDEV, errno.ENOSYS, errno.ENOTSUP, errno.EINVAL) or getattr(exc, "winerror", None) == 17:
                tag = "move_unsupported"
            reply(ok=False, code=tag, error=str(exc))
