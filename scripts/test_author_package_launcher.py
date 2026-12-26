"""Synthetic acceptance tests for the local author package launcher."""

import importlib.util
import io
import json
import copy
import builtins
import shutil
import sys
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from unittest.mock import patch

if __package__:
    from . import test_apply_author_decisions as cli
else:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from scripts import test_apply_author_decisions as cli


LAUNCHER = cli.REPOSITORY_ROOT / "distribution" / "offline-writing" / "author_package_launcher.py"


class AuthorPackageLauncherTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("tested_author_launcher", LAUNCHER)
        cls.launcher = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.launcher)

    def setUp(self):
        self.fixture = cli.AuthorDecisionCliTests()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.setUp()
        self.delivery_fixture = cli.fixtures.OfflineDeliveryValidatorTests()
        self.delivery_fixture.setUp()
        self.addCleanup(self.delivery_fixture.doCleanups)
        self.delivery_archive = self.delivery_fixture._write_archive()
        self.root = self.fixture.directory / "作者 工作包"
        toolkit = self.root / "toolkit"
        toolkit.mkdir(parents=True)
        for name in ("apply_author_decisions.py", "validate_offline_delivery.py"):
            shutil.copy2(Path(__file__).with_name(name), toolkit / name)
        self.source = self.root / "source" / "source.zip"
        self.source.parent.mkdir()
        shutil.copy2(self.fixture.source, self.source)
        self.workspace = self.fixture.directory / "网页 工作区.zip"

    def _export(self, replace=False):
        _, _, decisions, index = self.fixture._prepare()
        replacements = {}
        if replace:
            self.fixture._replacement(decisions, filename="replacement-C-01.txt")
            replacements["C-01"] = cli.PRIVATE_BODY
        self.fixture._write_exported_workspace_zip(self.workspace, decisions, index, replacements)

    def test_chinese_space_paths_record_undecided_items_without_candidate(self):
        self._export()
        status, output = self.launcher.apply_workspace(self.root, self.workspace)
        self.assertEqual(status, "DECISIONS_RECORDED")
        self.assertEqual(output.parent, self.root.resolve())
        self.assertEqual([item.name for item in output.iterdir()], ["decision-result.json"])

    def test_result_feedback_names_pending_items_without_private_text(self):
        self._export()
        status, output = self.launcher.apply_workspace(self.root, self.workspace)
        detail = self.launcher.result_detail(status, output)
        self.assertIn("5/5", detail)
        self.assertIn("C-01、C-02、C-03、C-04、C-05", detail)
        self.assertIn("重新导出 ZIP", detail)
        self.assertIn("NOT_ASSESSED / NOT_GRANTED", detail)
        self.assertNotIn(cli.PRIVATE_BODY, detail)

    def test_result_feedback_invalid_metadata_is_sanitized(self):
        output = self.root / "feedback"
        output.mkdir()
        (output / "decision-result.json").write_text('{"decisions":"PRIVATE MARKER"}', encoding="utf-8")
        detail = self.launcher.result_detail("DECISIONS_RECORDED", output)
        self.assertIn("未能读取未决项摘要", detail)
        self.assertNotIn("PRIVATE MARKER", detail)

    def test_replacement_creates_a_separate_unapproved_handoff(self):
        self._export(replace=True)
        status, output = self.launcher.apply_workspace(self.root, self.workspace)
        self.assertEqual(status, "CANDIDATE_CREATED")
        candidate = output / "candidate.zip"
        with zipfile.ZipFile(output / "candidate-handoff.zip") as handoff:
            self.assertEqual(handoff.read("candidate.zip"), candidate.read_bytes())
            metadata = json.loads(handoff.read("candidate-status.json"))
            self.assertEqual(metadata["literary_quality_status"], "NOT_ASSESSED")
            self.assertEqual(metadata["quality_approval"], "NOT_GRANTED")
        with zipfile.ZipFile(candidate) as archive:
            book = json.loads(archive.read("book.json"))
            self.assertEqual(book["chapters"][1]["body"], cli.PRIVATE_BODY)
        self.assertEqual(self.source.read_bytes(), self.fixture.original_source)

    def _make_flat_toolkit(self, root):
        root.mkdir(parents=True, exist_ok=True)
        for name in ("apply_author_decisions.py", "validate_offline_delivery.py"):
            shutil.copy2(Path(__file__).with_name(name), root / name)
        launcher = root / "author_package_launcher.py"
        shutil.copy2(LAUNCHER, launcher)
        return launcher

    def _make_mismatched_source(self, path):
        book = copy.deepcopy(self.fixture.book)
        book["title"] = "SYNTHETIC DIFFERENT BOOK DO NOT PRINT"
        with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_STORED) as archive:
            archive.writestr("book.json", json.dumps(book, ensure_ascii=False))
            archive.writestr("delivery-check.json", json.dumps(cli.fixtures._make_check(book), ensure_ascii=False))
            archive.writestr("manuscript.txt", cli.fixtures._manuscript_text(book))
            archive.writestr("manuscript.md", cli.fixtures._manuscript_markdown(book))
        cli.fixtures._patch_utf8_flags(path)
        return path

    def test_flat_toolkit_accepts_explicit_source_and_creates_separate_candidate(self):
        flat_root = self.fixture.directory / "平铺离线工具包"
        self._make_flat_toolkit(flat_root)
        self._export(replace=True)
        before = self.fixture.source.read_bytes()

        status, output = self.launcher.apply_workspace(flat_root, self.workspace, self.fixture.source)

        self.assertEqual(status, "CANDIDATE_CREATED")
        self.assertEqual(output.parent, flat_root.resolve())
        self.assertTrue((output / "candidate-handoff.zip").is_file())
        self.assertEqual(self.fixture.source.read_bytes(), before)

    def _run_console_main(self, flat_root, source_value, workspace_value):
        import_fn = builtins.__import__

        def without_tkinter(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "tkinter":
                raise ImportError("synthetic GUI unavailable")
            return import_fn(name, globals, locals, fromlist, level)

        events = []
        source_prompt = mock.Mock(side_effect=lambda *_args: events.append("source") or source_value)
        workspace_prompt = mock.Mock(side_effect=lambda *_args: events.append("workspace") or workspace_value)
        read_choice = mock.Mock(return_value="1")
        real_console = self.launcher.run_console
        real_apply = self.launcher.apply_workspace
        with mock.patch.object(self.launcher, "__file__", str(flat_root / "author_package_launcher.py")), \
             mock.patch.object(self.launcher, "prompt_for_source", source_prompt), \
             mock.patch.object(self.launcher, "prompt_for_workspace", workspace_prompt), \
             mock.patch.object(
                 self.launcher,
                 "run_console",
                 side_effect=lambda root: real_console(root, read=read_choice),
             ), \
             mock.patch.object(self.launcher, "apply_workspace", wraps=real_apply) as apply, \
             mock.patch("builtins.__import__", side_effect=without_tkinter), \
             redirect_stdout(io.StringIO()) as output:
            result = self.launcher.main([])
        return result, events, source_prompt, workspace_prompt, apply, output.getvalue()

    def test_flat_console_main_selects_source_then_workspace_and_applies_once(self):
        flat_root = self.fixture.directory / "平铺命令行工具包"
        self._make_flat_toolkit(flat_root)
        self._export(replace=True)
        source_before = self.fixture.source.read_bytes()

        result, events, source_prompt, workspace_prompt, apply, _output = self._run_console_main(
            flat_root, self.fixture.source, self.workspace
        )

        self.assertEqual(result, 0)
        self.assertEqual(events, ["source", "workspace"])
        source_prompt.assert_called_once()
        workspace_prompt.assert_called_once()
        apply.assert_called_once()
        self.assertEqual(apply.call_args.args[0], flat_root)
        self.assertEqual(Path(apply.call_args.args[2]), self.fixture.source)
        outputs = list(flat_root.glob("candidate-output-*"))
        self.assertEqual(len(outputs), 1)
        output_path = outputs[0]
        self.assertTrue((output_path / "candidate-handoff.zip").is_file())
        self.assertEqual(self.fixture.source.read_bytes(), source_before)

    def test_flat_console_source_cancel_stops_before_workspace_or_apply(self):
        flat_root = self.fixture.directory / "平铺取消来源工具包"
        self._make_flat_toolkit(flat_root)

        result, events, source_prompt, workspace_prompt, apply, _output = self._run_console_main(
            flat_root, "", self.workspace
        )

        self.assertEqual(result, 0)
        self.assertEqual(events, ["source"])
        source_prompt.assert_called_once()
        workspace_prompt.assert_not_called()
        apply.assert_not_called()

    def test_flat_console_workspace_cancel_does_not_apply(self):
        flat_root = self.fixture.directory / "平铺取消工作区工具包"
        self._make_flat_toolkit(flat_root)

        result, events, source_prompt, workspace_prompt, apply, _output = self._run_console_main(
            flat_root, self.fixture.source, ""
        )

        self.assertEqual(result, 0)
        self.assertEqual(events, ["source", "workspace"])
        source_prompt.assert_called_once()
        workspace_prompt.assert_called_once()
        apply.assert_not_called()

    def test_explicit_mismatched_source_fails_safely_without_output_or_source_change(self):
        flat_root = self.fixture.directory / "平铺离线工具包"
        self._make_flat_toolkit(flat_root)
        self._export(replace=True)
        wrong_source = self._make_mismatched_source(self.fixture.directory / "other-source.zip")
        wrong_source_before = wrong_source.read_bytes()
        before_outputs = set(flat_root.glob("candidate-output-*"))

        with self.assertRaises(ValueError) as context:
            self.launcher.apply_workspace(flat_root, self.workspace, wrong_source)

        self.assertNotIn(str(wrong_source), str(context.exception))
        self.assertNotIn(str(self.workspace), str(context.exception))
        self.assertEqual(wrong_source.read_bytes(), wrong_source_before)
        self.assertEqual(set(flat_root.glob("candidate-output-*")), before_outputs)

    def test_repeated_application_preserves_the_first_result(self):
        self._export()
        _, first = self.launcher.apply_workspace(self.root, self.workspace)
        original = (first / "decision-result.json").read_bytes()
        _, second = self.launcher.apply_workspace(self.root, self.workspace)
        self.assertNotEqual(first, second)
        self.assertTrue((second / "decision-result.json").is_file())
        self.assertEqual((first / "decision-result.json").read_bytes(), original)

    def test_corrupt_zip_does_not_leave_an_output_directory(self):
        self.workspace.write_bytes(b"invalid zip")
        before = set(self.root.iterdir())
        with self.assertRaises(ValueError):
            self.launcher.apply_workspace(self.root, self.workspace)
        self.assertEqual(set(self.root.iterdir()), before)

    def test_gui_failure_falls_back_to_typed_path(self):
        calls = []

        class FailingDialog:
            def askopenfilename(self, **_kwargs):
                calls.append("dialog")
                raise RuntimeError("GUI unavailable")

        selected = self.launcher.choose_workspace(FailingDialog(), lambda: f'"{self.workspace}"')
        self.assertEqual(selected, str(self.workspace))
        self.assertEqual(calls, ["dialog"])

    def test_cancelled_gui_and_prompt_do_not_create_output(self):
        reads = []

        class CancelledDialog:
            def askopenfilename(self, **_kwargs):
                return ""

        before = set(self.root.iterdir())
        self.assertEqual(self.launcher.choose_workspace(CancelledDialog(), lambda: reads.append(True) or ""), "")
        self.assertEqual(reads, [])
        self.assertEqual(set(self.root.iterdir()), before)

    def test_fallback_error_does_not_echo_original_path(self):
        secret_path = str(self.workspace)
        with self.assertRaises(ValueError) as context:
            self.launcher.apply_workspace(self.root, Path(secret_path + ".missing"))
        self.assertNotIn(secret_path, str(context.exception))

    def _run_main_with_dialog(self, selected, apply_result=None, apply_error=None, cleanup_error=None):
        launcher_copy = self.root / "author_package_launcher.py"
        shutil.copy2(LAUNCHER, launcher_copy)
        window = mock.Mock()
        window.destroy.side_effect = cleanup_error
        messages = SimpleNamespace(
            showinfo=mock.Mock(side_effect=RuntimeError("PRIVATE_DIALOG_EXCEPTION")),
            showerror=mock.Mock(side_effect=RuntimeError("PRIVATE_DIALOG_EXCEPTION")),
        )
        tkinter = SimpleNamespace(
            Tk=mock.Mock(return_value=window),
            filedialog=SimpleNamespace(askopenfilename=mock.Mock(return_value=selected)),
            messagebox=messages,
        )
        output = io.StringIO()
        with mock.patch.object(self.launcher, "__file__", str(launcher_copy)), mock.patch.dict(sys.modules, {"tkinter": tkinter}), mock.patch.object(
            self.launcher, "apply_workspace", return_value=apply_result, side_effect=apply_error
        ) as apply, redirect_stdout(output):
            exit_code = self.launcher.main([])
        return exit_code, output.getvalue(), apply, messages, window

    def _run_flat_gui_main(self, flat_root, selected_paths):
        launcher_copy = flat_root / "author_package_launcher.py"
        filedialog = SimpleNamespace(askopenfilename=mock.Mock(side_effect=selected_paths))
        window = mock.Mock()
        messagebox = SimpleNamespace(showinfo=mock.Mock(), showerror=mock.Mock())
        tkinter = SimpleNamespace(
            Tk=mock.Mock(return_value=window),
            filedialog=filedialog,
            messagebox=messagebox,
        )
        real_apply = self.launcher.apply_workspace
        output = io.StringIO()
        with mock.patch.object(self.launcher, "__file__", str(launcher_copy)), \
             mock.patch.dict(sys.modules, {"tkinter": tkinter}), \
             mock.patch.object(self.launcher, "apply_workspace", wraps=real_apply) as apply, \
             redirect_stdout(output):
            result = self.launcher.main([])
        return result, filedialog.askopenfilename, apply, messagebox, output.getvalue()

    def test_complete_package_main_uses_bundled_source_implicitly(self):
        launcher_copy = self.root / "author_package_launcher.py"
        shutil.copy2(LAUNCHER, launcher_copy)
        self._export(replace=True)
        window = mock.Mock()
        dialog = SimpleNamespace(askopenfilename=mock.Mock(return_value=str(self.workspace)))
        messages = SimpleNamespace(showinfo=mock.Mock(), showerror=mock.Mock())
        tkinter = SimpleNamespace(Tk=mock.Mock(return_value=window), filedialog=dialog, messagebox=messages)
        real_apply = self.launcher.apply_workspace
        with mock.patch.object(self.launcher, "__file__", str(launcher_copy)), \
             mock.patch.dict(sys.modules, {"tkinter": tkinter}), \
             mock.patch.object(self.launcher, "apply_workspace", wraps=real_apply) as apply, \
             redirect_stdout(io.StringIO()):
            result = self.launcher.main([])

        self.assertEqual(result, 0)
        dialog.askopenfilename.assert_called_once()
        apply.assert_called_once()
        self.assertEqual(len(apply.call_args.args), 2)
        outputs = list(self.root.glob("candidate-output-*"))
        self.assertEqual(len(outputs), 1)
        self.assertTrue((outputs[0] / "candidate-handoff.zip").is_file())

    def test_flat_gui_source_dialog_cancel_stops_before_workspace_or_apply(self):
        flat_root = self.fixture.directory / "平铺GUI取消来源"
        self._make_flat_toolkit(flat_root)

        result, dialog, apply, _messages, _output = self._run_flat_gui_main(flat_root, [""])

        self.assertEqual(result, 0)
        dialog.assert_called_once()
        self.assertIn("来源书稿", dialog.call_args.kwargs["title"])
        apply.assert_not_called()

    def test_flat_gui_workspace_dialog_cancel_does_not_apply(self):
        flat_root = self.fixture.directory / "平铺GUI取消工作区"
        self._make_flat_toolkit(flat_root)

        result, dialog, apply, _messages, _output = self._run_flat_gui_main(
            flat_root, [str(self.fixture.source), ""]
        )

        self.assertEqual(result, 0)
        self.assertEqual(dialog.call_count, 2)
        self.assertIn("来源书稿", dialog.call_args_list[0].kwargs["title"])
        self.assertIn("作者决定工作区", dialog.call_args_list[1].kwargs["title"])
        apply.assert_not_called()

    def test_candidate_success_survives_unavailable_result_dialog_without_reapplying(self):
        result_directory = self.root / "candidate-output-synthetic"
        code, text, apply, messages, window = self._run_main_with_dialog(
            str(self.workspace), ("CANDIDATE_CREATED", result_directory)
        )
        self.assertEqual(code, 0)
        apply.assert_called_once()
        self.assertIn("candidate-handoff.zip", text)
        self.assertIn(result_directory.name, text)
        self.assertIn("NOT_ASSESSED", text)
        self.assertIn("NOT_GRANTED", text)
        self.assertNotIn(str(self.root), text)
        self.assertNotIn("PRIVATE_DIALOG_EXCEPTION", text)
        messages.showerror.assert_not_called()
        window.destroy.assert_called_once()

    def test_recorded_decisions_survive_unavailable_result_dialog(self):
        result_directory = self.root / "candidate-output-synthetic"
        code, text, apply, messages, _window = self._run_main_with_dialog(
            str(self.workspace), ("DECISIONS_RECORDED", result_directory)
        )
        self.assertEqual(code, 0)
        apply.assert_called_once()
        self.assertIn("decision-result.json", text)
        self.assertNotIn("candidate-handoff.zip", text)
        self.assertNotIn(str(self.root), text)
        messages.showerror.assert_not_called()

    def test_processing_failure_survives_unavailable_error_dialog_without_leaking_details(self):
        code, text, apply, messages, window = self._run_main_with_dialog(
            str(self.workspace), apply_error=ValueError("PRIVATE_PROCESSING_EXCEPTION " + str(self.workspace))
        )
        self.assertEqual(code, 1)
        apply.assert_called_once()
        self.assertIn("处理失败", text)
        self.assertNotIn("PRIVATE_", text)
        self.assertNotIn(str(self.workspace), text)
        messages.showinfo.assert_not_called()
        window.destroy.assert_called_once()

    def test_main_cancel_does_not_apply_or_show_result_dialog(self):
        code, text, apply, messages, window = self._run_main_with_dialog("")
        self.assertEqual(code, 0)
        self.assertEqual(text, "")
        apply.assert_not_called()
        messages.showinfo.assert_not_called()
        messages.showerror.assert_not_called()
        window.destroy.assert_called_once()

    def test_cleanup_failure_preserves_success_failure_and_cancel_exit_codes(self):
        for selected, result, error, expected in (
            (str(self.workspace), ("CANDIDATE_CREATED", self.root / "candidate-output-synthetic"), None, 0),
            (str(self.workspace), None, ValueError("PRIVATE_PROCESSING_EXCEPTION"), 1),
            ("", None, None, 0),
        ):
            with self.subTest(expected=expected, cancelled=not selected):
                code, text, apply, _messages, window = self._run_main_with_dialog(
                    selected, result, error, RuntimeError("PRIVATE_CLEANUP_EXCEPTION")
                )
                self.assertEqual(code, expected)
                self.assertEqual(apply.call_count, int(bool(selected)))
                self.assertNotIn("PRIVATE_", text)
                window.destroy.assert_called_once()
    def test_cli_zip_argument_creates_candidate_without_echoing_path_or_body(self):
        self._export(replace=True)
        output = io.StringIO()
        apply_workspace = self.launcher.apply_workspace
        with patch.object(
            self.launcher,
            "apply_workspace",
            side_effect=lambda _root, workspace: apply_workspace(self.root, Path(workspace)),
        ), redirect_stdout(output):
            result = self.launcher.main([str(self.workspace)])

        self.assertEqual(result, 0)
        self.assertIn("CANDIDATE_CREATED", output.getvalue())
        self.assertIn("candidate-handoff.zip", output.getvalue())
        self.assertIn("NOT_ASSESSED / NOT_GRANTED", output.getvalue())
        self.assertNotIn(str(self.workspace), output.getvalue())
        self.assertNotIn(cli.PRIVATE_BODY, output.getvalue())
        candidates = list(self.root.glob("candidate-output-*"))
        self.assertEqual(len(candidates), 1)
        self.assertTrue((candidates[0] / "candidate-handoff.zip").is_file())

    def test_cli_rejects_extra_arguments_without_echoing_them(self):
        output = io.StringIO()
        with redirect_stdout(output):
            result = self.launcher.main(["private-first.zip", "private-second.zip"])

        self.assertEqual(result, 1)
        self.assertIn("参数无效", output.getvalue())
        self.assertNotIn("private-first.zip", output.getvalue())
        self.assertNotIn("private-second.zip", output.getvalue())
        self.assertFalse(list(self.root.glob("candidate-output-*")))

    def test_cli_failure_does_not_echo_path_or_create_output(self):
        secret_path = self.fixture.directory / "secret-workspace.zip"
        output = io.StringIO()
        with redirect_stdout(output):
            result = self.launcher.main([str(secret_path)])

        self.assertEqual(result, 1)
        self.assertIn("处理失败", output.getvalue())
        self.assertNotIn(str(secret_path), output.getvalue())
        self.assertFalse(list(self.root.glob("candidate-output-*")))

    def test_cli_validate_prints_only_a_safe_structural_summary(self):
        output = io.StringIO()
        with mock.patch.object(
            self.launcher, "__file__", str(self.root / "author_package_launcher.py")
        ), redirect_stdout(output):
            result = self.launcher.main(["validate", str(self.delivery_archive)])

        text = output.getvalue()
        self.assertEqual(result, 0)
        self.assertIn("READY_FOR_STRUCTURAL_HANDOFF", text)
        self.assertIn("STRUCTURE_ONLY", text)
        self.assertIn("NOT_ASSESSED", text)
        self.assertIn("NOT_GRANTED", text)
        self.assertNotIn(str(self.delivery_archive), text)
        self.assertNotIn(self.delivery_archive.name, text)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", text)
        self.assertNotIn("合成正文", text)

    def test_cli_validate_failure_uses_fixed_summary_without_path_or_zip_content(self):
        invalid_archive = self.delivery_fixture.directory / "PRIVATE_INVALID_DELIVERY.zip"
        invalid_archive.write_bytes(b"PRIVATE_ZIP_CONTENT_SENTINEL")
        output = io.StringIO()

        with mock.patch.object(
            self.launcher, "__file__", str(self.root / "author_package_launcher.py")
        ), redirect_stdout(output):
            result = self.launcher.main(["validate", str(invalid_archive)])

        text = output.getvalue()
        self.assertEqual(result, 1)
        self.assertIn("ZIP 核验未通过", text)
        self.assertNotIn(str(invalid_archive), text)
        self.assertNotIn(invalid_archive.name, text)
        self.assertNotIn("PRIVATE_ZIP_CONTENT_SENTINEL", text)
        self.assertNotIn("Traceback", text)

    def _run_delivery_gui(self, choice, selected_paths, receipt_choice=False):
        paths = (selected_paths if isinstance(selected_paths, (list, tuple))
                 else [selected_paths])
        message_choices = [choice]
        if choice is True:
            message_choices.append(receipt_choice)
        tkinter = SimpleNamespace(
            Tk=mock.Mock(return_value=mock.Mock()),
            filedialog=SimpleNamespace(askopenfilename=mock.Mock(side_effect=paths)),
            messagebox=SimpleNamespace(
                askyesnocancel=mock.Mock(side_effect=message_choices),
                showinfo=mock.Mock(),
                showerror=mock.Mock(),
            ),
        )
        validate = mock.Mock(wraps=self.launcher.validate_delivery_archive)
        with mock.patch.object(
                 self.launcher, "__file__", str(self.root / "author_package_launcher.py")
             ), \
             mock.patch.dict(sys.modules, {"tkinter": tkinter}), \
             mock.patch.object(self.launcher, "validate_delivery_archive", validate), \
             redirect_stdout(io.StringIO()) as output:
            result = self.launcher.main([])
        return result, tkinter, validate, output.getvalue()

    def test_gui_can_select_and_validate_delivery_archive(self):
        result, tkinter, validate, output = self._run_delivery_gui(
            True, str(self.delivery_archive)
        )

        self.assertEqual(result, 0)
        tkinter.filedialog.askopenfilename.assert_called_once()
        self.assertIn("整书交付 ZIP", tkinter.filedialog.askopenfilename.call_args.kwargs["title"])
        validate.assert_called_once()
        self.assertEqual(Path(validate.call_args.args[1]), self.delivery_archive)
        tkinter.messagebox.showinfo.assert_called_once()
        self.assertIn("READY_FOR_STRUCTURAL_HANDOFF", tkinter.messagebox.showinfo.call_args.args[1])
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", output)

    def test_gui_cancel_does_not_select_or_validate_a_delivery_archive(self):
        result, tkinter, validate, _output = self._run_delivery_gui(None, "")

        self.assertEqual(result, 0)
        tkinter.filedialog.askopenfilename.assert_not_called()
        validate.assert_not_called()
        tkinter.messagebox.showinfo.assert_not_called()
        tkinter.messagebox.showerror.assert_not_called()

    def test_console_fallback_can_validate_delivery_archive(self):
        answers = iter(["2", str(self.delivery_archive), "2"])
        real_console = self.launcher.run_console
        validate = mock.Mock(wraps=self.launcher.validate_delivery_archive)
        import_fn = builtins.__import__

        def without_tkinter(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "tkinter":
                raise ImportError("synthetic GUI unavailable")
            return import_fn(name, globals, locals, fromlist, level)

        output = io.StringIO()
        with mock.patch.object(self.launcher, "__file__", str(self.root / "author_package_launcher.py")), \
             mock.patch.object(
                 self.launcher,
                 "run_console",
                 side_effect=lambda root: real_console(root, read=lambda: next(answers)),
             ) as console, \
             mock.patch.object(self.launcher, "validate_delivery_archive", validate), \
             mock.patch("builtins.__import__", side_effect=without_tkinter), \
             redirect_stdout(output):
            result = self.launcher.main([])

        self.assertEqual(result, 0)
        console.assert_called_once()
        validate.assert_called_once()
        self.assertIn("READY_FOR_STRUCTURAL_HANDOFF", output.getvalue())
        self.assertIn("NOT_ASSESSED", output.getvalue())
        self.assertIn("NOT_GRANTED", output.getvalue())
        self.assertNotIn(str(self.delivery_archive), output.getvalue())
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", output.getvalue())

    def _delivery_receipt(self, book=None, *, wrong_hash=False):
        book = book or cli.fixtures._make_book()
        receipt = self.delivery_fixture._receipt_for_book(book)
        if wrong_hash:
            receipt["current_book_sha256"] = "c" * 64
        return self.delivery_fixture._write_receipt(book, raw=json.dumps(receipt, ensure_ascii=False))

    def test_cli_validate_with_paired_receipt_reports_snapshot_scope_without_leaks(self):
        book = cli.fixtures._make_book()
        receipt = self._delivery_receipt(book)
        output = io.StringIO()

        with mock.patch.object(
            self.launcher, "__file__", str(self.root / "author_package_launcher.py")
        ), redirect_stdout(output):
            result = self.launcher.main([
                "validate", str(self.delivery_archive), "--receipt", str(receipt),
            ])

        text = output.getvalue()
        self.assertEqual(result, 0)
        self.assertIn("STRUCTURE_AND_RECEIPT_SNAPSHOT", text)
        self.assertIn("当前书稿快照", text)
        self.assertIn("来源 ZIP", text)
        self.assertIn("候选 ZIP 未独立核验", text)
        self.assertNotIn("来源回执校验通过", text)
        self.assertIn("NOT_ASSESSED", text)
        self.assertIn("NOT_GRANTED", text)
        self.assertNotIn(str(self.delivery_archive), text)
        self.assertNotIn(str(receipt), text)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", text)
        self.assertNotIn("合成正文", text)

    def test_cli_rejects_mismatched_receipt_with_fixed_failure_without_leaks(self):
        receipt = self._delivery_receipt(wrong_hash=True)
        output = io.StringIO()

        with mock.patch.object(
            self.launcher, "__file__", str(self.root / "author_package_launcher.py")
        ), redirect_stdout(output):
            result = self.launcher.main([
                "validate", str(self.delivery_archive), "--receipt", str(receipt),
            ])

        text = output.getvalue()
        self.assertEqual(result, 1)
        self.assertIn("ZIP 核验未通过", text)
        self.assertNotIn(str(self.delivery_archive), text)
        self.assertNotIn(str(receipt), text)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", text)
        self.assertNotIn("合成正文", text)
        self.assertNotIn("Traceback", text)

    def test_gui_can_validate_delivery_archive_with_paired_receipt(self):
        book = cli.fixtures._make_book()
        receipt = self._delivery_receipt(book)
        result, tkinter, validate, output = self._run_delivery_gui(
            True, [str(self.delivery_archive), str(receipt)], receipt_choice=True
        )

        self.assertEqual(result, 0)
        self.assertEqual(tkinter.filedialog.askopenfilename.call_count, 2)
        self.assertIn("整书交付 ZIP", tkinter.filedialog.askopenfilename.call_args_list[0].kwargs["title"])
        self.assertIn("来源回执 JSON", tkinter.filedialog.askopenfilename.call_args_list[1].kwargs["title"])
        self.assertEqual(Path(validate.call_args.args[1]), self.delivery_archive)
        self.assertEqual(Path(validate.call_args.args[2]), receipt)
        self.assertIn("当前书稿快照", tkinter.messagebox.showinfo.call_args.args[1])
        self.assertIn("来源 ZIP", tkinter.messagebox.showinfo.call_args.args[1])
        self.assertIn("候选 ZIP 未独立核验", tkinter.messagebox.showinfo.call_args.args[1])
        self.assertNotIn(str(receipt), output)
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", output)

    def test_gui_cancelled_receipt_selection_does_not_validate_zip(self):
        result, tkinter, validate, _output = self._run_delivery_gui(
            True, [str(self.delivery_archive), ""], receipt_choice=True
        )

        self.assertEqual(result, 0)
        self.assertEqual(tkinter.filedialog.askopenfilename.call_count, 2)
        validate.assert_not_called()
        tkinter.messagebox.showinfo.assert_not_called()
        tkinter.messagebox.showerror.assert_not_called()

    def test_console_fallback_can_validate_delivery_archive_with_paired_receipt(self):
        book = cli.fixtures._make_book()
        receipt = self._delivery_receipt(book)
        answers = iter(["2", str(self.delivery_archive), "1", str(receipt)])
        real_console = self.launcher.run_console
        validate = mock.Mock(wraps=self.launcher.validate_delivery_archive)
        import_fn = builtins.__import__

        def without_tkinter(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "tkinter":
                raise ImportError("synthetic GUI unavailable")
            return import_fn(name, globals, locals, fromlist, level)

        output = io.StringIO()
        with mock.patch.object(self.launcher, "__file__", str(self.root / "author_package_launcher.py")), \
             mock.patch.object(
                 self.launcher,
                 "run_console",
                 side_effect=lambda root: real_console(root, read=lambda: next(answers)),
             ), \
             mock.patch.object(self.launcher, "validate_delivery_archive", validate), \
             mock.patch("builtins.__import__", side_effect=without_tkinter), \
             redirect_stdout(output):
            result = self.launcher.main([])

        self.assertEqual(result, 0)
        validate.assert_called_once()
        self.assertEqual(Path(validate.call_args.args[1]), self.delivery_archive)
        self.assertEqual(Path(validate.call_args.args[2]), receipt)
        self.assertIn("STRUCTURE_AND_RECEIPT_SNAPSHOT", output.getvalue())
        self.assertIn("当前书稿快照", output.getvalue())
        self.assertIn("候选 ZIP 未独立核验", output.getvalue())
        self.assertIn("NOT_ASSESSED", output.getvalue())
        self.assertIn("NOT_GRANTED", output.getvalue())
        self.assertNotIn(str(receipt), output.getvalue())
        self.assertNotIn("PRIVATE_SYNTHETIC_TITLE", output.getvalue())


if __name__ == "__main__":
    unittest.main()
