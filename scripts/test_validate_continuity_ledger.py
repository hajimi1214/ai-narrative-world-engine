"""Synthetic tests for the local author continuity-review ledger validator."""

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

from . import test_validate_full_delivery_bundle as bundle_fixtures
from . import test_validate_offline_delivery as book_fixtures
from . import validate_continuity_ledger as validator


SCRIPT_PATH = Path(__file__).with_name("validate_continuity_ledger.py")
CHECKLIST_NAME = "全书连续性审读清单.md"
HEADERS = (
    "item_id",
    "checklist_sha256",
    "checklist_line",
    "review_status",
    "author_decision",
    "evidence_source",
    "affected_chapter",
    "revision_applied",
    "follow_up",
)
SUMMARY_FIELDS = {
    "status",
    "check_type",
    "planned_item_count",
    "closed_item_count",
    "pending_item_count",
    "literary_quality_status",
    "quality_approval",
    "checklist_bound",
}
PENDING = "待作者审阅"
CLOSED = "作者确认关闭"
SYNTHETIC_CHECKLIST = (
    "# 合成待核清单\n"
    "说明：待作者核实，本段不是编号条目。\n\n"
    + "\n\n".join(
        f"{number}. 待作者核实 SYNTHETIC_CHECKLIST_ITEM_{number}"
        for number in range(1, 6)
    )
    + "\n"
).encode("utf-8")
CHECKLIST_LINES = [4, 6, 8, 10, 12]


class ContinuityLedgerValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="synthetic continuity ledger ")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.candidate = self.root / "PRIVATE_SYNTHETIC_CANDIDATE.zip"
        self.ledger = self.root / "PRIVATE_SYNTHETIC_REVIEW.csv"
        self.book = self._write_candidate()
        self.rows = self._rows()
        self._write_ledger()

    def _write_candidate(self, *, book=None, checklist=SYNTHETIC_CHECKLIST) -> dict:
        book = bundle_fixtures._write_full_bundle(self.candidate, book=book)
        with zipfile.ZipFile(self.candidate) as archive:
            payloads = {entry.filename: archive.read(entry) for entry in archive.infolist()}
        payloads[CHECKLIST_NAME] = checklist
        with zipfile.ZipFile(self.candidate, "w") as archive:
            for name, payload in payloads.items():
                archive.writestr(name, payload, compress_type=zipfile.ZIP_STORED)
        return book

    def _rows(self) -> list[dict[str, str]]:
        digest = hashlib.sha256(SYNTHETIC_CHECKLIST).hexdigest()
        return [
            {
                "item_id": f"C-{number:02d}",
                "checklist_sha256": digest,
                "checklist_line": str(line),
                "review_status": PENDING,
                "author_decision": "",
                "evidence_source": "",
                "affected_chapter": "",
                "revision_applied": "",
                "follow_up": "",
            }
            for number, line in enumerate(CHECKLIST_LINES, 1)
        ]

    def _write_ledger(self, rows=None, *, headers=HEADERS) -> None:
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerow(headers)
        for row in self.rows if rows is None else rows:
            writer.writerow([row.get(header, "") for header in headers])
        self.ledger.write_text(output.getvalue(), encoding="utf-8-sig", newline="")

    def _expected(self, *, closed=0) -> dict:
        return {
            "status": "AUTHOR_REVIEW_RECORDED_NOT_APPROVED" if closed == 5 else "PENDING_AUTHOR_REVIEW",
            "check_type": "CONTINUITY_REVIEW_LEDGER_ONLY",
            "planned_item_count": 5,
            "closed_item_count": closed,
            "pending_item_count": 5 - closed,
            "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED",
            "checklist_bound": True,
        }

    def _assert_invalid(self) -> dict:
        result = validator.validate_ledger(self.candidate, self.ledger)
        self.assertEqual(set(result), SUMMARY_FIELDS)
        self.assertEqual(result["status"], "INVALID_REVIEW_INPUT")
        self.assertEqual(result["check_type"], "CONTINUITY_REVIEW_LEDGER_ONLY")
        self.assertEqual(result["planned_item_count"], 5)
        self.assertFalse(result["checklist_bound"])
        self.assertEqual(result["literary_quality_status"], "NOT_ASSESSED")
        self.assertEqual(result["quality_approval"], "NOT_GRANTED")
        return result

    def _close_rows(self, count=5) -> None:
        for row in self.rows[:count]:
            row.update(
                review_status=CLOSED,
                author_decision="SYNTHETIC_AUTHOR_DECISION",
                evidence_source="SYNTHETIC_EVIDENCE_REFERENCE",
            )
        self._write_ledger()

    def test_pending_ledger_is_bound_without_granting_quality_approval(self) -> None:
        self.assertEqual(validator.validate_ledger(self.candidate, self.ledger), self._expected())

    def test_all_closed_items_are_recorded_but_not_approved(self) -> None:
        self._close_rows()

        self.assertEqual(validator.validate_ledger(self.candidate, self.ledger), self._expected(closed=5))

    def test_partly_closed_ledger_still_reports_pending_author_review(self) -> None:
        self._close_rows(2)

        self.assertEqual(validator.validate_ledger(self.candidate, self.ledger), self._expected(closed=2))

    def test_structurally_incomplete_candidate_preserves_review_workflow(self) -> None:
        book = book_fixtures._make_book()
        book["chapters"][0].update(body="", saved_at=None)
        self._write_candidate(book=book)

        self.assertEqual(validator.validate_ledger(self.candidate, self.ledger), self._expected())

    def test_changed_checklist_hash_is_rejected(self) -> None:
        self.rows[0]["checklist_sha256"] = "0" * 64
        self._write_ledger()

        self._assert_invalid()

    def test_wrong_checklist_line_is_rejected(self) -> None:
        self.rows[0]["checklist_line"] = "2"
        self._write_ledger()

        self._assert_invalid()

    def test_missing_or_extra_ledger_row_is_rejected(self) -> None:
        for rows in (self.rows[:-1], self.rows + [dict(self.rows[-1])]):
            with self.subTest(row_count=len(rows)):
                self._write_ledger(rows)
                self._assert_invalid()

    def test_duplicate_item_id_is_rejected(self) -> None:
        self.rows[1]["item_id"] = self.rows[0]["item_id"]
        self._write_ledger()

        self._assert_invalid()

    def test_missing_numbered_checklist_item_is_rejected(self) -> None:
        shortened = b"\n".join(SYNTHETIC_CHECKLIST.splitlines()[:-1]) + b"\n"
        self._write_candidate(checklist=shortened)
        digest = hashlib.sha256(shortened).hexdigest()
        for row in self.rows:
            row["checklist_sha256"] = digest
        self._write_ledger()

        self._assert_invalid()

    def test_closed_item_requires_decision_and_evidence(self) -> None:
        self._close_rows()
        for field in ("author_decision", "evidence_source"):
            with self.subTest(missing_field=field):
                row = dict(self.rows[0])
                row[field] = " \t "
                self._write_ledger([row, *self.rows[1:]])
                self._assert_invalid()

    def test_unknown_review_status_is_rejected(self) -> None:
        self.rows[0]["review_status"] = "APPROVED"
        self._write_ledger()

        self._assert_invalid()

    def test_duplicate_or_extra_header_column_is_rejected(self) -> None:
        for headers in ((*HEADERS, HEADERS[0]), (*HEADERS, "unexpected_column")):
            with self.subTest(headers=headers):
                self._write_ledger(headers=headers)
                self._assert_invalid()

    def test_missing_header_column_is_rejected(self) -> None:
        self._write_ledger(headers=HEADERS[:-1])

        self._assert_invalid()

    def test_extra_csv_row_cell_is_rejected(self) -> None:
        lines = self.ledger.read_text(encoding="utf-8-sig").splitlines()
        lines[1] += ",PRIVATE_SYNTHETIC_EXTRA_CELL"
        self.ledger.write_text("\r\n".join(lines) + "\r\n", encoding="utf-8-sig")

        self._assert_invalid()

    def test_empty_ledger_is_rejected(self) -> None:
        self.ledger.write_bytes(b"")

        self._assert_invalid()

    def test_invalid_candidate_is_rejected(self) -> None:
        self.candidate.write_bytes(b"PRIVATE_SYNTHETIC_NOT_A_ZIP")

        self._assert_invalid()

    def test_corrupted_candidate_is_rejected(self) -> None:
        bundle_fixtures._corrupt_entry_crc(self.candidate, CHECKLIST_NAME)

        self._assert_invalid()

    def test_cli_success_outputs_only_fixed_summary(self) -> None:
        self._close_rows()
        completed = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(self.candidate), str(self.ledger)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", check=False,
        )

        self.assertEqual(completed.returncode, 0)
        self.assertEqual(json.loads(completed.stdout), self._expected(closed=5))
        self.assertEqual(completed.stderr, "")
        for private in (
            str(self.candidate), str(self.ledger), self.book["title"], "合成正文",
            "SYNTHETIC_CHECKLIST_ITEM", "SYNTHETIC_AUTHOR_DECISION", "SYNTHETIC_EVIDENCE_REFERENCE",
        ):
            self.assertNotIn(private, completed.stdout)

    def test_cli_invalid_input_exits_nonzero_without_content_or_error_detail(self) -> None:
        self.rows[0]["checklist_sha256"] = "PRIVATE_SYNTHETIC_INVALID_DIGEST"
        self._write_ledger()
        completed = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(self.candidate), str(self.ledger)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", check=False,
        )

        self.assertNotEqual(completed.returncode, 0)
        result = json.loads(completed.stdout)
        self.assertEqual(set(result), SUMMARY_FIELDS)
        self.assertEqual(result["status"], "INVALID_REVIEW_INPUT")
        self.assertEqual(result["quality_approval"], "NOT_GRANTED")
        self.assertEqual(completed.stderr, "")
        for private in (str(self.candidate), str(self.ledger), self.book["title"], "PRIVATE_SYNTHETIC_INVALID_DIGEST", "Traceback"):
            self.assertNotIn(private, completed.stdout)

    def test_cli_missing_arguments_retains_fixed_failure_shape(self) -> None:
        completed = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", check=False,
        )

        self.assertNotEqual(completed.returncode, 0)
        result = json.loads(completed.stdout)
        self.assertEqual(set(result), SUMMARY_FIELDS)
        self.assertEqual(result["status"], "INVALID_REVIEW_INPUT")
        self.assertEqual(result["quality_approval"], "NOT_GRANTED")
        self.assertEqual(completed.stderr, "")


if __name__ == "__main__":
    unittest.main()
