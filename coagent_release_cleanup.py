"""Retire old installer-owned assets when updating a Coagent installation."""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import time

_MARK = ".coagent-installer-owned.json"
_GROUPS = {"release": "releases", "plugin-backup": "plugin-backups"}
_AGE = 30 * 86400


def _directory(p):
    info = p.lstat()
    if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f"Not a plain directory: {p}")
    return info


def _identity(folder, kind):
    info = _directory(folder)
    if not info.st_ino or folder.parent.name != _GROUPS[kind]:
        raise ValueError(f"Unrecognized installer asset: {folder}")
    return {"version": 1, "kind": kind, "directory": str(folder), "device": info.st_dev, "inode": info.st_ino}


def mark_owned(folder: Path, kind: str):
    """Call on the final path of a directory the installer itself just created."""
    folder = Path(folder).absolute()
    record = _identity(folder, kind)
    with (folder / _MARK).open("x", encoding="utf-8") as f:
        json.dump(record, f)


def _owned(folder, kind):
    try:
        record = _identity(folder, kind)
        marker = folder / _MARK
        meta = marker.lstat()
        if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or
                getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or meta.st_size > 4096):
            return None
        return meta.st_mtime if json.loads(marker.read_text(encoding="utf-8")) == record else None
    except (OSError, ValueError, KeyError):
        return None


def _active_releases():
    """Inspect official node <entry> processes only when a release is eligible.
    If a command line cannot be classified, retain the candidates."""
    if os.name != "nt":
        return None
    exe = Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    script = """$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$p = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object { [string]$_.CommandLine })
ConvertTo-Json -InputObject $p -Compress"""
    try:
        proc = subprocess.run([str(exe), "-NoProfile", "-NonInteractive", "-Command", script],
                              timeout=10, check=True, capture_output=True, encoding="utf-8",
                              creationflags=subprocess.CREATE_NO_WINDOW)
        lines = json.loads(proc.stdout)
        if not isinstance(lines, list):
            return None
        active = set()
        for cmd in lines:
            if not isinstance(cmd, str):
                return None
            m = re.match(r'^\s*(?:"[^"]*node\.exe"|\S*node(?:\.exe)?)\s+(?:"([^"]+)"|(\S+))', cmd, re.I)
            if not m:
                return None
            entry = Path(m[1] or m[2])
            if entry.suffix.lower() not in {".js", ".mjs", ".cjs"}:
                return None
            if entry.name.lower() != "index.js":  # Coagent always starts bridge/dist/index.js
                continue
            if not entry.is_absolute():
                return None
            entry = entry.resolve()
            if entry.name.lower() == "index.js" and entry.parent.name.lower() == "dist" and entry.parent.parent.name.lower() == "bridge":
                active.add(entry.parents[2])
        return active
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def clean_installer_cache(cache: Path, current: Path, previous: Path | None = None, *, now=None) -> list[Path]:
    """Delete eligible owned directories only. Unmarked, active and indeterminate releases stay."""
    now = time.time() if now is None else (now.timestamp() if isinstance(now, datetime) else now)
    cache = Path(cache).resolve()
    current = Path(current).resolve()
    previous = Path(previous).resolve() if previous else None
    deleted = []
    for kind, group in _GROUPS.items():
        base = cache / group
        try:
            _directory(base)
            folders = [(p, age) for p in base.iterdir() if (age := _owned(p, kind)) is not None]
        except (ValueError, OSError):
            continue
        protect = {current}
        others = [(p, stamp) for p, stamp in folders if p != current]
        if kind == "release" and previous and previous != current:
            protect.add(previous)
        elif others:
            protect.add(max(others, key=lambda pair: pair[1])[0])  # previous known release or latest plugin backup
        candidates = [(p, t) for p, t in folders if p not in protect and t <= now - _AGE]
        if kind == "release" and candidates:
            active = _active_releases()
            if active is None:
                continue
            candidates = [(p, t) for p, t in candidates if p not in active]
        for p, stamp in candidates:
            try:
                if p.resolve().parent == base and _owned(p, kind) == stamp:
                    shutil.rmtree(p)
                    deleted.append(p)
            except (ValueError, OSError):
                continue  # Locked, replaced or already removed; leave the installation usable.
    return deleted
