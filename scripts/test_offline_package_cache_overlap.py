"""Regression test for keeping package outputs outside the disposable build cache."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SOURCE_BUILDER = REPOSITORY_ROOT / "scripts" / "build-offline-writing-package.ps1"
FAKE_REVISION = "0123456789abcdef0123456789abcdef01234567"


def powershell_executable() -> str | None:
    return shutil.which("pwsh") or shutil.which("powershell")


@unittest.skipUnless(sys.platform == "win32" and powershell_executable(), "requires Windows PowerShell")
class PackageCacheOverlapTests(unittest.TestCase):
    def test_destination_outside_out_but_inside_cache_is_rejected_without_touching_cache(self) -> None:
        with tempfile.TemporaryDirectory(prefix="offline package cache guard ") as temporary:
            root = Path(temporary) / "isolated fake repository"
            scripts = root / "scripts"
            web_root = root / "apps" / "web"
            build_root = web_root / ".offline-writing-build"
            static_root = build_root / "out"
            runtime_root = root / "distribution" / "offline-writing"
            shim_root = Path(temporary) / "fake git command"
            target = build_root / "delivery-outside-out"
            target_zip = build_root / "delivery-outside-out.zip"
            sentinel = build_root / "cache-sentinel.bin"
            git_log = Path(temporary) / "fake-git-calls.txt"

            scripts.mkdir(parents=True)
            (scripts / SOURCE_BUILDER.name).write_bytes(SOURCE_BUILDER.read_bytes())
            (static_root / "_next" / "static" / "chunks").mkdir(parents=True)
            (static_root / "offline-writing.html").write_text(
                "<html><head><script src='/_next/static/chunks/app.js'></script></head></html>",
                encoding="utf-8",
            )
            (static_root / "_next" / "static" / "chunks" / "app.js").write_text(
                "window.offline = true;", encoding="utf-8"
            )
            (static_root / "_next" / "static" / "chunks" / "app.css").write_text(
                "body { color: black; }", encoding="utf-8"
            )
            runtime_root.mkdir(parents=True)
            for name in (
                "serve_offline.py",
                "start-offline-writing.cmd",
                "validate-delivery.cmd",
                "README.zh-CN.md",
            ):
                (runtime_root / name).write_text("synthetic runtime fixture\n", encoding="utf-8")
            (scripts / "validate_offline_delivery.py").write_text(
                "print('synthetic validator fixture')\n", encoding="utf-8"
            )
            sentinel_bytes = b"preserve this disposable-cache sentinel exactly"
            sentinel.write_bytes(sentinel_bytes)

            shim_root.mkdir()
            fake_git = shim_root / "git.cmd"
            fake_git.write_text(
                "@echo off\r\n"
                f'>>"%NWE_TEST_FAKE_GIT_LOG%" echo %*\r\n'
                f'if /I "%~3"=="rev-parse" (echo {FAKE_REVISION}& exit /b 0)\r\n'
                'if /I "%~3"=="diff" exit /b 0\r\n'
                "exit /b 1\r\n",
                encoding="ascii",
            )
            environment = os.environ.copy()
            environment["PATH"] = str(shim_root) + os.pathsep + environment.get("PATH", "")
            environment["NWE_TEST_FAKE_GIT_LOG"] = str(git_log)

            result = subprocess.run(
                [
                    powershell_executable() or "powershell",
                    "-NoProfile",
                    "-File",
                    str(scripts / SOURCE_BUILDER.name),
                    "-OutputDirectory",
                    str(target),
                    "-SkipBuild",
                ],
                cwd=temporary,
                env=environment,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
            )

            self.assertNotEqual(result.returncode, 0, "a destination under the cache must be rejected")
            self.assertFalse(target.exists(), "the rejected delivery directory must not be created")
            self.assertFalse(target_zip.exists(), "the rejected delivery ZIP must not be created")
            self.assertEqual(sentinel.read_bytes(), sentinel_bytes, "the cache sentinel must remain unchanged")
            self.assertFalse(git_log.exists(), "the overlap guard should reject before later packaging steps")


if __name__ == "__main__":
    unittest.main()
