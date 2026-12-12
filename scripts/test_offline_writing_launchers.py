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

    def _invoke(self) -> subprocess.CompletedProcess[str]:
        command = f'"{self.toolkit / SOURCE_LAUNCHER.name}" "{self.relative_archive}"'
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

    def _write_fixture_archive(self, tamper_markdown: bool) -> tuple[dict, list[str]]:
        book = fixture_module._make_book()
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


if __name__ == "__main__":
    unittest.main()
