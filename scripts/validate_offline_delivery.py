#!/usr/bin/env python3
"""Validate an offline-book-delivery.v1 ZIP without extracting or exposing content."""

import json
import io
import hashlib
import os
import struct
import stat
import sys
import tempfile
import zipfile
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path, PurePosixPath
from xml.parsers import expat
from xml.etree import ElementTree as ET

MAX_BYTES = 49 * 1024 * 1024
BOOK_MAX_BYTES = 16 * 1024 * 1024
RECEIPT_MAX_BYTES = 16 * 1024
READ_CHUNK_BYTES = 64 * 1024
MAX_XML_BYTES = 16 * 1024 * 1024
MAX_XML_ELEMENTS = 100_000
MAX_XML_DEPTH = 128
ZIP_EOCD = struct.Struct("<IHHHHIIH")
ZIP_CENTRAL_HEADER = struct.Struct("<IHHHHHHIIIHHHHHII")
ZIP_EOCD_SIGNATURE = 0x06054B50
ZIP_CENTRAL_SIGNATURE = 0x02014B50
ZIP_MAX_COMMENT_BYTES = 0xFFFF
ZIP_EOCD_BYTES = 22
NAMES = {"manuscript.txt", "manuscript.md", "book.json", "delivery-check.json"}
FULL_BUNDLE_NAMES = NAMES | {
    "manuscript.epub",
    "人物设定集.md",
    "全书连续性审读清单.md",
    "潮汐回声_十二章离线交付与连续性清单.md",
    "版本记录.md",
    "章节摘要.md",
    "设定·时间线·伏笔索引.md",
}
FULL_BUNDLE_TEXT_NAMES = FULL_BUNDLE_NAMES - NAMES - {"manuscript.epub"}
# Freeze Unicode 17.0.0 PropList.txt ranges to avoid runtime Unicode-version drift.
# Retain the existing full compatibility blocks alongside Unified_Ideograph.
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
TRIM_CHARS = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def _invalid():
    return {"status": "INVALID_ARCHIVE", "check_type": "STRUCTURE_ONLY", "planned_chapter_count": 12,
            "saved_chapter_count": 0, "missing_chapter_count": 0, "saved_character_count": 0,
            "literary_quality_status": "NOT_ASSESSED", "quality_approval": "NOT_GRANTED"}

SUMMARY_SCHEMA_VERSION = "offline-delivery-validation-summary.v1"
SUMMARY_NOTICE = "仅记录离线交付结构与回执快照校验结果，不代表小说成书、文学审校或正式质量批准。"
SUMMARY_RESULT_FIELDS = (
    "status",
    "check_type",
    "planned_chapter_count",
    "saved_chapter_count",
    "missing_chapter_count",
    "saved_character_count",
    "literary_quality_status",
    "quality_approval",
)

def _sha256(value):
    return hashlib.sha256(value).hexdigest()

def _receipt_snapshot(book):
    # Match savedBookReceiptSnapshot() and JSON.stringify property order in the
    # browser implementation. exported_at is intentionally excluded.
    title = book["title"].strip(TRIM_CHARS)
    chapters = sorted(book["chapters"], key=lambda row: row["number"])
    if any("saved_at" not in row for row in chapters):
        raise ValueError
    normalized = {
        "schema_version": "offline-book.v1",
        "title": title,
        "chapters": [
            {
                "number": row["number"],
                "title": row["title"],
                "body": row["body"],
                "saved_at": row.get("saved_at"),
            }
            for row in chapters
        ],
    }
    return json.dumps(normalized, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "strict")

def _validate_receipt(receipt_path, book):
    path = Path(receipt_path)
    if path.is_symlink() or not path.is_file() or path.stat().st_size > RECEIPT_MAX_BYTES:
        raise ValueError
    raw = path.read_bytes()
    if len(raw) > RECEIPT_MAX_BYTES:
        raise ValueError
    receipt = _json(raw)
    expected_keys = {
        "schema_version", "current_book_sha256", "source_archive_sha256",
        "candidate_archive_sha256", "companion_freshness_status", "candidate_status",
        "literary_quality_status", "quality_approval",
    }
    if (not isinstance(receipt, dict) or set(receipt) != expected_keys
            or receipt.get("schema_version") != "offline-candidate-provenance-receipt.v1"
            or receipt.get("companion_freshness_status") not in {"NOT_REASSESSED", "NOT_INCLUDED"}
            or receipt.get("candidate_status") != "CANDIDATE_FOR_AUTHOR_REVIEW"
            or receipt.get("literary_quality_status") != "NOT_ASSESSED"
            or receipt.get("quality_approval") != "NOT_GRANTED"):
        raise ValueError
    for key in ("current_book_sha256", "source_archive_sha256", "candidate_archive_sha256"):
        value = receipt.get(key)
        if not isinstance(value, str) or len(value) != 64 or any(char not in "0123456789abcdef" for char in value):
            raise ValueError
    if _sha256(_receipt_snapshot(book)) != receipt["current_book_sha256"]:
        raise ValueError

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
    count = 0
    for code_point in map(ord, value):
        for start, end in UNICODE_17_UNIFIED_IDEOGRAPH_AND_COMPATIBILITY_RANGES:
            if code_point < start:
                break
            if code_point <= end:
                count += 1
                break
    return count


def _safe_zip_name(name):
    path = PurePosixPath(name)
    return (
        bool(name)
        and not path.is_absolute()
        and len(path.parts) == 1
        and path.name == name
        and "\\" not in name
        and ":" not in name
        and not name.startswith(".")
    )


def _safe_epub_name(name):
    return (
        bool(name)
        and not name.startswith("/")
        and "\\" not in name
        and ":" not in name
        and not name.endswith("/")
        and all(part not in ("", ".", "..") for part in name.split("/"))
    )


def _preflight_zip_directory(source, *, max_entries):
    """Bound and count central records before zipfile allocates entry objects."""
    source.seek(0, io.SEEK_END)
    archive_size = source.tell()
    tail_size = min(archive_size, ZIP_EOCD_BYTES + ZIP_MAX_COMMENT_BYTES)
    source.seek(archive_size - tail_size)
    tail = source.read(tail_size)
    if len(tail) != tail_size or tail_size < ZIP_EOCD_BYTES:
        raise ValueError

    search_end = len(tail)
    end_record = None
    while True:
        marker = tail.rfind(b"PK\x05\x06", 0, search_end)
        if marker < 0:
            break
        if marker + ZIP_EOCD_BYTES <= len(tail):
            fields = ZIP_EOCD.unpack_from(tail, marker)
            (signature, disk_number, directory_disk, disk_entries, total_entries,
             directory_size, directory_offset, comment_size) = fields
            if (signature == ZIP_EOCD_SIGNATURE
                    and marker + ZIP_EOCD_BYTES + comment_size == len(tail)):
                end_record = (
                    archive_size - tail_size + marker,
                    disk_number,
                    directory_disk,
                    disk_entries,
                    total_entries,
                    directory_size,
                    directory_offset,
                    comment_size,
                )
                break
        search_end = marker

    if end_record is None:
        raise ValueError
    (end_offset, disk_number, directory_disk, disk_entries, total_entries,
     directory_size, directory_offset, comment_size) = end_record
    if (disk_number != 0 or directory_disk != 0 or disk_entries != total_entries
            or total_entries == 0 or total_entries > max_entries
            or comment_size != 0 or directory_offset + directory_size != end_offset
            or directory_size > end_offset or directory_offset > end_offset):
        raise ValueError

    # zipfile's central-directory walk follows the declared directory size,
    # so verify every fixed record before letting it build ZipInfo instances.
    source.seek(directory_offset)
    remaining = directory_size
    for _ in range(total_entries):
        if remaining < ZIP_CENTRAL_HEADER.size:
            raise ValueError
        raw_header = source.read(ZIP_CENTRAL_HEADER.size)
        if len(raw_header) != ZIP_CENTRAL_HEADER.size:
            raise ValueError
        values = ZIP_CENTRAL_HEADER.unpack(raw_header)
        (signature, _made_by, version_needed, _flags, _method, _mod_time, _mod_date,
         _crc, compressed_size, uncompressed_size, name_size, extra_size,
         item_comment_size, disk_start, _internal_attr, _external_attr,
         local_header_offset) = values
        record_size = ZIP_CENTRAL_HEADER.size + name_size + extra_size + item_comment_size
        if (signature != ZIP_CENTRAL_SIGNATURE or version_needed >= 45 or disk_start != 0
                or compressed_size == 0xFFFFFFFF or uncompressed_size == 0xFFFFFFFF
                or local_header_offset == 0xFFFFFFFF or record_size > remaining):
            raise ValueError
        source.seek(name_size + extra_size + item_comment_size, io.SEEK_CUR)
        remaining -= record_size
    if remaining != 0:
        raise ValueError
    source.seek(0)
    return total_entries


def _read_zip_contents(archive, entries, *, entry_limits=None):
    """Read supported ZIP members with bounded decompression and byte budgets."""
    entry_limits = {} if entry_limits is None else entry_limits
    contents = {}
    total = 0
    for entry in entries:
        if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise ValueError
        limit = entry_limits.get(entry.filename, MAX_BYTES)
        if entry.file_size > limit:
            raise ValueError
        data = bytearray()
        # ZipExtFile checks CRC as EOF is consumed. Bounded reads also keep a
        # forged uncompressed-size field from requesting one enormous buffer.
        with archive.open(entry, "r") as source:
            while True:
                chunk = source.read(READ_CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_BYTES or len(data) + len(chunk) > limit:
                    raise ValueError
                data.extend(chunk)
        if len(data) != entry.file_size:
            raise ValueError
        contents[entry.filename] = bytes(data)
    return contents


def _epub_xml(raw, *, allow_external_doctype=False):
    if len(raw) > MAX_XML_BYTES:
        raise ValueError

    depth = 0
    elements = 0

    def start_element(_name, _attributes):
        nonlocal depth, elements
        depth += 1
        elements += 1
        if depth > MAX_XML_DEPTH or elements > MAX_XML_ELEMENTS:
            raise ValueError

    def end_element(_name):
        nonlocal depth
        depth -= 1

    def start_doctype(_name, system_id, public_id, has_internal_subset):
        if not allow_external_doctype or has_internal_subset:
            raise ValueError

    def reject_entity(*_arguments):
        raise ValueError

    parser = expat.ParserCreate(encoding="UTF-8")
    parser.StartElementHandler = start_element
    parser.EndElementHandler = end_element
    parser.StartDoctypeDeclHandler = start_doctype
    parser.EntityDeclHandler = reject_entity
    parser.UnparsedEntityDeclHandler = reject_entity
    parser.ExternalEntityRefHandler = lambda *_arguments: 0
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    parser.Parse(raw, True)
    return ET.fromstring(raw)


@contextmanager
def _open_preflighted_zip(path, *, max_entries):
    """Preflight and parse a path through one stable file handle."""
    if hasattr(path, "read") and hasattr(path, "seek"):
        source = path
        source.seek(0)
        _preflight_zip_directory(source, max_entries=max_entries)
        source.seek(0)
        with zipfile.ZipFile(source) as archive:
            yield archive, source
        return
    with Path(path).open("rb") as source:
        _preflight_zip_directory(source, max_entries=max_entries)
        source.seek(0)
        with zipfile.ZipFile(source) as archive:
            yield archive, source


def _validate_epub(raw_epub, chapters):
    if len(raw_epub) > MAX_BYTES:
        raise ValueError
    epub_source = io.BytesIO(raw_epub)
    _preflight_zip_directory(epub_source, max_entries=256)
    with zipfile.ZipFile(epub_source) as epub:
        entries = epub.infolist()
        names = [entry.filename for entry in entries]
        if (
            not entries
            or len(entries) > 256
            or entries[0].filename != "mimetype"
            or entries[0].compress_type != zipfile.ZIP_STORED
            or len(names) != len(set(names))
            or epub.comment
            or any(
                not _safe_epub_name(entry.filename)
                or entry.is_dir()
                or stat.S_ISLNK(entry.external_attr >> 16)
                or entry.flag_bits & 0x1
                or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                for entry in entries
            )
            or sum(entry.file_size for entry in entries) > MAX_BYTES
        ):
            raise ValueError
        contents = _read_zip_contents(epub, entries)
        if contents.get("mimetype") != b"application/epub+zip":
            raise ValueError

        container = _epub_xml(contents["META-INF/container.xml"])
        rootfiles = [node for node in container.iter() if node.tag.endswith("rootfile")]
        if len(rootfiles) != 1:
            raise ValueError
        opf_path = rootfiles[0].attrib.get("full-path", "")
        opf_name = PurePosixPath(opf_path)
        if not opf_path or opf_name.is_absolute() or not _safe_epub_name(opf_path) or opf_path not in names:
            raise ValueError
        package = _epub_xml(contents[opf_path])
        manifests = [node for node in package.iter() if node.tag.endswith("manifest")]
        spines = [node for node in package.iter() if node.tag.endswith("spine")]
        if len(manifests) != 1 or len(spines) != 1:
            raise ValueError
        items = [node.attrib for node in manifests[0] if node.tag.endswith("item")]
        item_map = {item.get("id"): item for item in items if isinstance(item.get("id"), str)}
        if len(item_map) != len(items):
            raise ValueError

        chapter_ids = [f"chapter-{number:02d}" for number in range(1, 13)]
        manifest_chapters = [
            chapter_id
            for chapter_id in chapter_ids
            if chapter_id in item_map and item_map[chapter_id].get("media-type") == "application/xhtml+xml"
        ]
        spine_ids = [
            node.attrib.get("idref")
            for node in spines[0]
            if node.tag.endswith("itemref")
        ]
        if (manifest_chapters != chapter_ids
                or spine_ids not in (chapter_ids, ["title", *chapter_ids])
                or any(spine_id not in item_map for spine_id in spine_ids)):
            raise ValueError

        opf_parent = PurePosixPath(opf_path).parent
        for number, chapter_id in enumerate(chapter_ids, start=1):
            href = item_map[chapter_id].get("href", "")
            href_path = PurePosixPath(href)
            chapter_path = str(opf_parent / href_path)
            if (
                not href
                or href_path.is_absolute()
                or not _safe_epub_name(href)
                or not _safe_epub_name(chapter_path)
                or chapter_path not in names
            ):
                raise ValueError
            document = _epub_xml(contents[chapter_path], allow_external_doctype=True)
            prose = [
                node
                for node in document.iter()
                if node.tag.endswith("div") and node.attrib.get("class") == "prose"
            ]
            if len(prose) != 1 or "".join(prose[0].itertext()) != chapters[number]["body"]:
                raise ValueError


def _validate(path, receipt_path=None):
    if isinstance(path, (bytes, bytearray)):
        size = len(path)
        source = io.BytesIO(path)
    else:
        path = Path(path)
        size = path.stat().st_size
        if not path.is_file():
            raise ValueError
        source = path
    if size > MAX_BYTES:
        raise ValueError
    with _open_preflighted_zip(source, max_entries=11) as (archive, raw_file):
        entries = archive.infolist()
        names = {item.filename for item in entries}
        is_workbench_zip = len(entries) == 4 and names == NAMES
        is_full_bundle_zip = len(entries) == 11 and names == FULL_BUNDLE_NAMES
        if archive.comment or len(names) != len(entries) or not (is_workbench_zip or is_full_bundle_zip):
            raise ValueError
        total = 0
        for item in entries:
            if not _safe_zip_name(item.filename) or item.is_dir() or stat.S_ISLNK(item.external_attr >> 16) or item.comment:
                raise ValueError
            if is_workbench_zip and (
                item.filename not in NAMES or item.flag_bits != 0x0800
                or item.compress_type != zipfile.ZIP_STORED or item.file_size != item.compress_size
                or item.extra
            ):
                raise ValueError
            if is_full_bundle_zip and (
                item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or item.flag_bits & 0x1
            ):
                raise ValueError
            total += item.file_size
            if total > MAX_BYTES or (item.filename == "book.json" and item.file_size > BOOK_MAX_BYTES):
                raise ValueError

        if is_workbench_zip:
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
        contents = _read_zip_contents(archive, entries, entry_limits={"book.json": BOOK_MAX_BYTES})
    text_names = NAMES if is_workbench_zip else NAMES | FULL_BUNDLE_TEXT_NAMES
    for name in text_names:
        contents[name].decode("utf-8", "strict")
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
    rendered = [(chapter["title"].strip(TRIM_CHARS) or f"第{chapter['number']}章", chapter["body"]) for chapter in ordered]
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
    if is_full_bundle_zip:
        _validate_epub(contents["manuscript.epub"], by_number)
    if receipt_path is not None:
        _validate_receipt(receipt_path, book)
    return {"status": status, "check_type": "STRUCTURE_AND_RECEIPT_SNAPSHOT" if receipt_path is not None else "STRUCTURE_ONLY", "planned_chapter_count": 12,
            "saved_chapter_count": 12 - len(missing), "missing_chapter_count": len(missing),
            "saved_character_count": saved_chars, "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED"}

def validate_archive(path: Path | bytes, receipt_path: Path | None = None) -> dict:
    try:
        source = path if isinstance(path, (bytes, bytearray)) else Path(path)
        return _validate(source, receipt_path)
    except Exception:
        return _invalid()


def _archive_snapshot(path: Path) -> bytes:
    snapshot = bytearray()
    with Path(path).open("rb") as source:
        while len(snapshot) <= MAX_BYTES:
            remaining = MAX_BYTES + 1 - len(snapshot)
            chunk = source.read(min(READ_CHUNK_BYTES, remaining))
            if not chunk:
                return bytes(snapshot)
            snapshot.extend(chunk)
    raise ValueError


def _archive_sha256(snapshot: bytes) -> str:
    return hashlib.sha256(snapshot).hexdigest()


def _summary_payload(result: dict, archive_sha256: str) -> dict:
    return {
        "schema_version": SUMMARY_SCHEMA_VERSION,
        "archive_sha256": archive_sha256,
        **{field: result[field] for field in SUMMARY_RESULT_FIELDS},
        "notice": SUMMARY_NOTICE,
    }


def _write_summary(path: Path, result: dict, archive_sha256: str) -> bool:
    serialized = json.dumps(
        _summary_payload(result, archive_sha256),
        separators=(",", ":"),
        ensure_ascii=False,
    ) + "\n"
    destination = Path(path)
    descriptor = None
    temporary_path = None
    try:
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{destination.name}.", suffix=".tmp", dir=destination.parent
        )
        temporary_path = Path(temporary_name)
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as output:
            descriptor = None
            output.write(serialized)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary_path, destination)
        temporary_path.unlink()
        return True
    except Exception:
        if descriptor is not None:
            try:
                os.close(descriptor)
            except Exception:
                pass
        if temporary_path is not None:
            try:
                temporary_path.unlink()
            except Exception:
                pass
        return False


def _parse_args(args: list[str]):
    if not args:
        return None
    archive_path = Path(args[0])
    receipt_path = None
    summary_path = None
    index = 1
    while index < len(args):
        flag = args[index]
        if index + 1 >= len(args) or flag not in {"--receipt", "--summary-output"}:
            return None
        value = Path(args[index + 1])
        if flag == "--receipt":
            if receipt_path is not None:
                return None
            receipt_path = value
        elif summary_path is not None:
            return None
        else:
            summary_path = value
        index += 2
    return archive_path, receipt_path, summary_path

def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    parsed = _parse_args(args)
    archive_path, receipt_path, summary_path = parsed if parsed is not None else (None, None, None)
    result = _invalid()
    summary_saved = True
    if summary_path is not None and archive_path is not None:
        try:
            archive_snapshot = _archive_snapshot(archive_path)
            result = validate_archive(archive_snapshot, receipt_path)
            archive_sha256 = _archive_sha256(archive_snapshot)
        except Exception:
            summary_saved = False
            result = _invalid()
        else:
            summary_saved = _write_summary(summary_path, result, archive_sha256)
    elif archive_path is not None:
        result = validate_archive(archive_path, receipt_path)
    try:
        sys.stdout.write(json.dumps(result, separators=(",", ":"), ensure_ascii=True) + "\n")
    except Exception:
        return 1
    if not summary_saved:
        sys.stderr.write("无法保存核验摘要。\n")
        return 1
    return 0 if result["status"] != "INVALID_ARCHIVE" else 1

if __name__ == "__main__":
    raise SystemExit(main())
