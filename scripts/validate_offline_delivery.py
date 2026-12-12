#!/usr/bin/env python3
"""Validate an offline-book-delivery.v1 ZIP without extracting or exposing content."""

import json
import struct
import sys
import unicodedata
import zipfile
from datetime import datetime
from pathlib import Path

MAX_BYTES = 49 * 1024 * 1024
BOOK_MAX_BYTES = 16 * 1024 * 1024
NAMES = {"manuscript.txt", "manuscript.md", "book.json", "delivery-check.json"}
TRIM_CHARS = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def _invalid():
    return {"status": "INVALID_ARCHIVE", "check_type": "STRUCTURE_ONLY", "planned_chapter_count": 12,
            "saved_chapter_count": 0, "missing_chapter_count": 0, "saved_character_count": 0,
            "literary_quality_status": "NOT_ASSESSED", "quality_approval": "NOT_GRANTED"}

def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result

def _constant(_value):
    raise ValueError

def _json(raw):
    return json.loads(raw.decode("utf-8", "strict"), object_pairs_hook=_pairs, parse_constant=_constant)

def _date(value):
    try:
        return isinstance(value, str) and bool(datetime.fromisoformat(value.replace("Z", "+00:00")))
    except ValueError:
        return False

def _count(value):
    return type(value) is int and value >= 0


def _han_count(value):
    return sum(
        unicodedata.name(character, "").startswith((
            "CJK UNIFIED IDEOGRAPH-",
            "CJK COMPATIBILITY IDEOGRAPH-",
        ))
        for character in value
    )


def _validate(path):
    size = path.stat().st_size
    if size > MAX_BYTES or not path.is_file():
        raise ValueError
    with zipfile.ZipFile(path) as archive, path.open("rb") as raw_file:
        entries = archive.infolist()
        if (archive.comment or len(entries) != 4 or {item.filename for item in entries} != NAMES
                or len({item.filename for item in entries}) != 4):
            raise ValueError
        total = 0
        for item in entries:
            if (item.filename not in NAMES or "/" in item.filename or "\\" in item.filename
                    or item.is_dir() or item.flag_bits != 0x0800 or item.compress_type != zipfile.ZIP_STORED
                    or item.file_size != item.compress_size or item.extra or item.comment):
                raise ValueError
            total += item.file_size
            if total > MAX_BYTES or (item.filename == "book.json" and item.file_size > BOOK_MAX_BYTES):
                raise ValueError

        for item in entries:
            raw_file.seek(item.header_offset)
            header = raw_file.read(30)
            if len(header) != 30:
                raise ValueError
            sig, version, flags, method, _, _, crc, csize, usize, name_len, extra_len = struct.unpack("<IHHHHHIIIHH", header)
            name = item.filename.encode("utf-8", "strict")
            if (sig != 0x04034B50 or version != 20 or flags != 0x0800 or method != 0
                    or crc != item.CRC or csize != item.file_size or usize != item.file_size
                    or name_len != len(name) or extra_len != 0 or raw_file.read(name_len) != name):
                raise ValueError
        contents = {item.filename: archive.read(item) for item in entries}
    for content in contents.values():
        content.decode("utf-8", "strict")
    book = _json(contents["book.json"])
    check = _json(contents["delivery-check.json"])
    if (not isinstance(book, dict) or book.get("schema_version") != "offline-book.v1"
            or not isinstance(book.get("title"), str) or not book["title"].strip(TRIM_CHARS)
            or len(book["title"]) > 120 or not _date(book.get("exported_at"))):
        raise ValueError
    chapters = book.get("chapters")
    if not isinstance(chapters, list) or len(chapters) != 12:
        raise ValueError
    by_number = {}
    for chapter in chapters:
        if (not isinstance(chapter, dict) or type(chapter.get("number")) is not int
                or chapter["number"] not in range(1, 13) or chapter["number"] in by_number
                or not isinstance(chapter.get("title"), str) or not isinstance(chapter.get("body"), str)
                or (chapter.get("saved_at") is not None and not _date(chapter["saved_at"]))):
            raise ValueError
        by_number[chapter["number"]] = chapter
    if set(by_number) != set(range(1, 13)):
        raise ValueError
    ordered = [by_number[number] for number in range(1, 13)]
    title = book["title"]
    rendered = [(chapter["title"].strip() or f"第{chapter['number']}章", chapter["body"]) for chapter in ordered]
    text = f"{title}\n\n本机工作稿\n\n" + "\n\n\n".join(f"{name}\n\n{body}" for name, body in rendered)
    markdown = f"# {title}\n\n本机工作稿\n\n" + "\n\n".join(f"## {name}\n\n{body}" for name, body in rendered)
    if contents["manuscript.txt"].decode("utf-8", "strict") != text or contents["manuscript.md"].decode("utf-8", "strict") != markdown:
        raise ValueError

    rows = check.get("chapters") if isinstance(check, dict) else None
    length_reference = check.get("chapter_length_reference") if isinstance(check, dict) else None
    if (not isinstance(check, dict) or check.get("schema_version") != "offline-book-delivery-check.v1"
            or check.get("check_type") != "STRUCTURE_ONLY" or check.get("planned_chapter_count") != 12
            or check.get("title") != book["title"] or not isinstance(rows, list) or len(rows) != 12
            or check.get("count_method") != "Unicode code points (offlineNoteCharacterCount)"
            or check.get("literary_quality_status") != "NOT_ASSESSED"
            or check.get("quality_approval") != "NOT_GRANTED"
            or check.get("formal_quality_approval") != "NOT_GRANTED"
            or not isinstance(length_reference, dict)
            or type(length_reference.get("min_han_characters")) is not int
            or length_reference["min_han_characters"] != 2500
            or type(length_reference.get("max_han_characters")) is not int
            or length_reference["max_han_characters"] != 3500
            or length_reference.get("advisory_only") is not True
            or not isinstance(check.get("han_count_method"), str) or not isinstance(check.get("notice"), str)):
        raise ValueError
    missing, saved_chars, han_total, seen = [], 0, 0, set()
    for row in rows:
        if (not isinstance(row, dict) or type(row.get("number")) is not int
                or row["number"] not in by_number or row["number"] in seen):
            raise ValueError
        seen.add(row["number"])
        chapter = by_number[row["number"]]
        body = chapter["body"]
        count = len(body)
        han_count = _han_count(body)
        has_body = bool(body.strip(TRIM_CHARS))
        length_status = ("BELOW_REFERENCE" if han_count < 2500 else
                         "ABOVE_REFERENCE" if han_count > 3500 else "WITHIN_REFERENCE")
        if (row.get("title") != chapter["title"] or row.get("has_body") is not has_body
                or not _count(row.get("saved_character_count")) or row["saved_character_count"] != count
                or not _count(row.get("han_character_count")) or row["han_character_count"] != han_count
                or row.get("length_reference_status") != length_status
                or row.get("saved_at") != chapter["saved_at"]):
            raise ValueError
        saved_chars += count
        han_total += han_count
        if not has_body:
            missing.append(row["number"])
    missing.sort()
    status = "INCOMPLETE" if missing else "READY_FOR_STRUCTURAL_HANDOFF"
    if (len(seen) != 12 or check.get("status") != status
            or not isinstance(check.get("missing_chapters"), list)
            or any(type(number) is not int for number in check["missing_chapters"])
            or check["missing_chapters"] != missing
            or not _count(check.get("missing_chapter_count")) or check["missing_chapter_count"] != len(missing)
            or not _count(check.get("saved_character_count")) or check["saved_character_count"] != saved_chars
            or not _count(check.get("total_saved_character_count")) or check["total_saved_character_count"] != saved_chars
            or not _count(check.get("total_han_character_count")) or check["total_han_character_count"] != han_total):
        raise ValueError
    return {"status": status, "check_type": "STRUCTURE_ONLY", "planned_chapter_count": 12,
            "saved_chapter_count": 12 - len(missing), "missing_chapter_count": len(missing),
            "saved_character_count": saved_chars, "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED"}

def validate_archive(path: Path) -> dict:
    try:
        return _validate(Path(path))
    except Exception:
        return _invalid()

def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    result = validate_archive(Path(args[0])) if len(args) == 1 else _invalid()
    try:
        sys.stdout.write(json.dumps(result, separators=(",", ":"), ensure_ascii=True) + "\n")
    except Exception:
        return 1
    return 0 if result["status"] != "INVALID_ARCHIVE" else 1

if __name__ == "__main__":
    raise SystemExit(main())
