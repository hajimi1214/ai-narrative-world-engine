#!/usr/bin/env python3
"""Check author review records locally without exposing the underlying content."""

import csv
import hashlib
import io
import json
import re
import sys
from pathlib import Path

if __package__:
    from . import validate_offline_delivery as delivery_validator
else:
    import validate_offline_delivery as delivery_validator


MAX_LEDGER_BYTES = 1024 * 1024
CHECKLIST_NAME = "全书连续性审读清单.md"
HEADERS = (
    "item_id", "checklist_sha256", "checklist_line", "review_status",
    "author_decision", "evidence_source", "affected_chapter",
    "revision_applied", "follow_up",
)
ITEM_IDS = tuple(f"C-{number:02d}" for number in range(1, 6))
NUMBERED_ITEM = re.compile(r"^\s*\d+[.、)]\s+")


def _result(status, closed=0, pending=0, *, bound=False):
    return {
        "status": status,
        "check_type": "CONTINUITY_REVIEW_LEDGER_ONLY",
        "planned_item_count": 5,
        "closed_item_count": closed,
        "pending_item_count": pending,
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
        "checklist_bound": bound,
    }


def _checklist_binding(archive_path):
    result = delivery_validator.validate_archive(archive_path)
    if result["status"] not in ("READY_FOR_STRUCTURAL_HANDOFF", "INCOMPLETE"):
        raise ValueError

    # The canonical validator also accepts four-file backups; review records
    # require the full candidate and its exact continuity checklist instead.
    with delivery_validator._open_preflighted_zip(archive_path, max_entries=11) as (archive, source):
        source.seek(0, io.SEEK_END)
        if source.tell() > delivery_validator.MAX_BYTES:
            raise ValueError
        entries = archive.infolist()
        if (len(entries) != 11
                or {entry.filename for entry in entries} != delivery_validator.FULL_BUNDLE_NAMES):
            raise ValueError
        entry = archive.getinfo(CHECKLIST_NAME)
        raw = delivery_validator._read_zip_contents(
            archive, [entry], entry_limits={CHECKLIST_NAME: delivery_validator.MAX_BYTES},
        )[CHECKLIST_NAME]

    digest = hashlib.sha256(raw).hexdigest()
    lines = [
        number
        for number, line in enumerate(raw.decode("utf-8-sig", "strict").splitlines(), start=1)
        if NUMBERED_ITEM.match(line) and "待作者核实" in line
    ]
    if len(lines) != len(ITEM_IDS):
        raise ValueError
    return digest, dict(zip(ITEM_IDS, lines))


def _read_ledger(ledger_path):
    with Path(ledger_path).open("rb") as source:
        raw = source.read(MAX_LEDGER_BYTES + 1)
    if len(raw) > MAX_LEDGER_BYTES:
        raise ValueError
    reader = csv.reader(io.StringIO(raw.decode("utf-8-sig", "strict"), newline=""), strict=True)
    if tuple(next(reader, ())) != HEADERS:
        raise ValueError
    rows = {}
    for values in reader:
        if len(values) != len(HEADERS) or len(rows) >= len(ITEM_IDS):
            raise ValueError
        row = dict(zip(HEADERS, values))
        item_id = row["item_id"]
        if item_id not in ITEM_IDS or item_id in rows:
            raise ValueError
        rows[item_id] = row
    if set(rows) != set(ITEM_IDS):
        raise ValueError
    return rows


def validate_ledger(archive_path: Path, ledger_path: Path) -> dict:
    """Return fixed statuses/counts only; a closed ledger never grants approval."""
    try:
        digest, expected_lines = _checklist_binding(Path(archive_path))
        rows = _read_ledger(ledger_path)
        closed = 0
        for item_id in ITEM_IDS:
            row = rows[item_id]
            if (not re.fullmatch(r"[0-9a-fA-F]{64}", row["checklist_sha256"])
                    or row["checklist_sha256"].lower() != digest
                    or row["checklist_line"] != str(expected_lines[item_id])):
                raise ValueError
            status = row["review_status"]
            if status == "作者确认关闭":
                if (not row["author_decision"].strip(delivery_validator.TRIM_CHARS)
                        or not row["evidence_source"].strip(delivery_validator.TRIM_CHARS)):
                    raise ValueError
                closed += 1
            elif status != "待作者审阅":
                raise ValueError
        pending = len(ITEM_IDS) - closed
        return _result(
            "PENDING_AUTHOR_REVIEW" if pending else "AUTHOR_REVIEW_RECORDED_NOT_APPROVED",
            closed, pending, bound=True,
        )
    except Exception:
        return _result("INVALID_REVIEW_INPUT")


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    result = validate_ledger(args[0], args[1]) if len(args) == 2 else _result("INVALID_REVIEW_INPUT")
    try:
        sys.stdout.write(json.dumps(result, separators=(",", ":"), ensure_ascii=True) + "\n")
    except Exception:
        return 1
    return 1 if result["status"] == "INVALID_REVIEW_INPUT" else 0


if __name__ == "__main__":
    raise SystemExit(main())
