"""Windows synthetic packaging acceptance for the offline author-decision CLI."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_BUILDER = REPOSITORY_ROOT / "scripts" / "build-offline-writing-package.ps1"
SOURCE_DECISION_TOOL = REPOSITORY_ROOT / "scripts" / "apply_author_decisions.py"
SOURCE_DELIVERY_VALIDATOR = REPOSITORY_ROOT / "scripts" / "validate_offline_delivery.py"
SOURCE_CONTINUITY_VALIDATOR = REPOSITORY_ROOT / "scripts" / "validate_continuity_ledger.py"
SOURCE_CONTINUITY_CREATOR = REPOSITORY_ROOT / "scripts" / "create_continuity_ledger.py"
SOURCE_AUTHOR_LAUNCHER = REPOSITORY_ROOT / "distribution" / "offline-writing" / "author_package_launcher.py"
FAKE_REVISION = "0123456789abcdef0123456789abcdef01234567"


def powershell_executable() -> str | None:
    return shutil.which("pwsh") or shutil.which("powershell")


@unittest.skipUnless(sys.platform == "win32" and powershell_executable(), "requires Windows PowerShell")
class OfflineAuthorDecisionPackageTests(unittest.TestCase):
    def test_package_zip_and_manifest_include_validators_but_exclude_user_author_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix=".tmp-offline-author-package-", dir=REPOSITORY_ROOT) as temporary:
            temporary_root = Path(temporary)
            repository = temporary_root / "isolated synthetic repository"
            scripts = repository / "scripts"
            static_root = repository / "apps" / "web" / ".offline-writing-build" / "out"
            runtime_root = repository / "distribution" / "offline-writing"
            package_directory = temporary_root / "portable toolkit"
            git_shim = temporary_root / "fake git command"
            git_log = temporary_root / "fake-git-calls.txt"
            author_workspace = repository / "local author data"
            private_files = {
                "author-decisions.json": b"SYNTHETIC_AUTHOR_DECISIONS_MUST_NOT_BE_PACKAGED",
                "source-index.json": b"SYNTHETIC_SOURCE_INDEX_MUST_NOT_BE_PACKAGED",
                "chapter-02.txt": b"SYNTHETIC_PRIVATE_MANUSCRIPT_MUST_NOT_BE_PACKAGED",
            }

            scripts.mkdir(parents=True)
            (scripts / SOURCE_BUILDER.name).write_bytes(SOURCE_BUILDER.read_bytes())
            for source in (SOURCE_DECISION_TOOL, SOURCE_DELIVERY_VALIDATOR, SOURCE_CONTINUITY_VALIDATOR, SOURCE_CONTINUITY_CREATOR):
                shutil.copyfile(source, scripts / source.name)

            assets = static_root / "_next" / "static" / "chunks"
            assets.mkdir(parents=True)
            (static_root / "offline-writing.html").write_text(
                "<html><head><script src='/_next/static/chunks/app.js'></script></head></html>",
                encoding="utf-8",
            )
            (assets / "app.js").write_text("window.offline = true;", encoding="utf-8")
            (assets / "app.css").write_text("body { color: black; }", encoding="utf-8")

            runtime_root.mkdir(parents=True)
            for name in (
                "serve_offline.py",
                "start-offline-writing.cmd",
                "run-author-decision-flow.cmd",
                "apply-author-decisions.cmd",
                "validate-delivery.cmd",
                "validate-continuity-ledger.cmd",
                "create-continuity-ledger.cmd",
                "README.zh-CN.md",
                "START-HERE.txt",
                "AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md",
                "author_package_launcher.py",
            ):
                source = SOURCE_AUTHOR_LAUNCHER if name == "author_package_launcher.py" else None
                if source is None:
                    (runtime_root / name).write_text("synthetic runtime fixture\n", encoding="utf-8")
                else:
                    shutil.copyfile(source, runtime_root / name)

            author_workspace.mkdir()
            for name, content in private_files.items():
                (author_workspace / name).write_bytes(content)

            git_shim.mkdir()
            (git_shim / "git.cmd").write_text(
                "@echo off\r\n"
                f'>>"%NWE_TEST_FAKE_GIT_LOG%" echo %*\r\n'
                f'if /I "%~3"=="rev-parse" (echo {FAKE_REVISION}& exit /b 0)\r\n'
                'if /I "%~3"=="diff" exit /b 0\r\n'
                "exit /b 1\r\n",
                encoding="ascii",
            )
            environment = os.environ.copy()
            environment["PATH"] = str(git_shim) + os.pathsep + environment.get("PATH", "")
            environment["NWE_TEST_FAKE_GIT_LOG"] = str(git_log)

            result = subprocess.run(
                [
                    powershell_executable() or "powershell",
                    "-NoProfile",
                    "-File",
                    str(scripts / SOURCE_BUILDER.name),
                    "-OutputDirectory",
                    str(package_directory),
                    "-SkipBuild",
                ],
                cwd=temporary_root,
                env=environment,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=45,
                check=False,
            )

            self.assertEqual(result.returncode, 0, f"{result.stderr}\\n{result.stdout}")
            self.assertEqual(result.stderr, "")
            summary = json.loads(result.stdout)
            self.assertEqual(summary["status"], "OFFLINE_TOOLKIT_PACKAGED")
            self.assertEqual(summary["literary_quality_status"], "NOT_ASSESSED")
            self.assertEqual(summary["quality_approval"], "NOT_GRANTED")
            self.assertTrue(git_log.is_file(), "the isolated fake Git command must satisfy the builder provenance checks")

            manifest_path = package_directory / "package-manifest.json"
            manifest = json.loads(manifest_path.read_text("utf-8"))
            files_by_path = {entry["path"]: entry for entry in manifest["files"]}
            required_paths = {
                "apply_author_decisions.py",
                "validate_offline_delivery.py",
                "author_package_launcher.py",
                "2-apply-author-decisions.cmd",
            }
            self.assertTrue(required_paths.issubset(files_by_path))

            expected_sources = {
                "apply_author_decisions.py": SOURCE_DECISION_TOOL,
                "validate_offline_delivery.py": SOURCE_DELIVERY_VALIDATOR,
                "author_package_launcher.py": SOURCE_AUTHOR_LAUNCHER,
            }
            for name, source in expected_sources.items():
                with self.subTest(file=name):
                    packaged_path = package_directory / name
                    expected_bytes = source.read_bytes()
                    self.assertEqual(packaged_path.read_bytes(), expected_bytes)
                    record = files_by_path[name]
                    self.assertEqual(record["bytes"], len(expected_bytes))
                    self.assertEqual(record["sha256"], hashlib.sha256(expected_bytes).hexdigest())

            command_path = package_directory / "2-apply-author-decisions.cmd"
            command_bytes = command_path.read_bytes()
            command_text = command_bytes.decode("utf-8")
            self.assertIn('python "author_package_launcher.py"', command_text)
            self.assertIn('py -3 "author_package_launcher.py"', command_text)
            command_record = files_by_path["2-apply-author-decisions.cmd"]
            self.assertEqual(command_record["bytes"], len(command_bytes))
            self.assertEqual(command_record["sha256"], hashlib.sha256(command_bytes).hexdigest())

            packaged_tool = subprocess.run(
                [sys.executable, str(package_directory / "apply_author_decisions.py")],
                cwd=package_directory,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
                check=False,
            )
            self.assertNotEqual(packaged_tool.returncode, 0)
            self.assertEqual(packaged_tool.stderr, "")
            self.assertEqual(json.loads(packaged_tool.stdout)["status"], "INVALID_DECISIONS")
            self.assertNotIn("Traceback", packaged_tool.stdout)

            archive_path = Path(summary["archive"])
            self.assertTrue(archive_path.is_file())
            with zipfile.ZipFile(archive_path, "r") as archive:
                archive_names = set(archive.namelist())
                self.assertEqual(archive_names, set(files_by_path) | {"package-manifest.json"})
                self.assertIn("create_continuity_ledger.py", archive_names)
                self.assertIn("create-continuity-ledger.cmd", archive_names)
                packaged_manifest = json.loads(archive.read("package-manifest.json").decode("utf-8"))
                self.assertEqual(packaged_manifest, manifest)
                for name, source in expected_sources.items():
                    payload = archive.read(name)
                    expected_bytes = source.read_bytes()
                    self.assertEqual(payload, expected_bytes)
                    self.assertEqual(hashlib.sha256(payload).hexdigest(), files_by_path[name]["sha256"])
                command_payload = archive.read("2-apply-author-decisions.cmd")
                self.assertEqual(command_payload, command_bytes)
                self.assertEqual(hashlib.sha256(command_payload).hexdigest(), files_by_path["2-apply-author-decisions.cmd"]["sha256"])

                all_names = "\n".join(archive_names)
                all_payloads = b"\n".join(archive.read(name) for name in archive_names)
                for name, content in private_files.items():
                    self.assertNotIn(name, all_names)
                    self.assertNotIn(content, all_payloads)

            self.assertFalse(any((package_directory / name).exists() for name in private_files))


if __name__ == "__main__":
    unittest.main()
