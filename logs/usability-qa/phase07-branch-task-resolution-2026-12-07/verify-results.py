"""Read the small synthetic UI smoke results and verify source bindings."""

import hashlib
import json
import re
import sqlite3
import subprocess
from datetime import datetime, timezone
from pathlib import Path

QA = Path(__file__).resolve().parent
ROOT = QA.parents[2]
WIDTHS = [320, 390, 768, 1024, 1440, 1920]


def load(name):
    return json.loads((QA / name).read_text(encoding="utf-8-sig"))


def cli_result(name):
    text = (QA / (name + "-cli.log")).read_text(encoding="utf-8-sig")
    match = re.search(r"### Result\s*\n([^\n]+)", text)
    assert match, name
    result = json.loads(match.group(1))
    if isinstance(result, str):
        result = json.loads(result)
    (QA / (name + "-result.json")).write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return result


library = cli_result("library-wizard")
chapters = cli_result("chapter-reader-editor")
states = cli_result("states-320")
cases = []
for name, rows in [
    ("library", library["library"]),
    ("wizard", library["wizard"]),
    ("reader", chapters["reader"]),
    ("editor", chapters["editor"]),
]:
    assert [row["width"] for row in rows] == WIDTHS
    for row in rows:
        fits = row["document"] == row["body"] == row["width"]
        if name == "library":
            usable = row["visibleOffscreenControls"] == 0
        elif name == "wizard":
            usable = all(row[key] for key in ("visible", "fitsViewportWidth", "submitVisible"))
        elif name == "reader":
            usable = row["readerVisible"] and row["editActionVisible"]
        else:
            usable = row["textLength"] == 11340 and row["textareaWidthMatches"] and row["saveActionVisible"]
        cases.append({"case": f"{name}.{row['width']}", "passed": bool(fits and usable)})

cases.append({"case": "mobile_navigation.320", "passed": all(
    chapters["mobile_navigation"][key] for key in ("opened", "escape_closed_and_focus_restored")
)})
loading = states["loading"]
cases.append({"case": "loading_error_retry.320", "passed": (
    loading["visible"] and loading["width"] == loading["pageWidth"] == loading["bodyWidth"] == 320
    and all(states["errorState"].values()) and states["retriedReader"]
)})
cases.append({"case": "keyboard_focus.320", "passed": (
    len(states["focus"]) == 2 and all(
        all(item[key] for key in ("matching", "visible", "outlined")) for item in states["focus"]
    )
)})
assert not [case for case in cases if not case["passed"]], cases
assert library["project_submitted"] is False
assert chapters["write_requests"] == states["actualSaveRequests"] == 0
assert states["providerDisabled"]

validation = load("web-validation-result.json")
assert validation == {"tests": 0, "types": 0, "build": 0}, validation
test_log = (QA / "web-tests.log").read_text(encoding="utf-8-sig")
counts = {name: int(re.search(rf"(?m)^.*?{name} (\d+)\s*$", test_log).group(1)) for name in ("tests", "pass", "fail")}
assert counts == {"tests": 22, "pass": 22, "fail": 0}, counts
assert not subprocess.check_output(["git", "diff", "--name-only", "--", "apps/web"], cwd=ROOT, text=True).strip()
tracked_web = subprocess.check_output(["git", "ls-files", "apps/web"], cwd=ROOT, text=True).splitlines()
web_hashes = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in tracked_web}
web_tree_sha = hashlib.sha256(json.dumps(web_hashes, sort_keys=True).encode()).hexdigest()
backend_expected = {
    "apps/api/app/director.py": "b30eecad90051c8e299e4826b102e8e5a177683dd68364d31eb192d52fe9a328",
    "apps/api/app/autonomy.py": "b4a59add5fe2ff3a41fa6e497e2093934dbd06411d1b469199f24013cf252017",
}
backend_actual = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in backend_expected}
assert backend_actual == backend_expected
with sqlite3.connect((QA / "synthetic.sqlite").as_uri() + "?mode=ro", uri=True) as database:
    database.execute("PRAGMA query_only=ON")
    project_count = database.execute("SELECT COUNT(*) FROM projects").fetchone()[0]
assert project_count == 0
cleanup = load("cleanup.json")
assert cleanup["browser_closed"] and cleanup["ports_clear"] and cleanup["listeners_remaining"] == []

result = {
    "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
    "status": "PASSED_WITH_SYNTHETIC_UI_SCOPE",
    "case_count": len(cases),
    "passed_cases": sum(case["passed"] for case in cases),
    "failed_cases": [],
    "cases": cases,
    "viewport_widths": WIDTHS,
    "viewport_height": 1000,
    "web_tests": counts,
    "web_command_exit_codes": validation,
    "backend_source_sha256": backend_actual,
    "frontend_binding": {
        "tracked_file_count": len(web_hashes),
        "tracked_tree_sha256": web_tree_sha,
        "worktree_diff_empty": True,
        "evidence": "Tracked Web source matches Git HEAD after the successful checks. No Web source was edited by this task.",
    },
    "isolation": load("isolation.json"),
    "synthetic_database_project_count": project_count,
    "screenshot_count": 0,
    "image_view_count": 0,
    "cleanup": cleanup,
    "fixture_correction": {
        "initial_keyboard_case": "Save was correctly disabled because the shortened fixture had no edit.",
        "change": "Fill the synthetic textarea before testing Tab traversal.",
        "rerun_scope": "Only the 320px state and focus subcase was rerun once.",
    },
    "limitations": [
        "The wizard was opened without submitting project creation.",
        "Chapter content, loading and errors use synthetic intercepted routes.",
        "This run exercised no save request or backend persistence.",
        "Backend branch-task semantics are covered by the developer's separate targeted API regression.",
        "A service-start health request during the 320px rerun occurred before the API listener was ready. The browser's intercepted state flow completed.",
    ],
}
(QA / "results.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"cases": len(cases), "passed": result["passed_cases"], "web_tests": counts, "exits": validation, "cleanup": cleanup}))
