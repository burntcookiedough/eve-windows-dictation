"""Serve one installer payload slowly on localhost so its download can be photographed.

Usage: python -I installer-visual-serve.py PAYLOAD PORT SECONDS
"""

import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PAYLOAD = Path(sys.argv[1]).resolve(strict=True)
SIZE = PAYLOAD.stat().st_size
SECONDS = float(sys.argv[3])


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 - http.server API
        if self.path.rsplit("/", 1)[-1] != PAYLOAD.name:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(SIZE))
        self.end_headers()
        started, sent = time.monotonic(), 0
        with PAYLOAD.open("rb") as source:
            while chunk := source.read(64 * 1024):
                self.wfile.write(chunk)
                sent += len(chunk)
                time.sleep(max(0.0, started + SECONDS * sent / SIZE - time.monotonic()))


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), Handler).serve_forever()
