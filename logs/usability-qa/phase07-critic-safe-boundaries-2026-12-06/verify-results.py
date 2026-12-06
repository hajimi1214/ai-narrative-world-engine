"""Verify synthetic browser evidence without importing the application."""

import hashlib
import json
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path


QA = Path(__file__).resolve().parent
ROOT = QA.parents[2]
WIDTHS = [320, 390, 768, 1024, 1440, 1920]
checks = []


def check(name, condition):
    checks.append({"name": name, "passed": bool(condition)})


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def read_cli_result(filename):
    text = (QA / filename).read_text(encoding="utf-8-sig")
    match = re.search(r"### Result\s*\n([^\n]+)", text)
    if not match:
        raise AssertionError(f"No result in {filename}")
    value = json.loads(match.group(1))
    return json.loads(value) if isinstance(value, str) else value


def no_overflow(name, rows, document_key, body_key):
    check(f"{name}.widths", [row["width"] for row in rows] == WIDTHS)
    for row in rows:
        width = row["width"]
        check(f"{name}.{width}.document_width", row[document_key] == width)
        check(f"{name}.{width}.body_width", row[body_key] == width)


library = read_cli_result("library-wizard-cli.log")
reader = read_cli_result("chapter-reader-editor-cli.log")
states = read_cli_result("chapter-editor-states-readback-cli.log")
for filename, result in [
    ("library-wizard-result.json", library),
    ("chapter-reader-editor-result.json", reader),
    ("chapter-editor-states-result.json", states),
]:
    (QA / filename).write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

check("wizard.project_not_submitted", library["project_submitted"] is False)
no_overflow("library", library["library"], "document", "body")
for row in library["library"]:
    check(f"library.{row['width']}.offscreen_controls", row["visibleOffscreenControls"] == 0)
no_overflow("wizard", library["wizard"], "document", "body")
for row in library["wizard"]:
    for key in ["visible", "fitsViewportWidth", "submitVisible"]:
        check(f"wizard.{row['width']}.{key}", row[key] is True)
no_overflow("reader", reader["reader"], "document", "body")
for row in reader["reader"]:
    for key in ["readerVisible", "editActionVisible"]:
        check(f"reader.{row['width']}.{key}", row[key] is True)
no_overflow("editor", reader["editor"], "document", "body")
for row in reader["editor"]:
    check(f"editor.{row['width']}.content_length", row["textLength"] == 11340)
    for key in ["textareaWidthMatches", "saveActionVisible"]:
        check(f"editor.{row['width']}.{key}", row[key] is True)
check("reader.zero_write_requests", reader["write_requests"] == 0)
for key in ["opened", "escape_closed_and_focus_restored"]:
    check(f"navigation.320.{key}", reader["mobile_navigation"][key] is True)

for group in ["readerViewports", "editorViewports", "navigation"]:
    no_overflow(f"states.{group}", states[group], "pageWidth", "bodyWidth")
for row in states["readerViewports"]:
    check(f"states.reader.{row['width']}.visible", row["readerVisible"] is True and row["editActionVisible"] is True)
for row in states["editorViewports"]:
    check(f"states.editor.{row['width']}.visible", row["saveVisible"] is True and row["textLength"] == 11340)
loading = states["loading"]
check("states.loading", loading["width"] == 320 and loading["visible"] is True and loading["pageWidth"] == 320 and loading["bodyWidth"] == 320)
for group in ["errorState", "cancelDismiss", "cancelAccept", "saveLoading", "saveFailure"]:
    for key, value in states[group].items():
        check(f"states.{group}.{key}", value is True)
for key, label in [("cancel", "取消修改"), ("save", "保存工作稿")]:
    focus = states["keyboardFocus"][key]
    check(f"states.keyboard.{key}.label", focus["focusedControl"] == label)
    check(f"states.keyboard.{key}.visible", focus["visible"] is True)
    check(f"states.keyboard.{key}.outline", focus["outlineStyle"] == "solid")
for row in states["navigation"]:
    width = row["width"]
    if width <= 900:
        for key in ["menuVisible", "opened", "closedByToggle", "closedByBackdrop"]:
            check(f"states.navigation.{width}.{key}", row[key] is True)
    else:
        check(f"states.navigation.{width}.desktop", row["menuVisible"] is False and all(row[key] is None for key in ["opened", "closedByToggle", "closedByBackdrop"]))
check("states.save_retry", states["saveRetry"] == {"calls": 2, "editorClosed": True, "successVisible": True})
check("states.intercepted_statuses", states["writerEditResponseStatuses"] == [503, 200])
check("states.provider_disabled", states["providerDisabled"] is True)
check("states.writer_intercepted", states["writerEditIntercepted"] is True)

with sqlite3.connect((QA / "synthetic.sqlite").as_uri() + "?mode=ro", uri=True) as database:
    project_count = database.execute("SELECT COUNT(*) FROM projects").fetchone()[0]
check("synthetic_database.no_project_created", project_count == 0)
cleanup = read_json(QA / "cleanup-result.json")
check("cleanup.ports_clear", cleanup["ports_clear"] is True and cleanup["listeners_remaining"] == [])
check("cleanup.browser_closed", cleanup["browser_closed"] is True)

console_paths = set()
for filename in ["browser-open.log", "library-wizard-cli.log", "chapter-reader-editor-cli.log", "chapter-editor-states-cli.log", "chapter-editor-states-readback-cli.log"]:
    text = (QA / filename).read_text(encoding="utf-8-sig")
    console_paths.update(re.findall(r"(\.playwright-cli[\\/]console-[^\s#]+\.log)", text))
assert console_paths, "Console evidence path missing"
console_errors = []
for relative_path in sorted(console_paths):
    text = (ROOT / relative_path.replace("\\", "/")).read_text(encoding="utf-8-sig")
    console_errors.extend(line for line in text.splitlines() if "[ERROR]" in line)
console_audit = {
    "source_log_count": len(console_paths),
    "error_count": len(console_errors),
    "synthetic_503_count": sum("status of 503" in line for line in console_errors),
    "synthetic_missing_project_404_count": sum("status of 404" in line for line in console_errors),
    "all_errors_reference_synthetic_project_urls": all("http://127.0.0.1:8026/projects/phase07-editor-" in line for line in console_errors),
}
check("console.only_synthetic_fixture_http_errors", console_audit["all_errors_reference_synthetic_project_urls"])

web_validation = read_json(QA / "web-validation-result.json")
assert all(value == 0 for value in web_validation.values()), web_validation
test_log = (ROOT / "logs/test-runs/phase07-critic-safe-boundaries-web-tests-2026-12-06.log").read_text(encoding="utf-8-sig")
test_counts = {name: int(re.search(rf"(?m)^.*?{name} (\d+)\s*$", test_log).group(1)) for name in ["tests", "pass", "fail"]}
assert test_counts == {"tests": 22, "pass": 22, "fail": 0}, test_counts
start = read_json(QA / "source-start.json")
end = read_json(QA / "source-end.json")
current_hashes = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in start["sha256"]}
assert start["sha256"] == end["sha256"] == current_hashes, "Source changed during final QA"
assert len(checks) == 205, len(checks)

result = {
    "recorded_at": datetime.now(timezone.utc).isoformat(),
    "scope": "final isolated Web acceptance after the P1 Critic visible-provenance boundary repair",
    "viewport_widths": WIDTHS,
    "viewport_height": 1000,
    "provider": "disabled",
    "embedding_provider": "disabled",
    "real_model_calls": 0,
    "author_or_creation_database_accesses": 0,
    "screenshot_count": 0,
    "synthetic_database_project_count": project_count,
    "web_tests": test_counts,
    "web_validation": web_validation,
    "assertion_count": len(checks),
    "passed_assertions": sum(item["passed"] for item in checks),
    "failed_assertions": [item["name"] for item in checks if not item["passed"]],
    "assertions": checks,
    "library_wizard": library,
    "reader_editor": reader,
    "states": states,
    "console_audit": console_audit,
    "cleanup": cleanup,
    "source_start": start,
    "source_end": end,
    "source_unchanged_during_acceptance": True,
    "limitations": [
        "The new-book wizard was opened and checked without submitting project creation.",
        "Chapter flows used synthetic route fixtures. Save 503 and 200 responses were intercepted.",
        "The synthetic backend had no persisted project. Ancillary requests after route release can return fixture 404s.",
        "Backend POV and provenance semantics are covered by separate API regression evidence.",
    ],
}
(QA / "results.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
(QA / "console-summary.json").write_text(json.dumps(console_audit, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"assertions": result["assertion_count"], "passed": result["passed_assertions"], "failed": result["failed_assertions"], "web_tests": test_counts, "source_unchanged": True, "console_audit": console_audit}, ensure_ascii=False))
if result["failed_assertions"]:
    raise SystemExit(1)
