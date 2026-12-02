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

ROOT = Path(__file__).resolve().parent
RUNTIME = [
    "grant-edit.mjs", "switch-model.mjs", "bridge/check-install.mjs",
    "bridge/package.json", "bridge/package-lock.json",
]
for pattern in ("dist/*.js", "dist/table-check.py", "dist/schemas/*.json", "scripts/*.mjs", "tests/*.test.mjs"):
    RUNTIME.extend(p.relative_to(ROOT).as_posix() for p in sorted((ROOT / "bridge").glob(pattern)))
PLUGIN = ["plugin.json", "agents/coagent-fast.md", "agents/coagent-ops.md", "rules/AGENTS.md",
          "skills/coagent-router/SKILL.md", "scripts/contact_sheet.py", "scripts/ops_table_check.py"]


def render_plugin_file(name, data, *, runtime_name, python_exe, plugin_dir):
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


def make_config(runtime, node, home):
    config = json.loads((ROOT / "plugin/mcp_config.template.json").read_text(encoding="utf-8"))
    bridge = config["mcpServers"]["coagent-bridge"]
    bridge["command"] = node
    bridge["args"] = [str(runtime / "bridge/dist/index.js")]
    bridge["env"].update(COAGENT_AUDIT_ROOT=str(home / "history"), COAGENT_PYTHON=sys.executable)
    codex = os.getenv("COAGENT_CODEX_PATH")
    if codex:
        file = Path(codex)
        if not file.is_absolute() or not file.is_file():
            raise ValueError("COAGENT_CODEX_PATH must point to an existing executable")
        bridge["env"]["COAGENT_CODEX_PATH"] = str(file)
    return config


def check(runtime, node, home):
    config = make_config(runtime, node, home)["mcpServers"]["coagent-bridge"]
    subprocess.run([node, str(runtime / "bridge/check-install.mjs"), json.dumps(config)], check=True)


def install(args, home, plugin):
    node = shutil.which("node.exe")
    if not node or int(subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"], text=True)) < 22:
        raise ValueError("Install Node.js 22+ including npm, then reopen the terminal")
    subprocess.run([sys.executable, "-I", "-c", "import openpyxl; from PIL import Image"], check=True)
    version = json.loads((ROOT / "plugin/plugin.json").read_text(encoding="utf-8"))["version"]
    digest = hashlib.sha256()
    for name in RUNTIME:
        digest.update(name.encode() + b"\0" + hashlib.sha256((ROOT / name).read_bytes()).digest())
    runtime = home / (version + "-" + digest.hexdigest()[:12])
    (home / "history").mkdir(exist_ok=True)
    if not runtime.exists():
        with tempfile.TemporaryDirectory(dir=home, prefix=".install-") as tmp:
            stage = Path(tmp) / "runtime"
            for name in RUNTIME:
                dest = stage / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, dest)
            npm_cli = os.getenv("npm_execpath") or str(Path(node).parent / "node_modules/npm/bin/npm-cli.js")
            if Path(npm_cli).is_file() and Path(npm_cli).suffix in {".js", ".cjs"}:
                npm = [node, str(Path(npm_cli).resolve())]
            else:
                cmd = shutil.which("npm.cmd")
                if not cmd:
                    raise ValueError("npm is missing. Install the standard Node.js distribution with npm.")
                npm = [cmd]
            subprocess.run(npm + ["ci", "--omit=dev", "--ignore-scripts", "--no-fund", "--no-audit"],
                           cwd=stage / "bridge", check=True)
            check(stage, node, home)
            os.rename(stage, runtime)
    check(runtime, node, home)

    if plugin.exists() and any(plugin.iterdir()):
        manifest = plugin / "plugin.json"
        if not manifest.exists() or json.loads(manifest.read_text(encoding="utf-8-sig")).get("name") != "coagent":
            raise ValueError(f"An unrelated directory already occupies {plugin}")
    updates = {}
    for name in PLUGIN:
        data = (ROOT / "plugin" / name).read_bytes()
        updates[plugin / name] = render_plugin_file(
            name, data, runtime_name=runtime.name, python_exe=sys.executable, plugin_dir=plugin)
    updates[plugin / "mcp_config.json"] = (json.dumps(make_config(runtime, node, home),
        indent=2, ensure_ascii=False) + "\n").encode()
    model = home / "model.txt"
    if args.model or not model.exists():
        updates[model] = ("gpt-6.2-" + (args.model or "astra") + "\n").encode()
    backup = home / "plugin-backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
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
    print(f"Coagent {version} ready.\nRuntime: {runtime}\nPlugin: {plugin}\nHistory: {home / 'history'}")
    if backup.exists():
        print(f"Previous managed files: {backup}")


if __name__ == "__main__":
    import msvcrt

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=["astra", "sol"], help="set the local model preference")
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
