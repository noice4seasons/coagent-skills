"""Locate a durable Windows Node command for the installed MCP server."""
import os
from pathlib import Path
import shutil
import subprocess
from uuid import uuid4


def _usable(node):
    if not node.is_file():
        return False
    try:
        major = subprocess.check_output(
            [str(node), "-p", "process.versions.node.split('.')[0]"],
            text=True, timeout=10, stderr=subprocess.DEVNULL)
        return int(major.strip()) >= 22
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def _packaged_app(path):
    # A private binary inside a versioned MSIX package disappears on app update.
    parts = [part.lower() for part in path.parts]
    return "windowsapps" in parts[:-2]


def _path_nodes():
    # The first PATH match may be an IDE's private Node or an obsolete version.
    for entry in os.get_exec_path():
        directory = Path(entry.strip('"'))
        if directory.is_absolute():
            yield directory / "node.exe"
    if os.getenv("ProgramFiles"):
        yield Path(os.environ["ProgramFiles"]) / "nodejs/node.exe"


def _copy_inheriting_parent(source, destination):
    # Create a new file so its Windows ACL comes entirely from the destination directory.
    with open(source, "rb") as src, open(destination, "xb") as dst:
        shutil.copyfileobj(src, dst, 1024 * 1024)
    if os.name != "nt":
        shutil.copymode(source, destination)
    return destination


def select_node(home, cache, old_command=None):
    home, cache = Path(home).resolve(), Path(cache).resolve()
    stable = home / "toolchain/node/node.exe"
    old_cached = cache / "toolchain/node/node.exe"
    old = Path(old_command) if old_command else None
    candidates = ([old] if old is not None and old.is_absolute() else []) + list(_path_nodes())
    releases = cache / "releases"
    legacy = []
    for candidate in dict.fromkeys(candidates):
        if not candidate.is_file():
            continue
        real = candidate.resolve()
        if real == stable or _packaged_app(real):
            continue
        if real == old_cached or real.is_relative_to(home) or real.is_relative_to(releases):
            legacy.append(real)
        elif _usable(candidate):
            # Preserve a stable PATH alias such as a Node version manager's current symlink.
            return str(candidate)

    if _usable(stable):
        return str(stable)
    # Also support restoring the plugin when its MCP config has already gone.
    legacy.extend(sorted(home.glob("[0-9]*/runtime/node.exe"), reverse=True))
    for candidate in dict.fromkeys(legacy):
        if not _usable(candidate):
            continue
        if stable.parent.exists():
            raise ValueError(f"Unusable managed Node at {stable}. Repair it or install Node.js 22+ with npm.")
        stable.parent.parent.mkdir(parents=True, exist_ok=True)
        # Python's Windows TemporaryDirectory is owner-only. A directory rename would
        # keep that private ACL and prevent the read-only Codex sandbox launching Node.
        stage = stable.parent.parent / (".node-" + uuid4().hex)
        stage.mkdir()
        try:
            _copy_inheriting_parent(candidate, stage / "node.exe")
            for name in ("LICENSE.txt", "LICENSE"):
                if (candidate.parent / name).is_file():
                    _copy_inheriting_parent(candidate.parent / name, stage / name)
            # Some portable distributions include npm. Keep it usable after retiring the old release.
            npm = candidate.parent / "node_modules/npm"
            if (npm / "bin/npm-cli.js").is_file():
                shutil.copytree(npm, stage / "node_modules/npm", copy_function=_copy_inheriting_parent)
            if not _usable(stage / "node.exe"):
                raise ValueError("The old Node cannot run independently. Install Node.js 22+ including npm.")
            os.rename(stage, stable.parent)
        except BaseException:
            shutil.rmtree(stage)
            raise
        return str(stable)
    raise ValueError("Install Node.js 22+ including npm, then reopen the terminal")


def npm_command(node):
    # Only needed for a new dependency lock. Use the chosen Node with its own npm first.
    for candidate in (Path(node).parent / "node_modules/npm/bin/npm-cli.js", os.getenv("npm_execpath")):
        if candidate:
            cli = Path(candidate)
            if cli.is_file() and cli.suffix.lower() in {".js", ".cjs"}:
                return [str(node), str(cli.resolve())]
    cmd = shutil.which("npm.cmd")
    if cmd:
        return [cmd]
    raise ValueError("npm is required for new dependencies. Install the standard Node.js 22+ distribution with npm.")
