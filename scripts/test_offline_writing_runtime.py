"""Socket-free tests for the packaged offline-writing static server."""

from __future__ import annotations

import importlib.util
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
SERVER_SCRIPT = REPOSITORY_ROOT / "distribution" / "offline-writing" / "serve_offline.py"
SPEC = importlib.util.spec_from_file_location("offline_writing_server", SERVER_SCRIPT)
assert SPEC is not None and SPEC.loader is not None
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


class OfflineFixture(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.web_root = Path(self.temp.name) / "web"
        self.web_root.mkdir()
        self.entry = self.web_root / "offline-writing.html"
        self.entry.write_text("<main>offline-workbench</main>", encoding="utf-8")
        assets = self.web_root / "_next" / "static" / "chunks"
        assets.mkdir(parents=True)
        self.js_asset = assets / "entry.js"
        self.js_asset.write_text("window.offlineWorkbench = true;", encoding="utf-8")
        self.web_root_patch = patch.object(server, "WEB_ROOT", self.web_root)
        self.web_root_patch.start()
        self.addCleanup(self.web_root_patch.stop)


class OfflineStaticRoutingTests(OfflineFixture):
    def test_root_and_offline_route_serve_the_single_workbench_entry(self) -> None:
        for request in ("/", "/offline-writing", "/offline-writing/?book=local&chapter=3"):
            with self.subTest(request=request):
                asset, status = server._asset_file(request, self.entry)
                self.assertEqual(status, 200)
                self.assertEqual(asset, self.entry)

    def test_next_static_bundle_resolves_inside_the_package_web_root(self) -> None:
        asset, status = server._asset_file("/_next/static/chunks/entry.js", self.entry)
        self.assertEqual(status, 200)
        self.assertEqual(asset, self.js_asset)

    def test_encoded_traversal_hidden_paths_and_backslashes_are_rejected(self) -> None:
        for request in (
            "/../outside.txt",
            "/%2e%2e/outside.txt",
            "/_next/../offline-writing.html",
            "/.hidden",
            "/_next/static/.private.js",
            r"/_next\static\chunks\entry.js",
            "/%00outside.txt",
            "/missing.js",
        ):
            with self.subTest(request=request):
                asset, status = server._asset_file(request, self.entry)
                self.assertIsNone(asset)
                self.assertIn(status, (400, 404))

    def test_symbolic_link_assets_are_rejected_when_the_platform_can_create_them(self) -> None:
        outside = Path(self.temp.name) / "outside.js"
        outside.write_text("private sentinel", encoding="utf-8")
        link = self.web_root / "linked.js"
        try:
            link.symlink_to(outside)
        except (OSError, NotImplementedError):
            self.skipTest("the current Windows account cannot create symbolic links")

        asset, status = server._asset_file("/linked.js", self.entry)
        self.assertIsNone(asset)
        self.assertEqual(status, 404)


class OfflineRequestBoundaryTests(OfflineFixture):
    def make_handler(self, host: str):
        handler = object.__new__(server.OfflineRequestHandler)
        handler.raw_requestline = b"GET /offline-writing HTTP/1.1\r\n"
        handler.rfile = io.BytesIO(f"Host: {host}\r\n\r\n".encode("ascii"))
        handler.wfile = io.BytesIO()
        handler.close_connection = False
        handler.send_response = Mock()
        handler.send_header = Mock()
        handler.end_headers = Mock()
        return handler

    def test_only_the_fixed_loopback_host_serves_the_workspace(self) -> None:
        handler = self.make_handler("127.0.0.1:8765")
        with patch.object(server, "WEB_ROOT", self.web_root):
            accepted = handler.parse_request()
            self.assertTrue(accepted)
            handler.do_GET()
        handler.send_response.assert_called_once_with(200)
        self.assertIn(b"offline-workbench", handler.wfile.getvalue())

    def test_localhost_or_foreign_host_receives_fixed_forbidden_response(self) -> None:
        for host in ("localhost:8765", "attacker.example", "127.0.0.1:8766"):
            with self.subTest(host=host):
                handler = self.make_handler(host)
                with patch.object(server, "WEB_ROOT", self.web_root):
                    accepted = handler.parse_request()
                self.assertFalse(accepted)
                handler.send_response.assert_called_once_with(403, "Forbidden")
                self.assertEqual(handler.wfile.getvalue(), b"Request not allowed.\n")

    def test_missing_or_duplicate_host_headers_are_rejected(self) -> None:
        for raw_headers in (b"", b"Host: 127.0.0.1:8765\r\nHost: 127.0.0.1:8765\r\n"):
            with self.subTest(raw_headers=raw_headers):
                handler = object.__new__(server.OfflineRequestHandler)
                handler.raw_requestline = b"GET /offline-writing HTTP/1.1\r\n"
                handler.rfile = io.BytesIO(raw_headers + b"\r\n")
                handler.wfile = io.BytesIO()
                handler.close_connection = False
                handler.send_response = Mock()
                handler.send_header = Mock()
                handler.end_headers = Mock()
                accepted = handler.parse_request()
                self.assertFalse(accepted)
                handler.send_response.assert_called_once_with(403, "Forbidden")
                self.assertEqual(handler.wfile.getvalue(), b"Request not allowed.\n")

    def test_request_logging_methods_emit_nothing(self) -> None:
        handler = self.make_handler("127.0.0.1:8765")
        with patch("sys.stderr", new_callable=io.StringIO) as stderr:
            handler.log_message("request %s", "/offline-writing?book=private-id")
            handler.log_request(200, "OK")
            handler.log_error("error %s", "/offline-writing?book=private-id")
        self.assertEqual(stderr.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
