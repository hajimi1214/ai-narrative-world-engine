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
from unittest.mock import patch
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
    extra_spine: bool = False,
    missing_title: bool = False,
    wrong_body: bool = False,
    internal_entity: bool = False,
    utf16_internal_entity: bool = False,
    compression: int = zipfile.ZIP_STORED,
    extra_entry_count: int = 0,
) -> bytes:
    chapter_ids = [f"chapter-{number:02d}" for number in range(1, 13)]
    spine_ids = list(chapter_ids)
    if wrong_spine:
        spine_ids[0], spine_ids[1] = spine_ids[1], spine_ids[0]
    if extra_spine:
        spine_ids.append("unknown-extra-item")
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
    if missing_title:
        manifest = manifest.replace('<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>', '')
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
        is_utf16 = utf16_internal_entity and chapter_id == "chapter-01"
        doctype = (
            '<!DOCTYPE html [<!ENTITY synthetic "blocked">]>'
            if (internal_entity or utf16_internal_entity) and chapter_id == "chapter-01"
            else '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">'
        )
        xhtml = (
            ('<?xml version="1.0" encoding="UTF-16"?>' if is_utf16 else '<?xml version="1.0" encoding="UTF-8"?>')
            + doctype
            + '<html xmlns="http://www.w3.org/1999/xhtml"><body>'
            f'<div class="prose">{escape(chapter["body"])}</div>'
            + '</body></html>'
        )
        entries.append((f"EPUB/{chapter_id}.xhtml", xhtml.encode("utf-16" if is_utf16 else "utf-8")))
    entries.extend(
        (f"EPUB/unreferenced-{number:03d}.bin", b"")
        for number in range(extra_entry_count)
    )
    from io import BytesIO

    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, content in entries:
            archive.writestr(name, content, compress_type=zipfile.ZIP_STORED if name == "mimetype" else compression)
    return output.getvalue()


def _write_full_bundle(
    path: Path,
    *,
    book: dict | None = None,
    check: dict | None = None,
    missing_extra: str | None = None,
    corrupt_epub_body: bool = False,
    wrong_spine: bool = False,
    extra_spine: bool = False,
    missing_title: bool = False,
    tamper_markdown: bool = False,
    duplicate_entry: bool = False,
    internal_entity: bool = False,
    utf16_internal_entity: bool = False,
    epub_compression: int = zipfile.ZIP_STORED,
    epub_extra_entries: int = 0,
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
            extra_spine=extra_spine,
            missing_title=missing_title,
            wrong_body=corrupt_epub_body,
            internal_entity=internal_entity,
            utf16_internal_entity=utf16_internal_entity,
            compression=epub_compression,
            extra_entry_count=epub_extra_entries,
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

    def test_epub_external_doctype_accepts_brackets_in_normal_body(self) -> None:
        book = fixtures._make_book()
        book["chapters"][0]["body"] += "[合成注]"
        _write_full_bundle(self.archive, book=book)

        self.assertEqual(validator.validate_archive(self.archive)["status"], "READY_FOR_STRUCTURAL_HANDOFF")

    def test_epub_rejects_unknown_extra_spine_item(self) -> None:
        _write_full_bundle(self.archive, extra_spine=True)

        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

        _write_full_bundle(self.archive, missing_title=True)
        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_member_read_enforces_actual_byte_budget(self) -> None:
        from io import BytesIO

        read_sizes = []

        class Member(BytesIO):
            def read(self, size=-1):
                read_sizes.append(size)
                return super().read(size)

        class Archive:
            def open(self, _entry, _mode):
                return Member(b"synthetic123")

        entry = zipfile.ZipInfo("synthetic.txt")
        entry.file_size = 4
        with patch.object(validator, "MAX_BYTES", 8), patch.object(validator, "READ_CHUNK_BYTES", 3):
            with self.assertRaises(ValueError):
                validator._read_zip_contents(Archive(), [entry])
        self.assertEqual(read_sizes, [3, 3, 3])

    def test_outer_entry_limit_is_checked_before_zipfile_construction(self) -> None:
        with zipfile.ZipFile(self.archive, "w") as archive:
            for number in range(12):
                archive.writestr(f"entry-{number:02d}.bin", b"")

        original_zip_file = zipfile.ZipFile
        opened_archives = []

        def tracked_zip_file(file, *args, **kwargs):
            opened_archives.append(file)
            return original_zip_file(file, *args, **kwargs)

        with patch.object(zipfile, "ZipFile", side_effect=tracked_zip_file):
            result = validator.validate_archive(self.archive)

        self.assertEqual(result, INVALID_RESULT)
        self.assertEqual(opened_archives, [])

    def test_epub_entry_limit_is_checked_before_inner_zipfile_construction(self) -> None:
        _write_full_bundle(self.archive, epub_extra_entries=240)

        original_zip_file = zipfile.ZipFile
        opened_archives = []

        def tracked_zip_file(file, *args, **kwargs):
            opened_archives.append(file)
            return original_zip_file(file, *args, **kwargs)

        with patch.object(zipfile, "ZipFile", side_effect=tracked_zip_file):
            result = validator.validate_archive(self.archive)

        self.assertEqual(result, INVALID_RESULT)
        self.assertEqual(len(opened_archives), 1)
        self.assertTrue(hasattr(opened_archives[0], "read"))

    def test_epub_rejects_utf16_internal_entity_declaration(self) -> None:
        _write_full_bundle(self.archive, utf16_internal_entity=True)

        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_epub_rejects_bzip2_compression(self) -> None:
        _write_full_bundle(self.archive, epub_compression=zipfile.ZIP_BZIP2)

        self.assertEqual(validator.validate_archive(self.archive), INVALID_RESULT)

    def test_epub_xml_rejects_element_count_above_bound(self) -> None:
        xml = b"<root>" + b"<item/>" * 100_000 + b"</root>"

        with self.assertRaises(ValueError):
            validator._epub_xml(xml)

    def test_epub_xml_rejects_nesting_depth_above_bound(self) -> None:
        depth = 130
        xml = b"<node>" * depth + b"content" + b"</node>" * depth

        with self.assertRaises(ValueError):
            validator._epub_xml(xml)

    def test_epub_xml_allows_bare_doctype_without_external_subset(self) -> None:
        validator._epub_xml(
            b"<!DOCTYPE html><html xmlns='http://www.w3.org/1999/xhtml'><body/></html>",
            allow_external_doctype=True,
        )

    def test_outer_and_inner_archives_use_bounded_member_reads(self) -> None:
        _write_full_bundle(self.archive)
        original_open = zipfile.ZipFile.open
        read_sizes: list[int] = []
        opened_names: list[str] = []
        case = self

        class BoundedMember:
            def __init__(self, member) -> None:
                self.member = member

            def __enter__(self):
                self.member.__enter__()
                return self

            def __exit__(self, *args):
                return self.member.__exit__(*args)

            def read(self, size=-1):
                case.assertGreater(size, 0)
                case.assertLessEqual(size, 64 * 1024)
                read_sizes.append(size)
                return self.member.read(size)

        def bounded_open(archive, name, *args, **kwargs):
            opened_names.append(name.filename if isinstance(name, zipfile.ZipInfo) else name)
            return BoundedMember(original_open(archive, name, *args, **kwargs))

        with (
            patch.object(zipfile.ZipFile, "open", bounded_open),
            patch.object(zipfile.ZipFile, "read", side_effect=AssertionError("unbounded archive.read")),
            patch.object(zipfile.ZipFile, "testzip", side_effect=AssertionError("unbounded archive.testzip")),
        ):
            result = validator.validate_archive(self.archive)

        self.assertEqual(result["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertTrue(read_sizes)
        self.assertIn("book.json", opened_names)
        self.assertIn("EPUB/chapter-01.xhtml", opened_names)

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
