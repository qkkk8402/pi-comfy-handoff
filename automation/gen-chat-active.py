#!/usr/bin/env python3
"""Print 1 when an inbound message is recent or the chat log cannot be read."""

import argparse
import os
import re
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo


TIMESTAMP = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+")
INBOUND = re.compile(r" INFO gateway\.run: inbound message: platform=\w+")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("quiet_minutes", nargs="?", type=int, default=15)
    args = parser.parse_args()
    if args.quiet_minutes <= 0:
        parser.error("quiet_minutes must be positive")

    try:
        log = Path(os.environ["COMFY_GEN_CHAT_LOG"])
        timezone = ZoneInfo(os.environ["COMFY_GEN_CHAT_TZ"]) if "COMFY_GEN_CHAT_TZ" in os.environ else None
        cutoff = datetime.now(timezone) - timedelta(minutes=args.quiet_minutes)
        with log.open("rb") as stream:
            size = stream.seek(0, os.SEEK_END)
            offset = max(0, size - 2_000_000)
            stream.seek(offset)
            covers_window = not offset
            for raw in stream.read().decode("utf-8", errors="replace").splitlines():
                match = TIMESTAMP.match(raw)
                if not match:
                    continue
                timestamp = datetime.strptime(match[1], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone)
                if timestamp <= cutoff:
                    covers_window = True
                if timestamp >= cutoff and INBOUND.match(raw, match.end()):
                    print(1)
                    return
            if not covers_window:
                print(1)
                return
    except (KeyError, OSError, ValueError, OverflowError):
        print(1)
        return

    print(0)


if __name__ == "__main__":
    main()
