import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import unittest
from unittest.mock import patch

import coagent_release_cleanup as cleanup


class InstallerRetention(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="coagent-upgrade-retention-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.now = time.time()

    def asset(self, kind, name, days=40, mark=True):
        path = self.root / cleanup._GROUPS[kind] / name
        path.mkdir(parents=True)
        (path / "fixture").write_text("data")
        if mark:
            cleanup.mark_owned(path, kind)
            stamp = self.now - days * 86400
            os.utime(path / cleanup._MARK, (stamp, stamp))
        return path

    def test_retire_only_owned_inactive_old_releases_and_old_backups(self):
        current, prev, running, stale = [self.asset("release", x) for x in ["current","prev","active","retired"]]
        fresh = self.asset("release", "new", days=2)
        foreign = self.asset("release","unrelated",mark=False)
        copied = self.asset("release","copied",mark=False)
        shutil.copyfile(stale / cleanup._MARK, copied / cleanup._MARK)
        old, latest = self.asset("plugin-backup","earlier",days=55), self.asset("plugin-backup","last")
        with patch.object(cleanup, "_active_releases", return_value={running}) as probe:
            deleted = cleanup.clean_installer_cache(self.root,current,prev,now=self.now)
            probe.assert_called_once()
        self.assertEqual(set(deleted),{stale,old})
        for p in [current,prev,running,fresh,foreign,copied,latest]:
            self.assertEqual((p / "fixture").read_text(),"data")

    def test_no_process_scan_without_candidates_and_fail_closed_when_unknown(self):
        prev = self.asset("release","old")
        curr = self.asset("release","current")
        with patch.object(cleanup,"_active_releases", side_effect=AssertionError("unnecessary process query")):
            self.assertEqual(cleanup.clean_installer_cache(self.root,curr,now=self.now), [])
        old = self.asset("release","older",days=50)
        with patch.object(cleanup,"_active_releases",return_value=None):
            self.assertEqual(cleanup.clean_installer_cache(self.root,curr,now=self.now), [])
        self.assertTrue(old.is_dir() and prev.is_dir())

    def test_foreign_state_and_non_owned_dirs_are_never_removed(self):
        curr = self.asset("release","current")
        backup = self.asset("plugin-backup","owner")
        new = self.asset("plugin-backup","new",days=1)
        r = json.loads((backup / cleanup._MARK).read_text())
        r["inode"] += 1
        (backup / cleanup._MARK).write_text(json.dumps(r))
        unrelated = self.root / "history/runs"
        unrelated.mkdir(parents=True)
        with patch.object(cleanup, "_active_releases", side_effect=AssertionError("unnecessary process query")):
            self.assertEqual(cleanup.clean_installer_cache(self.root,curr,now=self.now), [])
        self.assertTrue(unrelated.is_dir() and backup.is_dir() and new.is_dir())
