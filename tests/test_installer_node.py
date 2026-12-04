import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from argparse import Namespace
from contextlib import redirect_stdout
from io import StringIO
from uuid import uuid4
from unittest.mock import patch

import coagent_node as node
import install


class InstallerNodeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.home = self.root / "Coagent"
        self.cache = self.root / "cache"
        self.stable = self.home / "toolchain/node/node.exe"
        self.legacy = self.home / "0.2.2/runtime/node.exe"
        self.paths = []
        self.start(patch.object(node, "_path_nodes", side_effect=lambda: iter(self.paths)))
        def version(argv, **kwargs):
            return Path(argv[0]).read_text()
        self.probe = self.start(patch.object(node.subprocess, "check_output", side_effect=version))
        self.start(patch.dict(os.environ, {"npm_execpath": ""}))

    def start(self, patcher):
        self.addCleanup(patcher.stop)
        return patcher.start()

    def file(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data, encoding="utf-8")
        return path

    def select(self, old=None):
        return Path(node.select_node(self.home, self.cache, str(old) if old else None))

    def test_first_install_finds_current_distribution_and_its_npm(self):
        stale = self.file(self.root / "WindowsApps/IDE_1.2/bin/node.exe", "24")
        old = self.file(self.root / "old/node.exe", "20")
        new = self.file(self.root / "nodejs/node.exe", "22")
        npm = self.file(new.parent / "node_modules/npm/bin/npm-cli.js", "npm")
        self.paths.extend([stale, old, new])
        self.assertEqual(self.select(), new)
        self.assertEqual(node.npm_command(new), [str(new), str(npm)])
        self.assertFalse(self.stable.exists())

    def test_upgrade_prefers_independent_node_over_legacy_command(self):
        self.file(self.legacy, "24")
        standard = self.file(self.root / "nodejs/node.exe", "22")
        self.paths.append(standard)
        self.assertEqual(self.select(self.legacy), standard)
        self.assertFalse(self.stable.exists())

    def test_legacy_migration_survives_retirement_and_repeat_install(self):
        self.file(self.legacy, "24")
        self.file(self.legacy.parent / "LICENSE.txt", "notice")
        self.file(self.legacy.parent / "node_modules/npm/bin/npm-cli.js", "npm")
        self.paths.extend([self.file(self.root / "WindowsApps/codex_1/bin/node.exe", "24"), self.legacy])
        self.assertEqual(self.select(self.legacy), self.stable)
        self.assertEqual((self.stable.parent / "LICENSE.txt").read_text(), "notice")
        shutil.rmtree(self.legacy.parents[1])  # only this test's disposable old release
        self.probe.reset_mock()
        self.assertEqual(self.select(self.stable), self.stable)
        self.assertEqual(self.probe.call_count, 1)
        self.assertEqual(node.npm_command(self.stable)[1], str(self.stable.parent / "node_modules/npm/bin/npm-cli.js"))
        config = install.make_config(self.cache / "releases/test", str(self.stable), self.home, self.cache)
        self.assertEqual(json.loads(json.dumps(config))["mcpServers"]["coagent-bridge"]["command"], str(self.stable))

    def test_recovers_missing_config_but_never_publishes_an_unusable_copy(self):
        self.file(self.legacy, "24")
        self.probe.side_effect = lambda argv, **kw: "24" if Path(argv[0]) == self.legacy else "19"
        with self.assertRaisesRegex(ValueError, "independently"):
            self.select()
        self.assertFalse(self.stable.exists())
        self.probe.side_effect = lambda argv, **kw: Path(argv[0]).read_text()
        self.assertEqual(self.select(), self.stable)

    def test_existing_cache_toolchain_migrates_off_cache_with_its_npm(self):
        cached = self.file(self.cache / "toolchain/node/node.exe", "24")
        self.file(cached.parent / "node_modules/npm/bin/npm-cli.js", "npm")
        with self.assertRaisesRegex(ValueError, "Install Node.js"):
            self.select()  # An unrelated binary left on a data drive isn't an installed command.
        self.assertEqual(self.select(cached), self.stable)
        self.assertTrue(cached.exists())
        self.assertEqual((self.stable.parent / "node_modules/npm/bin/npm-cli.js").read_text(), "npm")

    def test_without_node_or_npm_gives_actionable_dependency_error(self):
        self.paths.append(self.file(self.root / "WindowsApps/transient_123/bin/node.exe", "24"))
        with self.assertRaisesRegex(ValueError, "Install Node.js 22"):
            self.select()
        with patch.object(node.shutil, "which", return_value=None):
            with self.assertRaisesRegex(ValueError, "npm is required"):
                node.npm_command(self.stable)
        external = self.file(self.root / "npm/bin/npm-cli.js", "npm")
        with patch.dict(os.environ, {"npm_execpath": str(external)}):
            self.assertEqual(node.npm_command(self.stable), [str(self.stable), str(external)])

    def install_twice(self):
        plugin = self.root / "plugins/coagent"
        opts = Namespace(cache_dir=self.cache, model=None)
        with patch.object(install.subprocess, "run") as run, redirect_stdout(StringIO()):
            install.install(opts, self.home, plugin)
            install.install(opts, self.home, plugin)
        cfg = json.loads((plugin / "mcp_config.json").read_text(encoding="utf-8"))["mcpServers"]["coagent-bridge"]
        return cfg, run.call_args_list

    def test_fresh_installer_invokes_npm_once_and_persists_its_node(self):
        standard = self.file(self.root / "nodejs/node.exe", "24")
        npm = self.file(standard.parent / "node_modules/npm/bin/npm-cli.js", "npm")
        self.paths.append(standard)
        cfg, calls = self.install_twice()
        npm_calls = [c for c in calls if "ci" in c.args[0]]
        self.assertEqual(len(npm_calls), 1)
        self.assertEqual(npm_calls[0].args[0][:2], [str(standard), str(npm)])
        self.assertEqual(npm_calls[0].kwargs["env"]["PATH"].split(os.pathsep)[0], str(standard.parent))
        self.assertEqual(cfg["command"], str(standard))

    def test_upgrade_reuses_matching_dependencies_without_npm(self):
        self.file(self.legacy, "24")
        old_bridge = self.legacy.parents[1] / "bridge"
        old_entry = self.file(old_bridge / "dist/index.js", "old")
        self.file(old_bridge / "node_modules/.package-lock.json", "{}")
        shutil.copyfile(install.ROOT / "bridge/package-lock.json", old_bridge / "package-lock.json")
        plugin = self.root / "plugins/coagent"
        self.file(plugin / "plugin.json", '{"name":"coagent"}')
        self.file(plugin / "mcp_config.json", json.dumps({"mcpServers": {
            "coagent-bridge": {"command": str(self.legacy), "args": [str(old_entry)]}}}))
        with patch.object(install, "npm_command", side_effect=AssertionError("npm unexpectedly needed")):
            cfg, _ = self.install_twice()
        self.assertEqual(cfg["command"], str(self.stable))
        self.assertTrue((Path(cfg["args"][0]).parents[1] / "node_modules/.package-lock.json").is_file())


class WindowsSandboxNodeTest(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt" and os.getenv("COAGENT_TEST_NODE_EXE") and os.getenv("COAGENT_TEST_CODEX_EXE"),
                         "requires explicit Windows Node and Codex CLI paths for a real sandbox run")
    def test_migrated_node_launches_in_read_only_sandbox(self):
        # Inherit the ordinary application directory's ACL, just like Coagent's local-state root.
        # Do not give a test sandbox access to a private Python TemporaryDirectory.
        root = Path(tempfile.gettempdir()).resolve() / ("coagent-node-check-" + uuid4().hex)
        root.mkdir()
        self.addCleanup(shutil.rmtree, root)
        cache, home, project = root / "cache", root / "state", root / "project"
        cached = cache / "toolchain/node/node.exe"
        cached.parent.mkdir(parents=True)
        shutil.copyfile(os.environ["COAGENT_TEST_NODE_EXE"], cached)
        with patch.object(node, "_path_nodes", return_value=[]):
            migrated = node.select_node(home, cache, str(cached))
        project.mkdir()
        (project / "sample.cjs").write_text("require('node:test').test('probe', () => {});\n", encoding="utf-8")
        env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR", "SystemDrive", "USERPROFILE", "LOCALAPPDATA",
                "APPDATA", "PATH", "TEMP", "TMP", "PATHEXT", "COMSPEC", "CODEX_HOME") if key in os.environ}
        probe = subprocess.run([os.environ["COAGENT_TEST_CODEX_EXE"], "sandbox", "-P", ":read-only",
                                "-C", str(project), "-c", 'windows.sandbox="elevated"', "--", migrated,
                                "--test", "--", "sample.cjs"], cwd=project, env=env, capture_output=True, timeout=120)
        self.assertEqual(probe.returncode, 0, (probe.stderr + probe.stdout).decode("utf-8", errors="replace"))


if __name__ == "__main__":
    unittest.main()
