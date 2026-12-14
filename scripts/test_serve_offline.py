"""Synthetic tests for stable loopback origin selection."""

from __future__ import annotations

import importlib.util
import socket
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "distribution" / "offline-writing" / "serve_offline.py"
spec = importlib.util.spec_from_file_location("offline_server_under_test", SCRIPT)
server_module = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(server_module)


def available_port() -> int:
    with socket.socket() as probe:
        probe.bind((server_module.HOST, 0))
        return int(probe.getsockname()[1])


def held_port():
    sock = socket.socket()
    sock.bind((server_module.HOST, 0))
    sock.listen(1)
    return sock, int(sock.getsockname()[1])


class StablePortTests(unittest.TestCase):
    def test_fallback_is_persisted_and_reused_after_restart(self) -> None:
        held, busy = held_port()
        self.addCleanup(held.close)
        fallback = available_port()
        while fallback == busy:
            fallback = available_port()
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / ".offline-writing-port"
            instance, port = server_module._select_server(config, (busy, fallback))
            self.addCleanup(instance.server_close)
            self.assertEqual(port, fallback)
            self.assertEqual(config.read_text(encoding="ascii"), f"{fallback}\n")

            instance.server_close()
            restarted, restarted_port = server_module._select_server(config, (busy, fallback))
            self.addCleanup(restarted.server_close)
            self.assertEqual(restarted_port, fallback)

    def test_saved_port_conflict_fails_without_drifting(self) -> None:
        held, busy = held_port()
        self.addCleanup(held.close)
        fallback = available_port()
        while fallback == busy:
            fallback = available_port()
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / ".offline-writing-port"
            config.write_text(f"{busy}\n", encoding="ascii")
            with self.assertRaises(OSError):
                server_module._select_server(config, (busy, fallback))
            self.assertEqual(config.read_text(encoding="ascii"), f"{busy}\n")

    def test_server_accepts_the_persisted_fallback_host(self) -> None:
        port = available_port()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            web = root / "web"
            web.mkdir()
            (web / "offline-writing.html").write_text("synthetic offline page", encoding="utf-8")
            config = root / ".offline-writing-port"
            previous_web_root = server_module.WEB_ROOT
            previous_port = server_module.PORT
            server_module.WEB_ROOT = web
            server_module.PORT = port
            try:
                instance, selected = server_module._select_server(config, (port,))
                self.assertEqual(selected, port)
                worker = threading.Thread(target=instance.serve_forever, daemon=True)
                worker.start()
                try:
                    with urllib.request.urlopen(f"http://{server_module.HOST}:{port}/offline-writing", timeout=3) as response:
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.read(), b"synthetic offline page")
                finally:
                    instance.shutdown()
                    instance.server_close()
                    worker.join(timeout=3)
            finally:
                server_module.WEB_ROOT = previous_web_root
                server_module.PORT = previous_port

    def test_invalid_config_fails_closed_without_echoing_path(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / ".offline-writing-port"
            config.write_text("not-a-port\n", encoding="ascii")
            with self.assertRaisesRegex(ValueError, "Invalid saved local port"):
                server_module._select_server(config, (available_port(),))

    def test_initial_preferred_port_is_persisted_to_prevent_future_origin_drift(self) -> None:
        port = available_port()
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / ".offline-writing-port"
            original = server_module.PREFERRED_PORT
            try:
                server_module.PREFERRED_PORT = port
                instance, selected = server_module._select_server(config, (port,))
                self.assertEqual(selected, port)
                self.assertEqual(config.read_text(encoding="ascii"), f"{port}\n")
                instance.server_close()

                restarted, restarted_port = server_module._select_server(config, (port,))
                self.addCleanup(restarted.server_close)
            finally:
                server_module.PREFERRED_PORT = original
            self.assertEqual(restarted_port, port)


if __name__ == "__main__":
    unittest.main()
