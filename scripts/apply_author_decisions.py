#!/usr/bin/env python3
"""Apply explicit author decisions to a separate private offline candidate."""

import copy
import hashlib
import io
import json
import os
import shutil
import stat
import struct
import sys
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

if __package__:
    from . import validate_offline_delivery as validator
else:
    import validate_offline_delivery as validator


DECISIONS_SCHEMA = "author-decisions.v1"
RESULT_SCHEMA = "author-decision-result.v1"
ISSUE_IDS = tuple(f"C-{number:02d}" for number in range(1, 6))
RESOLUTIONS = {"UNDECIDED", "DEFER", "KEEP", "REPLACE_CHAPTER"}
DECISION_MAX_BYTES = 1024 * 1024
REPLACEMENT_MAX_BYTES = 16 * 1024 * 1024
WORKSPACE_ARCHIVE_MAX_BYTES = 82 * 1024 * 1024
WORKSPACE_README_MAX_BYTES = 16 * 1024
WORKSPACE_BASE_FILES = {"author-decisions.json", "source-index.json", "README.txt"}
WORKSPACE_REPLACEMENT_FILES = {f"replacement-{issue_id}.txt" for issue_id in ISSUE_IDS}
WORKSPACE_FILE_LIMITS = {
    # ZIP exports share the archive budget, while loose JSON stays capped at 1 MiB.
    "author-decisions.json": WORKSPACE_ARCHIVE_MAX_BYTES,
    "source-index.json": DECISION_MAX_BYTES,
    "README.txt": WORKSPACE_README_MAX_BYTES,
    **{name: REPLACEMENT_MAX_BYTES for name in WORKSPACE_REPLACEMENT_FILES},
}
WORKSPACE_LOCAL_HEADER = struct.Struct("<IHHHHHIIIHH")
HANDOFF_SCHEMA = "offline-candidate-handoff.v1"
HANDOFF_FILES = ("candidate.zip", "decision-result.json", "candidate-status.json", "README.txt")
HANDOFF_CANDIDATE_FILES = ("book.json", "delivery-check.json", "manuscript.md", "manuscript.txt")
def _summary(status, decisions=(), changed_count=0):
    return {
        "status": status,
        "decision_count": len(decisions),
        "changed_chapter_count": changed_count,
        "undecided_count": sum(item["resolution"] == "UNDECIDED" for item in decisions),
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
    }


def _sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def _body_hash(body):
    return _sha256(body.encode("utf-8", "strict"))


def _json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def _regular_bytes(path, limit):
    metadata = path.lstat()
    if (not stat.S_ISREG(metadata.st_mode) or path.is_symlink()
            or getattr(metadata, "st_file_attributes", 0) & 0x400
            or metadata.st_size > limit):
        raise ValueError
    with path.open("rb") as source:
        opened = os.fstat(source.fileno())
        if (not stat.S_ISREG(opened.st_mode)
                or (metadata.st_dev, metadata.st_ino) != (opened.st_dev, opened.st_ino)):
            raise ValueError
        raw = source.read(limit + 1)
        if len(raw) > limit:
            raise ValueError
    return raw


def _write_private(path, raw):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    with os.fdopen(descriptor, "wb") as destination:
        destination.write(raw)


def _load_source(path, scratch_parent):
    raw = _regular_bytes(path, validator.MAX_BYTES)
    with tempfile.TemporaryDirectory(prefix=".author-decision-source-", dir=scratch_parent) as temporary:
        snapshot = Path(temporary) / "source.zip"
        _write_private(snapshot, raw)
        result = validator.validate_archive(snapshot)
        if result["status"] == "INVALID_ARCHIVE":
            raise ValueError
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            book = validator._json(archive.read("book.json"))
            check = validator._json(archive.read("delivery-check.json"))
            source_names = tuple(item.filename for item in archive.infolist())
    chapters = {chapter["number"]: chapter for chapter in book["chapters"]}
    if sorted(chapters) != list(range(1, 13)):
        raise ValueError
    return raw, book, check, chapters, source_names


def _overlaps(first, second):
    return first == second or first in second.parents or second in first.parents


def _new_output(path, inputs):
    if os.path.lexists(path):
        raise ValueError
    output = path.resolve()
    if (not output.parent.is_dir() or os.path.lexists(output)
            or any(_overlaps(output, item.resolve()) for item in inputs)):
        raise ValueError
    return output


def _publish(output, files):
    temporary = Path(tempfile.mkdtemp(prefix=".author-decisions-", dir=output.parent))
    try:
        for name, raw in files.items():
            _write_private(temporary / name, raw)
        if os.path.lexists(output):
            raise ValueError
        temporary.rename(output)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def _prepare(source_path, output_path):
    output = _new_output(output_path, [source_path])
    raw, _book, _check, chapters, _source_names = _load_source(source_path, output.parent)
    decisions = [{
        "issue_id": issue_id,
        "resolution": "UNDECIDED",
        "chapter_number": None,
        "expected_body_sha256": None,
        "replacement_file": None,
        "author_note": "",
    } for issue_id in ISSUE_IDS]
    envelope = {
        "schema_version": DECISIONS_SCHEMA,
        "source_archive_sha256": _sha256(raw),
        "decisions": decisions,
    }
    index = [{"chapter_number": number, "body_sha256": _body_hash(chapters[number]["body"])}
             for number in range(1, 13)]
    _publish(output, {"author-decisions.json": _json_bytes(envelope), "source-index.json": _json_bytes(index)})
    return _summary("DECISIONS_PREPARED", decisions)


def _validate_source_index(raw, chapters):
    index = validator._json(raw)
    if not isinstance(index, list) or len(index) != 12:
        raise ValueError
    for number, row in enumerate(index, start=1):
        if (not isinstance(row, dict) or set(row) != {"chapter_number", "body_sha256"}
                or type(row.get("chapter_number")) is not int or row["chapter_number"] != number
                or row.get("body_sha256") != _body_hash(chapters[number]["body"])):
            raise ValueError


def _replacement_path(value, decisions_path):
    if (not isinstance(value, str) or not value or ".." in value
            or any(character in value for character in '/\\:<>"|?*')
            or any(ord(character) < 32 for character in value)
            or value != value.strip() or value.endswith(".")
            or Path(value).name != value or Path(value).suffix.lower() != ".txt"):
        raise ValueError
    path = decisions_path.parent / value
    if path.is_symlink() or path.resolve().parent != decisions_path.parent.resolve():
        raise ValueError
    return path


def _load_decisions(raw, source_hash, chapters, read_replacement):
    envelope = validator._json(raw)
    if (not isinstance(envelope, dict) or envelope.get("schema_version") != DECISIONS_SCHEMA
            or envelope.get("source_archive_sha256") != source_hash):
        raise ValueError
    rows = envelope.get("decisions")
    if not isinstance(rows, list) or len(rows) != len(ISSUE_IDS):
        raise ValueError
    by_issue, replacements = {}, {}
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get("issue_id"), str)
                or row["issue_id"] not in ISSUE_IDS or row["issue_id"] in by_issue
                or not isinstance(row.get("resolution"), str) or row["resolution"] not in RESOLUTIONS
                or not isinstance(row.get("author_note"), str)):
            raise ValueError
        by_issue[row["issue_id"]] = row
        if row["resolution"] != "REPLACE_CHAPTER":
            if any(row.get(field) is not None for field in
                   ("chapter_number", "expected_body_sha256", "replacement_file")):
                raise ValueError
            continue
        number = row.get("chapter_number")
        if (type(number) is not int or number not in range(1, 13) or number == 3
                or number in replacements
                or row.get("expected_body_sha256") != _body_hash(chapters[number]["body"])):
            raise ValueError
        body = read_replacement(row).decode("utf-8", "strict")
        if (not body.strip(validator.TRIM_CHARS)
                or _body_hash(body) == row["expected_body_sha256"]):
            raise ValueError
        replacements[number] = body
    return [by_issue[issue_id] for issue_id in ISSUE_IDS], replacements


def _candidate_book(book, replacements, saved_at):
    candidate = copy.deepcopy(book)
    candidate["exported_at"] = saved_at
    candidate["chapters"] = sorted(candidate["chapters"], key=lambda chapter: chapter["number"])
    for chapter in candidate["chapters"]:
        if chapter["number"] in replacements:
            chapter["body"] = replacements[chapter["number"]]
            chapter["saved_at"] = saved_at
    return candidate


def _candidate_check(book):
    rows = []
    for chapter in book["chapters"]:
        body = chapter["body"]
        han_count = validator._han_count(body)
        rows.append({
            "number": chapter["number"],
            "title": chapter["title"],
            "has_body": bool(body.strip(validator.TRIM_CHARS)),
            "saved_character_count": len(body),
            "han_character_count": han_count,
            "length_reference_status": ("BELOW_REFERENCE" if han_count < 2500 else
                                        "ABOVE_REFERENCE" if han_count > 3500 else "WITHIN_REFERENCE"),
            "saved_at": chapter["saved_at"],
        })
    missing = [row["number"] for row in rows if not row["has_body"]]
    character_count = sum(row["saved_character_count"] for row in rows)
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
        "total_han_character_count": sum(row["han_character_count"] for row in rows),
        "han_count_method": "Unicode CJK unified and compatibility ideograph names",
        "chapter_length_reference": {"min_han_characters": 2500, "max_han_characters": 3500, "advisory_only": True},
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
        "formal_quality_approval": "NOT_GRANTED",
        "notice": "仅结构检查；作者决定应用不代表文学审校或质量批准。",
    }


class _Utf8ZipInfo(zipfile.ZipInfo):
    def _encodeFilenameFlags(self):
        return self.filename.encode("utf-8"), self.flag_bits | 0x0800


def _candidate_archive(book, scratch_parent):
    rendered = [(chapter["title"].strip(validator.TRIM_CHARS) or f"第{chapter['number']}章", chapter["body"])
                for chapter in book["chapters"]]
    text = f"{book['title']}\n\n本机工作稿\n\n" + "\n\n\n".join(f"{title}\n\n{body}" for title, body in rendered)
    markdown = f"# {book['title']}\n\n本机工作稿\n\n" + "\n\n".join(f"## {title}\n\n{body}" for title, body in rendered)
    files = {
        "book.json": _json_bytes(book),
        "manuscript.txt": text.encode("utf-8", "strict"),
        "manuscript.md": markdown.encode("utf-8", "strict"),
        "delivery-check.json": _json_bytes(_candidate_check(book)),
    }
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_STORED) as archive:
        for name, raw in files.items():
            entry = _Utf8ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_STORED
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o600) << 16
            archive.writestr(entry, raw)
    raw = stream.getvalue()
    with tempfile.TemporaryDirectory(prefix=".author-decision-candidate-", dir=scratch_parent) as temporary:
        snapshot = Path(temporary) / "candidate.zip"
        _write_private(snapshot, raw)
        if validator.validate_archive(snapshot)["status"] == "INVALID_ARCHIVE":
            raise ValueError
    return raw


def _candidate_handoff_status(source_archive_type, source_hash, candidate_hash, companion_names):
    return {
        "schema_version": HANDOFF_SCHEMA,
        "status": "CANDIDATE_FOR_AUTHOR_REVIEW",
        "source_archive_type": source_archive_type,
        "source_archive_sha256": source_hash,
        "candidate_archive_sha256": candidate_hash,
        "candidate_file_names": list(HANDOFF_CANDIDATE_FILES),
        "source_companion_files_not_in_candidate": list(companion_names),
        "companion_freshness_status": "NOT_REASSESSED" if companion_names else "NOT_INCLUDED",
        "check_type": "STRUCTURE_ONLY",
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
        "formal_quality_approval": "NOT_GRANTED",
        "next_action": (
            "请在本机审阅候选；重新生成并复核相关 EPUB、连续性清单、章节摘要和设定资料。"
            "完成独立文学审校和正式质量评估前，本候选不构成批准稿。"
        ),
    }


def _candidate_handoff_readme():
    return (
        "作者决定生成的章节候选交接包\n\n"
        "1. 解压本包。\n"
        "2. 在浏览器打开 /offline-writing，导入其中的 candidate.zip，恢复为独立本机副本。\n"
        "3. 打开副本检查章节，并在需要时明确保存，再从工作台重新生成 EPUB。\n"
        "4. 查看 candidate-status.json。来源包中的连续性清单、摘要、设定资料或旧 EPUB 未随候选更新，须人工复核并按需要重建。\n\n"
        "本包只完成结构检查。它不代表文学审校、正式质量批准或最终验收；候选也不会自动更新正式项目章节。\n"
    ).encode("utf-8")


def _candidate_handoff_archive(files):
    if tuple(files) != HANDOFF_FILES:
        raise ValueError
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_STORED) as archive:
        for name in HANDOFF_FILES:
            entry = _Utf8ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_STORED
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o600) << 16
            archive.writestr(entry, files[name])
    return stream.getvalue()


def _load_workspace_zip(path, source_hash, chapters):
    raw = _regular_bytes(path, WORKSPACE_ARCHIVE_MAX_BYTES)
    source = io.BytesIO(raw)
    validator._preflight_zip_directory(source, max_entries=len(WORKSPACE_FILE_LIMITS))
    with zipfile.ZipFile(source, "r") as archive:
        entries = archive.infolist()
        if archive.comment or not 3 <= len(entries) <= len(WORKSPACE_FILE_LIMITS):
            raise ValueError
        by_name = {}
        expected_offset = 0
        # The web writer lays out contiguous Store records. Match each local
        # header to the central directory before reading any member contents.
        for entry in entries:
            name = entry.filename
            file_type = stat.S_IFMT(entry.external_attr >> 16)
            if (name not in WORKSPACE_FILE_LIMITS or name in by_name
                    or entry.orig_filename != name
                    or entry.comment or entry.extra
                    or file_type not in (0, stat.S_IFREG) or entry.external_attr & 0x410
                    or entry.compress_type != zipfile.ZIP_STORED
                    or entry.flag_bits != 0x0800 or entry.extract_version >= 45
                    or entry.file_size != entry.compress_size
                    or entry.file_size > WORKSPACE_FILE_LIMITS[name]
                    or entry.header_offset != expected_offset):
                raise ValueError

            name_bytes = name.encode("utf-8", "strict")
            if len(raw) - entry.header_offset < WORKSPACE_LOCAL_HEADER.size:
                raise ValueError
            (signature, _version, flags, method, _time, _date, checksum,
             compressed_size, uncompressed_size, name_size, extra_size) = (
                WORKSPACE_LOCAL_HEADER.unpack_from(raw, entry.header_offset)
            )
            name_start = entry.header_offset + WORKSPACE_LOCAL_HEADER.size
            data_start = name_start + name_size + extra_size
            data_end = data_start + compressed_size
            if (signature != 0x04034B50 or flags != 0x0800
                    or method != zipfile.ZIP_STORED or checksum != entry.CRC
                    or compressed_size != entry.compress_size
                    or uncompressed_size != entry.file_size
                    or name_size != len(name_bytes) or extra_size != 0
                    or data_end > archive.start_dir
                    or raw[name_start:name_start + name_size] != name_bytes):
                raise ValueError
            expected_offset = data_end
            by_name[name] = entry

        if (expected_offset != archive.start_dir
                or not WORKSPACE_BASE_FILES.issubset(by_name)):
            raise ValueError

        def read_member(name):
            entry = by_name[name]
            # ZipFile validates each member's CRC as it is read.
            content = archive.read(entry)
            if len(content) != entry.file_size:
                raise ValueError
            return content

        replacement_names = set()

        def read_replacement(row):
            name = f"replacement-{row['issue_id']}.txt"
            if row.get("replacement_file") != name or name not in by_name:
                raise ValueError
            replacement_names.add(name)
            return read_member(name)

        read_member("README.txt").decode("utf-8", "strict")
        _validate_source_index(read_member("source-index.json"), chapters)
        decisions, replacements = _load_decisions(
            read_member("author-decisions.json"), source_hash, chapters, read_replacement
        )
        if by_name.keys() != WORKSPACE_BASE_FILES | replacement_names:
            raise ValueError
    return decisions, replacements


def _apply(source_path, workspace_path, output_path):
    workspace_is_zip = workspace_path.suffix.lower() == ".zip"
    inputs = [source_path, workspace_path]
    if not workspace_is_zip:
        source_index_path = workspace_path.parent / "source-index.json"
        inputs.append(source_index_path)
    # Validate the requested destination before creating any scratch files or
    # reading source contents, and repeat the check with any loose replacements.
    output = _new_output(output_path, inputs)
    raw, book, _check, chapters, source_names = _load_source(source_path, output.parent)
    source_hash = _sha256(raw)
    if workspace_is_zip:
        decisions, replacements = _load_workspace_zip(workspace_path, source_hash, chapters)
    else:
        def read_replacement(row):
            path = _replacement_path(row.get("replacement_file"), workspace_path)
            inputs.append(path)
            return _regular_bytes(path, REPLACEMENT_MAX_BYTES)

        _validate_source_index(_regular_bytes(source_index_path, DECISION_MAX_BYTES), chapters)
        decisions, replacements = _load_decisions(
            _regular_bytes(workspace_path, DECISION_MAX_BYTES), source_hash, chapters, read_replacement
        )
    output = _new_output(output_path, inputs)
    changed = [{
        "chapter_number": number,
        "before_body_sha256": _body_hash(chapters[number]["body"]),
        "after_body_sha256": _body_hash(replacements[number]),
        "before_character_count": len(chapters[number]["body"]),
        "after_character_count": len(replacements[number]),
        "before_han_character_count": validator._han_count(chapters[number]["body"]),
        "after_han_character_count": validator._han_count(replacements[number]),
    } for number in sorted(replacements)]
    status = "CANDIDATE_CREATED" if replacements else "DECISIONS_RECORDED"
    result = {
        "schema_version": RESULT_SCHEMA,
        "status": status,
        "check_type": "STRUCTURE_ONLY",
        "source_archive_sha256": source_hash,
        "candidate_archive_sha256": None,
        "decisions": [{"issue_id": item["issue_id"], "resolution": item["resolution"],
                       "chapter_number": item.get("chapter_number")} for item in decisions],
        "changed_chapters": changed,
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
    }
    files = {}
    if replacements:
        saved_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        candidate = _candidate_archive(_candidate_book(book, replacements, saved_at), output.parent)
        files["candidate.zip"] = candidate
        result["candidate_archive_sha256"] = _sha256(candidate)
    files["decision-result.json"] = _json_bytes(result)
    if replacements:
        source_name_set = set(source_names)
        if source_name_set == validator.NAMES:
            source_archive_type = "FOUR_FILE_WORKBENCH"
        elif source_name_set == validator.FULL_BUNDLE_NAMES:
            source_archive_type = "ELEVEN_FILE_FULL_BUNDLE"
        else:
            raise ValueError
        companion_names = tuple(sorted(source_name_set - validator.NAMES))
        handoff_status = _candidate_handoff_status(
            source_archive_type,
            source_hash,
            result["candidate_archive_sha256"],
            companion_names,
        )
        candidate_status = _json_bytes(handoff_status)
        readme = _candidate_handoff_readme()
        files["candidate-status.json"] = candidate_status
        files["README.txt"] = readme
        handoff_files = {
            "candidate.zip": candidate,
            "decision-result.json": files["decision-result.json"],
            "candidate-status.json": candidate_status,
            "README.txt": readme,
        }
        files["candidate-handoff.zip"] = _candidate_handoff_archive(handoff_files)
    _publish(output, files)
    return _summary(status, decisions, len(changed))


def _validate_handoff(path):
    """Validate an outer candidate handoff without extracting or exposing content."""
    path = Path(path)
    if not path.is_file() or path.stat().st_size > WORKSPACE_ARCHIVE_MAX_BYTES:
        raise ValueError
    with zipfile.ZipFile(path, "r") as archive:
        infos = archive.infolist()
        if tuple(info.filename for info in infos) != HANDOFF_FILES or len({info.filename for info in infos}) != len(HANDOFF_FILES):
            raise ValueError
        for info in infos:
            if info.is_dir() or info.flag_bits != 0x0800 or info.compress_type != zipfile.ZIP_STORED or info.extra or info.comment:
                raise ValueError
        candidate_raw = archive.read("candidate.zip")
        result_raw = archive.read("decision-result.json")
        status_raw = archive.read("candidate-status.json")
        if not archive.read("README.txt"):
            raise ValueError
    with tempfile.TemporaryDirectory(prefix=".author-handoff-", dir=path.parent) as temporary:
        candidate_path = Path(temporary) / "candidate.zip"
        _write_private(candidate_path, candidate_raw)
        candidate_result = validator.validate_archive(candidate_path)
    if candidate_result.get("status") != "READY_FOR_STRUCTURAL_HANDOFF":
        raise ValueError
    result = validator._json(result_raw)
    status = validator._json(status_raw)
    if (not isinstance(result, dict) or result.get("status") != "CANDIDATE_CREATED"
            or result.get("check_type") != "STRUCTURE_ONLY"
            or result.get("literary_quality_status") != "NOT_ASSESSED"
            or result.get("quality_approval") != "NOT_GRANTED"):
        raise ValueError
    if (not isinstance(status, dict) or status.get("schema_version") != HANDOFF_SCHEMA
            or status.get("status") != "CANDIDATE_FOR_AUTHOR_REVIEW"
            or status.get("check_type") != "STRUCTURE_ONLY"
            or status.get("literary_quality_status") != "NOT_ASSESSED"
            or status.get("quality_approval") != "NOT_GRANTED"
            or status.get("formal_quality_approval") != "NOT_GRANTED"):
        raise ValueError
    if status.get("candidate_archive_sha256") != _sha256(candidate_raw) or result.get("candidate_archive_sha256") != _sha256(candidate_raw):
        raise ValueError
    return True


def _verify_output(output_path):
    output = Path(output_path)
    result_path = output / "decision-result.json"
    if not result_path.is_file():
        raise ValueError
    result = validator._json(_regular_bytes(result_path, DECISION_MAX_BYTES))
    if result.get("status") == "DECISIONS_RECORDED":
        return "DECISIONS_RECORDED_NO_CANDIDATE_QUALITY_NOT_GRANTED"
    if result.get("status") != "CANDIDATE_CREATED":
        raise ValueError
    _validate_handoff(output / "candidate-handoff.zip")
    return "CANDIDATE_STRUCTURALLY_CHECKED_QUALITY_NOT_GRANTED"


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    try:
        if len(args) == 3 and args[0] == "prepare":
            result = _prepare(Path(args[1]), Path(args[2]))
        elif len(args) == 4 and args[0] == "apply":
            result = _apply(Path(args[1]), Path(args[2]), Path(args[3]))
        elif len(args) == 2 and args[0] == "verify-output":
            result = {"status": _verify_output(Path(args[1]))}
        else:
            raise ValueError
        exit_code = 0
    except Exception:
        result = _summary("INVALID_DECISIONS")
        exit_code = 1
    try:
        sys.stdout.write(json.dumps(result, ensure_ascii=True, separators=(",", ":")) + "\n")
    except Exception:
        return 1
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
