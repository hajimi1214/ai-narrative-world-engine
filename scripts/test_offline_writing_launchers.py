"""Synthetic Windows integration tests for the packaged ZIP validator command."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

if __package__:
    from . import test_validate_offline_delivery as fixture_module
else:
    import test_validate_offline_delivery as fixture_module


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_LAUNCHER = REPOSITORY_ROOT / "distribution" / "offline-writing" / "validate-delivery.cmd"
SOURCE_VALIDATOR = REPOSITORY_ROOT / "scripts" / "validate_offline_delivery.py"
SUMMARY_FIELDS = {
    "status",
    "check_type",
    "planned_chapter_count",
    "saved_chapter_count",
    "missing_chapter_count",
    "saved_character_count",
    "literary_quality_status",
    "quality_approval",
}
INVALID_RESULT = fixture_module.INVALID_RESULT


@unittest.skipUnless(sys.platform == "win32", "packaged CMD launchers are Windows-only")
class PortableValidatorLauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="offline launcher cwd ")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.toolkit = self.root / "portable toolkit (synthetic)"
        self.toolkit.mkdir()
        shutil.copyfile(SOURCE_LAUNCHER, self.toolkit / SOURCE_LAUNCHER.name)
        shutil.copyfile(SOURCE_VALIDATOR, self.toolkit / SOURCE_VALIDATOR.name)
        self.caller_cwd = self.root / "different caller cwd"
        self.caller_cwd.mkdir()
        self.archive_directory = self.caller_cwd / "nested folder (with spaces)"
        self.archive_directory.mkdir()
        self.relative_archive = Path("nested folder (with spaces)") / "synthetic delivery (valid).zip"
        self.archive_path = self.caller_cwd / self.relative_archive
        self.relative_receipt = Path("nested folder (with spaces)") / "synthetic candidate receipt.json"
        self.receipt_path = self.caller_cwd / self.relative_receipt
        self.relative_summary = Path("nested folder (with spaces)") / "synthetic validation summary.json"
        self.summary_path = self.caller_cwd / self.relative_summary

    def _invoke(
        self,
        receipt_relative_path: Path | None = None,
        summary_relative_path: Path | None = None,
        *,
        explicit_receipt_flag: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        command = f'"{self.toolkit / SOURCE_LAUNCHER.name}" "{self.relative_archive}"'
        if receipt_relative_path is not None:
            receipt_flag = " --receipt" if explicit_receipt_flag else ""
            command += f'{receipt_flag} "{receipt_relative_path}"'
        if summary_relative_path is not None:
            command += f' --summary-output "{summary_relative_path}"'
        return subprocess.run(
            f'"{os.environ.get("COMSPEC", "cmd.exe")}" /d /s /c "{command}"',
            cwd=self.caller_cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            check=False,
        )

    def _write_fixture_archive(self, tamper_markdown: bool, book: dict | None = None) -> tuple[dict, list[str]]:
        book = book or fixture_module._make_book()
        check = fixture_module._make_check(book)
        fixture = fixture_module.OfflineDeliveryValidatorTests()
        fixture.setUp()
        try:
            source_archive = fixture._write_archive(book, check)
            with zipfile.ZipFile(source_archive, "r") as source_zip:
                entries = [(entry.filename, source_zip.read(entry)) for entry in source_zip.infolist()]
            sentinels: list[str] = []
            if tamper_markdown:
                sentinel = b"SYNTHETIC_LAUNCHER_TAMPER_MUST_NOT_LEAK"
                entries = [
                    (name, payload + b"\n" + sentinel if name == "manuscript.md" else payload)
                    for name, payload in entries
                ]
                sentinels.append(sentinel.decode("ascii"))
            with zipfile.ZipFile(self.archive_path, "w", compression=zipfile.ZIP_STORED) as target_zip:
                for name, payload in entries:
                    target_zip.writestr(name, payload)
            fixture_module._patch_utf8_flags(self.archive_path)
        finally:
            fixture.tearDown()
        return book, sentinels

    def _write_fixture_receipt(self, book: dict) -> None:
        receipt = fixture_module.OfflineDeliveryValidatorTests._receipt_for_book(book)
        self.receipt_path.write_text(json.dumps(receipt, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    def test_valid_archive_accepts_caller_relative_path_with_spaces_and_parentheses(self) -> None:
        book, _ = self._write_fixture_archive(tamper_markdown=False)

        result = self._invoke()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        summary = json.loads(result.stdout)
        self.assertEqual(set(summary), SUMMARY_FIELDS)
        self.assertEqual(summary["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(summary["check_type"], "STRUCTURE_ONLY")
        self.assertEqual(summary["planned_chapter_count"], 12)
        self.assertEqual(summary["saved_chapter_count"], 12)
        self.assertEqual(summary["missing_chapter_count"], 0)
        self.assertEqual(summary["saved_character_count"], sum(len(row["body"]) for row in book["chapters"]))
        self.assertEqual(summary["literary_quality_status"], "NOT_ASSESSED")
        self.assertEqual(summary["quality_approval"], "NOT_GRANTED")
        self.assertNotIn(str(self.archive_path), result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
        self.assertNotIn("合成正文", result.stdout)

    def test_tampered_markdown_is_rejected_with_fixed_result_and_no_content_leak(self) -> None:
        book, sentinels = self._write_fixture_archive(tamper_markdown=True)

        result = self._invoke()

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stderr, "")
        summary = json.loads(result.stdout)
        self.assertEqual(set(summary), SUMMARY_FIELDS)
        self.assertEqual(summary, INVALID_RESULT)
        for private_value in [str(self.archive_path), book["title"], *sentinels]:
            self.assertNotIn(private_value, result.stdout)
        self.assertNotIn("合成正文", result.stdout)
        self.assertNotIn("Traceback", result.stdout)
        self.assertNotIn("Error", result.stdout)

    def test_cmd_launcher_accepts_paired_receipt_and_returns_provenance_status(self) -> None:
        book, _ = self._write_fixture_archive(tamper_markdown=False)
        self._write_fixture_receipt(book)

        result = self._invoke(self.relative_receipt)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        summary = json.loads(result.stdout)
        self.assertEqual(set(summary), SUMMARY_FIELDS)
        self.assertEqual(summary["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(summary["check_type"], "STRUCTURE_AND_RECEIPT_SNAPSHOT")
        self.assertEqual(summary["literary_quality_status"], "NOT_ASSESSED")
        self.assertEqual(summary["quality_approval"], "NOT_GRANTED")
        self.assertNotIn(str(self.archive_path), result.stdout)
        self.assertNotIn(str(self.receipt_path), result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
        self.assertNotIn("合成正文", result.stdout)

    def test_cmd_launcher_rejects_receipt_after_candidate_body_changes(self) -> None:
        original = fixture_module._make_book()
        self._write_fixture_receipt(original)
        changed = json.loads(json.dumps(original, ensure_ascii=False))
        changed["chapters"][1]["body"] += "已保存候选编辑"
        self._write_fixture_archive(tamper_markdown=False, book=changed)

        result = self._invoke(self.relative_receipt)

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(json.loads(result.stdout), INVALID_RESULT)
        self.assertNotIn(str(self.archive_path), result.stdout)
        self.assertNotIn(str(self.receipt_path), result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
        self.assertNotIn("合成正文", result.stdout)
        self.assertNotIn("已保存候选编辑", result.stdout)
        self.assertNotIn("Traceback", result.stdout)
        self.assertNotIn("Error", result.stdout)

    def test_cmd_launcher_forwards_summary_path_from_caller_directory(self) -> None:
        book, _ = self._write_fixture_archive(tamper_markdown=False)

        result = self._invoke(summary_relative_path=self.relative_summary)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertTrue(self.summary_path.is_file())
        payload = json.loads(self.summary_path.read_text(encoding="utf-8"))
        self.assertEqual(payload["schema_version"], "offline-delivery-validation-summary.v1")
        self.assertEqual(payload["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(payload["quality_approval"], "NOT_GRANTED")
        self.assertNotIn(str(self.archive_path), self.summary_path.read_text(encoding="utf-8"))
        self.assertNotIn(str(self.summary_path), result.stdout)
        self.assertNotIn(book["title"], result.stdout)

    def test_cmd_launcher_accepts_explicit_receipt_flag_with_summary(self) -> None:
        book, _ = self._write_fixture_archive(tamper_markdown=False)
        self._write_fixture_receipt(book)

        result = self._invoke(
            receipt_relative_path=self.relative_receipt,
            summary_relative_path=self.relative_summary,
            explicit_receipt_flag=True,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertTrue(self.summary_path.is_file())
        payload = json.loads(self.summary_path.read_text(encoding="utf-8"))
        self.assertEqual(payload["check_type"], "STRUCTURE_AND_RECEIPT_SNAPSHOT")
        self.assertNotIn(str(self.receipt_path), self.summary_path.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
