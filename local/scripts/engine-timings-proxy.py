#!/usr/bin/env python3
"""Pass-through proxy 127.0.0.1:18080 -> 192.168.0.158:8090 logging engine timings.

Forwards every request verbatim and appends one JSONL line per completion to
~/.hermes-patched/metrics/engine_timings.jsonl: usage, the engine's own
timings block (predicted_per_second, draft_n/_accepted), and wall time.
Streaming responses are forwarded chunk by chunk; the timings are read from
the final SSE data line, so client-side latency is unaffected.
Stdlib only. Stop with SIGTERM.
"""
import json
import os
import re
import signal
import sys
import threading
import time
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM_HOST = "192.168.0.158"
UPSTREAM_PORT = 8090
LISTEN_PORT = 18080
LOG_PATH = os.path.expanduser("~/.hermes-patched/metrics/engine_timings.jsonl")
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
              "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"}
DONE_RE = re.compile(rb"data:\s*\[DONE\]")
_write_lock = threading.Lock()


def emit(record):
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
    with _write_lock:
        with open(LOG_PATH, "a") as f:
            f.write(line + "\n")


def harvest(obj, record):
    """Extract usage/timings from a parsed completion body or final chunk."""
    if not isinstance(obj, dict):
        return
    usage = obj.get("usage")
    if isinstance(usage, dict):
        record["prompt_tokens"] = usage.get("prompt_tokens")
        record["completion_tokens"] = usage.get("completion_tokens")
    timings = obj.get("timings")
    if isinstance(timings, dict):
        record["timings"] = timings


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep stderr quiet
        pass

    def do_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
        stream = False
        model = None
        req = None
        try:
            req = json.loads(body)
            stream = bool(req.get("stream"))
            model = req.get("model")
        except (ValueError, UnicodeDecodeError):
            pass
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
        headers["Host"] = f"{UPSTREAM_HOST}:{UPSTREAM_PORT}"
        record = {"ts": round(time.time(), 3), "path": self.path, "model": model,
                  "stream": stream}
        start = time.monotonic()
        conn = None
        try:
            conn = http.client.HTTPConnection(UPSTREAM_HOST, UPSTREAM_PORT, timeout=1800)
            conn.request(self.command, self.path, body=body or None, headers=headers)
            resp = conn.getresponse()
            self.send_response(resp.status, resp.reason)
            for k, v in resp.getheaders():
                if k.lower() not in HOP_BY_HOP:
                    self.send_header(k, v)
            ctype = resp.getheader("Content-Type", "")
            record["status"] = resp.status
            if "text/event-stream" in ctype:
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                pending = b""
                while True:
                    chunk = resp.read1(8192)
                    if not chunk:
                        break
                    self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                    pending += chunk
                    if len(pending) > 1 << 20:
                        pending = pending[-1 << 20:]
                self.wfile.write(b"0\r\n\r\n")
                # With stream_options the engine splits final metadata into two
                # chunks (timings chunk, then usage chunk): harvest them all.
                parsed = 0
                last = None
                for line in pending[-32768:].splitlines():
                    line = line.strip()
                    if not line.startswith(b"data:") or DONE_RE.search(line):
                        continue
                    try:
                        obj = json.loads(line[5:])
                    except ValueError:
                        continue
                    harvest(obj, record)
                    parsed += 1
                    last = obj
                if parsed and "timings" not in record and isinstance(last, dict):
                    record["tail_keys"] = sorted(last.keys())[:20]
            else:
                data = resp.read()
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                if "application/json" in ctype:
                    try:
                        harvest(json.loads(data), record)
                    except ValueError:
                        pass
        except Exception as exc:  # upstream down etc.: still record the attempt
            record["error"] = f"{type(exc).__name__}: {exc}"
            try:
                self.send_error(502, "upstream unavailable")
            except Exception:
                pass
        finally:
            if conn is not None:
                conn.close()
            record["wall_ms"] = round((time.monotonic() - start) * 1000, 1)
            if isinstance(req, dict) and req.get("model") and "timings" not in record:
                record["req_keys"] = sorted(req.keys())
            emit(record)

    do_GET = do_POST = do_PUT = do_DELETE = do_request


def main():
    os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", LISTEN_PORT), Handler)
    signal.signal(signal.SIGTERM, lambda *_: server.shutdown())
    print(f"engine-timings-proxy: 127.0.0.1:{LISTEN_PORT} -> {UPSTREAM_HOST}:{UPSTREAM_PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
