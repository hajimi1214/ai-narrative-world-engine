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


def run_console(root: Path, read=input) -> int:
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
    if len(arguments) > 1:
        print("参数无效。请仅提供一个网页导出的作者决定 ZIP。")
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
        show_feedback(messagebox, "error", "作者决定处理失败", "工作区无效或本机存储不可用。请保留来源和决定文件，检查来源版本与 ZIP 后重试。")
        return 1
    finally:
        try:
            window.destroy()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
