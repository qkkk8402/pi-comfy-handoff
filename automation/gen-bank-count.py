#!/usr/bin/env python3
"""Count open and blocked theme-bank rows and reserve one row for an active batch."""

import os
import re
import sys
from pathlib import Path


def main():
    try:
        bank = Path(os.environ["COMFY_GEN_BANK"])
        state_dir = Path(os.environ["COMFY_GEN_STATE_DIR"])
        open_rows = blocked_rows = 0
        with bank.open(encoding="utf-8") as rows:
            for row in rows:
                if re.match(r"^- \[open(?:\s[^\]]*)?\]", row):
                    open_rows += 1
                elif re.match(r"^- \[blocked(?:\s[^\]]*)?\]", row):
                    blocked_rows += 1
        inflight = int((state_dir / "gen_batch_state.json").is_file())
    except (KeyError, OSError, UnicodeError) as exc:
        print(f"Cannot count theme bank rows: {exc}", file=sys.stderr)
        return 1

    queue = max(0, open_rows - inflight)
    print(f"open={open_rows} blocked={blocked_rows} inflight={inflight} avail={open_rows} queue={queue}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
