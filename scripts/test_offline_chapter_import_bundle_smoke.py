"""Precise release-smoke checks for chapter import failure guidance."""

from __future__ import annotations

import unittest

from . import smoke_offline_workbench_bundle as smoke


class ChapterImportFailureSmokeTests(unittest.TestCase):
    def javascript_fixture(self) -> dict[str, bytes]:
        javascript = " ".join(smoke.CHAPTER_IMPORT_FAILURE_MARKERS).encode("utf-8")
        return {"web/_next/static/chunks/workbench.js": javascript}

    def test_all_guidance_markers_must_live_in_a_javascript_payload(self) -> None:
        smoke.verify_chapter_import_failure_markers(self.javascript_fixture())

    def test_help_copy_cannot_mask_a_missing_runtime_marker(self) -> None:
        entries = self.javascript_fixture()
        entries["web/_next/static/chunks/workbench.js"] = b"no runtime messages"
        entries["README.zh-CN.md"] = " ".join(smoke.CHAPTER_IMPORT_FAILURE_MARKERS).encode("utf-8")
        with self.assertRaises(ValueError):
            smoke.verify_chapter_import_failure_markers(entries)

    def test_missing_javascript_payload_is_rejected(self) -> None:
        entries = {"README.zh-CN.md": " ".join(smoke.CHAPTER_IMPORT_FAILURE_MARKERS).encode("utf-8")}
        with self.assertRaises(ValueError):
            smoke.verify_chapter_import_failure_markers(entries)

    def test_each_missing_runtime_marker_is_rejected(self) -> None:
        for omitted in smoke.CHAPTER_IMPORT_FAILURE_MARKERS:
            with self.subTest(marker=omitted):
                entries = {"web/_next/static/chunks/workbench.js": " ".join(
                    marker for marker in smoke.CHAPTER_IMPORT_FAILURE_MARKERS if marker != omitted
                ).encode("utf-8")}
                with self.assertRaises(ValueError):
                    smoke.verify_chapter_import_failure_markers(entries)


if __name__ == "__main__":
    unittest.main()
