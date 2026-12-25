#!/usr/bin/env python3
"""gen-chat-active.py — prints 1 if a real inbound chat message happened recently, else 0.

Signal: gateway.log 'inbound message: platform=...' lines. Only interactive sessions
(simplex/cli/…) log inbound; cron agent runs, monitor deliveries and housekeeping never do.
Usage: gen-chat-active.py [quiet_min]   (default 15)
Fail-closed: missing/unreadable log prints 1 (assume user active -> no batch).
"""
import datetime, os, re, sys, time

LOG = "/home/ai/.hermes-patched/logs/gateway.log"
QUIET = int(sys.argv[1]) if len(sys.argv) > 1 else 15

try:
    size = os.path.getsize(LOG)
    with open(LOG, "rb") as f:
        f.seek(max(0, size - 2_000_000))  # recent tail is enough for a 15-min window
        data = f.read().decode("utf-8", "replace")
except Exception:
    print(1)
    sys.exit(0)

pat = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+ INFO gateway\.run: inbound message: platform=(\w+)")
last = 0
for line in data.splitlines():
    m = pat.match(line)
    if not m:
        continue
    try:
        t = time.mktime(datetime.datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").timetuple())
        if t > last:
            last = t
    except ValueError:
        pass

print(1 if last and time.time() - last < QUIET * 60 else 0)
