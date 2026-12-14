"""Synthetic integration coverage for the portable author decision command."""
from __future__ import annotations
import os
import shutil
import subprocess
import unittest
from pathlib import Path
from scripts import test_apply_author_decisions as cli

@unittest.skipUnless(os.name == "nt", "requires Windows CMD")
class PortableAuthorDecisionFlowTests(unittest.TestCase):
    def test_records_undecided_and_checks_replacement_candidate(self):
        fixture = cli.AuthorDecisionCliTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        _, decisions_path, decisions, _ = fixture._prepare()
        runtime = fixture.directory / "portable runtime with spaces"
        runtime.mkdir()
        distribution = cli.REPOSITORY_ROOT / "distribution" / "offline-writing"
        for name in ("run-author-decision-flow.cmd", "apply-author-decisions.cmd", "validate-delivery.cmd"):
            shutil.copy2(distribution / name, runtime / name)
        for name in ("apply_author_decisions.py", "validate_offline_delivery.py"):
            shutil.copy2(Path(__file__).resolve().parents[1] / "scripts" / name, runtime / name)
        for suffix, replacement in (("recorded", False), ("candidate", True)):
            if replacement:
                fixture._replacement(decisions)
                (decisions_path.parent / "replacement.txt").write_text(cli.PRIVATE_BODY, encoding="utf-8")
                fixture._save_decisions(decisions_path, decisions)
            output = fixture.directory / f"output {suffix}"
            runner = fixture.directory / f"run {suffix}.cmd"
            runner.write_text(
                "@echo off\r\n"
                f'call "{runtime / "run-author-decision-flow.cmd"}" "{fixture.source}" "{decisions_path}" "{output}"\r\n'
                "exit /b %ERRORLEVEL%\r\n", encoding="ascii")
            result = subprocess.run(["cmd.exe", "/d", "/c", str(runner)], capture_output=True, timeout=90)
            self.assertEqual(result.returncode, 0, f"portable command failed stdout={result.stdout!r} stderr={result.stderr!r}")
            marker = b"CANDIDATE_STRUCTURALLY_CHECKED_QUALITY_NOT_GRANTED" if replacement else b"DECISIONS_RECORDED_NO_CANDIDATE_QUALITY_NOT_GRANTED"
            self.assertIn(marker, result.stdout)
            self.assertEqual((output / "candidate-output" / "candidate.zip").is_file(), replacement)
            self.assertEqual(fixture.source.read_bytes(), fixture.original_source)
            self.assertEqual(result.stderr, b"")
            self.assertNotIn(cli.PRIVATE_BODY.encode("utf-8"), result.stdout)

if __name__ == "__main__":
    unittest.main()
