"""One-time, non-destructive import of a previous Coagent audit directory."""
import io
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile

_MARK = ".coagent-history-migration.json"
_PATH_FIELDS = ("audit_dir", "response_path", "rollback_manifest_path", "native_checks_path")


def _plain(path, directory=False):
    info = path.lstat()
    if ((getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            or not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode)):
        raise ValueError(f"Unexpected audit path type: {path}")
    return info


def _converted(src, rel, old, new):
    """Only Bridge-owned metadata is rewritten. Evidence and user text stay verbatim."""
    run = len(rel.parts) == 3 and rel.parts[0] == "runs"
    idem = len(rel.parts) == 2 and rel.parts[0] == "idempotency" and rel.suffix == ".json"
    if not (idem or (run and rel.name in {"result.json", "error.json", "rollback-manifest.json"})):
        return None
    data = json.loads(src.read_text(encoding="utf-8-sig"))
    changed = False

    def update(obj, keys):
        nonlocal changed
        if not isinstance(obj, dict):
            return
        for key in keys:
            value = obj.get(key)
            if not isinstance(value, str):
                continue
            path = Path(value)
            if not path.is_absolute() or ".." in path.parts or path.drive.lower() != old.drive.lower():
                continue
            if not path.is_relative_to(old) and os.name == "nt" and "~" in value:
                path = path.resolve()  # Legacy %TEMP% / profile paths can use 8.3 aliases.
            if path.is_relative_to(old):
                obj[key] = str(new / path.relative_to(old))
                changed = True

    if run and rel.name == "rollback-manifest.json":
        update(data, ("backupDir",))
    else:
        update(data, _PATH_FIELDS)
        if idem:
            update(data.get("result"), _PATH_FIELDS)
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode() if changed else None


def _equal(existing, expected):
    with existing.open("rb") as f:
        while True:
            block = f.read(1024 * 1024)
            if block != expected.read(1024 * 1024):
                return False
            if not block:
                return True


def _publish(dst, source, size, times=None):
    """Create through a complete temporary file. A colliding name is never replaced."""
    def check():
        info = _plain(dst)
        source.seek(0)
        if info.st_size != size or not _equal(dst, source):
            raise FileExistsError(f"Audit migration conflict, existing file unchanged: {dst}")

    if os.path.lexists(dst):
        check()
        return
    fd, tmp = tempfile.mkstemp(prefix=".coagent-import-", dir=dst.parent)
    try:
        with os.fdopen(fd, "wb") as writer:
            shutil.copyfileobj(source, writer, length=1024 * 1024)
        if times:
            os.utime(tmp, ns=times)
        try:
            if os.name == "nt":
                os.rename(tmp, dst)  # Windows rename refuses to replace.
            else:
                os.link(tmp, dst)
        except FileExistsError:
            check()
    finally:
        Path(tmp).unlink(missing_ok=True)


def migrate_history(old: Path, new: Path):
    """Copy history once, leaving all originals intact. Same-source repeats are constant cost."""
    old, new = Path(old).resolve(), Path(new).resolve()
    if old == new or not old.exists():
        return
    if new.is_relative_to(old) or old.is_relative_to(new):
        raise ValueError("Source and destination audit directories must not overlap")
    _plain(old, directory=True)
    new.mkdir(parents=True, exist_ok=True)
    _plain(new, directory=True)
    marker = new / _MARK
    receipt = {"version": 1, "source": str(old)}
    if os.path.lexists(marker):
        _plain(marker)
        previous = json.loads(marker.read_text(encoding="utf-8"))
        if previous.get("version") == 1 and Path(previous.get("source", "")) == old:
            return
        raise FileExistsError(f"Audit destination contains a different migration receipt: {marker}")

    def visit(src_dir, dst_dir):
        for src in src_dir.iterdir():
            if src.parent == old and src.name == _MARK:
                continue
            dst = dst_dir / src.name
            # Do not follow junctions/symlinks while traversing either tree.
            if src.is_dir():
                _plain(src, directory=True)
                dst.mkdir(exist_ok=True)
                _plain(dst, directory=True)
                visit(src, dst)
            else:
                info = _plain(src)
                data = _converted(src, src.relative_to(old), old, new)
                with (io.BytesIO(data) if data is not None else src.open("rb")) as reader:
                    _publish(dst, reader, len(data) if data is not None else info.st_size,
                             (info.st_atime_ns, info.st_mtime_ns))

    visit(old, new)
    data = (json.dumps(receipt, ensure_ascii=False) + "\n").encode()
    _publish(marker, io.BytesIO(data), len(data))
