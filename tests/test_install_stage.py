import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from install import install_stage


@unittest.skipUnless(os.name == "nt", "Windows long-path regression")
class InstallStageTest(unittest.TestCase):
    def test_npm_cache_long_name_is_removed_without_changing_tool_paths(self):
        with TemporaryDirectory() as parent:
            with install_stage(parent) as stage:
                self.assertFalse(str(stage).startswith("\\\\?\\"))
                plain = stage / "npm-cache" / ("a" * 120) / ("b" * 120) / "package.json"
                self.assertGreater(len(str(plain)), 260)
                longpath = Path("\\\\?\\" + str(plain))
                longpath.parent.mkdir(parents=True)
                longpath.write_text("{}", encoding="utf-8")
            self.assertFalse(stage.exists())
