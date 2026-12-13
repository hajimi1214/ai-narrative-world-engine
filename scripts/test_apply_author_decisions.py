"""Synthetic, CLI-level acceptance tests for private author-decision handoff."""

import copy
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

if __package__:
    from . import test_validate_full_delivery_bundle as full_bundle_fixtures
    from . import test_validate_offline_delivery as fixtures
    from . import validate_offline_delivery as validator
else:
    import test_validate_full_delivery_bundle as full_bundle_fixtures
    import test_validate_offline_delivery as fixtures
    import validate_offline_delivery as validator


SCRIPT = Path(__file__).with_name("apply_author_decisions.py")
REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
ISSUE_IDS = [f"C-{number:02d}" for number in range(1, 6)]
PRIVATE_NOTE = "SYNTHETIC_PRIVATE_AUTHOR_NOTE_DO_NOT_PRINT"
PRIVATE_BODY = "SYNTHETIC_PRIVATE_REPLACEMENT_DO_NOT_PRINT\n第二段含汉字🌊𠀀。"


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


class AuthorDecisionCliTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(
            prefix=".tmp-author-decisions-", dir=REPOSITORY_ROOT
        )
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.book = fixtures._make_book()
        self.source = self.directory / "synthetic-source.zip"
        self._write_source(self.book)
        self.original_source = self.source.read_bytes()

    def _write_source(self, book):
        with zipfile.ZipFile(self.source, "w", compression=zipfile.ZIP_STORED) as archive:
            archive.writestr("book.json", json.dumps(book, ensure_ascii=False))
            archive.writestr("delivery-check.json", json.dumps(fixtures._make_check(book), ensure_ascii=False))
            archive.writestr("manuscript.txt", fixtures._manuscript_text(book))
            archive.writestr("manuscript.md", fixtures._manuscript_markdown(book))
        fixtures._patch_utf8_flags(self.source)

    def _run(self, *arguments):
        environment = os.environ.copy()
        for name in ("TEMP", "TMP", "TMPDIR"):
            environment[name] = str(self.directory)
        process = subprocess.run(
            [sys.executable, str(SCRIPT), *(str(value) for value in arguments)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=environment,
            check=False,
        )
        self.assertEqual(process.stderr, "", "CLI must sanitize errors rather than emit a traceback")
        self.assertEqual(len(process.stdout.splitlines()), 1, "CLI emits one fixed summary only")
        summary = json.loads(process.stdout)
        self.assertIsInstance(summary, dict)
        self.assertIn("status", summary)
        self.assertEqual(summary.get("literary_quality_status"), "NOT_ASSESSED")
        self.assertEqual(summary.get("quality_approval"), "NOT_GRANTED")
        self.assertFalse(any(value in process.stdout for value in (
            str(self.directory), self.source.name, self.book["title"], PRIVATE_NOTE, PRIVATE_BODY,
            self.book["chapters"][0]["body"],
        )), "stdout must not contain paths, source content or author notes")
        return process, summary

    def _run_without_default_tempdir(self, *arguments):
        environment = os.environ.copy()
        for name in ("TEMP", "TMP", "TMPDIR"):
            environment[name] = str(self.directory)
        trace_path = self.directory / "synthetic-tempdir-trace.json"
        environment["SYNTHETIC_TEMP_DIR_TRACE"] = str(trace_path)
        bootstrap = "\n".join((
            "import json,os,runpy,sys,tempfile",
            "original=tempfile.TemporaryDirectory",
            "created=[]",
            "def guarded(*args, **kwargs):",
            "    if kwargs.get('dir') is None: raise OSError('SYNTHETIC_DEFAULT_TEMP_DISABLED')",
            "    value=original(*args, **kwargs)",
            "    created.append(value.name)",
            "    return value",
            "tempfile.TemporaryDirectory=guarded",
            "script=sys.argv[1]",
            "sys.path.insert(0,os.path.dirname(script))",
            "sys.argv=[script,*sys.argv[2:]]",
            "exit_code=0",
            "try:",
            "    runpy.run_path(script, run_name='__main__')",
            "except SystemExit as error:",
            "    exit_code=error.code if isinstance(error.code, int) else 0",
            "with open(os.environ['SYNTHETIC_TEMP_DIR_TRACE'],'w',encoding='utf-8') as trace: json.dump(created,trace)",
            "raise SystemExit(exit_code)",
        ))
        process = subprocess.run(
            [sys.executable, "-c", bootstrap, str(SCRIPT), *(str(value) for value in arguments)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=environment,
            check=False,
        )
        self.assertEqual(process.stderr, "", "CLI must sanitize errors rather than emit a traceback")
        self.assertEqual(len(process.stdout.splitlines()), 1, "CLI emits one fixed summary only")
        summary = json.loads(process.stdout)
        self.assertEqual(summary.get("literary_quality_status"), "NOT_ASSESSED")
        self.assertEqual(summary.get("quality_approval"), "NOT_GRANTED")
        self.assertFalse(any(value in process.stdout for value in (
            str(self.directory), self.source.name, self.book["title"], PRIVATE_NOTE, PRIVATE_BODY,
            self.book["chapters"][0]["body"], "SYNTHETIC_DEFAULT_TEMP_DISABLED",
        )), "CLI must not leak local paths, content, or the injected temporary-directory error")
        self.last_tempdirs = json.loads(trace_path.read_text("utf-8"))
        return process, summary

    def _assert_tempdirs_under(self, parent):
        expected_parent = Path(parent).resolve()
        for temporary in self.last_tempdirs:
            self.assertEqual(Path(temporary).resolve().parent, expected_parent)

    def _prepare(self):
        directory = self.directory / "decisions"
        process, summary = self._run("prepare", self.source, directory)
        self.assertEqual(process.returncode, 0)
        decisions_path = directory / "author-decisions.json"
        index_path = directory / "source-index.json"
        decisions = json.loads(decisions_path.read_text("utf-8"))
        index = json.loads(index_path.read_text("utf-8"))
        return directory, decisions_path, decisions, index

    def _save_decisions(self, path, decisions):
        path.write_text(json.dumps(decisions, ensure_ascii=False), encoding="utf-8")

    def _write_exported_workspace_zip(self, path, decisions, index, replacements=None, extra_members=()):
        replacements = replacements or {}
        files = [
            ("author-decisions.json", json.dumps(decisions, ensure_ascii=False, indent=2) + "\n"),
            ("source-index.json", json.dumps(index, ensure_ascii=False, indent=2) + "\n"),
        ]
        for row in decisions["decisions"]:
            if row["resolution"] == "REPLACE_CHAPTER":
                files.append((row["replacement_file"], replacements[row["issue_id"]]))
        files.append((
            "README.txt",
            "作者决定工作区（本机文件）\n\n"
            "本 ZIP 不包含来源 ZIP。应用决定时请同时提供匹配的来源 ZIP。\n"
            "此工作区不代表文学评估或质量批准：NOT_ASSESSED / NOT_GRANTED。\n",
        ))
        files.extend(extra_members)

        with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_STORED) as archive:
            for name, content in files:
                entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                entry.compress_type = zipfile.ZIP_STORED
                entry.create_system = 3
                entry.external_attr = (0o100600 << 16)
                archive.writestr(entry, content.encode("utf-8"))
        fixtures._patch_utf8_flags(path)

    def _replacement(self, decisions, chapter_number=2, filename="replacement.txt", issue_index=0):
        chapter = self.book["chapters"][chapter_number - 1]
        decisions["decisions"][issue_index].update({
            "resolution": "REPLACE_CHAPTER",
            "chapter_number": chapter_number,
            "expected_body_sha256": _sha(chapter["body"].encode("utf-8")),
            "replacement_file": filename,
            "author_note": PRIVATE_NOTE,
        })

    def _assert_invalid(self, arguments, output):
        process, summary = self._run(*arguments)
        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "INVALID_DECISIONS")
        if not output.exists():
            self.assertFalse(output.exists())
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_prepare_outputs_five_undecided_items_and_hash_only_chapter_index(self):
        directory, _, decisions, index = self._prepare()
        self.assertEqual(decisions["schema_version"], "author-decisions.v1")
        self.assertEqual(decisions["source_archive_sha256"], _sha(self.original_source))
        self.assertEqual([row["issue_id"] for row in decisions["decisions"]], ISSUE_IDS)
        for row in decisions["decisions"]:
            self.assertEqual(row["resolution"], "UNDECIDED")
            self.assertEqual(row["author_note"], "")
            for field in ("chapter_number", "replacement_file", "expected_body_sha256"):
                self.assertIsNone(row[field])
        rows = index if isinstance(index, list) else index["chapters"]
        self.assertEqual([row["chapter_number"] for row in rows], list(range(1, 13)))
        for row, chapter in zip(rows, self.book["chapters"]):
            self.assertEqual(set(row), {"chapter_number", "body_sha256"})
            self.assertEqual(row["body_sha256"], _sha(chapter["body"].encode("utf-8")))
        for path in directory.iterdir():
            if path.is_file():
                self.assertNotIn(self.book["title"], path.read_text("utf-8"))
                self.assertNotIn(self.book["chapters"][0]["body"], path.read_text("utf-8"))
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_keep_defer_and_undecided_record_decisions_without_creating_candidate(self):
        _, path, decisions, _ = self._prepare()
        decisions["decisions"][0].update(resolution="KEEP", author_note=PRIVATE_NOTE)
        decisions["decisions"][1].update(resolution="DEFER", author_note=PRIVATE_NOTE)
        self._save_decisions(path, decisions)
        output = self.directory / "recorded"
        process, summary = self._run("apply", self.source, path, output)
        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "DECISIONS_RECORDED")
        self.assertFalse((output / "candidate.zip").exists())
        self.assertFalse((output / "candidate-handoff.zip").exists())
        self.assertFalse((output / "candidate-status.json").exists())
        self.assertFalse((output / "README.txt").exists())
        result = (output / "decision-result.json").read_text("utf-8")
        self.assertNotIn(PRIVATE_NOTE, result)
        self.assertNotIn(self.book["title"], result)
        self.assertIn(_sha(self.original_source), result)
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_replacement_builds_valid_synchronized_candidate_and_preserves_frozen_chapter(self):
        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions)
        (directory / "replacement.txt").write_bytes(PRIVATE_BODY.encode("utf-8"))
        self._save_decisions(path, decisions)
        output = self.directory / "candidate"
        process, _ = self._run("apply", self.source, path, output)
        self.assertEqual(process.returncode, 0)
        candidate = output / "candidate.zip"
        check_summary = validator.validate_archive(candidate)
        self.assertEqual(check_summary["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual(check_summary["quality_approval"], "NOT_GRANTED")
        with zipfile.ZipFile(candidate) as archive:
            self.assertEqual(set(archive.namelist()), validator.NAMES)
            book = json.loads(archive.read("book.json"))
            check = json.loads(archive.read("delivery-check.json"))
        self.assertEqual(book["title"], self.book["title"])
        self.assertEqual([row["number"] for row in book["chapters"]], list(range(1, 13)))
        self.assertEqual(book["chapters"][1]["body"], PRIVATE_BODY)
        self.assertEqual(book["chapters"][1]["saved_at"], book["exported_at"])
        for before, after in zip(self.book["chapters"], book["chapters"]):
            if before["number"] != 2:
                self.assertEqual(after, before)
        changed_row = next(row for row in check["chapters"] if row["number"] == 2)
        self.assertEqual(changed_row["saved_character_count"], len(PRIVATE_BODY))
        self.assertEqual(changed_row["han_character_count"], fixtures._han_count(PRIVATE_BODY))
        self.assertEqual(check["literary_quality_status"], "NOT_ASSESSED")
        self.assertEqual(check["formal_quality_approval"], "NOT_GRANTED")
        result = (output / "decision-result.json").read_text("utf-8")
        self.assertNotIn(PRIVATE_NOTE, result)
        self.assertNotIn(PRIVATE_BODY, result)
        self.assertNotIn(self.book["title"], result)
        self.assertIn(_sha(candidate.read_bytes()), result)
        self.assertIn(_sha(PRIVATE_BODY.encode("utf-8")), result)

        handoff_path = output / "candidate-handoff.zip"
        self.assertTrue(handoff_path.is_file())
        with zipfile.ZipFile(handoff_path) as handoff:
            self.assertEqual(
                set(handoff.namelist()),
                {"candidate.zip", "decision-result.json", "candidate-status.json", "README.txt"},
            )
            self.assertEqual(handoff.namelist(), [
                "candidate.zip", "decision-result.json", "candidate-status.json", "README.txt",
            ])
            bundled_candidate = handoff.read("candidate.zip")
            bundled_result = handoff.read("decision-result.json").decode("utf-8")
            status_raw = handoff.read("candidate-status.json").decode("utf-8")
            readme = handoff.read("README.txt").decode("utf-8")
        self.assertEqual(bundled_candidate, candidate.read_bytes())
        self.assertEqual(validator.validate_archive(candidate).get("status"), "READY_FOR_STRUCTURAL_HANDOFF")
        self.assertEqual((output / "candidate-status.json").read_text("utf-8"), status_raw)
        self.assertEqual((output / "README.txt").read_text("utf-8"), readme)

        handoff_status = json.loads(status_raw)
        self.assertEqual(handoff_status["schema_version"], "offline-candidate-handoff.v1")
        self.assertEqual(handoff_status["status"], "CANDIDATE_FOR_AUTHOR_REVIEW")
        self.assertEqual(handoff_status["source_archive_type"], "FOUR_FILE_WORKBENCH")
        self.assertEqual(handoff_status["source_archive_sha256"], _sha(self.original_source))
        self.assertEqual(handoff_status["candidate_archive_sha256"], _sha(candidate.read_bytes()))
        self.assertEqual(handoff_status["candidate_file_names"], [
            "book.json", "delivery-check.json", "manuscript.md", "manuscript.txt",
        ])
        self.assertEqual(handoff_status["source_companion_files_not_in_candidate"], [])
        self.assertEqual(handoff_status["companion_freshness_status"], "NOT_INCLUDED")
        self.assertEqual(handoff_status["check_type"], "STRUCTURE_ONLY")
        self.assertEqual(handoff_status["literary_quality_status"], "NOT_ASSESSED")
        self.assertEqual(handoff_status["quality_approval"], "NOT_GRANTED")
        self.assertEqual(handoff_status["formal_quality_approval"], "NOT_GRANTED")
        self.assertIn("/offline-writing", readme)
        self.assertIn("candidate.zip", readme)
        self.assertIn("EPUB", readme)
        self.assertIn("连续性清单", readme)
        self.assertIn("不代表文学审校", readme)
        for sidecar in (bundled_result, status_raw, readme):
            self.assertNotIn(PRIVATE_NOTE, sidecar)
            self.assertNotIn(PRIVATE_BODY, sidecar)
            self.assertNotIn(str(self.directory), sidecar)
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_apply_accepts_web_exported_workspace_zip_and_builds_handoff(self):
        _, _, decisions, index = self._prepare()
        self._replacement(decisions, filename="replacement-C-01.txt")
        replacement_body = "SYNTHETIC_WEB_ZIP_REPLACEMENT\n网页导出替换稿🌊。"
        workspace = self.directory / "web-exported-workspace.zip"
        self._write_exported_workspace_zip(
            workspace,
            decisions,
            index,
            replacements={"C-01": replacement_body},
        )
        output = self.directory / "web-zip-candidate"

        process, summary = self._run("apply", self.source, workspace, output)

        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "CANDIDATE_CREATED")
        with zipfile.ZipFile(output / "candidate.zip") as candidate:
            book = json.loads(candidate.read("book.json"))
        self.assertEqual(book["chapters"][1]["body"], replacement_body)
        with zipfile.ZipFile(output / "candidate-handoff.zip") as handoff:
            self.assertEqual(set(handoff.namelist()), {
                "candidate.zip", "decision-result.json", "candidate-status.json", "README.txt",
            })
            status = json.loads(handoff.read("candidate-status.json"))
        self.assertEqual(status["status"], "CANDIDATE_FOR_AUTHOR_REVIEW")
        self.assertEqual(status["quality_approval"], "NOT_GRANTED")
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_apply_rejects_extra_member_in_exported_workspace_zip(self):
        _, _, decisions, index = self._prepare()
        workspace = self.directory / "workspace-with-extra-member.zip"
        self._write_exported_workspace_zip(
            workspace,
            decisions,
            index,
            extra_members=(("unexpected.txt", "SYNTHETIC_UNEXPECTED_MEMBER"),),
        )
        output = self.directory / "extra-member-output"

        process, summary = self._run("apply", self.source, workspace, output)

        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "INVALID_DECISIONS")
        self.assertFalse(output.exists())
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_apply_accepts_author_note_over_one_mib_in_exported_workspace_zip(self):
        _, _, decisions, index = self._prepare()
        private_note_sentinel = "SYNTHETIC_OVERSIZED_AUTHOR_NOTE_DO_NOT_PRINT"
        decisions["decisions"][0]["author_note"] = private_note_sentinel + ("N" * (1024 * 1024 + 1))
        workspace = self.directory / "oversized-author-note-workspace.zip"
        self._write_exported_workspace_zip(workspace, decisions, index)
        output = self.directory / "oversized-author-note-output"

        process, summary = self._run("apply", self.source, workspace, output)

        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "DECISIONS_RECORDED")
        self.assertNotIn(private_note_sentinel, process.stdout)
        result = json.loads((output / "decision-result.json").read_text("utf-8"))
        self.assertFalse(any("author_note" in row for row in result["decisions"]))
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_boundary_titles_survive_author_decision_candidate_rendering(self):
        self.book["chapters"][0]["title"] = "\ufeff \t"
        self.book["chapters"][1]["title"] = "\u0085第2章·保留NEL\u0085"
        self.book["chapters"][2]["title"] = "\u001c第3章·保留FS\u001c"
        self.book["chapters"][3]["title"] = " \ufeff第4章·常规裁边\ufeff "
        self._write_source(self.book)
        self.original_source = self.source.read_bytes()
        self.assertEqual(validator.validate_archive(self.source)["status"], "READY_FOR_STRUCTURAL_HANDOFF")

        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions, chapter_number=2)
        (directory / "replacement.txt").write_bytes(PRIVATE_BODY.encode("utf-8"))
        self._save_decisions(path, decisions)
        output = self.directory / "boundary-title-candidate"
        process, summary = self._run("apply", self.source, path, output)

        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "CANDIDATE_CREATED")
        candidate = output / "candidate.zip"
        self.assertEqual(validator.validate_archive(candidate)["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        with zipfile.ZipFile(candidate) as archive:
            candidate_book = json.loads(archive.read("book.json"))
            candidate_text = archive.read("manuscript.txt").decode("utf-8")
            candidate_markdown = archive.read("manuscript.md").decode("utf-8")

        # These expected headings model ECMAScript String.prototype.trim, rather than
        # duplicating Python's broader default str.strip() behavior.
        expected_headings = [
            "第1章", "\u0085第2章·保留NEL\u0085", "\u001c第3章·保留FS\u001c", "第4章·常规裁边",
        ]
        actual_headings = [
            fixtures._web_compatible_chapter_title(chapter) for chapter in candidate_book["chapters"][:4]
        ]
        self.assertEqual(actual_headings, expected_headings)
        self.assertEqual(
            [chapter["title"] for chapter in candidate_book["chapters"]],
            [chapter["title"] for chapter in self.book["chapters"]],
        )
        self.assertEqual(candidate_book["chapters"][1]["body"], PRIVATE_BODY)
        self.assertEqual(candidate_book["chapters"][2], self.book["chapters"][2])
        self.assertEqual(candidate_text, fixtures._manuscript_text(candidate_book))
        self.assertEqual(candidate_markdown, fixtures._manuscript_markdown(candidate_book))
        for heading, chapter in zip(expected_headings, candidate_book["chapters"][:4]):
            self.assertIn(f"{heading}\n\n{chapter['body']}", candidate_text)
            self.assertIn(f"## {heading}\n\n{chapter['body']}", candidate_markdown)
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_full_bundle_handoff_lists_unrefreshed_companion_files(self):
        full_bundle_fixtures._write_full_bundle(self.source, book=self.book)
        self.original_source = self.source.read_bytes()
        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions)
        (directory / "replacement.txt").write_bytes(PRIVATE_BODY.encode("utf-8"))
        self._save_decisions(path, decisions)
        output = self.directory / "full-bundle-candidate"

        process, summary = self._run("apply", self.source, path, output)

        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "CANDIDATE_CREATED")
        with zipfile.ZipFile(output / "candidate-handoff.zip") as handoff:
            status = json.loads(handoff.read("candidate-status.json"))
        self.assertEqual(status["source_archive_type"], "ELEVEN_FILE_FULL_BUNDLE")
        self.assertEqual(status["source_companion_files_not_in_candidate"], sorted(
            full_bundle_fixtures.FULL_NAMES - full_bundle_fixtures.CORE_NAMES
        ))
        self.assertEqual(status["companion_freshness_status"], "NOT_REASSESSED")
        self.assertEqual(status["quality_approval"], "NOT_GRANTED")
        self.assertEqual(status["formal_quality_approval"], "NOT_GRANTED")
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_rejects_replacement_of_frozen_chapter_without_creating_output(self):
        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions, chapter_number=3)
        (directory / "replacement.txt").write_bytes(PRIVATE_BODY.encode("utf-8"))
        self._save_decisions(path, decisions)
        output = self.directory / "frozen-output"
        self._assert_invalid(("apply", self.source, path, output), output)
        self.assertFalse(output.exists())

    def test_rejects_stale_archive_and_body_hash_without_partial_output(self):
        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions)
        (directory / "replacement.txt").write_bytes(PRIVATE_BODY.encode("utf-8"))
        for field in ("source_archive_sha256", "expected_body_sha256"):
            with self.subTest(field=field):
                altered = copy.deepcopy(decisions)
                target = altered if field == "source_archive_sha256" else altered["decisions"][0]
                target[field] = "0" * 64
                self._save_decisions(path, altered)
                output = self.directory / field
                self._assert_invalid(("apply", self.source, path, output), output)
                self.assertFalse(output.exists())

    def test_rejects_source_archive_changed_after_prepare(self):
        _, path, _, _ = self._prepare()
        altered_book = copy.deepcopy(self.book)
        altered_book["chapters"][1]["body"] += " SYNTHETIC_SOURCE_CHANGED"
        self._write_source(altered_book)
        self.original_source = self.source.read_bytes()
        self.assertNotEqual(_sha(self.original_source), json.loads(path.read_text("utf-8"))["source_archive_sha256"])
        output = self.directory / "stale-source"
        self._assert_invalid(("apply", self.source, path, output), output)
        self.assertFalse(output.exists())

    def test_rejects_tampered_source_index_without_partial_output(self):
        directory, path, _, index = self._prepare()
        rows = index if isinstance(index, list) else index["chapters"]
        rows[1]["body_sha256"] = "0" * 64
        index_path = directory / "source-index.json"
        index_path.write_text(json.dumps(index), encoding="utf-8")
        output = self.directory / "tampered-source-index"
        process, summary = self._run("apply", self.source, path, output)
        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "INVALID_DECISIONS")
        self.assertFalse(output.exists())
        self.assertEqual(self.source.read_bytes(), self.original_source)

    def test_rejects_identical_replacement_without_creating_candidate(self):
        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions)
        existing_body = self.book["chapters"][1]["body"]
        (directory / "replacement.txt").write_text(existing_body, encoding="utf-8")
        self._save_decisions(path, decisions)
        output = self.directory / "unchanged-replacement"
        self._assert_invalid(("apply", self.source, path, output), output)
        self.assertFalse(output.exists())

    def test_rejects_duplicate_issue_or_duplicate_chapter_replacement(self):
        directory, path, decisions, _ = self._prepare()
        (directory / "replacement.txt").write_bytes(PRIVATE_BODY.encode("utf-8"))
        for duplicate_kind in ("issue", "chapter"):
            with self.subTest(kind=duplicate_kind):
                altered = copy.deepcopy(decisions)
                if duplicate_kind == "issue":
                    altered["decisions"][1]["issue_id"] = "C-01"
                else:
                    self._replacement(altered, issue_index=0)
                    self._replacement(altered, issue_index=1)
                self._save_decisions(path, altered)
                output = self.directory / ("duplicate-" + duplicate_kind)
                self._assert_invalid(("apply", self.source, path, output), output)
                self.assertFalse(output.exists())

    def test_rejects_path_traversal_absolute_path_and_empty_replacement(self):
        directory, path, decisions, _ = self._prepare()
        outside = self.directory / "outside.txt"
        outside.write_bytes(PRIVATE_BODY.encode("utf-8"))
        (directory / "empty.txt").write_text(" \n\t", encoding="utf-8")
        for index, filename in enumerate(("../outside.txt", str(outside), "empty.txt")):
            with self.subTest(filename_kind=index):
                altered = copy.deepcopy(decisions)
                self._replacement(altered, filename=filename)
                self._save_decisions(path, altered)
                output = self.directory / f"bad-path-{index}"
                self._assert_invalid(("apply", self.source, path, output), output)
                self.assertFalse(output.exists())
        self.assertEqual(outside.read_bytes(), PRIVATE_BODY.encode("utf-8"))

    def test_rejects_oversized_replacement_without_partial_output(self):
        directory, path, decisions, _ = self._prepare()
        self._replacement(decisions)
        with (directory / "replacement.txt").open("wb") as replacement:
            replacement.write(b"A" * (16 * 1024 * 1024 + 1))
        self._save_decisions(path, decisions)
        output = self.directory / "oversized"
        self._assert_invalid(("apply", self.source, path, output), output)
        self.assertFalse(output.exists())

    def test_rejects_existing_output_and_keeps_existing_files(self):
        _, path, _, _ = self._prepare()
        output = self.directory / "existing"
        output.mkdir()
        sentinel = output / "keep.txt"
        sentinel.write_text("KEEP_EXISTING_SYNTHETIC", encoding="utf-8")
        self._assert_invalid(("apply", self.source, path, output), output)
        self.assertEqual(sentinel.read_text("utf-8"), "KEEP_EXISTING_SYNTHETIC")
        self.assertEqual(list(output.iterdir()), [sentinel])

    def test_rejects_output_ancestor_of_inputs_without_modifying_inputs(self):
        _, path, _, _ = self._prepare()
        before = path.read_bytes()
        self._assert_invalid(("apply", self.source, path, self.directory), self.directory)
        self.assertEqual(path.read_bytes(), before)

    def test_rejects_invalid_source_before_preparation_without_creating_output(self):
        self.source.write_bytes(b"SYNTHETIC_CORRUPT_SECRET_MUST_NOT_LEAK")
        self.original_source = self.source.read_bytes()
        output = self.directory / "invalid-source"
        self._assert_invalid(("prepare", self.source, output), output)
        self.assertFalse(output.exists())

    def test_rejects_wrong_decision_schema_and_resolution_without_partial_output(self):
        _, path, decisions, _ = self._prepare()
        for kind in ("schema", "resolution", "missing-issue"):
            with self.subTest(kind=kind):
                altered = copy.deepcopy(decisions)
                if kind == "schema":
                    altered["schema_version"] = "SYNTHETIC_INVALID_SCHEMA"
                elif kind == "resolution":
                    altered["decisions"][0]["resolution"] = "AUTO_APPROVE"
                else:
                    altered["decisions"].pop()
                self._save_decisions(path, altered)
                output = self.directory / kind
                self._assert_invalid(("apply", self.source, path, output), output)
                self.assertFalse(output.exists())

    def test_prepare_and_apply_use_destination_parent_when_default_tempdir_is_unavailable(self):
        existing = self.directory / "guarded-existing-destination"
        existing.mkdir()
        marker = existing / "preserve.txt"
        marker.write_text("SYNTHETIC_PRESERVE_EXISTING", encoding="utf-8")
        process, summary = self._run_without_default_tempdir("prepare", self.source, existing)
        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "INVALID_DECISIONS")
        self.assertEqual(self.last_tempdirs, [], "an invalid destination must be rejected before scratch creation")
        self.assertEqual(marker.read_text("utf-8"), "SYNTHETIC_PRESERVE_EXISTING")

        decision_directory = self.directory / "guarded-decisions"
        process, summary = self._run_without_default_tempdir("prepare", self.source, decision_directory)
        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "DECISIONS_PREPARED")
        self._assert_tempdirs_under(decision_directory.parent)
        self.assertFalse(list(self.directory.glob(".author-decision-source-*")))

        decisions_path = decision_directory / "author-decisions.json"
        decisions = json.loads(decisions_path.read_text("utf-8"))
        self._replacement(decisions, chapter_number=2)
        replacement_body = "SYNTHETIC_GUARDED_REPLACEMENT\n第二段🌊。"
        (decision_directory / "replacement.txt").write_bytes(replacement_body.encode("utf-8"))
        self._save_decisions(decisions_path, decisions)
        output = self.directory / "guarded-candidate"
        process, summary = self._run_without_default_tempdir("apply", self.source, decisions_path, output)
        self.assertEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "CANDIDATE_CREATED")
        self._assert_tempdirs_under(output.parent)

        candidate_path = output / "candidate.zip"
        self.assertEqual(validator.validate_archive(candidate_path)["status"], "READY_FOR_STRUCTURAL_HANDOFF")
        with zipfile.ZipFile(candidate_path) as archive:
            candidate_book = json.loads(archive.read("book.json"))
        self.assertEqual(candidate_book["chapters"][1]["body"], replacement_body)
        self.assertEqual(candidate_book["chapters"][2], self.book["chapters"][2], "the frozen third chapter remains unchanged")
        self.assertEqual(self.source.read_bytes(), self.original_source)

        handoff_path = output / "candidate-handoff.zip"
        with zipfile.ZipFile(handoff_path) as archive:
            self.assertEqual(set(archive.namelist()), {"candidate.zip", "decision-result.json", "candidate-status.json", "README.txt"})
            self.assertEqual(archive.read("candidate.zip"), candidate_path.read_bytes())
        self.assertFalse(list(self.directory.glob(".author-decision-source-*")))
        self.assertFalse(list(self.directory.glob(".author-decision-candidate-*")))

        altered_index = json.loads((decision_directory / "source-index.json").read_text("utf-8"))
        altered_index[0]["body_sha256"] = "f" * 64
        (decision_directory / "source-index.json").write_text(json.dumps(altered_index), encoding="utf-8")
        failed_output = self.directory / "guarded-failure"
        process, summary = self._run_without_default_tempdir("apply", self.source, decisions_path, failed_output)
        self.assertNotEqual(process.returncode, 0)
        self.assertEqual(summary["status"], "INVALID_DECISIONS")
        self._assert_tempdirs_under(failed_output.parent)
        self.assertFalse(failed_output.exists())
        self.assertFalse(list(self.directory.glob(".author-decision-source-*")))
        self.assertFalse(list(self.directory.glob(".author-decision-candidate-*")))
        self.assertEqual(self.source.read_bytes(), self.original_source)


if __name__ == "__main__":
    unittest.main()
