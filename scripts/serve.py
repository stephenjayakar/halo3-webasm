#!/usr/bin/env python3
import argparse
import functools
import gzip
import io
import json
import mimetypes
import os
import re
import select
import socket
import subprocess
import threading
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = REPO_ROOT / "web"

EXTRA_MIME_TYPES = {
    ".wasm": "application/wasm",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".ogg": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".bin": "application/octet-stream",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".deflate": "application/octet-stream",
}

GZIP_EXTS = {".json", ".wasm", ".js", ".mjs", ".css", ".html"}
GZIP_NAMES = {"guardian_collision.bin", "valhalla_collision.bin"}
CACHEABLE_ASSET_EXTS = {".bin", ".png", ".webp", ".ogg", ".woff2", ".deflate"}
TAILNET_HOST_RE = re.compile(
    r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net(?::(\d{1,5}))?"
)
_GZIP_CACHE: dict[str, tuple[int, int, bytes]] = {}
_GZIP_LOCK = threading.Lock()


class _RangeFile:
    def __init__(self, f, length: int):
        self._f = f
        self._remaining = length

    def read(self, size: int = -1) -> bytes:
        if self._remaining <= 0:
            return b""
        if size is None or size < 0 or size > self._remaining:
            size = self._remaining
        chunk = self._f.read(size)
        self._remaining -= len(chunk)
        return chunk

    def close(self) -> None:
        self._f.close()

for ext, mime in EXTRA_MIME_TYPES.items():
    mimetypes.add_type(mime, ext)


class Halo3Server(ThreadingHTTPServer):
    multiplayer = True
    request_queue_size = 128
    allow_reuse_address = True
    daemon_threads = True

    # Node caches these imports for the lifetime of the room process.
    # Check them at the next empty-to-active transition, without polling
    # the disk per packet or disconnecting any room in progress.
    room_files = tuple(REPO_ROOT / name for name in (
        "scripts/rooms.mjs", "rooms/service.mjs", "rooms/session.mjs",
        "web/src/catalog.js", "web/src/variant_rules.js", "web/src/variant_schema.js",
        "work/network_lobby/network_lobby.wasm",
    ))

    def __init__(self, *args, cache_assets: bool = False, **kwargs):
        self.cache_assets = cache_assets
        self.room_lock = threading.Lock()
        self.room_users = 0
        self.rooms = None
        self.room_revision = None
        super().__init__(*args, **kwargs)

    @contextmanager
    def room_endpoint(self):
        # Reserve the service under the same lock as the revision check.
        # No gap between startup and handshake can be mistaken for idle.
        with self.room_lock:
            if self.room_users == 0 or self.rooms is None or self.rooms.poll() is not None:
                revision = tuple((s.st_mtime_ns, s.st_size) for s in (p.stat() for p in self.room_files))
                if self.rooms is None or self.rooms.poll() is not None or revision != self.room_revision:
                    self._stop_rooms()
                    self.rooms = subprocess.Popen(
                        ["node", str(REPO_ROOT / "scripts/rooms.mjs")],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    try:
                        self.rooms_port = json.loads(self.rooms.stdout.readline())["port"]
                    except (OSError, ValueError, KeyError):
                        self._stop_rooms()
                        raise
                    self.room_revision = revision
            port = self.rooms_port
            self.room_users += 1
        try:
            yield port
        finally:
            with self.room_lock:
                self.room_users -= 1

    @contextmanager
    def active_room_endpoint(self):
        with self.room_lock:
            if self.rooms is None or self.rooms.poll() is not None:
                yield None
                return
            port = self.rooms_port
            self.room_users += 1
        try:
            yield port
        finally:
            with self.room_lock:
                self.room_users -= 1

    def _stop_rooms(self):
        rooms, self.rooms = self.rooms, None
        if rooms is not None:
            rooms.stdin.close()
            try:
                rooms.wait(3)
            except subprocess.TimeoutExpired:
                rooms.terminate()
                rooms.wait()
            finally:
                rooms.stdout.close()

    def server_close(self):
        with self.room_lock:
            self._stop_rooms()
        super().server_close()


class Halo3Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/local-options.js":
            previews = sorted(p.stem[5:] for p in (Path(self.directory) / "assets").glob("menu_*.webp"))
            data = (f"export const multiplayer = {json.dumps(self.server.multiplayer)};\n"
                    f"export const previews = {json.dumps(previews)};\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if self.path.startswith("/multiplayer/") and not self.server.multiplayer:
            self.send_error(404)
            return
        if self.path == "/multiplayer/rooms":
            self._multiplayer_rooms()
        elif self.path.startswith("/multiplayer/"):
            self._multiplayer()
        else:
            super().do_GET()

    def do_DELETE(self):
        if not self.server.multiplayer:
            self.send_error(404)
            return
        if re.fullmatch(r"/multiplayer/[A-HJ-KM-NP-Z2-9]{5}", self.path):
            self._multiplayer_delete()
        else:
            self.send_error(405)

    def _send_json(self, status: int, body: bytes):
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _proxy_room_http(self, method: str, path: str) -> tuple[int, bytes]:
        with self.server.active_room_endpoint() as port:
            if port is None:
                if method == "GET":
                    return 200, b'{"rooms":[]}'
                code = path.rsplit("/", 1)[-1]
                return 200, json.dumps({"deleted": True, "code": code}).encode("utf-8")
            with socket.create_connection(("127.0.0.1", port), 5) as upstream:
                upstream.sendall((
                    f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
                ).encode("ascii"))
                chunks = []
                while True:
                    block = upstream.recv(65536)
                    if not block:
                        break
                    chunks.append(block)
        raw = b"".join(chunks)
        head, _, body = raw.partition(b"\r\n\r\n")
        status_line = head.split(b"\r\n", 1)[0].decode("ascii", "replace")
        parts = status_line.split(" ")
        status = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 502
        return status, body

    def _multiplayer_rooms(self):
        try:
            status, body = self._proxy_room_http("GET", "/multiplayer/rooms")
            self._send_json(status, body)
        except OSError:
            self.send_error(503, "Lobby unavailable")

    def _multiplayer_delete(self):
        host = self.headers.get("Host", "").strip().lower()
        origin = self.headers.get("Origin", "").strip().lower()
        sfs = self.headers.get("Sec-Fetch-Site", "").strip().lower()
        if not host or (origin not in self._allowed_multiplayer_origins(host) if origin else sfs != "same-origin"):
            return self.send_error(403)
        try:
            status, body = self._proxy_room_http("DELETE", self.path)
            self._send_json(status, body)
        except OSError:
            self.send_error(503, "Lobby unavailable")

    def _allowed_multiplayer_origins(self, host: str) -> set[str]:
        allowed = {f"http://{host}", f"https://{host}"}
        if host.endswith(":443"):
            allowed.add(f"https://{host[:-4]}")
        forwarded_host = self.headers.get("X-Forwarded-Host", "").split(",", 1)[0].strip().lower()
        if self.client_address[0] in {"127.0.0.1", "::1"} and forwarded_host:
            m = TAILNET_HOST_RE.fullmatch(forwarded_host)
            if m and (m.group(1) is None or 1 <= int(m.group(1)) <= 65535):
                allowed.add(f"https://{forwarded_host}")
                if forwarded_host.endswith(":443"):
                    allowed.add(f"https://{forwarded_host[:-4]}")
        return allowed

    def _multiplayer(self):
        self.close_connection = True
        if not re.fullmatch(r"/multiplayer/[A-HJ-KM-NP-Z2-9]{5}", self.path):
            return self.send_error(404)
        host = self.headers.get("Host", "").strip().lower()
        origin = self.headers.get("Origin", "").strip().lower()
        if not host or origin not in self._allowed_multiplayer_origins(host):
            return self.send_error(403)
        key = self.headers.get("Sec-WebSocket-Key", "")
        if (self.headers.get("Upgrade", "").lower() != "websocket" or
                self.headers.get("Sec-WebSocket-Version") != "13" or
                not re.fullmatch(r"[a-zA-Z0-9+/]{22}==", key)):
            return self.send_error(400)
        try:
            with self.server.room_endpoint() as port:
                self._room_tunnel(port, key)
        except (OSError, ValueError, KeyError):
            return self.send_error(503, "Lobby unavailable")

    def _room_tunnel(self, port, key):
        upstream = socket.create_connection(("127.0.0.1", port), 5)
        # This is a fixed local endpoint. Never forward unrelated headers,
        # browser cookies or auth information to the socket service.
        with upstream:
            upstream.settimeout(None)
            upstream.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            try:
                upstream.sendall((
                    f"GET {self.path} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://127.0.0.1\r\n"
                    "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n\r\n"
                ).encode("ascii"))
                pipes = {self.connection: upstream, upstream: self.connection}
                while True:
                    readable, _, _ = select.select(list(pipes), [], [], 180)
                    if not readable:
                        return
                    for source in readable:
                        block = source.recv(65536)
                        if not block:
                            return
                        pipes[source].sendall(block)
            except OSError:
                return

    def _accepts_gzip(self) -> bool:
        header = self.headers.get("Accept-Encoding", "")
        for part in header.split(","):
            enc = part.strip().lower().split(";", 1)[0].strip()
            if enc == "gzip":
                return True
        return False

    def _is_gzip_eligible(self, fs_path: str) -> bool:
        name = os.path.basename(fs_path).lower()
        if name in GZIP_NAMES:
            return True
        _, ext = os.path.splitext(name)
        return ext in GZIP_EXTS

    def _is_cacheable_asset(self, rel: Path) -> bool:
        if not getattr(self.server, "cache_assets", False):
            return False
        return (
            len(rel.parts) >= 2
            and rel.parts[0].lower() == "assets"
            and rel.suffix.lower() in CACHEABLE_ASSET_EXTS
        )

    def _send_range_head(self, fs_path: str, range_header: str):
        m = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
        if not m or (not m.group(1) and not m.group(2)):
            self._accept_ranges = True
            return super().send_head()
        try:
            f = open(fs_path, "rb")
        except OSError:
            self.send_error(404, "File not found")
            return None
        try:
            st = os.fstat(f.fileno())
            file_size = st.st_size
            start_s, end_s = m.group(1), m.group(2)
            if file_size == 0:
                satisfiable = False
            elif not start_s:
                suffix = int(end_s)
                if suffix == 0:
                    satisfiable = False
                else:
                    start = max(0, file_size - suffix)
                    end = file_size - 1
                    satisfiable = True
            else:
                start = int(start_s)
                end = file_size - 1 if not end_s else min(int(end_s), file_size - 1)
                satisfiable = start < file_size and start <= end

            if not satisfiable:
                f.close()
                self._cache_control = "no-store"
                self._accept_ranges = False
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return None

            length = end - start + 1
            f.seek(start)
            ctype = self.guess_type(fs_path)
            self._accept_ranges = True
            self.send_response(206)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Content-Length", str(length))
            self.send_header("Last-Modified", self.date_time_string(st.st_mtime))
            self.end_headers()
            return _RangeFile(f, length)
        except Exception:
            f.close()
            raise

    def send_head(self):
        self._cache_control = "no-store"
        self._accept_ranges = False
        fs_path = self.translate_path(self.path)
        # The selected build is the entire served tree. Keep junctions and
        # symlinks inside it and never expose sibling project directories.
        try:
            root = Path(self.directory).resolve()
            resolved = Path(fs_path).resolve()
            if not resolved.is_relative_to(root):
                self.send_error(404)
                return None
            rel = resolved.relative_to(root)
        except (OSError, ValueError, RuntimeError):
            self.send_error(404)
            return None
        if os.path.isfile(fs_path):
            if self._is_cacheable_asset(rel):
                self._cache_control = "public, max-age=86400"
            range_header = self.headers.get("Range")
            if not range_header and self._is_gzip_eligible(fs_path) and self._accepts_gzip():
                st = os.stat(fs_path)
                with _GZIP_LOCK:
                    cached = _GZIP_CACHE.get(fs_path)
                    gz_bytes = (
                        cached[2]
                        if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size
                        else None
                    )
                if gz_bytes is None:
                    with open(fs_path, "rb") as f:
                        raw = f.read()
                    gz_bytes = gzip.compress(raw, compresslevel=6)
                    with _GZIP_LOCK:
                        _GZIP_CACHE[fs_path] = (st.st_mtime_ns, st.st_size, gz_bytes)
                ctype = self.guess_type(fs_path)
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Encoding", "gzip")
                self.send_header("Vary", "Accept-Encoding")
                self.send_header("Content-Length", str(len(gz_bytes)))
                self.send_header("Last-Modified", self.date_time_string(st.st_mtime))
                self.end_headers()
                return io.BytesIO(gz_bytes)
            if range_header:
                return self._send_range_head(fs_path, range_header)
            self._accept_ranges = True
        return super().send_head()

    def list_directory(self, path: str):
        self.send_error(404)

    def send_error(self, code, message=None, explain=None):
        self._cache_control = "no-store"
        self._accept_ranges = False
        super().send_error(code, message, explain)

    def end_headers(self) -> None:
        if getattr(self, "_accept_ranges", False):
            self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", getattr(self, "_cache_control", "no-store"))
        super().end_headers()

    def guess_type(self, path: str) -> str:
        _, ext = os.path.splitext(path)
        ext = ext.lower()
        if ext in EXTRA_MIME_TYPES:
            return EXTRA_MIME_TYPES[ext]
        return super().guess_type(path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve halo3-web static frontend and assets")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8088)
    parser.add_argument("--web-dir", type=Path, default=WEB_DIR)
    parser.add_argument("--cache-assets", action="store_true")
    parser.add_argument("--solo", action="store_true", help="Hide multiplayer and disable all room endpoints")
    args = parser.parse_args()

    handler = functools.partial(Halo3Handler, directory=str(args.web_dir.resolve()))
    server = Halo3Server((args.host, args.port), handler, cache_assets=args.cache_assets)
    server.multiplayer = not args.solo
    print(f"Serving halo3-web on http://{args.host}:{args.port} (web={args.web_dir.resolve()})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
