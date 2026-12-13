"""Select an exported author workspace and create a separate local candidate."""

import importlib.util
import sys
import uuid
from pathlib import Path


def apply_workspace(root: Path, workspace: Path) -> tuple[str, Path]:
    root = root.resolve(strict=True)
    toolkit = root / "toolkit"
    source = root / "source" / "source.zip"
    script = toolkit / "apply_author_decisions.py"
    if workspace.suffix.lower() != ".zip" or not source.is_file() or not script.is_file():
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


def main() -> int:
    try:
        import tkinter as tk
        from tkinter import filedialog, messagebox
    except ImportError:
        try:
            selected = prompt_for_workspace()
            if not selected:
                return 0
            status, output = apply_workspace(Path(__file__).resolve().parent, Path(selected))
            print(f"{status}\n结果目录 {output.name}\nNOT_ASSESSED / NOT_GRANTED")
            return 0
        except Exception:
            print("处理失败。请检查来源版本与工作区 ZIP 后重试。")
            return 1

    try:
        window = tk.Tk()
        window.withdraw()
    except Exception:
        try:
            selected = prompt_for_workspace()
            if not selected:
                return 0
            status, output = apply_workspace(Path(__file__).resolve().parent, Path(selected))
            print(f"{status}\n结果目录 {output.name}\nNOT_ASSESSED / NOT_GRANTED")
            return 0
        except Exception:
            print("处理失败。请检查来源版本与工作区 ZIP 后重试。")
            return 1
    try:
        selected = choose_workspace(filedialog)
        if not selected:
            return 0
        status, output = apply_workspace(Path(__file__).resolve().parent, Path(selected))
        detail = (
            "已生成独立候选。请在工作台恢复下列目录中的 candidate-handoff.zip，再打开恢复副本。"
            if status == "CANDIDATE_CREATED"
            else "已记录决定。此次没有章节替换，请在下列目录查看 decision-result.json。"
        )
        show_feedback(messagebox, "info", "作者决定处理完成", f"{detail}\n\n{output.name}\n\n文学评估 NOT_ASSESSED，质量批准 NOT_GRANTED。")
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
