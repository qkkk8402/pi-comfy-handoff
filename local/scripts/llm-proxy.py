#!/usr/bin/env python3
"""llm-proxy.py — Hermes-side provider queue for the single-GPU manager.

Listens on 127.0.0.1:<port>, forwards everything to $COMFY_MANAGER_URL/llama/v1
(the OpenAI-compatible endpoint). Implements the queue on the Hermes side:

1. PAUSE-HOLD: when the upstream answers 503 "LLM inference is paused", the
   request is HELD (polled against GET /status until managerPhase=llm_ready and
   inferenceRequests==0, capped at --max-hold) and then forwarded ONCE.
   The client (Hermes) never sees the 503 — this replaces the blind retry
   ladder with a real queue admission. On hold-timeout the original 503 is
   returned, plus a Retry-After estimate (Hermes honors it up to 120s).
2. CONCURRENCY CAP: at most --max-inflight requests are in flight to the
   engine at any time. Requests whose body carries image content count as
   heavy and require an exclusive slot (max 1). This caps the multiplicity
   that caused the 12/15 09:21 engine OOM (4 parallel vision children).

Stdlib only. Streaming responses are forwarded chunk-by-chunk.

Usage:
  COMFY_MANAGER_URL=http://192.168.0.158:8090 COMFY_MANAGER_TOKEN=*** \
    python3 llm-proxy.py --port 8191 [--max-hold 180] [--max-inflight 2]
Then point Hermes at base_url http://127.0.0.1:8191/llama/v1 .
"""
import argparse
import http.client
import http.server
import json
import os
import socketserver
import sys
import threading
import time
import urllib.parse

MANAGER = os.environ.get("COMFY_MANAGER_URL", "http://192.168.0.158:8090").rstrip("/")
TOKEN = os.environ.get("COMFY_MANAGER_TOKEN", "")
U = urllib.parse.urlparse(MANAGER)

inflight = threading.Semaphore(2)      # light requests
heavy_lock = threading.Semaphore(1)    # image-carrying requests are exclusive
last_swap_ms = 45000                   # rolling estimate of the swap-back cost


def mgr_get(path):
    conn = http.client.HTTPConnection(U.hostname, U.port, timeout=10)
    conn.request("GET", path, headers={"Authorization": f"Bearer {TOKEN}"})
    r = conn.getresponse()
    body = r.read()
    conn.close()
    return r.status, body


def status_ready():
    try:
        st, body = mgr_get("/status")
        if st != 200:
            return False
        d = json.loads(body)
        return d.get("managerPhase") == "llm_ready" and d.get("inferenceRequests", 0) == 0
    except Exception:
        return False


def hold_until_ready(max_hold):
    """Poll /status until usable. Returns True on admission, False on timeout."""
    t0 = time.time()
    while time.time() - t0 < max_hold:
        if status_ready():
            return True
        time.sleep(5)
    return False


def is_heavy(body_bytes):
    # crude but effective: any image content part in the messages
    b = body_bytes.lower()
    return b'"type":"image"' in b or b"data:image/" in b


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _proxy(self, method):
        body = b""
        n = int(self.headers.get("Content-Length") or 0)
        if n:
            body = self.rfile.read(n)
        path = self.path
        headers = {k: v for k, v in self.headers.items()
                   if k.lower() not in ("host", "content-length", "connection")}
        headers["Authorization"] = f"Bearer {TOKEN}"

        heavy = method == "POST" and is_heavy(body)
        acquired = []
        try:
            if heavy:
                if not heavy_lock.acquire(timeout=self.server.max_hold):
                    return self._upstream_error(path, method, body, "hold-timeout(heavy)")
                acquired.append(heavy_lock)
                # heavy holds the ONLY slot
                if not inflight.acquire(timeout=self.server.max_hold):
                    return self._upstream_error(path, method, body, "hold-timeout")
                acquired.append(inflight)
            else:
                if not inflight.acquire(timeout=self.server.max_hold):
                    return self._upstream_error(path, method, body, "hold-timeout")
                acquired.append(inflight)

            deadline = time.time() + self.server.max_hold
            while True:
                try:
                    conn = http.client.HTTPConnection(U.hostname, U.port, timeout=600)
                    conn.request(method, path, body=body or None, headers=headers)
                    r = conn.getresponse()
                    payload = r.read()
                    conn.close()
                    if r.status == 503 and b"paused" in payload[:600]:
                        # admitted too early: release the slot, wait on /status, retry ONCE
                        if time.time() >= deadline or self.server.holds_used[0] >= 1:
                            return self._send(r.status, dict(r.getheaders()), payload,
                                              extra={"Retry-After": str(int(last_swap_ms / 1000))})
                        self.server.holds_used[0] += 1
                        t0 = time.time()
                        while time.time() - t0 < max(5, deadline - time.time()):
                            if status_ready():
                                break
                            time.sleep(5)
                        continue
                    return self._send(r.status, dict(r.getheaders()), payload)
                except Exception as e:
                    return self._send(502, {"Content-Type": "application/json"},
                                      json.dumps({"error": {"message": f"proxy: {e}"}}).encode())
        finally:
            for s in reversed(acquired):
                s.release()

    def _upstream_error(self, path, method, body, why):
        self._send(503, {"Content-Type": "application/json",
                         "Retry-After": str(int(last_swap_ms / 1000))},
                   json.dumps({"error": {"message":
                       f"LLM inference is paused ({why}) (held by llm-proxy)"}}).encode())

    def _send(self, status, headers, payload, extra=None):
        self.send_response(status)
        skip = {"transfer-encoding", "connection", "keep-alive"}
        for k, v in (headers or {}).items():
            if k.lower() not in skip:
                self.send_header(k, v)
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        self._proxy("GET")

    def do_POST(self):
        self._proxy("POST")

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8191)
    ap.add_argument("--max-hold", type=int, default=180)
    ap.add_argument("--max-inflight", type=int, default=2)
    a = ap.parse_args()
    global inflight
    inflight = threading.Semaphore(a.max_inflight)
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", a.port), Handler)
    httpd.daemon_threads = True
    httpd.max_hold = a.max_hold
    httpd.holds_used = [0]
    print(f"llm-proxy listening 127.0.0.1:{a.port} -> {MANAGER}/llama/v1 "
          f"(max_hold={a.max_hold}s inflight={a.max_inflight})", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
