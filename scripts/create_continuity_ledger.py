#!/usr/bin/env python3
"""Create an empty, source-bound continuity review ledger without exposing content."""

from __future__ import annotations

import csv
import io
import json
import sys
from pathlib import Path

if __package__:
    from . import validate_continuity_ledger as ledger_validator
else:
    import validate_continuity_ledger as ledger_validator


def create_template(archive_path: Path, output_path: Path) -> dict:
    """Create a blank five-item ledger bound to the candidate checklist."""
    created = False
    try:
        digest, expected_lines = ledger_validator._checklist_binding(Path(archive_path))
        output = Path(output_path)
        if not output.parent.is_dir():
            raise ValueError
        buffer = io.StringIO(newline="")
        writer = csv.writer(buffer, lineterminator="\n")
        writer.writerow(ledger_validator.HEADERS)
        for issue_id in ledger_validator.ITEM_IDS:
            writer.writerow((
                issue_id, digest, str(expected_lines[issue_id]), "待作者审阅",
                "", "", "", "否", "",
            ))
        with output.open("x", encoding="utf-8-sig", newline="") as stream:
            created = True
            stream.write(buffer.getvalue())
        return {
            "status": "LEDGER_TEMPLATE_CREATED",
            "check_type": "CONTINUITY_REVIEW_LEDGER_TEMPLATE",
            "item_count": len(ledger_validator.ITEM_IDS),
            "pending_author_review_count": len(ledger_validator.ITEM_IDS),
            "checklist_bound": True,
            "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED",
        }
    except Exception:
        if created:
            try:
                Path(output_path).unlink()
            except OSError:
                pass
        return {
            "status": "LEDGER_TEMPLATE_NOT_CREATED",
            "check_type": "CONTINUITY_REVIEW_LEDGER_TEMPLATE",
            "item_count": 0,
            "pending_author_review_count": 0,
            "checklist_bound": False,
            "literary_quality_status": "NOT_ASSESSED",
            "quality_approval": "NOT_GRANTED",
        }


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    result = create_template(Path(args[0]), Path(args[1])) if len(args) == 2 else {
        "status": "LEDGER_TEMPLATE_NOT_CREATED",
        "check_type": "CONTINUITY_REVIEW_LEDGER_TEMPLATE",
        "item_count": 0,
        "pending_author_review_count": 0,
        "checklist_bound": False,
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
    }
    sys.stdout.write(json.dumps(result, separators=(",", ":"), ensure_ascii=True) + "\n")
    return 0 if result["status"] == "LEDGER_TEMPLATE_CREATED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
