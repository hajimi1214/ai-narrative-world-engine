"""Synthetic validation tests for the eleven-file offline delivery bundle."""

from __future__ import annotations

import json
import struct
import subprocess
import sys
import unittest
import warnings
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

from . import test_validate_offline_delivery as fixtures
from . import validate_offline_delivery as validator


SCRIPT_PATH = Path(__file__).with_name("validate_offline_delivery.py")
EXTRA_NAMES = (
    "人物设定集.md",
    "全书连续性审读清单.md",
    "潮汐回声_十二章离线交付与连续性清单.md",
    "版本记录.md",
    "章节摘要.md",
    "设定·时间线·伏笔索引.md",
)
CORE_NAMES = {"book.json", "delivery-check.json", "manuscript.txt", "manuscript.md"}
FULL_NAMES = CORE_NAMES | {"manuscript.epub", *EXTRA_NAMES}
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
INVALID_RESULT = fixtures.INVALID_RESULT


def _rendered(book: dict) -> list[tuple[str, str]]:
    return [
        (chapter["title"].strip() or f"第{chapter['number']}章", chapter["body"])
        for chapter in sorted(book["chapters"], key=lambda row: row["number"])
    ]


def _make_epub(
    book: dict,
    *,
    wrong_spine: bool = False,
    wrong_body: bool = False,
    internal_entity: bool = False,
) -> bytes:
    chapter_ids = [f"chapter-{number:02d}" for number in range(1, 13)]
    spine_ids = list(chapter_ids)
    if wrong_spine:
        spine_ids[0], spine_ids[1] = spine_ids[1], spine_ids[0]
    chapter_rows = sorted(book["chapters"], key=lambda row: row["number"])
    if wrong_body:
        chapter_rows[0] = {**chapter_rows[0], "body": "SYNTHETIC_EPUB_MISMATCH_SENTINEL"}
    manifest = (
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        '<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>'
        + "".join(
            f'<item id="{chapter_id}" href="{chapter_id}.xhtml" media-type="application/xhtml+xml"/>'
            for chapter_id in chapter_ids
        )
    )
    spine = '<itemref idref="title"/>' + "".join(
        f'<itemref idref="{chapter_id}"/>' for chapter_id in spine_ids
    )
    opf = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
        f"<manifest>{manifest}</manifest><spine>{spine}</spine></package>"
    )
    container = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">'
        '<rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/>'
        '</rootfiles></container>'
    )
    entries: list[tuple[str, bytes]] = [
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", container.encode("utf-8")),
        ("EPUB/package.opf", opf.encode("utf-8")),
        ("EPUB/title.xhtml", b'<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Synthetic</h1></body></html>'),
        ("EPUB/nav.xhtml", b'<html xmlns="http://www.w3.org/1999/xhtml"><body><nav/></body></html>'),
    ]
    for chapter_id, chapter in zip(chapter_ids, chapter_rows, strict=True):
        doctype = (
            '<!DOCTYPE html [<!ENTITY synthetic "blocked">]>'
            if internal_entity and chapter_id == "chapter-01"
            else '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">'
        )
        xhtml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            + doctype
            + '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
            f'<div class="prose">{escape(chapter["body"])}</div>'
            + '</body></html>'
        )
        entries.append((f"EPUB/{chapter_id}.xhtml", xhtml.encode("utf-8")))
    from io import BytesIO

    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, content in entries:
            archive.writestr(name, content, compress_type=zipfile.ZIP_STORED)
    return output.getvalue()


def _write_full_bundle(
    path: Path,
    *,
    book: dict | None = None,
    check: dict | None = None,
    missing_extra: str | None = None,
    corrupt_epub_body: bool = False,
    wrong_spine: bool = False,
    tamper_markdown: bool = False,
    duplicate_entry: bool = False,
    internal_entity: bool = False,
) -> dict:
    book = book or fixtures._make_book()
    check = check or fixtures._make_check(book)
    rendered = _rendered(book)
    title = book["title"]
    text = f"{title}\n\n本机工作稿\n\n" + "\n\n\n".join(
        f"{name}\n\n{body}" for name, body in rendered
    )
    markdown = f"# {title}\n\n本机工作稿\n\n" + "\n\n".join(
        f"## {name}\n\n{body}" for name, body in rendered
    )
    if tamper_markdown:
        markdown += "\nSYNTHETIC_MARKDOWN_TAMPER_SENTINEL"
    payloads = {
        "book.json": json.dumps(book, ensure_ascii=False).encode("utf-8"),
        "delivery-check.json": json.dumps(check, ensure_ascii=False).encode("utf-8"),
        "manuscript.txt": text.encode("utf-8"),
        "manuscript.md": markdown.encode("utf-8"),
        "manuscript.epub": _make_epub(
            book,
            wrong_spine=wrong_spine,
            wrong_body=corrupt_epub_body,
            internal_entity=internal_entity,
        ),
        **{name: b"synthetic supplemental metadata\n" for name in EXTRA_NAMES},
    }
    if missing_extra:
        del payloads[missing_extra]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        with zipfile.ZipFile(path, "w") as archive:
            for name, content in payloads.items():
                archive.writestr(name, content, compress_type=zipfile.ZIP_STORED)
                if duplicate_entry and name == "manuscript.md":
                    archive.writestr(name, content, compress_type=zipfile.ZIP_STORED)
    return book


def _corrupt_entry_crc(path: Path, target_name: str) -> None:
    raw = bytearray(path.read_bytes())
    cursor = 0
    signature = b"PK\x03\x04"
    while True:
        offset = raw.find(signature, cursor)
        if offset < 0:
            raise AssertionError("synthetic local header missing")
        name_length = struct.unpack_from("<H", raw, offset + 26)[0]
        extra_length = struct.unpack_from("<H", raw, offset + 28)[0]
        name_start = offset + 30
        name = bytes(raw[name_start : name_start + name_length]).decode("utf-8")
        if name == target_name:
            data_offset = name_start + name_length + extra_length
            raw[data_offset] ^= 1
            path.write_bytes(raw)
            return
        cursor = name_start + name_length + extra_length


class FullDeliveryBundleValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = fixtures.tempfile.TemporaryDirectory(prefix="offline full delivery ")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.archive = self.root / "synthetic full delivery.zip"

    def test_full_bundle_passes_and_returns_only_fixed_summary(self) -> None:
        book = _write_full_bundle(self.archive)

        result = validator.validate_archive(self.archive)

        self.assertEqual(set(result), SUMMARY_FIELDS)
        self.assertEqual(result["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(result["check_type"], "STRUCTURE_ONLY")
        self.assertEqual(result["planned_chapter_count"], 12)
        self.assertEqual(result["saved_chapter_count"], 12)
        self.assertEqual(result["missing_chapter_count"], 0)
        self.assertEqual(result["saved_character_count"], sum(len(ch["body"]) for ch in book["chapters"]))
        self.assertEqual(result["literary_quality_status"], "NOT_ASSESSED")
        self.assertEqual(result["quality_approval"], "NOT_GRANTED")

        completed = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(self.archive)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        self.assertEqual(completed.returncode, 0)
        self.assertEqual(set(json.loads(completed.stdout)), SUMMARY_FIELDS)
        for sentinel in (str(self.archive), book["title"], "合成正文", "synthetic supplemental metadata"):
            self.assertNotIn(sentinel, completed.stdout)
        self.assertEqual(completed.stderr, "")

    def test_empty_chapter_in_full_bundle_is_incomplete(self) -> None:
        book = fixtures._make_book()
        book["chapters"][3]["body"] = ""
        book["chapters"][3]["saved_at"] = None
        _write_full_bundle(self.archive, book=book)

        result = validator.validate_archive(self.archive)

        self.assertEqual(result["status"], "INCOMPLETE")
        self.assertEqual(result["saved_chapter_count"], 11)
        self.assertEqual(result["missing_chapter_count"], 1)

    def test_full_bundle_rejects_missing_duplicate_or_corrupt_entries(self) -> None:
        _write_full_bundle(self.archive, missing_extra=EXTRA_NAMES[0])
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

        _write_full_bundle(self.archive, duplicate_entry=True)
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

        _write_full_bundle(self.archive)
        _corrupt_entry_crc(self.archive, "manuscript.md")
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_full_bundle_rejects_epub_spine_or_body_mismatch(self) -> None:
        _write_full_bundle(self.archive, wrong_spine=True)
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

        _write_full_bundle(self.archive, corrupt_epub_body=True)
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_external_epub_doctype_is_accepted_but_internal_entities_are_rejected(self) -> None:
        _write_full_bundle(self.archive)
        self.assertEqual(validator.validate_archive(self.archive)["status"], "READY_FOR_STRUCTURAL_HANDOFF")

        _write_full_bundle(self.archive, internal_entity=True)
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_full_bundle_rejects_inconsistent_markdown(self) -> None:
        _write_full_bundle(self.archive, tamper_markdown=True)
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_existing_four_file_workbench_zip_remains_compatible(self) -> None:
        book = fixtures._make_book()
        check = fixtures._make_check(book)
        fixture = fixtures.OfflineDeliveryValidatorTests()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        legacy = fixture._write_archive(book, check)

        result = validator.validate_archive(legacy)

        self.assertEqual(result["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(result["saved_chapter_count"], 12)


if __name__ == "__main__":
    unittest.main()
