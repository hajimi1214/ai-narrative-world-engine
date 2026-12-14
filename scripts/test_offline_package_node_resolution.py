"""Exercise real PowerShell Node discovery without running Node or a build."""

from __future__ import annotations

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
FAKE_REVISION = "0123456789abcdef0123456789abcdef01234567"
RUNTIME_FILES = (
    "serve_offline.py",
    "author_package_launcher.py",
    "start-offline-writing.cmd",
    "run-author-decision-flow.cmd",
    "apply-author-decisions.cmd",
    "validate-delivery.cmd",
    "validate-continuity-ledger.cmd",
    "create-continuity-ledger.cmd",
    "check-toolkit.py",
    "README.zh-CN.md",
    "START-HERE.txt",
    "AUTHOR_WORKFLOW_CHECKLIST.zh-CN.md",
)
VALIDATOR_FILES = (
    "validate_offline_delivery.py",
    "validate_continuity_ledger.py",
    "create_continuity_ledger.py",
    "apply_author_decisions.py",
)


def powershell_executable() -> str | None:
    return shutil.which("pwsh") or shutil.which("powershell")


@unittest.skipUnless(sys.platform == "win32" and powershell_executable(), "requires Windows PowerShell")
class OfflinePackageNodeResolutionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix=".tmp-node-package-", dir=REPOSITORY_ROOT)
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.repository = self.directory / "isolated synthetic repository"
        self.scripts = self.repository / "scripts"
        self.static_root = self.repository / "apps" / "web" / ".offline-writing-build" / "out"
        self.package_directory = self.directory / "portable toolkit"
        self.first_node_directory = self.directory / "first simulated Node application"
        self.second_node_directory = self.directory / "second simulated Node application"
        self.git_directory = self.directory / "fake git application"
        self.first_log = self.directory / "first-node-calls.txt"
        self.second_log = self.directory / "second-node-calls.txt"
        self.git_log = self.directory / "fake-git-calls.txt"

        self.scripts.mkdir(parents=True)
        builder_source = SOURCE_BUILDER.read_text(encoding="utf-8")
        builder_source = builder_source.replace("Offline toolkit packaging failed. Check build inputs and choose an unused destination. Existing files were not replaced.", "Offline toolkit packaging failed: $($_.Exception.Message)")
        (self.scripts / SOURCE_BUILDER.name).write_text(builder_source, encoding="utf-8")
        self.build_script = self.scripts / "build-offline-writing-static.cjs"
        self.build_script.write_text("throw new Error('Only the synthetic Node shim may be invoked');\n", encoding="utf-8")
        for name in VALIDATOR_FILES:
            (self.scripts / name).write_text("# synthetic allowlisted validator fixture\n", encoding="utf-8")
        runtime = self.repository / "distribution" / "offline-writing"
        runtime.mkdir(parents=True)
        for name in RUNTIME_FILES:
            (runtime / name).write_text("synthetic allowlisted runtime fixture\n", encoding="utf-8")

        self.first_node_directory.mkdir()
        self.second_node_directory.mkdir()
        self.git_directory.mkdir()
        (self.first_node_directory / "node.cmd").write_bytes((
            "@echo off\r\n"
            '>>"%NWE_TEST_NODE_FIRST_LOG%" echo %~1\r\n'
            'if not "%NWE_TEST_NODE_EXIT%"=="0" exit /b %NWE_TEST_NODE_EXIT%\r\n'
            'if defined OFFLINE_WRITING_BUILD_ROOT set "NWE_TEST_STATIC_ROOT=%OFFLINE_WRITING_BUILD_ROOT%\\out"\r\n'
            'mkdir "%NWE_TEST_STATIC_ROOT%\\_next\\static\\chunks" >nul 2>nul\r\n'
            '>"%NWE_TEST_STATIC_ROOT%\\offline-writing.html" echo ^<html^>^<script src="/_next/static/chunks/app.js"^>^</script^>^</html^>\r\n'
            '>"%NWE_TEST_STATIC_ROOT%\\_next\\static\\chunks\\app.js" echo window.syntheticOffline = true;\r\n'
            '>"%NWE_TEST_STATIC_ROOT%\\_next\\static\\chunks\\app.css" echo body { color: black; }\r\n'
            "exit /b 0\r\n"
        ).encode("ascii"))
        (self.second_node_directory / "node.cmd").write_bytes((
            "@echo off\r\n"
            '>>"%NWE_TEST_NODE_SECOND_LOG%" echo %~1\r\n'
            "exit /b 92\r\n"
        ).encode("ascii"))
        (self.git_directory / "git.cmd").write_bytes((
            "@echo off\r\n"
            '>>"%NWE_TEST_FAKE_GIT_LOG%" echo %*\r\n'
            f'if /I "%~3"=="rev-parse" (echo {FAKE_REVISION}& exit /b 0)\r\n'
            'if /I "%~3"=="diff" exit /b 0\r\n'
            "exit /b 1\r\n"
        ).encode("ascii"))

        self.environment = os.environ.copy()
        self.environment["PATH"] = os.pathsep.join((
            str(self.first_node_directory), str(self.second_node_directory), str(self.git_directory),
            self.environment.get("PATH", ""),
        ))
        # Every subprocess scratch location stays on the repository's D: drive.
        self.environment["TEMP"] = str(self.directory)
        self.environment["TMP"] = str(self.directory)
        self.environment["TMPDIR"] = str(self.directory)
        self.environment["POWERSHELL_TELEMETRY_OPTOUT"] = "1"
        self.environment["POWERSHELL_UPDATECHECK"] = "Off"
        self.environment["NWE_TEST_NODE_FIRST_LOG"] = str(self.first_log)
        self.environment["NWE_TEST_NODE_SECOND_LOG"] = str(self.second_log)
        self.environment["NWE_TEST_STATIC_ROOT"] = str(self.static_root)
        self.environment["NWE_TEST_FAKE_GIT_LOG"] = str(self.git_log)
        self.environment["NWE_TEST_NODE_EXIT"] = "0"

    def _powershell(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [powershell_executable() or "powershell", "-NoProfile", "-NonInteractive", *arguments],
            cwd=self.directory,
            env=self.environment,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=45,
            check=False,
        )

    def _assert_both_shims_are_applications(self) -> None:
        discovery = self._powershell(
            "-Command",
            "$ErrorActionPreference = 'Stop'; "
            "$found = @(Get-Command node -CommandType Application -ErrorAction Stop | "
            "ForEach-Object { [ordered]@{source=$_.Source; command_type=[string]$_.CommandType} }); "
            "ConvertTo-Json -InputObject $found -Compress",
        )
        self.assertEqual(discovery.returncode, 0, discovery.stderr)
        self.assertEqual(discovery.stderr, "")
        applications = json.loads(discovery.stdout)
        self.assertGreaterEqual(len(applications), 2)
        self.assertEqual(applications[0]["source"].casefold(), str(self.first_node_directory / "node.cmd").casefold())
        self.assertEqual(applications[1]["source"].casefold(), str(self.second_node_directory / "node.cmd").casefold())
        self.assertEqual([entry["command_type"] for entry in applications[:2]], ["Application", "Application"])
        self.assertFalse(self.first_log.exists(), "discovery must not execute either shim")
        self.assertFalse(self.second_log.exists(), "discovery must not execute either shim")

    def _package(self) -> subprocess.CompletedProcess[str]:
        return self._powershell(
            "-File", str(self.scripts / SOURCE_BUILDER.name),
            "-OutputDirectory", str(self.package_directory),
        )

    def test_only_first_application_runs_once_and_produces_complete_package(self) -> None:
        self._assert_both_shims_are_applications()
        self.assertFalse(self.static_root.exists(), "only the first fake Node may create the static output")

        result = self._package()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(self.first_log.read_text("utf-8").splitlines(), [str(self.build_script)])
        self.assertFalse(self.second_log.exists(), "later Node applications must never be invoked")
        summary = json.loads(result.stdout)
        self.assertEqual(summary["status"], "OFFLINE_TOOLKIT_PACKAGED")
        self.assertEqual(summary["quality_approval"], "NOT_GRANTED")
        self.assertTrue(self.git_log.is_file())
        manifest = json.loads((self.package_directory / "package-manifest.json").read_text("utf-8"))
        expected = {
            "web/offline-writing.html", "web/_next/static/chunks/app.js", "web/_next/static/chunks/app.css",
            *RUNTIME_FILES, *VALIDATOR_FILES, "2-apply-author-decisions.cmd",
        }
        self.assertEqual({row["path"] for row in manifest["files"]}, expected)
        archive_path = self.package_directory.with_suffix(".zip")
        self.assertEqual(Path(summary["archive"]), archive_path)
        with zipfile.ZipFile(archive_path) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(set(archive.namelist()), expected | {"package-manifest.json"})
            self.assertIn(b"window.syntheticOffline = true;", archive.read("web/_next/static/chunks/app.js"))

    def test_unowned_cache_is_preserved_and_fallback_output_is_packaged(self) -> None:
        cache = self.static_root.parent
        cache.mkdir(parents=True)
        sentinel = cache / "author-owned-sentinel.txt"
        sentinel.write_text("preserve synthetic data", encoding="utf-8")

        result = self._package()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sentinel.read_text("utf-8"), "preserve synthetic data")
        self.assertFalse(self.static_root.exists(), "unowned cache must not receive build output")
        alternatives = list(cache.parent.glob(".offline-writing-build-*"))
        self.assertEqual(len(alternatives), 1)
        self.assertTrue((alternatives[0] / "out" / "offline-writing.html").is_file())
        self.assertTrue((self.package_directory / "web" / "offline-writing.html").is_file())
        self.assertFalse(self.second_log.exists())

    def test_first_application_failure_does_not_fall_back_or_create_delivery(self) -> None:
        self._assert_both_shims_are_applications()
        self.environment["NWE_TEST_NODE_EXIT"] = "17"

        result = self._package()

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), "")
        self.assertIn("Offline toolkit packaging failed:", result.stderr)
        self.assertEqual(self.first_log.read_text("utf-8").splitlines(), [str(self.build_script)])
        self.assertFalse(self.second_log.exists(), "failure must not fall through to a different Node application")
        self.assertFalse(self.static_root.exists())
        self.assertFalse(self.git_log.exists(), "build failure must stop before provenance and packaging")
        self.assertFalse(self.package_directory.exists())
        self.assertFalse(self.package_directory.with_suffix(".zip").exists())
        self.assertFalse(list(self.directory.glob("portable toolkit.zip.partial-*")))


if __name__ == "__main__":
    unittest.main()
