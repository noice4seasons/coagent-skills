"""Install or update the Windows Antigravity plugin from this checkout."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from contextlib import contextmanager
from coagent_migration import migrate_history
from coagent_node import select_node, npm_command
from coagent_release_cleanup import mark_owned, clean_installer_cache

ROOT = Path(__file__).resolve().parent
RUNTIME = [
    "grant-edit.mjs", "switch-model.mjs", "bridge/check-install.mjs",
    "bridge/package.json", "bridge/package-lock.json",
]
for pattern in ("dist/*.js", "dist/*.py", "dist/schemas/*.json", "scripts/*.mjs"):
    RUNTIME.extend(p.relative_to(ROOT).as_posix() for p in sorted((ROOT / "bridge").glob(pattern)))
PLUGIN = ["plugin.json", "agents/coagent-fast.md", "agents/coagent-ops.md", "rules/AGENTS.md",
          "skills/coagent-router/SKILL.md", "scripts/contact_sheet.py", "scripts/ops_table_check.py"]


def render_plugin_file(name, data, *, runtime_name, python_exe, plugin_dir):
    if name == "scripts/ops_table_check.py":
        return (ROOT / "bridge/dist/table-check.py").read_bytes()
    if name.endswith("SKILL.md"):
        return data.replace(b"@COAGENT_RELEASE@", runtime_name.encode())
    if name == "agents/coagent-ops.md":
        checker = Path(plugin_dir) / "scripts/ops_table_check.py"
        return data.replace(b"@COAGENT_PYTHON@", str(Path(python_exe).resolve()).encode()).replace(
            b"@COAGENT_OPS_CHECKER@", str(checker.resolve()).encode())
    return data


def atomic_file(dest, data):
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
        temporary = Path(tmp.name)
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
    try:
        os.replace(temporary, dest)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def install_stage(parent):
    """Give child tools ordinary paths, and let Python remove long npm cache names on Windows."""
    parent = Path(parent).resolve()
    cleanup_parent = str(parent)
    if os.name == "nt" and not cleanup_parent.startswith("\\\\?\\"):
        cleanup_parent = ("\\\\?\\UNC\\" + cleanup_parent[2:] if cleanup_parent.startswith("\\\\")
                          else "\\\\?\\" + cleanup_parent)
    with tempfile.TemporaryDirectory(dir=cleanup_parent, prefix=".install-") as tmp:
        yield parent / Path(tmp).name


def make_config(runtime, node, home, cache):
    config = json.loads((ROOT / "plugin/mcp_config.template.json").read_text(encoding="utf-8"))
    bridge = config["mcpServers"]["coagent-bridge"]
    bridge["command"] = node
    bridge["args"] = [str(runtime / "bridge/dist/index.js")]
    bridge["env"].update(COAGENT_CACHE_ROOT=str(cache), COAGENT_AUDIT_ROOT=str(cache / "history"),
                         COAGENT_STAGE_ROOT=str(cache / "stage"), COAGENT_BACKUP_ROOT=str(cache / "backups"),
                         COAGENT_EDIT_GRANTS_PATH=str(home / "edit-grants.json"), COAGENT_MODEL_PATH=str(home / "model.txt"),
                         TEMP=str(cache / "tmp"), TMP=str(cache / "tmp"), TMPDIR=str(cache / "tmp"),
                         COAGENT_PYTHON=sys.executable)
    codex = os.getenv("COAGENT_CODEX_PATH")
    if codex:
        file = Path(codex)
        if not file.is_absolute() or not file.is_file():
            raise ValueError("COAGENT_CODEX_PATH must point to an existing executable")
        bridge["env"]["COAGENT_CODEX_PATH"] = str(file)
    return config


def check(runtime, node, home, cache):
    config = make_config(runtime, node, home, cache)["mcpServers"]["coagent-bridge"]
    subprocess.run([node, str(runtime / "bridge/check-install.mjs"), json.dumps(config)], check=True)


def install(args, home, plugin):
    if plugin.exists() and any(plugin.iterdir()):
        manifest = plugin / "plugin.json"
        if not manifest.exists() or json.loads(manifest.read_text(encoding="utf-8-sig")).get("name") != "coagent":
            raise ValueError(f"An unrelated directory already occupies {plugin}")
    previous = {}
    config_file = plugin / "mcp_config.json"
    if config_file.is_file():
        previous = json.loads(config_file.read_text(encoding="utf-8-sig")).get("mcpServers", {}).get("coagent-bridge", {})
    choice = getattr(args, "cache_dir", None) or os.getenv("COAGENT_CACHE_ROOT") or previous.get("env", {}).get("COAGENT_CACHE_ROOT")
    if not choice and not Path("D:/").is_dir():
        raise ValueError("Choose an existing data drive with --cache-dir X:/CoagentCache")
    cache = Path(choice or "D:/CoagentCache")
    if not cache.is_absolute() or cache == Path(cache.anchor):
        raise ValueError("--cache-dir must be an absolute, dedicated directory below a drive root")
    cache = cache.resolve()
    if cache.is_relative_to(ROOT) or ROOT.is_relative_to(cache) or home.is_relative_to(cache) or cache.is_relative_to(home):
        raise ValueError("Use a cache outside the checkout and local state directory")
    oldcache = previous.get("env", {}).get("COAGENT_CACHE_ROOT")
    if oldcache and Path(oldcache).resolve() != cache:
        raise ValueError("The current cache already contains live rollback data. Migrate it before changing --cache-dir")
    for sub in ("releases", "stage", "backups", "tmp"):
        (cache / sub).mkdir(parents=True, exist_ok=True)
    node = select_node(home, cache, previous.get("command"))
    subprocess.run([sys.executable, "-I", "-c", "import openpyxl; from PIL import Image"], check=True)
    version = json.loads((ROOT / "plugin/plugin.json").read_text(encoding="utf-8"))["version"]
    digest = hashlib.sha256()
    for name in RUNTIME:
        digest.update(name.encode() + b"\0" + hashlib.sha256((ROOT / name).read_bytes()).digest())
    runtime = cache / "releases" / (version + "-" + digest.hexdigest()[:12])
    if not runtime.exists():
        with install_stage(runtime.parent) as tmp:
            stage = Path(tmp) / "runtime"
            for name in RUNTIME:
                dest = stage / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, dest)
            # No download is needed when the active managed runtime has the same lock.
            prior = previous.get("args", [])
            source = Path(prior[0]).resolve().parents[1] if prior and Path(prior[0]).is_file() else None
            def dependency_lock(f):
                lock = json.loads(f.read_text(encoding="utf-8"))
                lock.pop("version", None)
                lock.get("packages", {}).get("", {}).pop("version", None)
                return lock
            if (source and (source.is_relative_to(home) or source.is_relative_to(cache / "releases")) and
                (source / "node_modules/.package-lock.json").is_file() and (source / "package-lock.json").is_file() and
                dependency_lock(source / "package-lock.json") == dependency_lock(stage / "bridge/package-lock.json")):
                shutil.copytree(source / "node_modules", stage / "bridge/node_modules", symlinks=True)
            else:
                npm = npm_command(node)
                env = {**os.environ, "TEMP": str(cache / "tmp"), "TMP": str(cache / "tmp"),
                       "PATH": str(Path(node).parent) + os.pathsep + os.environ.get("PATH", ""),
                       "npm_config_cache": str(Path(tmp) / "npm-cache")}
                subprocess.run(npm + ["ci", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"],
                               cwd=stage / "bridge", env=env, check=True)
            check(stage, node, home, cache)
            os.rename(stage, runtime)
            mark_owned(runtime, "release")
    else:
        check(runtime, node, home, cache)
    migrate_history(home / "history", cache / "history")

    updates = {}
    for name in PLUGIN:
        data = (ROOT / "plugin" / name).read_bytes()
        updates[plugin / name] = render_plugin_file(
            name, data, runtime_name=runtime.name, python_exe=sys.executable, plugin_dir=plugin)
    config = make_config(runtime, node, home, cache)
    retain = getattr(args, "retention_days", None)
    if retain is None:
        retain = int(previous.get("env", {}).get("COAGENT_RETENTION_DAYS", "30"))
    if retain < 1:
        raise ValueError("--retention-days must be a positive number of days")
    config["mcpServers"]["coagent-bridge"]["env"]["COAGENT_RETENTION_DAYS"] = str(retain)
    updates[plugin / "mcp_config.json"] = (json.dumps(config,
        indent=2, ensure_ascii=False) + "\n").encode()
    model = home / "model.txt"
    if args.model or not model.exists():
        updates[model] = ("gpt-6.2-" + (args.model or "astra") + "\n").encode()
    backup = cache / "plugin-backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    written = []
    try:
        for dest, data in updates.items():
            old = dest.read_bytes() if dest.exists() else None
            if old == data:
                continue
            if old is not None:
                rel = dest.relative_to(plugin) if dest != model else Path("model.txt")
                atomic_file(backup / rel, old)
            atomic_file(dest, data)
            written.append((dest, old))
    except BaseException:
        for dest, old in reversed(written):
            if old is None:
                dest.unlink(missing_ok=True)
            else:
                atomic_file(dest, old)
        raise
    print(f"Coagent {version} ready.\nRuntime: {runtime}\nPlugin: {plugin}\nCache: {cache}\nHistory: {cache / 'history'}")
    if backup.exists():
        mark_owned(backup, "plugin-backup")
        print(f"Previous managed files: {backup}")
    prior = previous.get("args", [])
    prev_release = Path(prior[0]).resolve().parents[2] if prior and Path(prior[0]).is_file() else None
    for removed in clean_installer_cache(cache, runtime, prev_release):
        print(f"Removed expired install cache: {removed}")


if __name__ == "__main__":
    import msvcrt

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=["astra", "sol"], help="set the local model preference")
    parser.add_argument("--cache-dir", type=Path, help="dedicated cache folder; Windows default D:/CoagentCache")
    parser.add_argument("--retention-days", type=int, help="days to retain eligible rollback backups (default 30)")
    args = parser.parse_args()
    home = Path(os.environ["LOCALAPPDATA"]).resolve() / "Coagent"
    plugin = Path(os.environ["USERPROFILE"]).resolve() / ".gemini/config/plugins/coagent"
    home.mkdir(parents=True, exist_ok=True)
    with (home / ".install.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        try:
            install(args, home, plugin)
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
