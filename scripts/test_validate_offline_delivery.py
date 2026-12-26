"""Synthetic tests for the offline delivery ZIP validator."""

import json
import hashlib
from contextlib import redirect_stderr, redirect_stdout
import io
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import validate_offline_delivery as validator
else:
    import validate_offline_delivery as validator


SCRIPT_PATH = Path(__file__).with_name("validate_offline_delivery.py")
REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
DELIVERY_NAMES = (
    "manuscript.txt",
    "manuscript.md",
    "book.json",
    "delivery-check.json",
)
INVALID_RESULT = {
    "status": "INVALID_ARCHIVE",
    "check_type": "STRUCTURE_ONLY",
    "planned_chapter_count": 12,
    "saved_chapter_count": 0,
    "missing_chapter_count": 0,
    "saved_character_count": 0,
    "literary_quality_status": "NOT_ASSESSED",
    "quality_approval": "NOT_GRANTED",
}
WEB_TRIM_CHARS = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
UNICODE_17_UNIFIED_IDEOGRAPH_AND_COMPATIBILITY_RANGES = (
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),
    (0x20000, 0x2A6DF),
    (0x2A700, 0x2B81D),
    (0x2B820, 0x2CEAD),
    (0x2CEB0, 0x2EBE0),
    (0x2EBF0, 0x2EE5D),
    (0x2F800, 0x2FA1F),
    (0x30000, 0x3134A),
    (0x31350, 0x33479),
)
HAN_COUNT_METHOD = "Unicode Unified_Ideograph + CJK compatibility ranges U+F900–U+FAFF, U+2F800–U+2FA1F"


def _web_compatible_chapter_title(chapter):
    """Model ECMAScript trim exactly, without Python's broader str.strip()."""
    title = chapter["title"].strip(WEB_TRIM_CHARS)
    return title or f"第{chapter['number']}章"


def _han_count(text):
    count = 0
    for code_point in map(ord, text):
        for start, end in UNICODE_17_UNIFIED_IDEOGRAPH_AND_COMPATIBILITY_RANGES:
            if code_point < start:
                break
            if code_point <= end:
                count += 1
                break
    return count


def _make_book(bodies=None):
    bodies = bodies or [f"合成正文第{number}章🌊" for number in range(1, 13)]
    chapters = [
        {
            "number": number,
            "title": f"合成第{number}章",
            "body": body,
            "saved_at": "2026-12-12T01:00:00.000Z" if body else None,
        }
        for number, body in enumerate(bodies, start=1)
    ]
    return {
        "schema_version": "offline-book.v1",
        "title": "PRIVATE_SYNTHETIC_TITLE",
        "exported_at": "2026-12-12T01:00:00.000Z",
        "chapters": chapters,
    }


def _chapter_title(chapter):
    return _web_compatible_chapter_title(chapter)


def _manuscript_text(book):
    return (
        f"{book['title']}\n\n本机工作稿\n\n"
        + "\n\n\n".join(
            f"{_chapter_title(chapter)}\n\n{chapter['body']}"
            for chapter in sorted(book["chapters"], key=lambda item: item["number"])
        )
    )


def _manuscript_markdown(book):
    return (
        f"# {book['title']}\n\n本机工作稿\n\n"
        + "\n\n".join(
            f"## {_chapter_title(chapter)}\n\n{chapter['body']}"
            for chapter in sorted(book["chapters"], key=lambda item: item["number"])
        )
    )


def _make_check(book):
    rows = []
    for chapter in book["chapters"]:
        body = chapter["body"]
        han_count = _han_count(body)
        rows.append({
            "number": chapter["number"],
            "title": chapter["title"],
            "has_body": bool(body.strip(validator.TRIM_CHARS)),
            "saved_character_count": len(body),
            "han_character_count": han_count,
            "length_reference_status": (
                "BELOW_REFERENCE" if han_count < 2500
                else "ABOVE_REFERENCE" if han_count > 3500
                else "WITHIN_REFERENCE"
            ),
            "saved_at": chapter["saved_at"],
        })
    missing = [row["number"] for row in rows if not row["has_body"]]
    character_count = sum(row["saved_character_count"] for row in rows)
    total_han_count = sum(row["han_character_count"] for row in rows)
    return {
        "schema_version": "offline-book-delivery-check.v1",
        "check_type": "STRUCTURE_ONLY",
        "status": "INCOMPLETE" if missing else "READY_FOR_STRUCTURAL_HANDOFF",
        "title": book["title"],
        "planned_chapter_count": 12,
        "chapters": rows,
        "missing_chapters": missing,
        "missing_chapter_count": len(missing),
        "saved_character_count": character_count,
        "total_saved_character_count": character_count,
        "count_method": "Unicode code points (offlineNoteCharacterCount)",
        "total_han_character_count": total_han_count,
        "han_count_method": HAN_COUNT_METHOD,
        "chapter_length_reference": {
            "min_han_characters": 2500,
            "max_han_characters": 3500,
            "advisory_only": True,
        },
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
        "formal_quality_approval": "NOT_GRANTED",
        "notice": "仅结构检查，不代表文学批准。",
    }


def _patch_utf8_flags(archive_path):
    """Match the TypeScript writer, which marks even ASCII member names UTF-8."""
    data = bytearray(archive_path.read_bytes())
    cursor = 0
    while data[cursor:cursor + 4] == b"PK\x03\x04":
        struct.pack_into("<H", data, cursor + 6, 0x0800)
        name_length, extra_length = struct.unpack_from("<HH", data, cursor + 26)
        compressed_size = struct.unpack_from("<I", data, cursor + 18)[0]
        cursor += 30 + name_length + extra_length + compressed_size

    central_end = data.rfind(b"PK\x05\x06")
    while cursor < central_end and data[cursor:cursor + 4] == b"PK\x01\x02":
        struct.pack_into("<H", data, cursor + 8, 0x0800)
        name_length, extra_length, comment_length = struct.unpack_from("<HHH", data, cursor + 28)
        cursor += 46 + name_length + extra_length + comment_length
    archive_path.write_bytes(data)


class OfflineDeliveryValidatorTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory(
            prefix=".tmp-offline-validator-", dir=REPOSITORY_ROOT
        )
        self.addCleanup(self.temporary_directory.cleanup)
        self.directory = Path(self.temporary_directory.name)

    def _subprocess_environment(self):
        environment = os.environ.copy()
        for name in ("TEMP", "TMP", "TMPDIR"):
            environment[name] = str(self.directory)
        return environment

    def _write_archive(self, book=None, check=None, entries=None, compression=zipfile.ZIP_STORED):
        book = book or _make_book()
        check = check or _make_check(book)
        if entries is None:
            entries = [
                ("manuscript.txt", _manuscript_text(book)),
                ("manuscript.md", _manuscript_markdown(book)),
                ("book.json", json.dumps(book, ensure_ascii=False)),
                ("delivery-check.json", json.dumps(check, ensure_ascii=False)),
            ]
        path = self.directory / "synthetic-delivery.zip"
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(path, "w", compression=compression) as archive:
                for name, content in entries:
                    archive.writestr(name, content)
        _patch_utf8_flags(path)
        return path

    def _assert_invalid(self, path):
        self.assertEqual(validator.validate_archive(path), INVALID_RESULT)

    def _assert_cli_invalid_without_leak(self, path):
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(path)],
            capture_output=True,
            text=True,
            env=self._subprocess_environment(),
            check=False,
        )

        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout), INVALID_RESULT)
        self.assertEqual(set(json.loads(result.stdout)), {
            "status",
            "check_type",
            "planned_chapter_count",
            "saved_chapter_count",
            "missing_chapter_count",
            "saved_character_count",
            "literary_quality_status",
            "quality_approval",
        })
        self.assertNotIn(str(path), result.stdout)
        self.assertNotIn(path.name, result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
        self.assertNotIn("合成正文", result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_BODY", result.stdout)
        self.assertNotIn("Traceback", result.stdout)
        self.assertNotIn("Error", result.stdout)
        self.assertEqual(result.stderr, "")

    @staticmethod
    def _receipt_for_book(book):
        snapshot = {
            "schema_version": book["schema_version"],
            "title": book["title"],
            "chapters": [
                {
                    "number": chapter["number"],
                    "title": chapter["title"],
                    "body": chapter["body"],
                    "saved_at": chapter["saved_at"],
                }
                for chapter in sorted(book["chapters"], key=lambda row: row["number"])
            ],
        }
        snapshot_json = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
        return {
            "schema_version": "offline-candidate-provenance-receipt.v1",
            "current_book_sha256": hashlib.sha256(snapshot_json.encode("utf-8")).hexdigest(),
            "source_archive_sha256": "a" * 64,
            "candidate_archive_sha256": "b" * 64,
            "companion_freshness_status": "NOT_REASSESSED",
            "candidate_status": "CANDIDATE_FOR_AUTHOR_REVIEW",
            "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED",
        }

    def _write_receipt(self, book=None, *, raw=None, name="candidate-provenance-receipt.json"):
        book = book or _make_book()
        path = self.directory / name
        if raw is None:
            raw = json.dumps(self._receipt_for_book(book), ensure_ascii=False, separators=(",", ":"))
        path.write_text(raw, encoding="utf-8")
        return path

    def test_complete_archive_returns_structural_ready_summary(self):
        path = self._write_archive()

        result = validator.validate_archive(path)

        self.assertEqual(result, {
            "status": "READY_FOR_STRUCTURAL_HANDOFF",
            "check_type": "STRUCTURE_ONLY",
            "planned_chapter_count": 12,
            "saved_chapter_count": 12,
            "missing_chapter_count": 0,
            "saved_character_count": sum(len(chapter["body"]) for chapter in _make_book()["chapters"]),
            "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED",
        })

    def test_chapter_headings_follow_web_trim_boundaries_and_preserve_json_titles(self):
        book = _make_book()
        book["chapters"][0]["title"] = "\ufeff \t"
        book["chapters"][1]["title"] = "\u0085第2章·保留NEL\u0085"
        book["chapters"][2]["title"] = "\u001c第3章·保留FS\u001c"
        book["chapters"][3]["title"] = " \ufeff第4章·常规裁边\ufeff "
        path = self._write_archive(book)

        result = validator.validate_archive(path)

        self.assertEqual(result["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        with zipfile.ZipFile(path) as archive:
            stored_book = json.loads(archive.read("book.json"))
            stored_text = archive.read("manuscript.txt").decode("utf-8")
            stored_markdown = archive.read("manuscript.md").decode("utf-8")
        self.assertEqual(
            [chapter["title"] for chapter in stored_book["chapters"][:4]],
            [chapter["title"] for chapter in book["chapters"][:4]],
        )
        expected_headings = [
            "第1章", "\u0085第2章·保留NEL\u0085", "\u001c第3章·保留FS\u001c", "第4章·常规裁边",
        ]
        actual_headings = [_web_compatible_chapter_title(chapter) for chapter in book["chapters"][:4]]
        self.assertEqual(actual_headings, expected_headings)
        for heading, chapter in zip(expected_headings, book["chapters"][:4]):
            self.assertIn(f"{heading}\n\n{chapter['body']}", stored_text)
            self.assertIn(f"## {heading}\n\n{chapter['body']}", stored_markdown)
        self.assertEqual(stored_text, _manuscript_text(book))
        self.assertEqual(stored_markdown, _manuscript_markdown(book))

    def test_tampered_plain_text_manifest_with_valid_crc_is_rejected_safely(self):
        original = self._write_archive()
        self.assertEqual(validator.validate_archive(original)["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        with zipfile.ZipFile(original) as archive:
            entries = [(item.filename, archive.read(item)) for item in archive.infolist()]
        tampered_entries = [
            (name, payload + b"\nPRIVATE_SYNTHETIC_BODY_TAMPER" if name == "manuscript.txt" else payload)
            for name, payload in entries
        ]
        tampered = self._write_archive(entries=tampered_entries)

        # Rebuilding the Store ZIP recomputes local and central CRCs for every entry.
        with zipfile.ZipFile(tampered) as archive:
            self.assertEqual(archive.namelist(), list(DELIVERY_NAMES))
            self.assertEqual(archive.testzip(), None)
            self.assertEqual(archive.getinfo("manuscript.txt").compress_type, zipfile.ZIP_STORED)
            self.assertEqual(
                archive.read("manuscript.txt"),
                next(payload for name, payload in tampered_entries if name == "manuscript.txt"),
            )
        self.assertEqual(
            [(name, payload) for name, payload in tampered_entries if name != "manuscript.txt"],
            [(name, payload) for name, payload in entries if name != "manuscript.txt"],
        )
        self._assert_cli_invalid_without_leak(tampered)

    def test_tampered_markdown_manifest_with_valid_crc_is_rejected_safely(self):
        original = self._write_archive()
        self.assertEqual(validator.validate_archive(original)["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        with zipfile.ZipFile(original) as archive:
            entries = [(item.filename, archive.read(item)) for item in archive.infolist()]
        tampered_entries = [
            (name, payload + b"\nPRIVATE_SYNTHETIC_BODY_TAMPER" if name == "manuscript.md" else payload)
            for name, payload in entries
        ]
        tampered = self._write_archive(entries=tampered_entries)

        # Rebuilding the Store ZIP recomputes local and central CRCs for every entry.
        with zipfile.ZipFile(tampered) as archive:
            self.assertEqual(archive.namelist(), list(DELIVERY_NAMES))
            self.assertEqual(archive.testzip(), None)
            self.assertEqual(archive.getinfo("manuscript.md").compress_type, zipfile.ZIP_STORED)
            self.assertEqual(
                archive.read("manuscript.md"),
                next(payload for name, payload in tampered_entries if name == "manuscript.md"),
            )
        self.assertEqual(
            [(name, payload) for name, payload in tampered_entries if name != "manuscript.md"],
            [(name, payload) for name, payload in entries if name != "manuscript.md"],
        )
        self._assert_cli_invalid_without_leak(tampered)

    def test_empty_and_whitespace_chapters_are_reported_as_missing(self):
        bodies = [f"合成正文第{number}章" for number in range(1, 13)]
        bodies[1] = ""
        bodies[2] = "\u3000"
        book = _make_book(bodies)
        path = self._write_archive(book, _make_check(book))

        result = validator.validate_archive(path)

        self.assertEqual(result["status"], "INCOMPLETE")
        self.assertEqual(result["saved_chapter_count"], 10)
        self.assertEqual(result["missing_chapter_count"], 2)
        self.assertEqual(result["saved_character_count"], sum(map(len, bodies)))

    def test_han_counts_and_length_reference_boundaries_are_checked(self):
        bodies = ["甲" * count for count in (2499, 2500, 3500, 3501)]
        bodies.extend(f"合成正文第{number}章" for number in range(5, 13))
        book = _make_book(bodies)
        check = _make_check(book)
        self.assertEqual(
            [row["length_reference_status"] for row in check["chapters"][:4]],
            ["BELOW_REFERENCE", "WITHIN_REFERENCE", "WITHIN_REFERENCE", "ABOVE_REFERENCE"],
        )
        path = self._write_archive(book, check)

        result = validator.validate_archive(path)

        self.assertEqual(result["status"], "READY_FOR_STRUCTURAL_HANDOFF")

    def test_unicode_17_han_count_extension_boundaries(self):
        samples = (
            ("\U00031350", 1), ("\U000323AF", 1), ("\U000323B0", 1), ("\U00033479", 1),
            ("\U0002EBF0", 1), ("\U0002EE5D", 1), ("\U0002EBEF", 0), ("\U0002EE5E", 0),
            ("\U0003134F", 0), ("\U0003347A", 0), ("\uFAFF\U0002FA1F", 2), ("🌊，。\U000E0100", 0),
        )
        for text, expected in samples:
            with self.subTest(code_points=[f"U+{ord(char):04X}" for char in text]):
                self.assertEqual(validator._han_count(text), expected)
        book = _make_book([text for text, _expected in samples])
        check = _make_check(book)
        self.assertEqual([row["han_character_count"] for row in check["chapters"]], [expected for _text, expected in samples])
        self.assertEqual(check["count_method"], "Unicode code points (offlineNoteCharacterCount)")
        self.assertEqual(check["han_count_method"], HAN_COUNT_METHOD)
        path = self._write_archive(book, check)
        self.assertEqual(validator.validate_archive(path)["status"], "READY_FOR_STRUCTURAL_HANDOFF")

    def test_tampered_han_count_is_rejected(self):
        book = _make_book(["汉" for _ in range(12)])
        check = _make_check(book)
        check["chapters"][0]["han_character_count"] += 1
        path = self._write_archive(book, check)

        self._assert_invalid(path)

    def test_tampered_length_reference_status_is_rejected(self):
        bodies = ["汉" * 2499] + [f"合成正文第{number}章" for number in range(2, 13)]
        book = _make_book(bodies)
        check = _make_check(book)
        check["chapters"][0]["length_reference_status"] = "WITHIN_REFERENCE"
        path = self._write_archive(book, check)

        self._assert_invalid(path)

    def test_invalid_entry_manifests_are_rejected(self):
        standard_entries = [
            ("manuscript.txt", "text"),
            ("manuscript.md", "markdown"),
            ("book.json", "{}"),
            ("delivery-check.json", "{}"),
        ]
        invalid_manifests = [
            standard_entries[:-1],
            standard_entries + [("extra.json", "{}")],
            standard_entries + [("book.json", "{}")],
            [("nested/book.json" if name == "book.json" else name, value) for name, value in standard_entries],
            [("../book.json" if name == "book.json" else name, value) for name, value in standard_entries],
        ]

        for entries in invalid_manifests:
            with self.subTest(names=[name for name, _ in entries]):
                self._assert_invalid(self._write_archive(entries=entries))

    def test_crc_damage_truncation_and_oversize_are_rejected(self):
        path = self._write_archive()
        damaged = bytearray(path.read_bytes())
        book_entry = next(entry for entry in zipfile.ZipFile(path).infolist() if entry.filename == "book.json")
        name_length, extra_length = struct.unpack_from("<HH", damaged, book_entry.header_offset + 26)
        content_offset = book_entry.header_offset + 30 + name_length + extra_length
        damaged[content_offset] ^= 1
        damaged_path = self.directory / "damaged.zip"
        damaged_path.write_bytes(damaged)
        self._assert_invalid(damaged_path)

        truncated_path = self.directory / "truncated.zip"
        truncated_path.write_bytes(path.read_bytes()[:-1])
        self._assert_invalid(truncated_path)

        oversized_path = self.directory / "oversized.zip"
        oversized_path.write_bytes(b"x" * 101)
        with patch.object(validator, "MAX_BYTES", 100):
            self._assert_invalid(oversized_path)

    def test_cli_outputs_only_fixed_summary_and_never_archive_content_or_path(self):
        path = self._write_archive()

        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(path)],
            capture_output=True,
            text=True,
            env=self._subprocess_environment(),
            check=False,
        )

        self.assertEqual(result.returncode, 0)
        summary = json.loads(result.stdout)
        self.assertEqual(summary, validator.validate_archive(path))
        self.assertNotIn(str(path), result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_BODY", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_paired_receipt_confirms_snapshot_binding_only(self):
        book = _make_book()
        archive = self._write_archive(book, _make_check(book))
        receipt = self._write_receipt(book)
        expected = validator.validate_archive(archive)

        result = validator.validate_archive(archive, receipt)
        self.assertEqual(
            result,
            {**expected, "check_type": "STRUCTURE_AND_RECEIPT_SNAPSHOT"},
        )
        receipt_claim = self._receipt_for_book(book)
        self.assertEqual(receipt_claim["source_archive_sha256"], "a" * 64)
        self.assertEqual(receipt_claim["candidate_archive_sha256"], "b" * 64)
        self.assertEqual(set(result), set(INVALID_RESULT))
        self.assertEqual(validator.validate_archive(archive), expected,
                         "legacy archive-only validation must keep STRUCTURE_ONLY semantics")

    def test_paired_receipt_cli_returns_fixed_summary_without_content_or_path(self):
        book = _make_book()
        archive = self._write_archive(book, _make_check(book))
        receipt = self._write_receipt(book)
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(archive), "--receipt", str(receipt)],
            capture_output=True,
            text=True,
            env=self._subprocess_environment(),
            check=False,
        )

        summary = json.loads(result.stdout)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            summary,
            {**validator.validate_archive(archive), "check_type": "STRUCTURE_AND_RECEIPT_SNAPSHOT"},
        )
        self.assertEqual(set(summary), set(INVALID_RESULT))
        self.assertNotIn(str(archive), result.stdout)
        self.assertNotIn(str(receipt), result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_BODY", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_changed_saved_book_does_not_match_existing_receipt(self):
        original = _make_book()
        receipt = self._write_receipt(original)
        changed = _make_book()
        changed["chapters"][0]["body"] += "已保存编辑"
        archive = self._write_archive(changed, _make_check(changed))

        self.assertEqual(validator.validate_archive(archive, receipt), INVALID_RESULT)

    def test_invalid_receipt_forms_return_fixed_cli_failure_without_leaks(self):
        book = _make_book()
        archive = self._write_archive(book, _make_check(book))
        valid = self._receipt_for_book(book)
        duplicate_key = json.dumps(valid, ensure_ascii=False, separators=(",", ":"))[:-1]
        duplicate_key += ',"quality_approval":"NOT_GRANTED"}'
        wrong_hash = {**valid, "current_book_sha256": "c" * 64}
        extra_field = {**valid, "private_path": "SYNTHETIC_PRIVATE_PATH"}
        oversized = " " + json.dumps(valid, ensure_ascii=False, separators=(",", ":"))
        oversized += " " * (16 * 1024)
        cases = (
            ("duplicate key", duplicate_key),
            ("wrong content hash", json.dumps(wrong_hash, separators=(",", ":"))),
            ("extra key", json.dumps(extra_field, separators=(",", ":"))),
            ("oversize", oversized),
        )
        for label, raw in cases:
            with self.subTest(receipt=label):
                receipt = self._write_receipt(book, raw=raw, name=f"private-{label.replace(' ', '-')}.json")
                self.assertEqual(validator.validate_archive(archive, receipt), INVALID_RESULT)
                result = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), str(archive), "--receipt", str(receipt)],
                    capture_output=True,
                    text=True,
                    env=self._subprocess_environment(),
                    check=False,
                )
                self.assertEqual(result.returncode, 1)
                self.assertEqual(json.loads(result.stdout), INVALID_RESULT)
                self.assertNotIn(str(archive), result.stdout)
                self.assertNotIn(str(receipt), result.stdout)
                self.assertNotIn(receipt.name, result.stdout)
                self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", result.stdout)
                self.assertNotIn("PRIVATE_SYNTHETIC_BODY", result.stdout)
                self.assertNotIn("SYNTHETIC_PRIVATE_PATH", result.stdout)
                self.assertNotIn("Traceback", result.stdout)
                self.assertEqual(result.stderr, "")

    def test_invalid_cli_input_has_fixed_nonzero_result_without_details(self):
        path = self.directory / "secret-path.zip"
        path.write_bytes(b"not a zip PRIVATE_SYNTHETIC_BODY")

        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(path)],
            capture_output=True,
            text=True,
            env=self._subprocess_environment(),
            check=False,
        )

        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout), INVALID_RESULT)
        self.assertNotIn(str(path), result.stdout)
        self.assertNotIn("PRIVATE_SYNTHETIC_BODY", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_summary_output_saves_fixed_fields_and_archive_hash_without_path_or_body(self):
        archive = self._write_archive()
        summary = self.directory / "delivery-summary.json"
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(archive), "--summary-output", str(summary)],
            capture_output=True, text=True, env=self._subprocess_environment(), check=False,
        )
        self.assertEqual(result.returncode, 0)
        payload = json.loads(summary.read_text(encoding="utf-8"))
        self.assertEqual(payload["schema_version"], "offline-delivery-validation-summary.v1")
        self.assertEqual(payload["archive_sha256"], hashlib.sha256(archive.read_bytes()).hexdigest())
        self.assertEqual(payload["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(payload["check_type"], "STRUCTURE_ONLY")
        self.assertEqual(payload["quality_approval"], "NOT_GRANTED")
        self.assertNotIn(str(archive), summary.read_text(encoding="utf-8"))
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", summary.read_text(encoding="utf-8"))
        self.assertEqual(json.loads(result.stdout)["status"], "READY_FOR_STRUCTURAL_HANDOFF")

    def test_summary_output_with_receipt_preserves_snapshot_check_type(self):
        archive = self._write_archive()
        receipt = self._write_receipt(_make_book())
        summary = self.directory / "receipt-summary.json"
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(archive), "--receipt", str(receipt),
             "--summary-output", str(summary)],
            capture_output=True, text=True, env=self._subprocess_environment(), check=False,
        )
        self.assertEqual(result.returncode, 0)
        payload = json.loads(summary.read_text(encoding="utf-8"))
        self.assertEqual(payload["check_type"], "STRUCTURE_AND_RECEIPT_SNAPSHOT")
        self.assertNotIn(str(receipt), summary.read_text(encoding="utf-8"))

    def test_summary_hash_stays_bound_to_snapshot_when_archive_is_replaced(self):
        archive = self._write_archive()
        summary = self.directory / "replaced-archive-summary.json"
        original_stat = archive.stat()
        original_bytes = archive.read_bytes()
        replacement_bytes = b"X" * len(original_bytes)
        self.assertNotEqual(hashlib.sha256(original_bytes).digest(), hashlib.sha256(replacement_bytes).digest())
        validate_archive = validator.validate_archive

        def validate_then_replace(snapshot, receipt_path=None):
            result = validate_archive(snapshot, receipt_path)
            archive.write_bytes(replacement_bytes)
            os.utime(archive, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
            return result

        stdout = io.StringIO()
        stderr = io.StringIO()
        with patch.object(validator, "validate_archive", side_effect=validate_then_replace):
            with redirect_stdout(stdout), redirect_stderr(stderr):
                exit_code = validator.main([str(archive), "--summary-output", str(summary)])

        self.assertEqual(exit_code, 0)
        self.assertEqual(json.loads(stdout.getvalue())["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(stderr.getvalue(), "")
        self.assertTrue(summary.exists())
        payload = json.loads(summary.read_text(encoding="utf-8"))
        self.assertEqual(payload["archive_sha256"], hashlib.sha256(original_bytes).hexdigest())
        self.assertEqual(payload["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(archive.stat().st_size, len(original_bytes))
        self.assertEqual(archive.stat().st_mtime_ns, original_stat.st_mtime_ns)

    def test_summary_output_rejects_existing_target_without_overwriting(self):
        archive = self._write_archive()
        summary = self.directory / "existing-summary.json"
        original = b"KEEP_EXISTING_SUMMARY"
        summary.write_bytes(original)
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(archive), "--summary-output", str(summary)],
            capture_output=True, text=True, env=self._subprocess_environment(), check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(summary.read_bytes(), original)
        self.assertEqual(result.stderr, "无法保存核验摘要。\n")
        self.assertNotIn(str(summary), result.stdout)

    def test_summary_output_missing_parent_is_fixed_failure_without_partial_file(self):
        archive = self._write_archive()
        summary = self.directory / "missing" / "summary.json"
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(archive), "--summary-output", str(summary)],
            capture_output=True, text=True, env=self._subprocess_environment(), check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, "无法保存核验摘要。\n")
        self.assertFalse(summary.exists())
        self.assertNotIn(str(summary), result.stdout)

    def test_invalid_archive_can_save_fixed_invalid_summary(self):
        archive = self.directory / "invalid-readable.zip"
        archive.write_bytes(b"PRIVATE_INVALID_ARCHIVE_BYTES")
        summary = self.directory / "invalid-summary.json"
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), str(archive), "--summary-output", str(summary)],
            capture_output=True, text=True, env=self._subprocess_environment(), check=False,
        )
        self.assertEqual(result.returncode, 1)
        payload = json.loads(summary.read_text(encoding="utf-8"))
        self.assertEqual(payload["status"], "INVALID_ARCHIVE")
        self.assertEqual(payload["archive_sha256"], hashlib.sha256(archive.read_bytes()).hexdigest())
        self.assertNotIn("PRIVATE_INVALID_ARCHIVE_BYTES", summary.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
