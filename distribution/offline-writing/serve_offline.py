#!/usr/bin/env python3
"""Serve the packaged offline writing workbench on loopback only."""

from __future__ import annotations

import mimetypes
import os
import stat
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit


HOST = "127.0.0.1"
PREFERRED_PORT = 8765
PORT_CANDIDATES = tuple(range(PREFERRED_PORT, PREFERRED_PORT + 32))
PACKAGE_DIR = Path(__file__).resolve().parent
WEB_ROOT = PACKAGE_DIR / "web"
PORT_FILE = PACKAGE_DIR / ".offline-writing-port"
PORT = PREFERRED_PORT
START_URL = f"http://{HOST}:{PORT}/offline-writing"


def _load_saved_port(port_file: Path, candidates: tuple[int, ...]) -> int | None:
    try:
        mode = port_file.lstat().st_mode
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(mode) or not stat.S_ISREG(mode) or port_file.stat().st_size > 16:
        raise ValueError("Invalid saved local port") from None
    try:
        text = port_file.read_text(encoding="ascii").strip()
        port = int(text)
    except (OSError, UnicodeError, ValueError):
        raise ValueError("Invalid saved local port") from None
    if str(port) != text or port not in candidates:
        raise ValueError("Invalid saved local port") from None
    return port


def _persist_port(port_file: Path, port: int) -> None:
    try:
        with port_file.open("x", encoding="ascii", newline="") as output:
            output.write(f"{port}\n")
            output.flush()
            os.fsync(output.fileno())
    except FileExistsError:
        raise
    except OSError:
        raise OSError("Unable to save local origin") from None


def _select_server(port_file: Path = PORT_FILE, candidates: tuple[int, ...] = PORT_CANDIDATES) -> tuple[LoopbackServer, int]:
    """Bind a stable loopback origin and persist its first selected port."""
    if not candidates or any(not isinstance(port, int) or port < 1024 or port > 65535 for port in candidates):
        raise ValueError("Invalid port candidates")
    saved_port = _load_saved_port(port_file, candidates)
    if saved_port is not None:
        return LoopbackServer((HOST, saved_port), OfflineRequestHandler), saved_port

    for port in candidates:
        try:
            server = LoopbackServer((HOST, port), OfflineRequestHandler)
        except OSError:
            continue
        try:
            _persist_port(port_file, port)
        except FileExistsError:
            server.server_close()
            winner = _load_saved_port(port_file, candidates)
            if winner is None:
                raise OSError("Local origin selection changed") from None
            return LoopbackServer((HOST, winner), OfflineRequestHandler), winner
        except OSError:
            server.server_close()
            raise
        return server, port
    raise OSError("No stable local port is available") from None


def _entry_file() -> Path | None:
    if WEB_ROOT.is_symlink() or not WEB_ROOT.is_dir():
        return None
    root = WEB_ROOT.resolve(strict=True)
    for relative in ("offline-writing.html", "offline-writing/index.html"):
        candidate = WEB_ROOT / relative
        try:
            parts = Path(relative).parts
            current = WEB_ROOT
            if any(
                stat.S_ISLNK((current := current / part).lstat().st_mode)
                for part in parts
            ):
                continue
            if not stat.S_ISREG(current.lstat().st_mode):
                continue
            current.resolve(strict=True).relative_to(root)
            return current
        except (OSError, RuntimeError, ValueError):
            continue
    return None


def _asset_file(request_target: str, entry_file: Path) -> tuple[Path | None, int]:
    """Return (file, status) without following dot paths or symlinks."""
    try:
        raw_path = urlsplit(request_target).path
        decoded = unquote(raw_path, errors="strict")
    except (UnicodeError, ValueError):
        return None, 400

    if decoded in ("/", "/offline-writing", "/offline-writing/"):
        return entry_file, 200
    if not decoded.startswith("/") or "\\" in decoded or "\x00" in decoded:
        return None, 400

    parts = decoded[1:].split("/")
    if (not parts or any(
        part in ("", ".", "..") or part.startswith(".") or ":" in part
        for part in parts
    )):
        return None, 404

    current = WEB_ROOT
    try:
        if current.is_symlink():
            return None, 404
        for part in parts:
            current = current / part
            mode = current.lstat().st_mode
            if stat.S_ISLNK(mode):
                return None, 404
        if not stat.S_ISREG(current.lstat().st_mode):
            return None, 404
        current.resolve(strict=True).relative_to(WEB_ROOT.resolve(strict=True))
    except (OSError, RuntimeError, ValueError):
        return None, 404
    return current, 200


class OfflineRequestHandler(BaseHTTPRequestHandler):
    server_version = "OfflineWriting"
    sys_version = ""

    def log_message(self, _format: str, *_args: object) -> None:
        # Request paths can contain private book IDs or other author data.
        return

    def log_request(self, *_args: object) -> None:
        return

    def log_error(self, *_args: object) -> None:
        return

    def parse_request(self) -> bool:
        if not super().parse_request():
            return False
        hosts = self.headers.get_all("Host", [])
        if hosts != [f"{HOST}:{PORT}"]:
            self.close_connection = True
            self.send_fixed_error(403)
            return False
        return True

    def send_fixed_error(self, status: int) -> None:
        if status == 400:
            body = b"Invalid request.\n"
            label = "Bad Request"
        elif status == 403:
            body = b"Request not allowed.\n"
            label = "Forbidden"
        elif status == 500:
            body = b"Unable to read this file.\n"
            label = "Internal Server Error"
        elif status == 405:
            body = b"Method not allowed.\n"
            label = "Method Not Allowed"
        else:
            body = b"Not found.\n"
            status = 404
            label = "Not Found"
        self.send_response(status, label)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        if status == 405:
            self.send_header("Allow", "GET, HEAD")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _serve(self, include_body: bool) -> None:
        entry = _entry_file()
        if entry is None:
            self.send_fixed_error(404)
            return

        asset, status = _asset_file(self.path, entry)
        if asset is None:
            self.send_fixed_error(status)
            return
        try:
            with asset.open("rb") as source:
                content = source.read()
        except OSError:
            self.send_fixed_error(500)
            return

        content_type = mimetypes.guess_type(asset.name)[0] or "application/octet-stream"
        if content_type == "text/javascript":
            content_type += "; charset=utf-8"
        elif content_type.startswith("text/") or content_type in ("application/json", "application/manifest+json", "image/svg+xml"):
            content_type += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if include_body:
            self.wfile.write(content)

    def do_GET(self) -> None:
        self._serve(include_body=True)

    def do_HEAD(self) -> None:
        self._serve(include_body=False)

    def do_POST(self) -> None:
        self.send_fixed_error(405)

    def do_PUT(self) -> None:
        self.send_fixed_error(405)

    def do_PATCH(self) -> None:
        self.send_fixed_error(405)

    def do_DELETE(self) -> None:
        self.send_fixed_error(405)


class LoopbackServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def handle_error(self, _request: object, _client_address: object) -> None:
        # Do not emit tracebacks that could contain local paths or request data.
        return


def main() -> int:
    if sys.version_info < (3, 10):
        sys.stderr.write("此离线包需要 Python 3.10 或更新版本。\n")
        return 2
    if _entry_file() is None:
        sys.stderr.write("离线工作台文件缺失。请重新解压完整的离线写作包。\n")
        return 2

    global PORT, START_URL
    try:
        server, PORT = _select_server()
        START_URL = f"http://{HOST}:{PORT}/offline-writing"
    except ValueError:
        sys.stderr.write("离线工作台启动失败：保存的本机端口配置无效。请保留本机稿数据并重新解压离线包。\n")
        return 3
    except OSError:
        sys.stderr.write("离线工作台启动失败：无法建立稳定的本机来源。请检查包目录可写，或关闭占用已记录端口的程序后重试。\n")
        return 3

    sys.stdout.write(f"本机离线写作工作台已启动：{START_URL}\n按 Ctrl+C 停止。\n")
    sys.stdout.flush()
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        sys.stdout.write("本机离线写作工作台已停止。\n")
        sys.stdout.flush()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
