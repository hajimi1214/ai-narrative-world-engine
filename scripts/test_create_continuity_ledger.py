"""Synthetic tests for continuity review ledger template generation."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

from . import test_validate_continuity_ledger as ledger_fixtures
from . import create_continuity_ledger as creator
from . import validate_continuity_ledger as validator


SCRIPT_PATH = Path(__file__).with_name("create_continuity_ledger.py")


class ContinuityLedgerTemplateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="synthetic ledger template ")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.candidate = self.root / "SYNTHETIC_CANDIDATE.zip"
        self.ledger = self.root / "SYNTHETIC_REVIEW.csv"
        ledger_fixtures.ContinuityLedgerValidationTests._write_candidate(
            self=_Fixture(self.root, self.candidate)
        )

    def test_template_is_bound_and_pending_when_run_through_validator(self) -> None:
        result = creator.create_template(self.candidate, self.ledger)
        self.assertEqual(result["status"], "LEDGER_TEMPLATE_CREATED")
        self.assertEqual(result["pending_author_review_count"], 5)
        with zipfile.ZipFile(self.candidate) as archive:
            checklist = archive.read(validator.CHECKLIST_NAME)
        with self.ledger.open("r", encoding="utf-8-sig", newline="") as stream:
            rows = list(csv.DictReader(stream))
        self.assertEqual([row["item_id"] for row in rows], list(validator.ITEM_IDS))
        self.assertTrue(all(row["checklist_sha256"] == hashlib.sha256(checklist).hexdigest() for row in rows))
        self.assertEqual([row["checklist_line"] for row in rows], ["4", "6", "8", "10", "12"])
        self.assertEqual(validator.validate_ledger(self.candidate, self.ledger)["status"], "PENDING_AUTHOR_REVIEW")

    def test_existing_output_is_never_overwritten(self) -> None:
        self.ledger.write_text("keep this file", encoding="utf-8")
        result = creator.create_template(self.candidate, self.ledger)
        self.assertEqual(result["status"], "LEDGER_TEMPLATE_NOT_CREATED")
        self.assertEqual(self.ledger.read_text(encoding="utf-8"), "keep this file")

    def test_cli_outputs_fixed_status_without_paths_or_content(self) -> None:
        completed = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(self.candidate), str(self.ledger)],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(completed.returncode, 0)
        output = json.loads(completed.stdout)
        self.assertEqual(output["status"], "LEDGER_TEMPLATE_CREATED")
        self.assertNotIn(str(self.candidate), completed.stdout)
        self.assertNotIn(str(self.ledger), completed.stdout)
        self.assertEqual(completed.stderr, "")


class _Fixture:
    """Adapter for the synthetic bundle helper without exposing fixture text."""
    def __init__(self, root: Path, candidate: Path) -> None:
        self.root = root
        self.candidate = candidate

    def _write_candidate(self, *, book=None, checklist=ledger_fixtures.SYNTHETIC_CHECKLIST):
        bundle = ledger_fixtures.bundle_fixtures._write_full_bundle(self.candidate, book=book)
        with zipfile.ZipFile(self.candidate) as archive:
            payloads = {entry.filename: archive.read(entry) for entry in archive.infolist()}
        payloads[ledger_fixtures.CHECKLIST_NAME] = checklist
        with zipfile.ZipFile(self.candidate, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, payload in payloads.items():
                archive.writestr(name, payload)
        return bundle


if __name__ == "__main__":
    unittest.main()
