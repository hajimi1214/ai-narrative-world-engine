"""Select an exported author workspace and create a separate local candidate."""

import importlib.util
import json
import sys
import uuid
from pathlib import Path


def apply_workspace(root: Path, workspace: Path, source_archive: Path | None = None) -> tuple[str, Path]:
    root = root.resolve(strict=True)
    bundled_toolkit = root / "toolkit"
    toolkit = bundled_toolkit if (bundled_toolkit / "apply_author_decisions.py").is_file() else root
    script = toolkit / "apply_author_decisions.py"
    source = source_archive if source_archive is not None else root / "source" / "source.zip"
    try:
        source = Path(source).expanduser().resolve(strict=True)
        workspace = Path(workspace).expanduser().resolve(strict=True)
    except (OSError, RuntimeError, TypeError):
        raise ValueError("Invalid author workspace package") from None
    if (
        workspace.suffix.lower() != ".zip"
        or source.suffix.lower() != ".zip"
        or not source.is_file()
        or not workspace.is_file()
        or not script.is_file()
        or not (toolkit / "validate_offline_delivery.py").is_file()
    ):
        raise ValueError("Invalid author workspace package")
    output = root / f"candidate-output-{uuid.uuid4().hex}"
    previous_path = list(sys.path)
    previous_validator = sys.modules.pop("validate_offline_delivery", None)
    try:
        sys.path.insert(0, str(toolkit))
        spec = importlib.util.spec_from_file_location("local_author_candidate_tool", script)
        if spec is None or spec.loader is None:
            raise ValueError("Invalid author workspace package")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        result = module._apply(source, workspace, output)
        return result["status"], output
    except Exception:
        raise ValueError("Author workspace could not be applied") from None
    finally:
        sys.path[:] = previous_path
        sys.modules.pop("validate_offline_delivery", None)
        if previous_validator is not None:
            sys.modules["validate_offline_delivery"] = previous_validator


def _invalid_delivery_result() -> dict:
    return {
        "status": "INVALID_ARCHIVE",
        "check_type": "STRUCTURE_ONLY",
        "planned_chapter_count": 12,
        "saved_chapter_count": 0,
        "missing_chapter_count": 0,
        "saved_character_count": 0,
        "literary_quality_status": "NOT_ASSESSED",
        "quality_approval": "NOT_GRANTED",
    }


def validate_delivery_archive(
    root: Path,
    archive_path: Path,
    receipt_path: Path | None = None,
) -> dict:
    root = root.resolve(strict=True)
    bundled_toolkit = root / "toolkit"
    toolkit = bundled_toolkit if (bundled_toolkit / "validate_offline_delivery.py").is_file() else root
    validator_path = toolkit / "validate_offline_delivery.py"
    try:
        archive_path = Path(archive_path).expanduser().resolve(strict=True)
        receipt = (Path(receipt_path).expanduser()
                   if receipt_path is not None else None)
    except (OSError, RuntimeError, TypeError):
        return _invalid_delivery_result()
    if not archive_path.is_file() or not validator_path.is_file():
        return _invalid_delivery_result()
    if receipt is not None and not receipt.is_file():
        return _invalid_delivery_result()

    spec = importlib.util.spec_from_file_location("local_offline_delivery_validator", validator_path)
    if spec is None or spec.loader is None:
        return _invalid_delivery_result()
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
        result = module.validate_archive(archive_path, receipt)
    except Exception:
        return _invalid_delivery_result()
    if (
        not isinstance(result, dict)
        or result.get("status") not in {"INCOMPLETE", "READY_FOR_STRUCTURAL_HANDOFF", "INVALID_ARCHIVE"}
        or result.get("check_type") not in {"STRUCTURE_ONLY", "STRUCTURE_AND_RECEIPT_SNAPSHOT"}
        or result.get("literary_quality_status") != "NOT_ASSESSED"
        or result.get("quality_approval") != "NOT_GRANTED"
    ):
        return _invalid_delivery_result()
    return result


def validation_detail(result: dict) -> str:
    if not isinstance(result, dict) or result.get("status") == "INVALID_ARCHIVE":
        return "ZIP 核验未通过。未显示文件路径或内容。"
    status = result.get("status")
    check_type = result.get("check_type")
    counts = [
        result.get("planned_chapter_count"),
        result.get("saved_chapter_count"),
        result.get("missing_chapter_count"),
        result.get("saved_character_count"),
    ]
    if (
        status not in {"INCOMPLETE", "READY_FOR_STRUCTURAL_HANDOFF"}
        or check_type not in {"STRUCTURE_ONLY", "STRUCTURE_AND_RECEIPT_SNAPSHOT"}
        or any(type(value) is not int or value < 0 for value in counts)
        or result.get("literary_quality_status") != "NOT_ASSESSED"
        or result.get("quality_approval") != "NOT_GRANTED"
    ):
        return "ZIP 核验结果无法确认。未显示文件路径或内容。"
    planned, saved, missing, characters = counts
    provenance = (
        "配套来源回执与当前书稿快照匹配；回执声称的来源 ZIP 和候选 ZIP 未独立核验。"
        if check_type == "STRUCTURE_AND_RECEIPT_SNAPSHOT"
        else "未核验配套来源回执。"
    )
    return (
        f"{status} · {check_type}\n"
        f"计划章节：{planned}；已保存章节：{saved}；缺章：{missing}\n"
        f"已保存字符数：{characters}\n"
        f"{provenance}\n"
        "文学评估 NOT_ASSESSED；质量批准 NOT_GRANTED。完整性与来源核验不代表小说成书或文学批准。"
    )


def prompt_for_workspace(read=input) -> str:
    print("请将网页导出的作者决定 ZIP 拖入此窗口，或键入 ZIP 路径后按 Enter。")
    return read().strip().strip('"')


def prompt_for_source(read=input) -> str:
    print("请键入来源书稿 ZIP 路径并按 Enter。")
    return read().strip().strip('"')


def choose_source_archive(filedialog, read=input) -> str:
    try:
        selected = filedialog.askopenfilename(
            title="选择与决定工作区匹配的来源书稿 ZIP",
            filetypes=[("来源书稿 ZIP", "*.zip")],
        )
    except Exception:
        return prompt_for_source(read)
    return selected.strip()


def bundled_source_archive(root: Path) -> Path | None:
    """Use only the explicitly bundled source; never search nearby files."""
    source = root / "source" / "source.zip"
    return source if source.is_file() else None


def collect_source_archive(root: Path, filedialog=None, read=input) -> Path | None:
    source = bundled_source_archive(root)
    if source is not None:
        return source
    selected = prompt_for_source(read) if filedialog is None else choose_source_archive(filedialog, read)
    if not selected:
        return None
    return Path(selected)


def choose_workspace(filedialog, read=input) -> str:
    try:
        selected = filedialog.askopenfilename(
            title="选择网页导出的作者决定工作区 ZIP",
            filetypes=[("作者决定工作区 ZIP", "*.zip")],
        )
    except Exception:
        return prompt_for_workspace(read)
    return selected.strip()


def show_feedback(messagebox, kind: str, title: str, detail: str) -> None:
    """Keep a display failure separate from the completed file operation."""
    try:
        if kind == "error":
            messagebox.showerror(title, detail)
        else:
            messagebox.showinfo(title, detail)
    except Exception:
        # Callers supply fixed text and only the generated output directory name.
        print(f"{title}\n{detail}")


def result_detail(status: str, output: Path) -> str:
    detail = (
        "已生成独立候选。请在工作台恢复下列目录中的 candidate-handoff.zip，再打开恢复副本。"
        if status == "CANDIDATE_CREATED"
        else "已记录决定。此次没有章节替换，请在下列目录查看 decision-result.json。"
    )
    pending = ""
    try:
        result_path = output / "decision-result.json"
        if result_path.stat().st_size > 65536:
            raise ValueError("Invalid result metadata")
        result = json.loads(result_path.read_text(encoding="utf-8"))
        rows = result["decisions"]
        issue_ids = [f"C-{number:02d}" for number in range(1, 6)]
        if (result.get("schema_version") != "author-decision-result.v1"
                or not isinstance(rows, list) or len(rows) != 5
                or any(not isinstance(row, dict) for row in rows)
                or [row.get("issue_id") for row in rows] != issue_ids):
            raise ValueError("Invalid result metadata")
        remaining = [issue for issue, row in zip(issue_ids, rows)
                     if row.get("resolution") == "UNDECIDED"]
        if remaining:
            pending = (f"\n\n仍有 {len(remaining)}/5 项待作者决定：{'、'.join(remaining)}。"
                       "请回到作者决定工作台，载入原工作区草稿续填，保存并重新导出 ZIP 后再次应用。")
    except (OSError, ValueError, KeyError, TypeError):
        pending = "\n\n未能读取未决项摘要；请在作者决定工作台核对五项状态。"
    return f"{detail}{pending}\n\n{output.name}\n\nNOT_ASSESSED / NOT_GRANTED"


def _apply_in_console(root: Path, read=input) -> int:
    try:
        source = collect_source_archive(root, read=read)
        if source is None:
            return 0
        selected_workspace = prompt_for_workspace(read)
        if not selected_workspace:
            return 0
        if bundled_source_archive(root) is None:
            status, output = apply_workspace(root, Path(selected_workspace), source)
        else:
            status, output = apply_workspace(root, Path(selected_workspace))
        print(f"{status}\n{result_detail(status, output)}")
        return 0
    except Exception:
        print("处理失败。请检查来源版本与 ZIP 后重试。")
        return 1


def _validate_in_console(
    root: Path,
    selected_archive: str | Path | None = None,
    read=input,
) -> int:
    selected = selected_archive
    if selected is None:
        print("请将成书交付 ZIP 路径粘贴到此窗口，然后按 Enter；留空可取消。")
        try:
            selected = read().strip().strip('"')
        except (EOFError, KeyboardInterrupt):
            return 0
    if not selected:
        return 0
    print("是否同时核验配套来源回执？输入 1 核验回执，2 仅核验 ZIP，留空取消。")
    try:
        receipt_choice = read().strip()
    except (EOFError, KeyboardInterrupt):
        return 0
    if not receipt_choice:
        return 0
    if receipt_choice not in {"1", "2"}:
        print("操作选项无效。")
        return 2
    receipt = None
    if receipt_choice == "1":
        print("请将配套来源回执 JSON 路径粘贴到此窗口，然后按 Enter；留空可取消。")
        try:
            receipt_value = read().strip().strip('"')
        except (EOFError, KeyboardInterrupt):
            return 0
        if not receipt_value:
            return 0
        receipt = Path(receipt_value)
    result = validate_delivery_archive(root, Path(selected), receipt)
    print(validation_detail(result))
    return 1 if result.get("status") == "INVALID_ARCHIVE" else 0


def run_console(root: Path, read=input) -> int:
    print("请选择操作：1 应用作者决定，2 核验成书交付 ZIP；直接按 Enter 取消。")
    try:
        choice = read().strip()
    except (EOFError, KeyboardInterrupt):
        return 0
    if not choice:
        return 0
    if choice == "1":
        return _apply_in_console(root, read)
    if choice != "2":
        print("操作选项无效。")
        return 2
    return _validate_in_console(root, read=read)


def apply_workspace_in_console(selected: str | None = None, read=input) -> int:
    root = Path(__file__).resolve().parent
    try:
        selected_workspace = prompt_for_workspace(read) if selected is None else str(selected)
        selected_workspace = selected_workspace.strip().strip('"')
        if not selected_workspace:
            return 0
        status, output = apply_workspace(root, Path(selected_workspace))
        print(f"{status}\n{result_detail(status, output)}")
        return 0
    except Exception:
        print("处理失败。请检查来源版本与 ZIP 后重试。")
        return 1


def main(argv: list[str] | None = None) -> int:
    arguments = sys.argv[1:] if argv is None else argv
    if (len(arguments) == 2 and arguments[0] == "validate") or (
        len(arguments) == 4
        and arguments[0] == "validate"
        and arguments[2] == "--receipt"
    ):
        root = Path(__file__).resolve().parent
        receipt = Path(arguments[3]) if len(arguments) == 4 else None
        result = validate_delivery_archive(root, Path(arguments[1]), receipt)
        print(validation_detail(result))
        return 1 if result.get("status") == "INVALID_ARCHIVE" else 0
    if len(arguments) > 1:
        print("参数无效。用法：author_package_launcher.py [AUTHOR_WORKSPACE.zip] 或 validate DELIVERY.zip [--receipt RECEIPT.json]")
        return 1
    if arguments:
        return apply_workspace_in_console(arguments[0])

    root = Path(__file__).resolve().parent
    try:
        import tkinter as tk
        from tkinter import filedialog, messagebox
    except ImportError:
        return run_console(root)

    try:
        window = tk.Tk()
        window.withdraw()
    except Exception:
        return run_console(root)
    try:
        choose_action = getattr(messagebox, "askyesnocancel", None)
        try:
            choice = choose_action(
                "本机作者工具",
                "选择“是”核验已导出的成书 ZIP；选择“否”应用作者决定；选择“取消”退出。",
            ) if choose_action is not None else False
        except Exception:
            try:
                window.destroy()
            except Exception:
                pass
            window = None
            return run_console(root)
        if choice is None:
            return 0
        if choice:
            try:
                selected = filedialog.askopenfilename(
                    title="选择整书交付 ZIP 进行结构核验",
                    filetypes=[("整书交付 ZIP", "*.zip")],
                )
            except Exception:
                try:
                    window.destroy()
                except Exception:
                    pass
                window = None
                return _validate_in_console(root)
            if not selected:
                return 0
            try:
                receipt_choice = messagebox.askyesnocancel(
                    "配套来源回执",
                    "是否同时选择配套来源回执 JSON 进行来源核验？\n选择“是”核验回执；选择“否”仅核验 ZIP；选择“取消”退出。",
                )
            except Exception:
                try:
                    window.destroy()
                except Exception:
                    pass
                window = None
                return _validate_in_console(root, selected)
            if receipt_choice is None:
                return 0
            receipt = None
            if receipt_choice:
                try:
                    selected_receipt = filedialog.askopenfilename(
                        title="选择配套来源回执 JSON",
                        filetypes=[("来源回执 JSON", "*.json")],
                    )
                except Exception:
                    try:
                        window.destroy()
                    except Exception:
                        pass
                    window = None
                    return _validate_in_console(root, selected)
                if not selected_receipt:
                    return 0
                receipt = Path(selected_receipt)
            result = validate_delivery_archive(root, Path(selected), receipt)
            detail = validation_detail(result)
            kind = "error" if result.get("status") == "INVALID_ARCHIVE" else "info"
            show_feedback(messagebox, kind, "整书交付 ZIP 核验", detail)
            return 1 if kind == "error" else 0

        source = collect_source_archive(root, filedialog=filedialog)
        if source is None:
            return 0
        selected = choose_workspace(filedialog)
        if not selected:
            return 0
        if bundled_source_archive(root) is None:
            status, output = apply_workspace(root, Path(selected), source)
        else:
            status, output = apply_workspace(root, Path(selected))
        show_feedback(messagebox, "info", "作者决定处理完成", result_detail(status, output))
        return 0
    except Exception:
        show_feedback(messagebox, "error", "本机作者工具处理失败", "交付 ZIP 核验或作者决定处理失败。请保留原文件，不要据此采用候选。")
        return 1
    finally:
        try:
            window.destroy()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
