"""Verify the packaged offline recovery and receipt code is present and intact."""
from __future__ import annotations

import hashlib
import argparse
import json
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath


RECOVERY_MARKERS = (
    "nwe-author-decision-recovery-v1:",
    "source_archive_sha256",
    "恢复离页前未保存填写",
    "同页签应急副本写入失败",
    "已从同页签应急副本恢复离页前填写",
    "无法读取此来源的同页签应急填写副本",
)
RECEIPT_MARKERS = (
    "decision-result.json",
    "candidate-handoff.zip",
    "核对 decision-result.json",
    "NOT_ASSESSED",
    "NOT_GRANTED",
)
EXPECTED_RELEASE_ID = "phase07-offline-workbench-v2-3-19-restore-residue-recovery-20261220-r4"
DECISION_IMPORT_PREVIEW_MARKERS = (
    "作者决定导入预览",
    "确认导入当前作者决定",
    "取消本次导入",
    "当前填写已修改，导入预览已取消",
    "旧导入预览已失效",
    "NOT_ASSESSED",
    "NOT_GRANTED",
)
DECISION_ITEM_REVIEW_MARKERS = (
    "逐项导入差异",
    "已查看",
    "无当前页面基线",
    "比较基线为当前页面填写",
    "替换草稿来源：保留本机已保存的未激活草稿",
    "未覆盖较新保存稿",
    "勾选仅表示已查看本次差异",
)
DECISION_IMPORT_FAILURE_MARKERS = (
    "作者决定备份超过 82 MiB 上限",
    "无法读取所选备份文件",
    "来源 ZIP 超过 49 MiB 上限",
    "JSON 文件不是有效的 UTF-8 文本",
    "备份 JSON 语法无效",
    "备份 JSON 的字段或结构无效",
    "所选来源或备份与当前页面绑定不一致",
    "工作区 ZIP 无法验证或结构不受支持",
    "无法读取当前来源对应的本机草稿",
    "暂时无法确定具体原因",
)
PINNED_ORIGIN_MARKERS = (
    ("setup-pinned-reopen.cmd", "Select the extracted complete toolkit for this release."),
    ("reopen-pinned-workbench.cmd", "start_pinned_offline_workbench.py"),
    ("start_pinned_offline_workbench.py", "SAVED_ORIGIN_UNAVAILABLE_NO_FALLBACK"),
    ("start_pinned_offline_workbench.py", "VERIFIED_TOOLS_ONLY_ENTRY"),
    ("start_pinned_offline_workbench.py", "No browser is opened automatically."),
    ("install_pinned_workbench_entry.py", "TOOLKIT_PAYLOAD_MISMATCH"),
    ("install_pinned_workbench_entry.py", "ENTRY_ALREADY_EXISTS_NOT_OVERWRITTEN"),
    ("PINNED-START-HERE.txt", "same Codex built-in browser profile"),
    ("PINNED_REOPEN.zh-CN.md", "不要清站点数据"),
)
SAVED_SNAPSHOT_EXPORT_MARKERS = (
    "data-offline-export-trigger",
    "仅导出已保存版本；未保存章节或书名不包含",
    "本章JSON不包含整书书名",
)
RESTORE_SAVED_COMPARISON_MARKERS = (
    "核对当前保存稿差异（只读）",
    "恢复差异核对",
    "本次读取的保存稿",
)
CHAPTER_IMPORT_FAILURE_MARKERS = (
    "导入文件不能超过 1 MiB",
    "无法读取所选文件",
    "不是有效的 UTF-8 文本",
    "JSON 语法无效",
    "字段或结构不符合本章备份格式",
    "暂时无法确定具体原因",
    "当前便笺未更改",
)


def verify_chapter_import_failure_markers(entries: dict[str, bytes]) -> None:
    javascript = b"\n".join(
        payload for name, payload in entries.items()
        if name.startswith("web/_next/static/") and name.endswith(".js")
    )
    if not javascript or any(marker.encode("utf-8") not in javascript for marker in CHAPTER_IMPORT_FAILURE_MARKERS):
        raise ValueError


def verify_pinned_origin_markers(entries):
    if any(name not in entries for name, _ in PINNED_ORIGIN_MARKERS):
        raise ValueError
    for name, marker in PINNED_ORIGIN_MARKERS:
        if marker not in entries[name].decode("utf-8"):
            raise ValueError
CONTROL_HANDOFF_MARKERS = (
    'id="online-control-handoff"',
    "不连接主平台 API",
    "不会同步到项目正式章节",
    "AUTHOR_TAKEOVER",
    "交还控制权（保持暂停）",
    "执行只读恢复预检",
    "费用字段未就绪",
    "NOT_ASSESSED",
    "NOT_GRANTED",
)
RESTORE_PREVIEW_MARKERS = (
    "恢复前预览",
    "确认恢复为独立副本",
    "取消本次恢复",
    "尚未写入本机",
    "空章编号",
    "NOT_ASSESSED",
    "NOT_GRANTED",
)
RESTORE_FAILURE_GUIDANCE_MARKERS = (
    "整书 JSON 不是有效 UTF-8",
    "JSON 语法错误",
    "备份版本缺失或不受支持",
    "章节槽位",
    "章编号重复",
    "不能超过 16 MiB",
    "交接 ZIP 不能超过 51 MiB",
    "本机保存稿 ZIP 超过 49 MiB",
    "ZIP 未通过本机工作台的完整性检查",
    "无法读取所选文件",
    "无法读取本机存储",
    "不完整副本可能保留了已写入章节",
    "为保护其他页签的本机稿，工作台不会自动删除失败副本",
    "打开失败副本检查 / 导出章节",
    "副本标识：",
    "不要清空整个浏览器存储",
    "offline-book-restore-state.v1",
    "PENDING",
    "COMPLETE",
)
REVISION_REVIEW_MARKERS = (
    "author-review-manifest.json",
    "AWAITING_AUTHOR_REVIEW",
    "ACCEPT_FOR_NEXT_CANDIDATE",
    "AUTHOR_APPROVES_EXPANSION",
    "nwe-author-revision-review-v1:",
)
AUTHOR_WORKFLOW_CLOSURE_MARKERS = (
    "查看已保存审阅历史",
    "恢复历史版本",
    "下载历史版本",
    "下载当前审阅选择摘要 JSON",
    "tidal-echo-author-review-selection-summary.v1",
    "下载回执核对摘要",
    "author-decision-result-comparison.json",
    "NOT_ASSESSED",
    "NOT_GRANTED",
    "下载历史版本",
    "staging ZIP",
    "不包含当前未保存填写",
)
STAGING_REVIEW_MARKERS = (
    "已保存审阅 → 本机交接",
    "下载已保存审阅 staging ZIP",
    "tidal-echo-author-review-staging.v1",
    "author_identity_verified",
    "prepare_author_review_handoff.py",
    "verify-stage",
)
STAGING_IMPORT_MARKERS = (
    "从 staging ZIP 恢复审阅选项",
    "不是当前版本的原始导出包",
    "review-record.json",
)
RECORD_RECOVERY_IMPORT_MARKERS = (
    "从原记录恢复 ZIP 读入待确认选择",
    "tidal-echo-summary-record-recovery.v1",
    "RECOVERY-ONLY.txt",
    "recovery-index.json",
    "record_imported",
    "原记录恢复ZIP",
    "origin-v1.",
    "来源类别已与当前导入或保存版本绑定",
    "普通JSON备份不含来源标签",
    "保存期间检测到另一页签或进程并发更新",
)


def inspect_archive(archive: Path, expected_release_id: str = EXPECTED_RELEASE_ID) -> tuple[dict, dict[str, bytes]]:
    with zipfile.ZipFile(archive) as bundle:
        entries: dict[str, bytes] = {}
        for info in bundle.infolist():
            path = PurePosixPath(info.filename)
            mode = info.external_attr >> 16
            if (path.is_absolute() or not path.parts or any(part in ("", ".", "..") for part in path.parts)
                    or "\\" in info.filename or info.filename in entries or (mode & 0o170000) == 0o120000):
                raise ValueError
            if info.is_dir():
                continue
            entries[info.filename] = bundle.read(info)
    manifest = json.loads(entries["package-manifest.json"].decode("utf-8"))
    if (manifest.get("schema_version") != "offline-writing-toolkit.v1"
            or manifest.get("release_id") != expected_release_id
            or manifest.get("status") != "TOOLKIT_ONLY"
            or manifest.get("literary_quality_status") != "NOT_ASSESSED"
            or manifest.get("quality_approval") != "NOT_GRANTED"):
        raise ValueError
    records = {item["path"]: item for item in manifest["files"]}
    if len(records) != len(manifest["files"]) or set(records) != set(entries) - {"package-manifest.json"}:
        raise ValueError
    for name, record in records.items():
        payload = entries[name]
        if len(payload) != record["bytes"] or hashlib.sha256(payload).hexdigest() != record["sha256"]:
            raise ValueError
    return manifest, entries


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("archive")
    parser.add_argument("--expected-release-id", default=EXPECTED_RELEASE_ID)
    parser.add_argument("--require-revision-review", action="store_true")
    parser.add_argument("--require-author-workflow-closure", action="store_true")
    parser.add_argument("--require-staging-review", action="store_true")
    parser.add_argument("--require-staging-import", action="store_true")
    parser.add_argument("--require-record-recovery-import", action="store_true")
    parser.add_argument("--require-review-worksheets", action="store_true")
    parser.add_argument("--require-findings-recovery", action="store_true")
    parser.add_argument("--require-next-review", action="store_true")
    parser.add_argument("--require-findings-launcher", action="store_true")
    parser.add_argument("--require-control-handoff", action="store_true")
    parser.add_argument("--require-restore-preview", action="store_true")
    parser.add_argument("--require-restore-failure-guidance", action="store_true")
    parser.add_argument("--require-decision-import-preview", action="store_true")
    parser.add_argument("--require-decision-item-review", action="store_true")
    parser.add_argument("--require-decision-import-failure-guidance", action="store_true")
    parser.add_argument("--require-pinned-origin", action="store_true")
    parser.add_argument("--require-saved-snapshot-export-confirmation", action="store_true")
    parser.add_argument("--require-restore-saved-comparison", action="store_true")
    parser.add_argument("--require-chapter-import-failure-guidance", action="store_true")
    arguments = parser.parse_args()
    if not arguments.archive:
        print("OFFLINE_WORKBENCH_SMOKE_FAILED")
        return 2
    try:
        manifest, entries = inspect_archive(Path(arguments.archive), arguments.expected_release_id)
        scripts = [value.decode("utf-8") for name, value in entries.items()
                   if name.startswith("web/_next/static/") and name.endswith(".js")]
        if not scripts:
            raise ValueError
        combined = "\n".join(scripts)
        if arguments.require_restore_saved_comparison and any(marker not in combined for marker in RESTORE_SAVED_COMPARISON_MARKERS):
            raise ValueError
        if arguments.require_chapter_import_failure_guidance:
            verify_chapter_import_failure_markers(entries)
        if arguments.require_saved_snapshot_export_confirmation and any(marker not in combined for marker in SAVED_SNAPSHOT_EXPORT_MARKERS):
            raise ValueError
        if arguments.require_decision_import_preview and any(marker not in combined for marker in DECISION_IMPORT_PREVIEW_MARKERS):
            raise ValueError
        if arguments.require_decision_item_review and any(marker not in combined for marker in DECISION_ITEM_REVIEW_MARKERS):
            raise ValueError
        if arguments.require_decision_import_failure_guidance and any(marker not in combined for marker in DECISION_IMPORT_FAILURE_MARKERS):
            raise ValueError
        if arguments.require_pinned_origin:
            verify_pinned_origin_markers(entries)
        if any(marker not in combined for marker in RECOVERY_MARKERS + RECEIPT_MARKERS):
            raise ValueError
        if arguments.require_restore_preview and any(marker not in combined for marker in RESTORE_PREVIEW_MARKERS):
            raise ValueError
        if arguments.require_restore_failure_guidance and any(marker not in combined for marker in RESTORE_FAILURE_GUIDANCE_MARKERS):
            raise ValueError
        if arguments.require_revision_review and any(marker not in combined for marker in REVISION_REVIEW_MARKERS):
            raise ValueError
        if arguments.require_author_workflow_closure and any(marker not in combined for marker in AUTHOR_WORKFLOW_CLOSURE_MARKERS):
            raise ValueError
        if arguments.require_staging_review and any(marker not in combined for marker in STAGING_REVIEW_MARKERS):
            raise ValueError
        if arguments.require_staging_import and any(marker not in combined for marker in STAGING_IMPORT_MARKERS):
            raise ValueError
        if arguments.require_record_recovery_import and any(marker not in combined for marker in RECORD_RECOVERY_IMPORT_MARKERS):
            raise ValueError
        if arguments.require_review_worksheets:
            helper = entries["prepare_author_review_handoff.py"].decode("utf-8")
            launcher = entries["prepare-review-worksheets.cmd"].decode("utf-8")
            if "prepare-from-staging" not in helper or "prepare-from-staging" not in launcher or "verify --candidate" not in launcher:
                raise ValueError
        if arguments.require_findings_recovery:
            helper = entries["prepare_author_review_handoff.py"].decode("utf-8")
            checklist = entries["AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md"].decode("utf-8")
            if any(marker not in helper or marker not in checklist for marker in ("export-findings", "resume-from-findings")):
                raise ValueError
        if arguments.require_next_review:
            helper = entries["prepare_author_review_handoff.py"].decode("utf-8")
            checklist = entries["AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md"].decode("utf-8")
            launcher = entries["review-findings.cmd"].decode("utf-8")
            if any(marker not in helper or marker not in checklist for marker in (
                    "prepare-next-review", "previous_record_origin")):
                raise ValueError
            if any(marker not in launcher for marker in ("export-findings", "resume-from-findings", "verify --candidate")):
                raise ValueError
        if arguments.require_findings_launcher:
            launcher = entries["review_findings_launcher.py"].decode("utf-8")
            summary = entries["review_findings_summary.py"].decode("utf-8")
            wrapper = entries["start-review-findings-launcher.cmd"].decode("utf-8")
            start_here = entries["START-HERE.txt"].decode("utf-8")
            checklist = entries["AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md"].decode("utf-8")
            if "review_findings_launcher.py" not in wrapper or "start-review-findings-launcher.cmd" not in start_here:
                raise ValueError
            if any(marker not in launcher for marker in ("prepare-from-staging", "export-findings",
                                                        "resume-from-findings", "prepare-next-review",
                                                        "NOT_ASSESSED", "NOT_GRANTED", "summary", "check-summary",
                                                        "check-summary-record", "recover-summary-record")):
                raise ValueError
            if any(marker not in summary for marker in ("REVIEW_SUMMARY_CREATED_NOT_ASSESSED",
                                                        "TEMPLATE_BYTES_UNCHANGED_NOT_ASSESSED",
                                                        "WORKSHEET_BYTES_CHANGED_NOT_ASSESSED",
                                                        "SUMMARY_MATCHES_CURRENT_WORKSHEETS_NOT_ASSESSED",
                                                        "SUMMARY_STALE_REQUIRES_REGENERATE_NOT_ASSESSED",
                                                        "SUMMARY_RECORD_MATCHES_CURRENT_WORKSHEETS_NOT_ASSESSED",
                                                        "SUMMARY_RECORD_MISMATCH_REQUIRES_RESELECT_NOT_ASSESSED",
                                                        "RECOVERED_REVIEW_RECORD_FILES_NOT_IMPORTED_NOT_ASSESSED")):
                raise ValueError
            if any(marker not in checklist for marker in ("summary", "check-summary", "check-summary-record", "摘要不复制页内容",
                                                           "recover-summary-record", "目录之外", "只读核对")):
                raise ValueError
            if any(b"\n" in raw.replace(b"\r\n", b"")
                   for name, raw in entries.items() if name.endswith(".cmd")):
                raise ValueError
        if arguments.require_control_handoff:
            checklist = entries["web/offline-author-workflow/AUTHOR_WORKFLOW_CHECKLIST.zh-CN.html"].decode("utf-8")
            if any(marker not in checklist for marker in CONTROL_HANDOFF_MARKERS):
                raise ValueError
            if "交还控制权（保持暂停）" not in checklist or "只读" not in checklist or "不调用模型" not in checklist:
                raise ValueError
            if any(marker in checklist.lower() for marker in ("<script", "<form", "fetch(", "http://127.0.0.1:8000")):
                raise ValueError
        with tempfile.TemporaryDirectory(prefix="offline-workbench-smoke-") as temporary:
            root = Path(temporary)
            with zipfile.ZipFile(arguments.archive) as bundle:
                bundle.extractall(root)
            check = subprocess.run(
                [sys.executable, "-I", "check-toolkit.py"],
                cwd=root,
                check=False,
                capture_output=True,
                text=True,
                timeout=60,
            )
            if check.returncode != 0 or "READY_FOR_LOCAL_USE" not in check.stdout:
                raise ValueError
        print(json.dumps({
            "status": "OFFLINE_WORKBENCH_BUNDLE_SMOKE_PASSED",
            "manifest_status": manifest["status"],
            "release_id": manifest["release_id"],
            "payload_files": len(manifest["files"]),
            "recovery_source_bound_bundle_markers": len(RECOVERY_MARKERS),
            "read_only_receipt_bundle_markers": len(RECEIPT_MARKERS),
            "control_handoff_markers": len(CONTROL_HANDOFF_MARKERS) if arguments.require_control_handoff else 0,
            "restore_preview_bundle_markers": len(RESTORE_PREVIEW_MARKERS) if arguments.require_restore_preview else 0,
            "restore_failure_guidance_markers": len(RESTORE_FAILURE_GUIDANCE_MARKERS) if arguments.require_restore_failure_guidance else 0,
            "decision_import_preview_markers": len(DECISION_IMPORT_PREVIEW_MARKERS) if arguments.require_decision_import_preview else 0,
            "decision_item_review_markers": len(DECISION_ITEM_REVIEW_MARKERS) if arguments.require_decision_item_review else 0,
            "decision_import_failure_guidance_markers": len(DECISION_IMPORT_FAILURE_MARKERS) if arguments.require_decision_import_failure_guidance else 0,
            "pinned_origin_markers": len(PINNED_ORIGIN_MARKERS) if arguments.require_pinned_origin else 0,
            "saved_snapshot_export_markers": len(SAVED_SNAPSHOT_EXPORT_MARKERS) if arguments.require_saved_snapshot_export_confirmation else 0,
            "restore_saved_comparison_markers": len(RESTORE_SAVED_COMPARISON_MARKERS) if arguments.require_restore_saved_comparison else 0,
            "chapter_import_failure_markers": len(CHAPTER_IMPORT_FAILURE_MARKERS) if arguments.require_chapter_import_failure_guidance else 0,
            "revision_review_bundle_markers": len(REVISION_REVIEW_MARKERS) if arguments.require_revision_review else 0,
            "author_workflow_closure_markers": len(AUTHOR_WORKFLOW_CLOSURE_MARKERS) if arguments.require_author_workflow_closure else 0,
            "staging_review_markers": len(STAGING_REVIEW_MARKERS) if arguments.require_staging_review else 0,
            "staging_import_markers": len(STAGING_IMPORT_MARKERS) if arguments.require_staging_import else 0,
            "record_recovery_import_markers": len(RECORD_RECOVERY_IMPORT_MARKERS) if arguments.require_record_recovery_import else 0,
            "review_worksheets_entry": "PRESENT_NOT_APPLIED" if arguments.require_review_worksheets else "NOT_CHECKED",
            "private_findings_recovery": "PRESENT_NOT_ASSESSED" if arguments.require_findings_recovery else "NOT_CHECKED",
            "private_findings_launcher": "PRESENT_NOT_APPROVED" if arguments.require_findings_launcher else "NOT_CHECKED",
            "private_findings_summary": "PRESENT_NOT_ASSESSED" if arguments.require_findings_launcher else "NOT_CHECKED",
            "packaged_toolkit_self_check": "READY_FOR_LOCAL_USE",
            "author_data_used": False,
            "browser_interaction": "NOT_TESTED",
        }, ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception:
        print("OFFLINE_WORKBENCH_SMOKE_FAILED")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
