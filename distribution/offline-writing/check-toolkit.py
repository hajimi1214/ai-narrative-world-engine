"""Check that an extracted offline-writing toolkit is complete."""
from __future__ import annotations
import pathlib
import py_compile
import sys

REQUIRED = (
    "README.zh-CN.md",
    "AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md",
    "start-offline-writing.cmd",
    "validate-delivery.cmd",
    "serve_offline.py",
    "validate_offline_delivery.py",
    "apply_author_decisions.py",
)

def main() -> int:
    root = pathlib.Path(__file__).resolve().parent
    missing = [name for name in REQUIRED if not (root / name).is_file()]
    if missing:
        print('{"status":"INCOMPLETE_TOOLKIT","missing_count":%d,"python_status":"NOT_CHECKED"}' % len(missing))
        return 2
    try:
        for name in ("serve_offline.py", "validate_offline_delivery.py", "apply_author_decisions.py"):
            py_compile.compile(str(root / name), doraise=True)
    except (OSError, py_compile.PyCompileError):
        print('{"status":"INVALID_TOOLKIT","missing_count":0,"python_status":"INVALID"}')
        return 2
    print('{"status":"READY_FOR_LOCAL_USE","missing_count":0,"python_status":"VALID","quality_approval":"NOT_GRANTED"}')
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
