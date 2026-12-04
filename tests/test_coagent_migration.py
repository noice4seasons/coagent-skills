import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from coagent_migration import migrate_history


def put(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj), encoding="utf-8")


def get(path):
    return json.loads(path.read_text(encoding="utf-8"))


class HistoryMigration(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="coagent-migrate-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.old = self.root / "old"
        self.new = self.root / "new"
        self.new.mkdir()

    def test_relocates_only_managed_fields_even_inside_replayed_result(self):
        o, n = self.old, self.new
        run = Path("runs") / "r"
        original = str(o / run / "response.json")
        external = str(self.root / "other" / "manifest.json")
        record = {"response_path": original, "summary": original, "response": {"response_path": original},
                  "rollback_manifest_path": external}
        put(o / run / "result.json", record)
        put(o / run / "response.json", record)
        put(o / run / "task.json", {"request": original, "workspace": str(o)})
        put(o / run / "invocation.json", {"args": [original]})
        put(o / "idempotency" / "key.json", {"audit_dir": str(o / run), "result": record})
        (n / "unrelated.txt").write_text("keep")
        migrate_history(o, n)
        copied = get(n / run / "result.json")
        self.assertEqual(copied["response_path"], str(n / run / "response.json"))
        self.assertEqual(copied["response"], record["response"])
        self.assertEqual(copied["summary"], original)
        self.assertEqual(copied["rollback_manifest_path"], external)
        self.assertEqual(get(n / "idempotency/key.json"), {"audit_dir": str(n / run), "result": copied})
        for name in ("response.json", "task.json", "invocation.json"):
            self.assertEqual((o / run / name).read_bytes(), (n / run / name).read_bytes())
        self.assertEqual(get(o / run / "result.json"), record)
        self.assertEqual((n / "unrelated.txt").read_text(), "keep")
        with patch.object(Path, "iterdir", side_effect=AssertionError("rescanned")):
            migrate_history(o, n)

    def test_conflict_keeps_both_trees_and_can_resume(self):
        src, dst = self.old / "threads/x.json", self.new / "threads/x.json"
        put(src, {"value": 1})
        put(dst, {"value": 2})
        with self.assertRaises(FileExistsError):
            migrate_history(self.old, self.new)
        self.assertEqual(get(dst), {"value": 2})
        self.assertEqual(get(src), {"value": 1})
        dst.unlink()
        migrate_history(self.old, self.new)
        self.assertEqual(src.read_bytes(), dst.read_bytes())

    def test_migrated_rollback_and_continuation_with_real_bridge(self):
        o, n = self.old, self.new
        run = Path("runs/r")
        work = self.root / "work"
        work.mkdir()
        (work / "x.txt").write_bytes(b"new")
        backup = o / run / "backups"
        backup.mkdir(parents=True)
        (backup / "0.bin").write_bytes(b"old")
        digest = lambda x: hashlib.sha256(x).hexdigest()
        m = {"version": 1, "run_id": "r", "workspace": str(work), "backupDir": str(backup),
             "status": "applied", "created_dirs": [], "entries": [{"op": "modify", "relPath": "x.txt",
             "beforeSha256": digest(b"old"), "afterSha256": digest(b"new"), "applied": True,
             "intendedSha256": digest(b"new"), "mode": 0o600, "backup": "0.bin"}]}
        put(o / run / "rollback-manifest.json", m)
        tid = "ef0eead6-f618-40dc-9952-94df2a11faee"
        put(o / "threads" / (tid + ".json"), {"workspace": str(work), "run_id": "r"})
        put(o / "edit-threads" / (tid + ".json"), {"workspace": str(work), "run_id": "r", "scope_hash": "h"})
        migrate_history(o, n)
        self.assertEqual(get(n / run / "rollback-manifest.json")["backupDir"], str(n / run / "backups"))
        result = subprocess.run(["node", "--input-type=module", "-e", """
            import assert from 'node:assert/strict';
            import {rollbackFromManifest} from './bridge/dist/snapshot-rollback.js';
            import {runEditContinuation, runSecondReview} from './bridge/dist/audit-log.js';
            const [manifest, tid, work] = process.argv.slice(1);
            assert.equal((await rollbackFromManifest(manifest)).status, 'rolled_back');
            assert.equal(await runSecondReview(tid,work,'r2', async()=>1), 1);
            assert.equal(await runEditContinuation(tid,{workspace:work,scope_hash:'h',run_id:'r2'},async()=>2),2);
        """, str(n / run / "rollback-manifest.json"), tid, str(work)], text=True, capture_output=True,
            cwd=Path(__file__).resolve().parents[1], env={**os.environ, "COAGENT_AUDIT_ROOT": str(n)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((work / "x.txt").read_bytes(), b"old")
        self.assertEqual(get(o / run / "rollback-manifest.json"), m)
        self.assertFalse((o / "threads" / (tid + ".round2.json")).exists())
