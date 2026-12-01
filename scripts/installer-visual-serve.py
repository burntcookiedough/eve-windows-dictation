"""Serve one installer payload slowly on localhost for installer visual capture.

The nsis-web stub downloads its payload with inetc. Pacing the transfer over a
fixed duration gives the capture script time to photograph the download screen.
Progress is written as JSON so the capture script knows the download phase.

Usage: python -I installer-visual-serve.py PAYLOAD PORT SECONDS PROGRESS_JSON
"""

from __future__ import annotations

import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

CHUNK = 64 * 1024


def main() -> int:
    payload = Path(sys.argv[1]).resolve(strict=True)
    port = int(sys.argv[2])
    seconds = max(1.0, float(sys.argv[3]))
    progress_path = Path(sys.argv[4])
    size = payload.stat().st_size

    def report(sent: int, requests: int) -> None:
        tmp = progress_path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps({"sent": sent, "size": size, "requests": requests}),
            encoding="utf-8",
        )
        os.replace(tmp, progress_path)

    state = {"requests": 0}
    report(0, 0)

    class Handler(BaseHTTPRequestHandler):
        def _headers(self) -> bool:
            if self.path.split("?", 1)[0].rsplit("/", 1)[-1] != payload.name:
                self.send_error(404)
                return False
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            return True

        def do_HEAD(self) -> None:  # noqa: N802 - http.server API
            self._headers()

        def do_GET(self) -> None:  # noqa: N802 - http.server API
            if not self._headers():
                return
            state["requests"] += 1
            started = time.monotonic()
            sent = 0
            last_report = 0.0
            with payload.open("rb") as source:
                while chunk := source.read(CHUNK):
                    self.wfile.write(chunk)
                    sent += len(chunk)
                    due = started + seconds * sent / size
                    delay = due - time.monotonic()
                    if delay > 0:
                        time.sleep(delay)
                    now = time.monotonic()
                    if now - last_report >= 0.2:
                        report(sent, state["requests"])
                        last_report = now
            report(sent, state["requests"])

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            sys.stderr.write("[serve] " + (format % args) + "\n")

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    sys.stderr.write(f"[serve] {payload.name} ({size} bytes) over {seconds:.0f}s on {port}\n")
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
