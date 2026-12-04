"""Keep the main-chat entry condition and worker capabilities in the shipped plugin."""
import re
import sys
import unittest

from install import PLUGIN, ROOT, render_plugin_file


class RoutingContractTests(unittest.TestCase):
    def rendered(self, name):
        self.assertIn(name, PLUGIN)
        source = (ROOT / "plugin" / name).read_bytes()
        return render_plugin_file(
            name, source, runtime_name="test-release", python_exe=sys.executable,
            plugin_dir=ROOT / "plugin",
        ).decode("utf-8")

    def test_main_chat_boundary_survives_install(self):
        for name in ("rules/AGENTS.md", "skills/coagent-router/SKILL.md"):
            with self.subTest(name=name):
                text = self.rendered(name)
                body = re.sub(r"\A---\r?\n.*?\r?\n---\r?\n", "", text, flags=re.S)
                entry = re.split(r"\r?\n\s*\r?\n", body.lstrip(), maxsplit=1)[0]
                self.assertRegex(entry, r"仅.{0,15}主对话.{0,8}Neon.{0,12}启用")
                self.assertRegex(entry, r"(?:Hydrogen|HY).{0,40}直接办")
                self.assertRegex(entry, r"(?:跳过|不调用).{0,30}Bridge")
                self.assertRegex(entry, r"用户当轮.{0,12}点名.{0,25}Codex")
                self.assertIn("最新", entry)

    def test_worker_tool_limits_survive_install(self):
        for name, allowed in (("fast", {"read_file"}),
                              ("ops", {"read_file", "write_file", "run_command"})):
            with self.subTest(worker=name):
                text = self.rendered("agents/coagent-" + name + ".md")
                tools = re.search(r"(?m)^tools: \[([^\]]*)\]", text)
                self.assertIsNotNone(tools)
                self.assertEqual({s.strip() for s in tools[1].split(",")}, allowed)
                self.assertIn("inheritMcp: false", text)


if __name__ == "__main__":
    unittest.main()
