"""Run a desktop command and retain its output and MCP screenshots."""

import argparse
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

RETENTION_DAYS = 30
RUN_ID = re.compile(r"run-[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}")


def prepare_run(root, run_id, now=None):
    if not RUN_ID.fullmatch(run_id):
        raise ValueError("Expected a run ID starting with run-")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    run_dir = root / run_id
    run_dir.mkdir(mode=0o700)
    cutoff = (time.time() if now is None else now) - RETENTION_DAYS * 86400
    for old in root.iterdir():
        if old == run_dir or not RUN_ID.fullmatch(old.name):
            continue
        try:
            if not old.is_symlink() and old.is_dir() and old.stat().st_mtime < cutoff:
                shutil.rmtree(old)
        except FileNotFoundError:
            # Another run may have pruned the same directory.
            continue
    return run_dir.resolve()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command
    if command[:1] == ["--"]:
        command = command[1:]
    if not command:
        parser.error("a desktop command is required")
    try:
        run_dir = prepare_run(args.root, args.run_id)
        env = dict(os.environ, RESTMAIL_DESKTOP_RUN_DIR=str(run_dir))
        with (run_dir / "run.log").open("xb") as log, subprocess.Popen(
            command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        ) as child:
            while chunk := child.stdout.read1(65536):
                log.write(chunk)
                log.flush()
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
            status = child.wait()
            return status if status >= 0 else 128 - status
    except (OSError, ValueError) as error:
        parser.exit(1, f"Desktop run failed: {error}\n")


if __name__ == "__main__":
    sys.exit(main())
